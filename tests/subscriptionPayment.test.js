// Subscription payments for medical owners / purchasers (create-order, verify,
// webhook) against in-memory fakes: no MongoDB, no network.
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");

const DAY = 86400000;
const db = { User: [], Purchaser: [] };
const makeModel = (name) => ({
  async findById(id) { return db[name].find((d) => d._id === id) || null; },
  async findOne(q) { return db[name].find((d) => d.razorpayOrderId === q.razorpayOrderId) || null; },
});
const stub = (rel, exports) => {
  const p = require.resolve(path.join("..", rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
stub("models/User.js", makeModel("User"));
stub("models/Purchaser.js", makeModel("Purchaser"));
const fakes = require("./helpers/paymentFakes");
const PaymentModel = fakes.makePaymentModel();
stub("models/Payment.js", PaymentModel);
// Refund and dispute handling is covered against a real database.
stub("services/paymentAdjustmentService.js", {
  isAdjustmentEvent: () => false,
  async syncAccess() {},
});
stub("utils/eventLog.js", { logEvent() {} });
stub("controllers/stockistPaymentController.js", { handleWebhookEvent: async () => ({ handled: false }) });
require.cache[require.resolve("razorpay")] = {
  id: "razorpay", filename: "razorpay", loaded: true, exports: fakes.FakeRazorpay,
};
const { rz } = fakes;
const ctl = require("../controllers/paymentController");

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
const account = (model, over = {}) => {
  const d = {
    _id: `${model}-${db[model].length + 1}`, accountStatus: "pending_payment", paymentStatus: "unpaid",
    subscriptionEndDate: null, saved: 0, async save() { this.saved++; }, ...over,
  };
  db[model].push(d);
  return d;
};
const sign = (orderId, payId) =>
  crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${payId}`).digest("hex");
const order = async (doc, role, planKey) => {
  const r = res();
  await ctl.createOrder({ body: { planKey }, user: { _id: doc._id, role } }, r);
  return r;
};
const verify = async (doc, role, body) => {
  const r = res();
  {
    const rec = PaymentModel.rows.find((x) => x.razorpayOrderId === body.razorpay_order_id);
    if (rec) rz.set(body.razorpay_payment_id, { order_id: rec.razorpayOrderId, amount: rec.amount });
  }
  await ctl.verify({ body, user: { _id: doc._id, role } }, r);
  return r;
};

test("plan prices are 300 / 600 / 900 rupees", async () => {
  const { SUBSCRIPTION_PLANS } = require("../config/subscriptionPlans");
  assert.deepEqual(
    Object.entries(SUBSCRIPTION_PLANS).map(([k, p]) => [k, p.amount, p.durationInDays]),
    [["monthly", 30000, 30], ["quarterly", 60000, 90], ["half_yearly", 90000, 180]],
  );
});

for (const [role, model] of [["medical_owner", "User"], ["purchaser", "Purchaser"]]) {
  test(`${role}: unknown plan rejected, no order created`, async () => {
    const d = account(model);
    for (const bad of ["yearly", "free", undefined]) assert.equal((await order(d, role, bad)).code, 400);
    assert.equal(d.razorpayOrderId, undefined);
  });

  test(`${role}: pay half_yearly -> active, 180 days, amount 90000`, async () => {
    const d = account(model);
    const o = await order(d, role, "half_yearly");
    assert.equal(o.body.amount, 90000);
    assert.equal(o.body.keyId, "rzp_test_dummy");
    assert.equal(o.body.secret, undefined);
    const v = await verify(d, role, {
      razorpay_order_id: o.body.orderId, razorpay_payment_id: "pay_1",
      razorpay_signature: sign(o.body.orderId, "pay_1"),
    });
    assert.equal(v.code, 200, JSON.stringify(v.body));
    assert.equal(d.accountStatus, "active");
    assert.equal(d.paymentStatus, "paid");
    assert.equal(d.paymentRequired, false);
    const days = Math.round((d.subscriptionEndDate - Date.now()) / DAY);
    assert.equal(days, 180);
  });

  test(`${role}: bad signature / foreign order do not activate`, async () => {
    const d = account(model);
    const o = await order(d, role, "monthly");
    const bad = await verify(d, role, {
      razorpay_order_id: o.body.orderId, razorpay_payment_id: "pay_2", razorpay_signature: "00".repeat(32),
    });
    assert.equal(bad.code, 400);
    const other = await verify(d, role, {
      razorpay_order_id: "order_other", razorpay_payment_id: "pay_2", razorpay_signature: sign("order_other", "pay_2"),
    });
    assert.equal(other.code, 400);
    assert.equal(d.accountStatus, "pending_payment");
  });

  test(`${role}: replaying the same payment does not extend twice; a new payment renews`, async () => {
    const d = account(model);
    const o1 = await order(d, role, "monthly");
    const body1 = { razorpay_order_id: o1.body.orderId, razorpay_payment_id: "pay_3", razorpay_signature: sign(o1.body.orderId, "pay_3") };
    await verify(d, role, body1);
    const end1 = d.subscriptionEndDate.getTime();
    await verify(d, role, body1);
    assert.equal(d.subscriptionEndDate.getTime(), end1);
    // renewal while still active extends from the current end date
    const o2 = await order(d, role, "monthly");
    await verify(d, role, { razorpay_order_id: o2.body.orderId, razorpay_payment_id: "pay_4", razorpay_signature: sign(o2.body.orderId, "pay_4") });
    assert.equal(Math.round((d.subscriptionEndDate.getTime() - end1) / DAY), 30);
  });

  test(`${role}: expired account renews from now`, async () => {
    const d = account(model, { accountStatus: "active", paymentStatus: "paid", subscriptionEndDate: new Date(Date.now() - 10 * DAY) });
    const o = await order(d, role, "quarterly");
    await verify(d, role, { razorpay_order_id: o.body.orderId, razorpay_payment_id: "pay_5", razorpay_signature: sign(o.body.orderId, "pay_5") });
    assert.equal(Math.round((d.subscriptionEndDate - Date.now()) / DAY), 90);
  });
}

test("webhook activates once and ignores a repeat delivery", async () => {
  const d = account("User");
  const o = await order(d, "medical_owner", "monthly");
  rz.set("pay_w", { order_id: o.body.orderId, amount: 30000 });
  const raw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_w", order_id: o.body.orderId } } } });
  const hook = async () => {
    const r = res();
    await ctl.webhook({
      rawBody: raw,
      headers: { "x-razorpay-signature": crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest("hex") },
    }, r);
    return r;
  };
  assert.equal((await hook()).code, 200);
  const end = d.subscriptionEndDate.getTime();
  assert.equal(d.accountStatus, "active");
  await hook();
  assert.equal(d.subscriptionEndDate.getTime(), end);
  const forged = res();
  await ctl.webhook({ rawBody: raw, headers: { "x-razorpay-signature": "00".repeat(32) } }, forged);
  assert.equal(forged.code, 400);
});
