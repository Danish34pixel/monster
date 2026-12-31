// Phase 3: payment state transitions. Real throwaway MongoDB, fake Razorpay.
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_STOCKIST_PLAN_ID = "plan_dummy";
process.env.STOCKIST_PAYMENTS_ENABLED = "true";

const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/mongoHarness");
const fakes = require("./helpers/paymentFakes");

require.cache[require.resolve("razorpay")] = {
  id: "razorpay", filename: "razorpay", loaded: true, exports: fakes.FakeRazorpay,
};
const { rz } = fakes;

const User = require("../models/User");
const Payment = require("../models/Payment");
const ctl = require("../controllers/paymentController");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");

const DAY = 86400000;

test.before(async () => {
  await h.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/stockist-payment", require("../routes/stockistPayment")],
  ]);
  await Payment.init();
});
test.after(h.stop);

let n = 0;
async function paidOrder(account, planKey = "monthly") {
  n += 1;
  const orderId = `order_p3_${n}`;
  const paymentId = `pay_p3_${n}`;
  await Payment.create({
    userId: account._id, userModel: "User", planKey, paymentType: "subscription",
    amount: 30000, currency: "INR", razorpayOrderId: orderId,
  });
  rz.set(paymentId, { order_id: orderId, amount: 30000 });
  return { orderId, paymentId };
}
const settle = async (account, order) =>
  ctl.__test.settlePayment({
    ...order,
    account: { doc: await User.findById(account._id), model: "User" },
    via: "verify",
  });
const daysLeft = (doc) => Math.round((doc.subscriptionEndDate - Date.now()) / DAY);

test("a late payment does not reactivate a rejected account", async () => {
  const owner = await h.makeOwner({ accountStatus: "rejected", declined: true, subscriptionEndDate: null });
  const result = await settle(owner, await paidOrder(owner));
  assert.equal(result.ok, true);
  const after = await User.findById(owner._id).lean();
  assert.equal(after.accountStatus, "rejected");
  assert.equal(after.declined, true);
  assert.equal(after.paymentStatus, "paid", "the money received is still recorded");
});

test("a rejection made while a payment is settling is not overwritten", async () => {
  const owner = await h.makeOwner({ accountStatus: "pending_payment", subscriptionEndDate: null });
  const order = await paidOrder(owner);
  const stale = await User.findById(owner._id);
  await User.updateOne({ _id: owner._id }, { accountStatus: "rejected", declined: true });
  await ctl.__test.settlePayment({ ...order, account: { doc: stale, model: "User" }, via: "verify" });
  assert.equal((await User.findById(owner._id).lean()).accountStatus, "rejected");
});

test("two paid orders settling together extend the subscription twice", async () => {
  const owner = await h.makeOwner({ accountStatus: "pending_payment", subscriptionEndDate: null });
  const [a, b] = [await paidOrder(owner), await paidOrder(owner)];
  // Both settlements start from the same copy of the account.
  const [first, second] = [await User.findById(owner._id), await User.findById(owner._id)];
  const results = await Promise.all(
    [[a, first], [b, second]].map(([order, doc]) =>
      ctl.__test.settlePayment({ ...order, account: { doc, model: "User" }, via: "verify" })),
  );
  assert.deepEqual(results.map((r) => r.ok), [true, true]);
  const after = await User.findById(owner._id).lean();
  assert.equal(daysLeft(after), 60);
  assert.equal(after.accountStatus, "active");
});

test("an ordinary renewal still extends from the current end date", async () => {
  const owner = await h.makeOwner({ subscriptionEndDate: new Date(Date.now() + 10 * DAY) });
  const result = await settle(owner, await paidOrder(owner));
  assert.equal(result.ok, true);
  assert.equal(daysLeft(await User.findById(owner._id).lean()), 40);
});

// ── Declined stockists ───────────────────────────────────────────────────

const declined = { status: "declined", declined: true, approved: false };
const unpaid = { registrationFeeStatus: "unpaid", maintenanceRequired: true };

test("a declined stockist is not offered a checkout at login", async () => {
  const s = await h.makeStockist({ ...declined, ...unpaid });
  const res = await h.call("POST", "/api/auth/login", {
    body: { email: s.email, password: h.PASSWORD, role: "stockist" },
  });
  assert.equal(res.status, 403);
  assert.equal(res.body.paymentToken, undefined);
  assert.match(res.body.message, /declined/i);
});

test("a declined stockist cannot start a new charge with an older payment token", async () => {
  const s = await h.makeStockist({ ...declined, ...unpaid, maintenanceRequired: true });
  const token = issueStockistPaymentToken(s);
  for (const path of ["/registration/order", "/autopay/subscription"]) {
    const res = await h.call("POST", `/api/stockist-payment${path}`, { token });
    assert.equal(res.status, 403, path);
  }
  const status = await h.call("GET", "/api/stockist-payment/status", { token });
  assert.equal(status.status, 200);
});

test("a new stockist awaiting approval can still pay the registration fee", async () => {
  const s = await h.makeStockist({ status: "pending", approved: false, ...unpaid });
  const res = await h.call("POST", "/api/stockist-payment/registration/order", {
    token: issueStockistPaymentToken(s),
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.orderId);
});

test("a rejected account that pays is not told it is active", async () => {
  const owner = await h.makeOwner({ accountStatus: "rejected", declined: true, subscriptionEndDate: null });
  const { orderId, paymentId } = await paidOrder(owner);
  const signature = require("node:crypto")
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest("hex");
  const out = {};
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await ctl.verify({
    body: { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature },
    user: { _id: owner._id, role: "medical_owner" },
  }, res);
  assert.equal(out.body.accountStatus, "rejected");
  assert.doesNotMatch(out.body.message, /is active/);
});
