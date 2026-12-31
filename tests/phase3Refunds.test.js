// Phase 3: refunds and disputes. Real throwaway MongoDB, fake Razorpay. Events
// go through the real webhook handler with a real HMAC signature.
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";
process.env.STOCKIST_PAYMENTS_ENABLED = "true";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("./helpers/mongoHarness");
const fakes = require("./helpers/paymentFakes");

require.cache[require.resolve("razorpay")] = {
  id: "razorpay", filename: "razorpay", loaded: true, exports: fakes.FakeRazorpay,
};
const { rz } = fakes;

const User = require("../models/User");
const Stockist = require("../models/Stockist");
const Payment = require("../models/Payment");
const PaymentAdjustment = require("../models/PaymentAdjustment");
const WebhookEvent = require("../models/WebhookEvent");
const EventLog = require("../models/EventLog");
const ctl = require("../controllers/paymentController");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");

const DAY = 86400000;
const AMOUNT = 30000;

test.before(async () => {
  await h.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/stockist-payment", require("../routes/stockistPayment")],
  ]);
  await Promise.all([Payment.init(), PaymentAdjustment.init(), WebhookEvent.init()]);
});
test.after(h.stop);

let n = 0;
async function deliver(event, payload, { eventId = `evt_${++n}`, signature } = {}) {
  const rawBody = Buffer.from(JSON.stringify({ event, payload }));
  const headers = {
    "x-razorpay-signature":
      signature ?? crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest("hex"),
    "x-razorpay-event-id": eventId,
  };
  const out = { status: 200 };
  await ctl.webhook({ headers, rawBody }, {
    status(c) { out.status = c; return this; },
    json(b) { out.body = b; return this; },
  });
  return out;
}

// What Razorpay reports for the payment from now on.
const providerSays = (paymentId, changes) => Object.assign(rz.payments[paymentId], changes);
const refund = (paymentId, amountRefunded, type = "refund.processed", options) => {
  providerSays(paymentId, {
    amount_refunded: amountRefunded,
    status: amountRefunded >= rz.payments[paymentId].amount ? "refunded" : "captured",
  });
  return deliver(type, { refund: { entity: { id: `rfnd_${++n}`, payment_id: paymentId } } }, options);
};
const dispute = (paymentId, type, id = `disp_${paymentId}`, extra = {}) => {
  const entity = {
    id, payment_id: paymentId, amount: AMOUNT, phase: "chargeback",
    status: type === "won" || type === "lost" || type === "closed" ? type : "open", ...extra,
  };
  // Razorpay's own record: once a dispute is decided, a late event cannot reopen it.
  if (!["won", "lost", "closed"].includes(rz.disputes[id]?.status)) rz.disputes[id] = entity;
  return deliver(`payment.dispute.${type}`, { dispute: { entity } });
};

async function purchase(account, planKey = "monthly") {
  const orderId = `order_r_${++n}`;
  const paymentId = `pay_r_${++n}`;
  await Payment.create({
    userId: account._id, userModel: "User", planKey, paymentType: "subscription",
    amount: AMOUNT, currency: "INR", razorpayOrderId: orderId,
  });
  rz.set(paymentId, { order_id: orderId, amount: AMOUNT, amount_refunded: 0 });
  const result = await ctl.__test.settlePayment({
    orderId, paymentId, account: { doc: await User.findById(account._id), model: "User" }, via: "verify",
  });
  return { orderId, paymentId, result };
}
const freshOwner = (extra) =>
  h.makeOwner({ accountStatus: "pending_payment", subscriptionEndDate: null, ...extra });
const load = (account) => User.findById(account._id).lean();
const days = (doc) => Math.round((doc.subscriptionEndDate - Date.now()) / DAY);
const state = async (account) => {
  const d = await load(account);
  return [days(d), d.accountStatus];
};

test("a full refund removes only the period that payment bought", async () => {
  const owner = await freshOwner();
  const first = await purchase(owner);
  await purchase(owner, "quarterly");
  assert.deepEqual(await state(owner), [120, "active"]);
  assert.equal((await refund(first.paymentId, AMOUNT)).status, 200);
  assert.deepEqual(await state(owner), [90, "active"]);
});

test("refunding the only payment stops access, and replays change nothing", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await refund(p.paymentId, AMOUNT, "refund.created", { eventId: "evt_same" });
  const after = await load(owner);
  assert.deepEqual([after.accountStatus, after.paymentStatus, after.paymentRequired], ["pending_payment", "unpaid", true]);
  assert.ok(after.subscriptionEndDate <= new Date());
  const repeat = await refund(p.paymentId, AMOUNT, "refund.created", { eventId: "evt_same" });
  assert.equal(repeat.body.duplicate, true);
  await refund(p.paymentId, AMOUNT, "refund.processed"); // a different event, same fact
  assert.equal((await load(owner)).subscriptionEndDate.getTime(), after.subscriptionEndDate.getTime());
  const login = await h.call("POST", "/api/auth/login", {
    body: { email: owner.email, password: h.PASSWORD, role: "medicalOwner" },
  });
  assert.equal(login.status, 403);
  assert.equal(login.body.accountStatus, "pending_payment");
});

test("a partial refund is recorded and access is kept", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await refund(p.paymentId, 10000);
  assert.deepEqual(await state(owner), [30, "active"]);
  const adj = await PaymentAdjustment.findOne({ paymentId: p.paymentId }).lean();
  assert.deepEqual([adj.amount, adj.amountRefunded, adj.amountRetained], [30000, 10000, 20000]);
  assert.equal(adj.history.length, 1);
  await refund(p.paymentId, AMOUNT); // the rest follows
  assert.equal((await load(owner)).accountStatus, "pending_payment");
});

test("the event body cannot claim a refund that Razorpay does not show", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await deliver("refund.processed", {
    refund: { entity: { id: "rfnd_claim", payment_id: p.paymentId, amount: AMOUNT } },
    payment: { entity: { id: p.paymentId, amount_refunded: AMOUNT, status: "refunded" } },
  });
  assert.deepEqual(await state(owner), [30, "active"]);
});

test("an unsigned or wrongly signed event changes nothing", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  providerSays(p.paymentId, { amount_refunded: AMOUNT, status: "refunded" });
  const res = await refund(p.paymentId, AMOUNT, "refund.processed", { signature: "00".repeat(32), eventId: "evt_forged" });
  assert.equal(res.status, 400);
  assert.deepEqual(await state(owner), [30, "active"]);
  assert.equal(await WebhookEvent.countDocuments({ eventId: "evt_forged" }), 0);
});

test("a dispute suspends; winning it restores", async () => {
  const owner = await freshOwner();
  await purchase(owner);
  const p = await purchase(owner);
  await dispute(p.paymentId, "created");
  await dispute(p.paymentId, "under_review");
  assert.deepEqual(await state(owner), [30, "active"]);
  await dispute(p.paymentId, "won");
  assert.deepEqual(await state(owner), [60, "active"]);
  await dispute(p.paymentId, "won");
  await dispute(p.paymentId, "created"); // arrives late
  assert.deepEqual(await state(owner), [60, "active"]);
});

test("losing a dispute removes access for good, whatever arrives afterwards", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await dispute(p.paymentId, "lost"); // before "created"
  await dispute(p.paymentId, "created");
  await dispute(p.paymentId, "won");
  await dispute(p.paymentId, "closed");
  assert.equal((await load(owner)).accountStatus, "pending_payment");
});

test("a won dispute does not restore a payment that has been refunded", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await dispute(p.paymentId, "created");
  providerSays(p.paymentId, { amount_refunded: AMOUNT, status: "refunded" });
  await dispute(p.paymentId, "won");
  assert.equal((await load(owner)).accountStatus, "pending_payment");
});

test("an information request (retrieval) does not suspend", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await dispute(p.paymentId, "created", "disp_info", { phase: "retrieval" });
  assert.deepEqual(await state(owner), [30, "active"]);
});

test("a reversed refund restores access only when Razorpay shows the money back", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await refund(p.paymentId, AMOUNT, "refund.created");
  // Claimed reversal, but Razorpay still shows the refund.
  await deliver("refund.failed", { refund: { entity: { id: "rfnd_x", payment_id: p.paymentId } } });
  assert.equal((await load(owner)).accountStatus, "pending_payment");
  await refund(p.paymentId, 0, "refund.failed");
  assert.deepEqual(await state(owner), [30, "active"]);
});

test("restoring does not reactivate a rejected account", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await dispute(p.paymentId, "created");
  await User.updateOne({ _id: owner._id }, { accountStatus: "rejected", declined: true });
  await dispute(p.paymentId, "won");
  assert.equal((await load(owner)).accountStatus, "rejected");
});

test("a dispute that arrives before the grant still suspends it", async () => {
  const owner = await freshOwner();
  const orderId = `order_early_${++n}`;
  const paymentId = `pay_early_${++n}`;
  await Payment.create({
    userId: owner._id, userModel: "User", planKey: "monthly", paymentType: "subscription",
    amount: AMOUNT, currency: "INR", razorpayOrderId: orderId,
  });
  rz.set(paymentId, { order_id: orderId, amount: AMOUNT, amount_refunded: 0 });
  await dispute(paymentId, "created");
  await deliver("payment.captured", { payment: { entity: { id: paymentId, order_id: orderId } } });
  assert.equal((await load(owner)).accountStatus, "pending_payment");
});

test("an already refunded payment is never granted", async () => {
  const owner = await freshOwner();
  const orderId = `order_gone_${++n}`;
  const paymentId = `pay_gone_${++n}`;
  await Payment.create({
    userId: owner._id, userModel: "User", planKey: "monthly", paymentType: "subscription",
    amount: AMOUNT, currency: "INR", razorpayOrderId: orderId,
  });
  rz.set(paymentId, { order_id: orderId, amount: AMOUNT, amount_refunded: AMOUNT, status: "refunded" });
  await deliver("payment.captured", { payment: { entity: { id: paymentId, order_id: orderId } } });
  assert.equal((await load(owner)).accountStatus, "pending_payment");
});

test("a Razorpay outage answers 5xx and the retry is processed", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  providerSays(p.paymentId, { amount_refunded: AMOUNT, status: "refunded" });
  rz.unavailable = true;
  const failed = await refund(p.paymentId, AMOUNT, "refund.processed", { eventId: "evt_retry" });
  rz.unavailable = false;
  assert.equal(failed.status, 500);
  assert.equal(await WebhookEvent.countDocuments({ eventId: "evt_retry" }), 0);
  const retried = await refund(p.paymentId, AMOUNT, "refund.processed", { eventId: "evt_retry" });
  assert.equal(retried.status, 200);
  assert.equal((await load(owner)).accountStatus, "pending_payment");
});

// ── Concurrency ──────────────────────────────────────────────────────────

test("many simultaneous events for one payment remove its period once", async () => {
  const owner = await freshOwner();
  const first = await purchase(owner);
  await purchase(owner);
  await purchase(owner);
  providerSays(first.paymentId, { amount_refunded: AMOUNT, status: "refunded" });
  const results = await Promise.all(
    Array.from({ length: 8 }, () => refund(first.paymentId, AMOUNT)),
  );
  assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
  assert.deepEqual(await state(owner), [60, "active"]);
  assert.equal((await load(owner)).withheldPaymentIds.length, 1);
});

test("refunds of different payments handled together are all applied", async () => {
  const owner = await freshOwner();
  const paid = [];
  for (let i = 0; i < 4; i++) paid.push(await purchase(owner));
  const results = await Promise.all(paid.slice(0, 3).map((p) => refund(p.paymentId, AMOUNT)));
  assert.ok(results.every((r) => r.status === 200));
  assert.deepEqual(await state(owner), [30, "active"]);
});

test("a refund and a new purchase at the same time both count", async () => {
  const owner = await freshOwner();
  const old = await purchase(owner);
  await purchase(owner);
  await Promise.all([refund(old.paymentId, AMOUNT), purchase(owner, "quarterly")]);
  assert.deepEqual(await state(owner), [120, "active"]);
});

test("simultaneous dispute opened and won end restored", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await Promise.all([dispute(p.paymentId, "created"), dispute(p.paymentId, "won")]);
  assert.deepEqual(await state(owner), [30, "active"]);
});

// ── Stockist billing ─────────────────────────────────────────────────────

test("a refunded maintenance charge moves the due date back by what it added", async () => {
  const due = new Date("2030-03-31T18:30:00Z"); // 1 April IST
  const granted = due - new Date("2030-02-28T18:30:00Z");
  const s = await h.makeStockist({
    maintenanceRequired: true, maintenanceNextDueDate: due,
    maintenancePaymentIds: ["pay_m1", "pay_old"],
    maintenanceCharges: [{ paymentId: "pay_m1", grantedMs: granted }],
  });
  rz.set("pay_m1", { amount: 10000, amount_refunded: 0 });
  await refund("pay_m1", 10000);
  await refund("pay_m1", 10000);
  let now = await Stockist.findById(s._id).lean();
  assert.equal(now.maintenanceNextDueDate.toISOString(), "2030-02-28T18:30:00.000Z");
  await refund("pay_m1", 0, "refund.failed");
  now = await Stockist.findById(s._id).lean();
  assert.equal(now.maintenanceNextDueDate.toISOString(), due.toISOString());

  // Credited before charges were recorded: one calendar month.
  rz.set("pay_old", { amount: 10000, amount_refunded: 0 });
  await dispute("pay_old", "lost");
  now = await Stockist.findById(s._id).lean();
  assert.equal(now.maintenanceNextDueDate.toISOString(), "2030-02-28T18:30:00.000Z");
});

test("a disputed registration fee suspends the stockist until the dispute is won", async () => {
  const s = await h.makeStockist({
    maintenanceRequired: true, registrationPaymentId: "pay_reg", registrationOrderId: "order_reg",
    registrationOrderIds: ["order_reg"], maintenanceNextDueDate: new Date(Date.now() + 30 * DAY),
  });
  const session = await h.login(s, "stockist");
  rz.set("pay_reg", { order_id: "order_reg", amount: 10000, amount_refunded: 0 });
  await dispute("pay_reg", "created");
  let now = await Stockist.findById(s._id).lean();
  assert.equal(now.registrationFeeStatus, "unpaid");
  assert.equal((await h.call("POST", "/api/auth/refresh", { body: { refreshToken: session.refreshToken } })).status, 401);
  // A redelivered capture of the disputed payment cannot mark it paid again.
  await deliver("payment.captured", {
    payment: { entity: { id: "pay_reg", order_id: "order_reg", amount: 10000, currency: "INR", status: "captured" } },
  });
  assert.equal((await Stockist.findById(s._id).lean()).registrationFeeStatus, "unpaid");
  await dispute("pay_reg", "won");
  assert.equal((await Stockist.findById(s._id).lean()).registrationFeeStatus, "paid");
  assert.ok(issueStockistPaymentToken(now));
});

test("an open registration dispute blocks a new order; a lost one allows paying again", async () => {
  const s = await h.makeStockist({
    registrationPaymentId: "pay_reg2", registrationOrderId: "order_reg2", registrationOrderIds: ["order_reg2"],
  });
  rz.set("pay_reg2", { order_id: "order_reg2", amount: 10000, amount_refunded: 0 });
  rz.orders.order_reg2 = { id: "order_reg2", amount: 10000, currency: "INR", status: "paid" };
  const order = () =>
    h.call("POST", "/api/stockist-payment/registration/order", { token: issueStockistPaymentToken(s) });

  await dispute("pay_reg2", "created");
  assert.equal((await order()).status, 403);

  await dispute("pay_reg2", "lost");
  const again = await order();
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.notEqual(again.body.orderId, "order_reg2");
  assert.equal((await Stockist.findById(s._id).lean()).registrationFeeStatus, "unpaid");
});

test("removing and restoring access is written to the event log", async () => {
  const owner = await freshOwner();
  const p = await purchase(owner);
  await dispute(p.paymentId, "created");
  await dispute(p.paymentId, "won");
  await new Promise((r) => setTimeout(r, 200)); // the log write is not awaited
  const types = (await EventLog.find({ userId: owner._id }).lean()).map((e) => e.eventType);
  assert.ok(types.includes("payment_access_withheld"), String(types));
  assert.ok(types.includes("payment_access_restored"), String(types));
});
