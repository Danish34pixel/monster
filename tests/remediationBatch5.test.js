// BE-11 (disputes, failed payments), N-01 and N-06. BE-10 is covered in the
// upload tests, which own the temporary file names. Throwaway local
// MongoDB and synthetic accounts; Razorpay, Cloudinary and mail are fakes.
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("./helpers/mongoHarness");

const stub = (file, exports) => {
  const p = require.resolve(file);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

const rz = { payments: {}, disputes: {}, subs: {}, down: false, fetched: [], cancels: 0 };
const lookup = (table) => async (id) => {
  if (rz.down) throw new Error("ECONNRESET");
  rz.fetched.push(id);
  if (!rz[table][id]) throw Object.assign(new Error("not found"), { statusCode: 400 });
  return { ...rz[table][id] };
};
stub("razorpay", class {
  constructor() {
    this.payments = { fetch: lookup("payments") };
    this.disputes = { fetch: lookup("disputes") };
    this.subscriptions = { fetch: lookup("subs"), cancel: async () => { rz.cancels++; } };
  }
});

stub("../config/cloudinary", {
  uploadToCloudinary: async () => ({ url: "https://cdn.example.test/1", secure_url: "https://cdn.example.test/1", public_id: "p1" }),
  deleteFromCloudinary: async () => true,
});

const Stockist = require("../models/Stockist");
const Staff = require("../models/Staff");
const User = require("../models/User");
const Payment = require("../models/Payment");
const PaymentAdjustment = require("../models/PaymentAdjustment");
const WebhookEvent = require("../models/WebhookEvent");
const ctl = require("../controllers/paymentController");
const { webAppUrl, resetPageUrl } = require("../config/urls");
const { checkEnvironment } = require("../config/environment");

test.before(async () => {
  await h.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/purchasing-card", require("../routes/purchasingCard")],
  ]);
  await Promise.all([Payment.init(), PaymentAdjustment.init(), WebhookEvent.init()]);
});
test.after(h.stop);
test.beforeEach(() => {
  Object.assign(rz, { payments: {}, disputes: {}, subs: {}, down: false, fetched: [], cancels: 0 });
});

// ── BE-11 ────────────────────────────────────────────────────────────────

async function deliver(event, payload) {
  const rawBody = Buffer.from(JSON.stringify({ event, payload }));
  const headers = {
    "x-razorpay-signature": crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest("hex"),
  };
  const out = { status: 200 };
  await ctl.webhook({ headers, rawBody }, {
    status(c) { out.status = c; return this; },
    json(b) { out.body = b; return this; },
  });
  return out;
}

async function paidOwner() {
  const owner = await h.makeOwner({ accountStatus: "pending_payment", subscriptionEndDate: null });
  const id = crypto.randomBytes(6).toString("hex");
  const orderId = `order_${id}`;
  const paymentId = `pay_${id}`;
  await Payment.create({
    userId: owner._id, userModel: "User", planKey: "monthly", paymentType: "subscription",
    amount: 30000, currency: "INR", razorpayOrderId: orderId,
  });
  rz.payments[paymentId] = { id: paymentId, order_id: orderId, amount: 30000, amount_refunded: 0, currency: "INR", status: "captured" };
  await ctl.__test.settlePayment({ orderId, paymentId, account: { doc: await User.findById(owner._id), model: "User" }, via: "verify" });
  return { owner, orderId, paymentId };
}
const accountStatus = async (owner) => (await User.findById(owner._id).lean()).accountStatus;

test("a dispute is taken from Razorpay, not from the webhook body", async () => {
  const { owner, paymentId } = await paidOwner();
  const claim = (status) => ({ dispute: { entity: { id: "disp_1", payment_id: paymentId, phase: "chargeback", status } } });

  // Razorpay has no such dispute: retried later, access unchanged.
  assert.equal((await deliver("payment.dispute.lost", claim("lost"))).status, 500);
  assert.equal(await accountStatus(owner), "active");

  // The body says lost, Razorpay says won.
  rz.disputes.disp_1 = { id: "disp_1", payment_id: paymentId, amount: 30000, phase: "chargeback", status: "won" };
  assert.equal((await deliver("payment.dispute.lost", claim("lost"))).status, 200);
  assert.equal(await accountStatus(owner), "active");

  rz.disputes.disp_1.status = "lost";
  assert.equal((await deliver("payment.dispute.created", claim("won"))).status, 200);
  assert.equal(await accountStatus(owner), "pending_payment");
});

test("a payment is only recorded as failed if Razorpay says it failed", async () => {
  const owner = await h.makeOwner();
  const orderId = `order_f_${crypto.randomBytes(4).toString("hex")}`;
  await Payment.create({
    userId: owner._id, userModel: "User", planKey: "monthly", paymentType: "subscription",
    amount: 30000, currency: "INR", razorpayOrderId: orderId,
  });
  const failed = () => deliver("payment.failed", { payment: { entity: { id: "pay_f", order_id: orderId, error_description: "from the body" } } });
  const row = () => Payment.findOne({ razorpayOrderId: orderId }).lean();

  rz.payments.pay_f = { id: "pay_f", order_id: orderId, status: "captured" };
  assert.equal((await failed()).status, 200);
  assert.equal((await row()).status, "pending");

  rz.payments.pay_f = { id: "pay_f", order_id: "order_other", status: "failed" };
  assert.equal((await failed()).status, 422);
  assert.equal((await row()).status, "pending");

  rz.payments.pay_f = { id: "pay_f", order_id: orderId, status: "failed", error_description: "from Razorpay" };
  assert.equal((await failed()).status, 200);
  assert.equal((await row()).failureReason, "from Razorpay");
});

// ── N-01 ─────────────────────────────────────────────────────────────────

async function stockistWith(extra) {
  const stockist = await h.makeStockist(extra);
  const session = await h.login(stockist, "stockist");
  const staffMember = await h.insert(Staff, { fullName: "Helper", workForId: stockist._id });
  const remove = () => h.call("DELETE", "/api/auth/me", { token: session.accessToken });
  const exists = async () => [Boolean(await Stockist.exists({ _id: stockist._id })), Boolean(await Staff.exists({ _id: staffMember._id }))];
  return { stockist, remove, exists };
}

test("deleting a stockist is refused while any subscription could still charge", async () => {
  for (const status of ["created", "authenticated", "active", "pending", "halted", "paused", "something_new"]) {
    const t = await stockistWith({ maintenanceSubscriptionId: "sub_live", maintenanceSubscriptionIds: ["sub_live"] });
    rz.subs.sub_live = { id: "sub_live", status };
    const res = await t.remove();
    assert.equal(res.status, 409, status);
    assert.deepEqual(await t.exists(), [true, true], `${status}: nothing may be deleted`);
    assert.equal((await Stockist.findById(t.stockist._id).lean()).maintenanceSubscriptionLockedAt, null);
  }
  assert.equal(rz.cancels, 0, "nothing is ever cancelled automatically");
});

test("an older or replacement subscription that is still live also blocks deletion", async () => {
  for (const extra of [
    { maintenanceSubscriptionId: "sub_new", maintenanceSubscriptionIds: ["sub_old", "sub_new"] },
    { maintenanceSubscriptionId: "sub_new", maintenanceReplacement: { status: "pending", subscriptionId: "sub_old" } },
  ]) {
    const t = await stockistWith(extra);
    rz.subs = { sub_new: { id: "sub_new", status: "cancelled" }, sub_old: { id: "sub_old", status: "active" } };
    assert.equal((await t.remove()).status, 409);
    assert.deepEqual(await t.exists(), [true, true]);
  }
});

test("deletion is refused when Razorpay cannot confirm, and during an auto-pay change", async () => {
  const t = await stockistWith({ maintenanceSubscriptionId: "sub_x" });
  assert.equal((await t.remove()).status, 503, "unknown to Razorpay: not proof that it ended");
  rz.down = true;
  assert.equal((await t.remove()).status, 503);
  rz.down = false;
  rz.subs.sub_x = { id: "sub_x", status: "cancelled" };
  await Stockist.updateOne({ _id: t.stockist._id }, { maintenanceSubscriptionLockedAt: new Date() });
  assert.equal((await t.remove()).status, 409);
  assert.deepEqual(await t.exists(), [true, true]);
});

test("deletion goes ahead when every subscription has ended, or there never was one", async () => {
  const ended = await stockistWith({ maintenanceSubscriptionId: "sub_c", maintenanceSubscriptionIds: ["sub_c", "sub_d"] });
  rz.subs = { sub_c: { id: "sub_c", status: "completed" }, sub_d: { id: "sub_d", status: "expired" } };
  assert.equal((await ended.remove()).status, 200);
  assert.deepEqual(await ended.exists(), [false, false]);

  rz.fetched = [];
  const never = await stockistWith({});
  assert.equal((await never.remove()).status, 200);
  assert.deepEqual(await never.exists(), [false, false]);
  assert.deepEqual(rz.fetched, []);
});

// ── N-06 ─────────────────────────────────────────────────────────────────

test("email link addresses: explicit setting, then the public entry of the origin list, never localhost in production", () => {
  const production = { NODE_ENV: "production" };
  assert.equal(webAppUrl({ ...production, FRONTEND_URL: "https://a.example/" }), "https://a.example");
  assert.equal(webAppUrl({ ...production, FRONTEND_URLS: "http://localhost:5173, https://b.example/" }), "https://b.example");
  assert.equal(webAppUrl(production), null);
  assert.equal(webAppUrl({}), null);
  assert.equal(webAppUrl({ NODE_ENV: "development" }), "http://localhost:5173");
  assert.equal(resetPageUrl({ ...production, BACKEND_URL: "https://api.example/" }), "https://api.example");
  assert.equal(resetPageUrl({ ...production, BACKEND_URL: "https://api.example", RESET_PASSWORD_BASE_URL: "https://reset.example" }), "https://reset.example");
  assert.equal(resetPageUrl(production), null);
});

test("preflight reports missing or local email link addresses", () => {
  const good = {
    NODE_ENV: "production", MONGO_URI: "mongodb://127.0.0.1:1/x", JWT_SECRET: "a".repeat(40),
    JWT_REFRESH_SECRET: "b".repeat(40), RAZORPAY_WEBHOOK_SECRET: "s", RAZORPAY_KEY_ID: "k", RAZORPAY_KEY_SECRET: "k", CLOUDINARY_CLOUD_NAME: "c", CLOUDINARY_API_KEY: "c",
    CLOUDINARY_API_SECRET: "c", SMTP_USER: "m", SMTP_PASS: "m",
    FRONTEND_URLS: "https://app.example", BACKEND_URL: "https://api.example",
  };
  assert.deepEqual(checkEnvironment(good).deployProblems, []);
  for (const [change, problem] of [
    [{ BACKEND_URL: "" }, /password reset links/],
    [{ BACKEND_URL: "http://api.example" }, /password reset links/],
    [{ BACKEND_URL: "https://localhost:5000" }, /password reset links/],
    [{ FRONTEND_URL: "https://127.0.0.1:5173" }, /approval email links/],
  ]) {
    assert.match(checkEnvironment({ ...good, ...change }).deployProblems.join("\n"), problem, JSON.stringify(change));
  }
});

async function withEnv(changes, run) {
  const saved = Object.fromEntries(Object.keys(changes).map((k) => [k, process.env[k]]));
  const apply = (values) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(changes);
  try { return await run(); } finally { apply(saved); }
}

test("approval emails use FRONTEND_URLS when FRONTEND_URL is not set", async () => {
  await withEnv({ FRONTEND_URL: undefined, FRONTEND_URLS: "https://web.example.test", NODE_ENV: "production" }, async () => {
    const stockists = await Promise.all([h.makeStockist(), h.makeStockist(), h.makeStockist()]);
    const owner = await h.makeOwner();
    const { accessToken } = await h.login(owner, "medicalOwner");
    const purchaser = await h.makePurchaser({ createdBy: owner._id });
    const before = h.sentMail.length;
    const res = await h.call("POST", "/api/purchasing-card/request", {
      token: accessToken, body: { stockistIds: stockists.map((s) => String(s._id)), purchaserId: String(purchaser._id) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(h.sentMail.length, before + 3);
    assert.match(h.sentMail.at(-1).html, /href="https:\/\/web\.example\.test\/approve\?token=[a-f0-9]+"/);
  });
});

test("with no reset page address, no broken email is sent and the answer does not change", async () => {
  const owner = await h.makeOwner();
  await withEnv({ BACKEND_URL: undefined, RESET_PASSWORD_BASE_URL: undefined, NODE_ENV: "production" }, async () => {
    const before = h.sentMail.length;
    const known = await h.call("POST", "/api/auth/forgot-password", { body: { email: owner.email } });
    const unknown = await h.call("POST", "/api/auth/forgot-password", { body: { email: "nobody@example.com" } });
    assert.equal(known.status, 200);
    assert.deepEqual(known.body, unknown.body);
    assert.equal(h.sentMail.length, before);
  });
});
