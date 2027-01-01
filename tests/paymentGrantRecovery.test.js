// A process can die between claiming a payment and granting the access, or
// between the grant and its bookkeeping. The customer must end up with exactly
// one period either way. Real throwaway MongoDB, fake Razorpay.
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const h = require("./helpers/mongoHarness");
const { captureLogs } = require("./helpers/captureLogs");
const fakes = require("./helpers/paymentFakes");
require.cache[require.resolve("razorpay")] = { id: "razorpay", filename: "razorpay", loaded: true, exports: fakes.FakeRazorpay };
const { rz } = fakes;

const User = require("../models/User");
const Payment = require("../models/Payment");
const WebhookEvent = require("../models/WebhookEvent");
const ctl = require("../controllers/paymentController");

const DAY = 86400000;
const LONG_AGO = new Date(Date.now() - 10 * 60 * 1000);

test.before(async () => {
  await h.start([]);
  await Promise.all([Payment.init(), WebhookEvent.init()]);
});
test.after(h.stop);

let n = 0;
async function claimedPayment(ownerExtra = {}, paymentExtra = {}) {
  n += 1;
  const orderId = `order_rec_${n}`;
  const paymentId = `pay_rec_${n}`;
  const owner = await h.makeOwner({ accountStatus: "pending_payment", subscriptionEndDate: null, ...ownerExtra });
  await Payment.create({
    userId: owner._id, userModel: "User", planKey: "monthly", paymentType: "subscription", amount: 30000,
    razorpayOrderId: orderId, razorpayPaymentId: paymentId, status: "captured", activated: true,
    verifiedAt: LONG_AGO, grantState: "granting", grantClaimedAt: LONG_AGO, ...paymentExtra,
  });
  rz.set(paymentId, { order_id: orderId, amount: 30000 });
  return { owner, orderId, paymentId };
}
async function webhook({ orderId, paymentId }, eventId = `evt_rec_${++n}`) {
  const rawBody = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: paymentId, order_id: orderId } } } });
  const out = { status: 200 };
  await ctl.webhook({
    rawBody,
    headers: {
      "x-razorpay-event-id": eventId,
      "x-razorpay-signature": crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest("hex"),
    },
  }, { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } });
  return { ...out, eventId };
}
const account = (owner) => User.findById(owner._id).lean();
const record = (p) => Payment.findOne({ razorpayOrderId: p.orderId }).lean();
const daysLeft = (doc) => Math.round((doc.subscriptionEndDate - Date.now()) / DAY);

test("crash before the grant: the next webhook gives the access, once", async () => {
  const p = await claimedPayment();
  assert.equal((await webhook(p)).status, 200);
  const after = await account(p.owner);
  assert.equal(after.accountStatus, "active");
  assert.equal(daysLeft(after), 30);
  const rec = await record(p);
  assert.equal(rec.grantState, "done");
  assert.ok(rec.subscriptionEndDate);

  assert.equal((await webhook(p)).status, 200);
  assert.deepEqual((await account(p.owner)).subscriptionEndDate, after.subscriptionEndDate);
});

test("simultaneous recoveries grant one period", async () => {
  const p = await claimedPayment();
  const results = await Promise.all([webhook(p), webhook(p), webhook(p)]);
  assert.ok(results.some((r) => r.status === 200));
  assert.equal(daysLeft(await account(p.owner)), 30);
});

test("crash after the grant: nothing is added, the record is completed", async () => {
  const end = new Date(Date.now() + 30 * DAY);
  const p = await claimedPayment({ accountStatus: "active", subscriptionEndDate: end });
  await User.updateOne({ _id: p.owner._id }, { $set: { razorpayPaymentId: p.paymentId } });
  assert.equal((await webhook(p)).status, 200);
  assert.deepEqual((await account(p.owner)).subscriptionEndDate, end);
  const rec = await record(p);
  assert.equal(rec.grantState, "done");
  assert.deepEqual(rec.subscriptionEndDate, end);
});

test("bookkeeping fails after the grant: the claim is kept and a retry does not extend again", async () => {
  const p = await claimedPayment({}, { activated: false, grantState: undefined, grantClaimedAt: undefined, razorpayPaymentId: undefined });
  const original = Payment.updateOne;
  Payment.updateOne = () => { throw new Error("connection lost"); };
  try {
    assert.equal((await webhook(p)).status, 500);
  } finally {
    Payment.updateOne = original;
  }
  assert.equal(daysLeft(await account(p.owner)), 30);
  assert.equal((await record(p)).activated, true);
  await Payment.updateOne({ razorpayOrderId: p.orderId }, { $set: { grantClaimedAt: LONG_AGO } });
  assert.equal((await webhook(p)).status, 200);
  assert.equal(daysLeft(await account(p.owner)), 30);
  assert.equal((await record(p)).grantState, "done");
});

test("a grant still running elsewhere is not reported as done; Razorpay is asked to retry", async () => {
  const p = await claimedPayment({}, { grantClaimedAt: new Date() });
  const res = await webhook(p);
  assert.equal(res.status, 500);
  assert.equal(await WebhookEvent.exists({ eventId: res.eventId }), null, "the event must not be remembered");
  assert.equal((await account(p.owner)).accountStatus, "pending_payment");
});

test("when it cannot be told whether the payment was applied, a person decides", async () => {
  const end = new Date(Date.now() + 30 * DAY);
  const p = await claimedPayment({ accountStatus: "active", subscriptionEndDate: end, razorpayPaymentId: "pay_later" });
  await Payment.create({
    userId: p.owner._id, userModel: "User", planKey: "monthly", paymentType: "subscription", amount: 30000,
    razorpayOrderId: `order_later_${n}`, razorpayPaymentId: `pay_later_${n}`, activated: true, grantState: "done", verifiedAt: new Date(),
  });
  const logs = await captureLogs(() => webhook(p));
  assert.equal(logs.result.status, 200, "retrying cannot help");
  assert.equal(logs.named("payment.grant_needs_review")[0].alert, true);
  assert.deepEqual((await account(p.owner)).subscriptionEndDate, end);
  assert.equal((await record(p)).grantState, "review");
});

test("records activated before this field existed are never granted again", async () => {
  const end = new Date(Date.now() + 5 * DAY);
  const p = await claimedPayment({ accountStatus: "active", subscriptionEndDate: end }, { grantState: undefined, grantClaimedAt: undefined });
  const before = await record(p);
  assert.equal((await webhook(p)).status, 200);
  assert.deepEqual((await account(p.owner)).subscriptionEndDate, end);
  assert.deepEqual(await record(p), before);
});

test("a forged webhook is refused and logged without its content", async () => {
  const logs = await captureLogs(async () => {
    const out = {};
    await ctl.webhook(
      { rawBody: '{"event":"payment.captured","x":"body-marker"}', ip: "203.0.113.9", headers: { "x-razorpay-signature": "ab".repeat(32) } },
      { status(c) { out.status = c; return this; }, json() { return this; } },
    );
    return out;
  });
  assert.equal(logs.result.status, 400);
  assert.equal(logs.named("security.webhook_signature_invalid").length, 1);
  assert.doesNotMatch(logs.text, /body-marker|abababab/);
});
