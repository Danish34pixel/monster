// Retailer / purchaser Razorpay payments: order validation, server-side payment
// confirmation, ownership, amount/currency, duplicates, webhooks. In-memory
// fakes only: no MongoDB, no network.
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);
process.env.PAYMENT_RATE_LIMIT_MAX = "1000000";
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");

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
const fakes = require("./helpers/paymentFakes");
const { rz } = fakes;
const PaymentModel = fakes.makePaymentModel({ uniquePaymentId: true });
stub("models/User.js", makeModel("User"));
stub("models/Purchaser.js", makeModel("Purchaser"));
stub("models/Payment.js", PaymentModel);
// Refund and dispute handling is covered against a real database.
stub("services/paymentAdjustmentService.js", {
  isAdjustmentEvent: () => false,
  async syncAccess() {},
});
stub("utils/eventLog.js", { logEvent() {} });
stub("controllers/stockistPaymentController.js", { handleWebhookEvent: async () => ({ handled: false }) });
require.cache[require.resolve("razorpay")] = { id: "razorpay", filename: "razorpay", loaded: true, exports: fakes.FakeRazorpay };
const ctl = require("../controllers/paymentController");

const res = () => {
  const r = { code: 200, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
};
let n = 0;
const account = (model, over = {}) => {
  const d = {
    _id: `${model}-${++n}`, accountStatus: "pending_payment", paymentStatus: "unpaid",
    subscriptionEndDate: null, saves: 0, async save() { this.saves++; }, ...over,
  };
  db[model].push(d);
  return d;
};
const sign = (o, p) => crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${o}|${p}`).digest("hex");
const roleOf = (m) => (m === "Purchaser" ? "purchaser" : "medical_owner");
const order = async (doc, model, body) => {
  const r = res();
  await ctl.createOrder({ body, user: { _id: doc._id, role: roleOf(model) } }, r);
  return r;
};
const verify = async (doc, model, body) => {
  const r = res();
  await ctl.verify({ body, user: { _id: doc._id, role: roleOf(model) } }, r);
  return r;
};
const hook = async (event, { sig } = {}) => {
  const raw = JSON.stringify(event);
  const r = res();
  await ctl.webhook({
    rawBody: raw,
    headers: { "x-razorpay-signature": sig || crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest("hex") },
  }, r);
  return r;
};
const rec = (orderId) => PaymentModel.rows.find((x) => x.razorpayOrderId === orderId);
// Creates an order and tells the fake Razorpay what happened to its payment.
let pid = 0;
async function paid(model, planKey = "monthly", over = {}) {
  const d = account(model);
  const o = await order(d, model, { planKey });
  const payId = `pay_sec_${++pid}`;
  const row = rec(o.body.orderId);
  rz.set(payId, { order_id: o.body.orderId, amount: row.amount, ...over });
  return { d, o, payId, body: { razorpay_order_id: o.body.orderId, razorpay_payment_id: payId, razorpay_signature: sign(o.body.orderId, payId) } };
}

for (const model of ["User", "Purchaser"]) {
  test(`${model}: order creation stores a pending record and returns only public data`, async () => {
    const d = account(model);
    const o = await order(d, model, { planKey: "quarterly" });
    assert.equal(o.code, 200);
    assert.deepEqual(Object.keys(o.body).sort(), ["amount", "currency", "keyId", "orderId", "plan", "success"]);
    assert.equal(o.body.keyId, "rzp_test_dummy");
    assert.ok(!JSON.stringify(o.body).includes(process.env.RAZORPAY_KEY_SECRET));
    const r = rec(o.body.orderId);
    assert.equal(r.status, "pending");
    assert.equal(r.amount, 60000);
    assert.equal(r.currency, "INR");
    assert.equal(r.paymentType, "onboarding");
    assert.equal(r.activated, false);
    assert.equal(d.accountStatus, "pending_payment");
  });

  test(`${model}: invalid plan and tampered amount are rejected, no record created`, async () => {
    const before = PaymentModel.rows.length;
    const d = account(model);
    assert.equal((await order(d, model, { planKey: "lifetime" })).code, 400);
    assert.equal((await order(d, model, { planKey: "monthly", amount: 100 })).code, 400);
    assert.equal((await order(d, model, { planKey: "monthly", amount: "1" })).code, 400);
    assert.equal(PaymentModel.rows.length, before);
    assert.equal((await order(d, model, { planKey: "monthly", amount: 30000 })).code, 200);
  });

  test(`${model}: captured payment with valid signature activates and records server facts`, async () => {
    const { d, body } = await paid(model, "monthly");
    const v = await verify(d, model, body);
    assert.equal(v.code, 200);
    assert.equal(d.accountStatus, "active");
    const r = rec(body.razorpay_order_id);
    assert.equal(r.status, "captured");
    assert.equal(r.activated, true);
    assert.equal(r.razorpayPaymentId, body.razorpay_payment_id);
    assert.equal(r.method, "upi");
    assert.equal(r.verifiedVia, "verify");
    assert.ok(r.paidAt instanceof Date && r.verifiedAt instanceof Date);
    assert.equal(r.subscriptionEndDate.getTime(), d.subscriptionEndDate.getTime());
  });

  test(`${model}: invalid signature is rejected and nothing changes`, async () => {
    const { d, body } = await paid(model);
    const v = await verify(d, model, { ...body, razorpay_signature: "ab".repeat(32) });
    assert.equal(v.code, 400);
    const v2 = await verify(d, model, { ...body, razorpay_signature: "zz" });
    assert.equal(v2.code, 400);
    assert.equal(d.accountStatus, "pending_payment");
    assert.equal(rec(body.razorpay_order_id).activated, false);
  });

  test(`${model}: a valid signature alone is not enough: Razorpay must report it captured`, async () => {
    for (const status of ["created", "authorized", "failed"]) {
      const { d, body } = await paid(model, "monthly", { status, error_description: "bank declined" });
      const v = await verify(d, model, body);
      assert.notEqual(v.code, 200, status);
      assert.equal(d.accountStatus, "pending_payment", status);
      assert.equal(d.subscriptionEndDate, null);
      const r = rec(body.razorpay_order_id);
      assert.equal(r.activated, false);
      assert.equal(r.status, status === "failed" ? "failed" : status === "authorized" ? "authorized" : "pending");
      if (status === "failed") assert.equal(r.failureReason, "bank declined");
      if (status !== "failed") assert.equal(v.body.retryable, true);
    }
  });

  test(`${model}: payment that does not belong to the order is rejected`, async () => {
    const { d, body } = await paid(model, "monthly", { order_id: "order_someone_else" });
    assert.equal((await verify(d, model, body)).code, 400);
    assert.equal(d.accountStatus, "pending_payment");
  });

  test(`${model}: unknown order id is rejected`, async () => {
    const d = account(model);
    rz.set("pay_x1", { order_id: "order_nope", amount: 30000 });
    const v = await verify(d, model, { razorpay_order_id: "order_nope", razorpay_payment_id: "pay_x1", razorpay_signature: sign("order_nope", "pay_x1") });
    assert.equal(v.code, 400);
    assert.equal(d.accountStatus, "pending_payment");
  });

  test(`${model}: another user's order cannot be claimed`, async () => {
    const { body } = await paid(model);
    const thief = account(model);
    const v = await verify(thief, model, body);
    assert.equal(v.code, 400);
    assert.equal(thief.accountStatus, "pending_payment");
    assert.equal(rec(body.razorpay_order_id).activated, false);
  });

  test(`${model}: amount and currency must match the order`, async () => {
    const a = await paid(model, "half_yearly", { amount: 100 });
    assert.equal((await verify(a.d, model, a.body)).code, 400);
    assert.equal(a.d.accountStatus, "pending_payment");
    assert.equal(rec(a.body.razorpay_order_id).failureReason, "amount_mismatch");
    const c = await paid(model, "monthly", { currency: "USD" });
    assert.equal((await verify(c.d, model, c.body)).code, 400);
    assert.equal(c.d.accountStatus, "pending_payment");
    assert.equal(rec(c.body.razorpay_order_id).failureReason, "currency_mismatch");
  });

  test(`${model}: duplicate verify does not extend the subscription`, async () => {
    const { d, body } = await paid(model, "monthly");
    await verify(d, model, body);
    const end = d.subscriptionEndDate.getTime();
    const saves = d.saves;
    const again = await verify(d, model, body);
    assert.equal(again.code, 200);
    assert.equal(d.subscriptionEndDate.getTime(), end);
    assert.equal(d.saves, saves);
  });

  test(`${model}: concurrent verify + webhook activates exactly once`, async () => {
    const { d, o, payId, body } = await paid(model, "monthly");
    const event = { event: "payment.captured", payload: { payment: { entity: { id: payId, order_id: o.body.orderId } } } };
    const [v, h1, h2] = await Promise.all([verify(d, model, body), hook(event), hook(event)]);
    assert.equal(v.code, 200);
    assert.equal(h1.code, 200);
    assert.equal(h2.code, 200);
    assert.equal(Math.round((d.subscriptionEndDate - Date.now()) / DAY), 30);
  });

  test(`${model}: failed payment event leaves the active subscription untouched`, async () => {
    const first = await paid(model, "monthly");
    await verify(first.d, model, first.body);
    const end = first.d.subscriptionEndDate.getTime();
    const o2 = await order(first.d, model, { planKey: "monthly" });
    rz.set("pay_f1", { order_id: o2.body.orderId, amount: 30000, status: "failed", method: "card", error_description: "declined" });
    const r = await hook({ event: "payment.failed", payload: { payment: { entity: { id: "pay_f1", order_id: o2.body.orderId, method: "card", error_description: "declined" } } } });
    assert.equal(r.code, 200);
    assert.equal(first.d.subscriptionEndDate.getTime(), end);
    const row = rec(o2.body.orderId);
    assert.equal(row.status, "failed");
    assert.equal(row.failureReason, "declined");
    assert.equal(row.activated, false);
    assert.equal(rec(first.body.razorpay_order_id).status, "captured");
  });

  test(`${model}: a retry on the same order after a failed attempt still activates`, async () => {
    const { d, o, payId, body } = await paid(model, "monthly");
    rz.set("pay_f2", { order_id: o.body.orderId, amount: 30000, status: "failed" });
    await hook({ event: "payment.failed", payload: { payment: { entity: { id: "pay_f2", order_id: o.body.orderId } } } });
    assert.equal(rec(o.body.orderId).status, "failed");
    assert.equal((await verify(d, model, body)).code, 200);
    assert.equal(rec(o.body.orderId).status, "captured");
    assert.equal(d.accountStatus, "active");
    // a late "failed" delivery must not downgrade it
    await hook({ event: "payment.failed", payload: { payment: { entity: { id: "pay_f2", order_id: o.body.orderId } } } });
    assert.equal(rec(o.body.orderId).status, "captured");
    assert.ok(payId);
  });

  test(`${model}: renewal rule unchanged: active extends from expiry, expired starts now`, async () => {
    const d = account(model, { accountStatus: "active", paymentStatus: "paid", paidAt: new Date(), subscriptionEndDate: new Date(Date.now() + 10 * DAY) });
    const o = await order(d, model, { planKey: "monthly" });
    assert.equal(rec(o.body.orderId).paymentType, "subscription");
    const payId = `pay_sec_${++pid}`;
    rz.set(payId, { order_id: o.body.orderId, amount: 30000 });
    await verify(d, model, { razorpay_order_id: o.body.orderId, razorpay_payment_id: payId, razorpay_signature: sign(o.body.orderId, payId) });
    assert.equal(Math.round((d.subscriptionEndDate - Date.now()) / DAY), 40);
  });
}

test("webhook: forged signature and tampered body are rejected", async () => {
  const { d, o, payId } = await paid("User");
  const event = { event: "payment.captured", payload: { payment: { entity: { id: payId, order_id: o.body.orderId } } } };
  assert.equal((await hook(event, { sig: "00".repeat(32) })).code, 400);
  const raw = JSON.stringify(event);
  const goodSig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest("hex");
  const r = res();
  await ctl.webhook({ rawBody: raw.replace(payId, "pay_other"), headers: { "x-razorpay-signature": goodSig } }, r);
  assert.equal(r.code, 400);
  const none = res();
  await ctl.webhook({ rawBody: raw, headers: {} }, none);
  assert.equal(none.code, 400);
  assert.equal(d.accountStatus, "pending_payment");
});

test("webhook: duplicate delivery is idempotent", async () => {
  const { d, o, payId } = await paid("Purchaser", "quarterly");
  const event = { event: "payment.captured", payload: { payment: { entity: { id: payId, order_id: o.body.orderId } } } };
  assert.equal((await hook(event)).code, 200);
  const end = d.subscriptionEndDate.getTime();
  const saves = d.saves;
  for (let i = 0; i < 3; i++) assert.equal((await hook(event)).code, 200);
  assert.equal(d.subscriptionEndDate.getTime(), end);
  assert.equal(d.saves, saves);
  assert.equal(rec(o.body.orderId).verifiedVia, "webhook");
});

test("webhook: order.paid without embedded payment looks the payment up", async () => {
  const { d, o } = await paid("User", "monthly");
  const r = await hook({ event: "order.paid", payload: { order: { entity: { id: o.body.orderId } } } });
  assert.equal(r.code, 200);
  assert.equal(d.accountStatus, "active");
});

test("webhook: amount mismatch is not acknowledged and activates nothing", async () => {
  const { d, o, payId } = await paid("User", "monthly", { amount: 5 });
  const r = await hook({ event: "payment.captured", payload: { payment: { entity: { id: payId, order_id: o.body.orderId } } } });
  assert.equal(r.code, 422);
  assert.equal(d.accountStatus, "pending_payment");
});

test("webhook: Razorpay outage returns 500 so Razorpay retries; unknown orders are acknowledged", async () => {
  const { d, o, payId } = await paid("User", "monthly");
  rz.unavailable = true;
  const ev = { event: "payment.captured", payload: { payment: { entity: { id: payId, order_id: o.body.orderId } } } };
  assert.equal((await hook(ev)).code, 500);
  assert.equal(d.accountStatus, "pending_payment");
  rz.unavailable = false;
  assert.equal((await hook(ev)).code, 200);
  assert.equal(d.accountStatus, "active");
  assert.equal((await hook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_z", order_id: "order_unknown" } } } })).code, 200);
});

test("legacy order (no Payment record yet) still settles", async () => {
  const d = account("User", { razorpayOrderId: "order_legacy", pendingPlanKey: "monthly" });
  rz.set("pay_legacy", { order_id: "order_legacy", amount: 30000 });
  const v = await verify(d, "User", { razorpay_order_id: "order_legacy", razorpay_payment_id: "pay_legacy", razorpay_signature: sign("order_legacy", "pay_legacy") });
  assert.equal(v.code, 200);
  assert.equal(d.accountStatus, "active");
});

test("routes: unauthenticated create-order / verify are rejected", async () => {
  const router = require("../routes/payment");
  const app = express();
  app.use(express.json());
  app.use("/api/payment", router);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/payment`;
    for (const p of ["/create-order", "/verify"]) {
      const r = await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planKey: "monthly" }) });
      assert.equal(r.status, 401, p);
    }
    const plans = await (await fetch(base + "/plans")).json();
    assert.equal(plans.plans.length, 3);
  } finally {
    server.close();
  }
});
