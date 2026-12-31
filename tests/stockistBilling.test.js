// Run: npm test
// Stockist billing: registration payment verification, registration webhook,
// auto-pay verification, duplicate-subscription prevention, maintenance
// webhook retries, and billing-state safety. Razorpay and the database are
// mocked (tests/helpers/billingHarness.js); no live credentials are used.
const H = require("./helpers/billingHarness");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { rz, seedStockist, getDoc, eventsOf, sign, payToken, capturedPayment, FEE } = H;
let server, call, webhook, admin;

before(async () => {
  H.installFakeDb();
  const l = await H.listen(H.buildApp());
  server = l.server;
  ({ call, webhook, admin } = H.api(l.base));
});
after(() => server && server.close());
beforeEach(() => {
  H.resetDb();
  rz.reset();
});

const DAY = 86400000;
const unixFromNow = (days) => Math.floor((Date.now() + days * DAY) / 1000);

// Creates an unpaid self-registered stockist that already holds an open order.
function unpaidWithOrder(orderId = "order_x1") {
  const s = seedStockist({ registrationOrderId: orderId, registrationOrderIds: [orderId] });
  rz.orders[orderId] = { id: orderId, amount: FEE, currency: "INR", status: "created" };
  return s;
}
const verifyBody = (paymentId, orderId) => ({
  razorpay_payment_id: paymentId,
  razorpay_order_id: orderId,
  razorpay_signature: sign(`${orderId}|${paymentId}`),
});

// =================================================== registration verify
test("registration: captured payment with correct amount/currency/order marks paid", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  const r = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_x1"));
  assert.equal(r.status, 200);
  const d = getDoc(s._id);
  assert.equal(d.registrationFeeStatus, "paid");
  assert.equal(d.registrationPaymentId, "pay_1");
  assert.ok(d.maintenanceNextDueDate > new Date(Date.now() + 27 * DAY), "maintenance starts next month");
  assert.equal(eventsOf("stockist_registration_paid").length, 1);
});

test("registration: repeated verification is idempotent", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  const body = verifyBody("pay_1", "order_x1");
  await call("POST", "/registration/verify", payToken(s._id), body);
  const due = getDoc(s._id).maintenanceNextDueDate;
  const fetchesAfterFirst = rz.counts.paymentsFetch;

  const again = await call("POST", "/registration/verify", payToken(s._id), body);
  assert.equal(again.status, 200);
  assert.equal(again.json.alreadyPaid, true);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), due.getTime(), "due date must not move");
  assert.equal(eventsOf("stockist_registration_paid").length, 1);
  assert.equal(rz.counts.paymentsFetch, fetchesAfterFirst, "no extra provider call once paid");
});

test("registration: concurrent verifications apply exactly once", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  const body = verifyBody("pay_1", "order_x1");
  const rs = await Promise.all([1, 2, 3, 4].map(() => call("POST", "/registration/verify", payToken(s._id), body)));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(eventsOf("stockist_registration_paid").length, 1);
});

test("registration: incorrect amount is rejected", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1", { amount: 100 });
  const r = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_x1"));
  assert.equal(r.status, 400);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("registration: incorrect currency is rejected", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1", { currency: "USD" });
  const r = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_x1"));
  assert.equal(r.status, 400);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("registration: failed payment rejected; authorized-only is retryable, neither marks paid", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_f = capturedPayment("pay_f", "order_x1", { status: "failed" });
  const failed = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_f", "order_x1"));
  assert.equal(failed.status, 400);
  assert.equal(failed.json.retryable, false);

  rz.payments.pay_a = capturedPayment("pay_a", "order_x1", { status: "authorized" });
  const auth = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_a", "order_x1"));
  assert.equal(auth.status, 409);
  assert.equal(auth.json.retryable, true);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("registration: payment for a different order is rejected", async () => {
  const s = unpaidWithOrder("order_x1");
  // Valid HMAC + our order id in the body, but Razorpay says the payment is for another order.
  rz.payments.pay_1 = capturedPayment("pay_1", "order_OTHER");
  const r = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_x1"));
  assert.equal(r.status, 400);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("registration: an order id this stockist never created is rejected before any provider call", async () => {
  const s = unpaidWithOrder("order_x1");
  rz.payments.pay_1 = capturedPayment("pay_1", "order_foreign");
  const r = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_foreign"));
  assert.equal(r.status, 400);
  assert.equal(rz.counts.paymentsFetch, 0);
});

test("registration: valid HMAC alone is not enough (payment unknown to Razorpay)", async () => {
  const s = unpaidWithOrder();
  const r = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_ghost", "order_x1"));
  assert.equal(r.status, 400);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("registration: bad signature and provider outage never mark paid", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  const badSig = await call("POST", "/registration/verify", payToken(s._id), { ...verifyBody("pay_1", "order_x1"), razorpay_signature: "0".repeat(64) });
  assert.equal(badSig.status, 400);
  rz.unavailable = true;
  const outage = await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_x1"));
  assert.equal(outage.status, 502);
  assert.equal(outage.json.retryable, true);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("registration order: retries reuse the open order; every order id stays valid", async () => {
  const s = seedStockist();
  const t = payToken(s._id);
  const a = await call("POST", "/registration/order", t);
  const b = await call("POST", "/registration/order", t);
  assert.equal(a.json.orderId, b.json.orderId);
  assert.equal(rz.counts.ordersCreate, 1);
  assert.equal(a.json.amount, FEE);

  // If the previous order was closed, a new one is created and BOTH stay payable.
  rz.orders[a.json.orderId].status = "attempted";
  rz.orders[a.json.orderId].status = "expired";
  const c = await call("POST", "/registration/order", t);
  assert.notEqual(c.json.orderId, a.json.orderId);
  const d = getDoc(s._id);
  assert.ok(d.registrationOrderIds.includes(a.json.orderId) && d.registrationOrderIds.includes(c.json.orderId));
});

test("registration order: an already-paid previous order is settled instead of charged again", async () => {
  const s = unpaidWithOrder("order_x1");
  rz.orders.order_x1.status = "paid";
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  const r = await call("POST", "/registration/order", payToken(s._id));
  assert.equal(r.json.alreadyPaid, true);
  assert.equal(getDoc(s._id).registrationFeeStatus, "paid");
  assert.equal(rz.counts.ordersCreate, 0);
});

// ==================================================== registration webhook
// Razorpay holds the same payment the event describes; the server reads it there.
const atRazorpay = (payment) => (rz.payments[payment.id] = { ...payment });
const paymentCaptured = (payment) => ({ event: "payment.captured", payload: { payment: { entity: atRazorpay(payment) } } });
const orderPaid = (order, payment) => ({
  event: "order.paid",
  payload: { order: { entity: order }, ...(payment ? { payment: { entity: atRazorpay(payment) } } : {}) },
});

test("webhook payment.captured: valid payment marks registration paid; redelivery is a no-op", async () => {
  const s = unpaidWithOrder();
  const ev = paymentCaptured(capturedPayment("pay_1", "order_x1", { notes: {} })); // notes absent: matched by order id
  const r1 = await webhook(ev);
  assert.equal(r1.status, 200);
  const due = getDoc(s._id).maintenanceNextDueDate;
  assert.equal(getDoc(s._id).registrationFeeStatus, "paid");

  const r2 = await webhook(ev); // Razorpay retry
  assert.equal(r2.status, 200);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), due.getTime());
  assert.equal(eventsOf("stockist_registration_paid").length, 1);
});

test("webhook order.paid: real payload shape (order + embedded payment) marks paid", async () => {
  const s = unpaidWithOrder();
  const r = await webhook(orderPaid({ id: "order_x1", amount: FEE, amount_paid: FEE, currency: "INR", status: "paid" }, capturedPayment("pay_1", "order_x1")));
  assert.equal(r.status, 200);
  assert.equal(getDoc(s._id).registrationFeeStatus, "paid");
});

test("webhook order.paid without embedded payment: payment is looked up from Razorpay", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  const r = await webhook(orderPaid({ id: "order_x1", amount: FEE, amount_paid: FEE, currency: "INR", status: "paid" }));
  assert.equal(r.status, 200);
  assert.equal(getDoc(s._id).registrationFeeStatus, "paid");
});

test("webhook: wrong amount / currency / status is NOT acknowledged and does not mark paid; a later valid retry succeeds", async () => {
  const s = unpaidWithOrder();
  for (const bad of [
    capturedPayment("pay_b1", "order_x1", { amount: 5000 }),
    capturedPayment("pay_b2", "order_x1", { currency: "USD" }),
    capturedPayment("pay_b3", "order_x1", { status: "authorized" }),
    capturedPayment("pay_b4", "order_x1", { status: "failed" }),
  ]) {
    const r = await webhook(paymentCaptured(bad));
    assert.equal(r.status, 422, `expected rejection for ${bad.id}`);
    assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
  }
  const ok = await webhook(paymentCaptured(capturedPayment("pay_ok", "order_x1")));
  assert.equal(ok.status, 200);
  assert.equal(getDoc(s._id).registrationFeeStatus, "paid");
});

test("webhook order.paid with a mismatched order amount is rejected", async () => {
  const s = unpaidWithOrder();
  const r = await webhook(orderPaid({ id: "order_x1", amount: 999, amount_paid: 999, currency: "INR", status: "paid" }, capturedPayment("pay_1", "order_x1")));
  assert.equal(r.status, 422);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("webhook: Razorpay lookup failure answers 5xx so the event is retried", async () => {
  const s = unpaidWithOrder();
  rz.unavailable = true;
  const r = await webhook(orderPaid({ id: "order_x1", amount: FEE, currency: "INR", status: "paid" }));
  assert.equal(r.status, 500);
  assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
});

test("webhook: payments for unrelated orders still reach the existing user/purchaser flow", async () => {
  const r = await webhook(paymentCaptured(capturedPayment("pay_u", "order_user_flow")));
  assert.equal(r.status, 200); // existing handler logs "order not found" and acknowledges
});

test("webhook after verify (race): acknowledged without a second payment event", async () => {
  const s = unpaidWithOrder();
  rz.payments.pay_1 = capturedPayment("pay_1", "order_x1");
  await call("POST", "/registration/verify", payToken(s._id), verifyBody("pay_1", "order_x1"));
  const r = await webhook(paymentCaptured(capturedPayment("pay_1", "order_x1")));
  assert.equal(r.status, 200);
  assert.equal(eventsOf("stockist_registration_paid").length, 1);
});

// ========================================================== auto-pay verify
function withSubscription(overrides = {}, subOverrides = {}) {
  const s = seedStockist({ registrationFeeStatus: "paid", registrationPaidAt: new Date(), maintenanceNextDueDate: new Date(Date.now() + 30 * DAY), maintenanceSubscriptionId: "sub_1", ...overrides });
  rz.subs.sub_1 = { id: "sub_1", plan_id: "plan_test", status: "authenticated", notes: { kind: "stockist_maintenance", stockistId: s._id }, ...subOverrides };
  rz.payments.pay_a = { id: "pay_a", status: "captured" };
  return s;
}
const subVerifyBody = (paymentId = "pay_a", subId = "sub_1") => ({
  razorpay_payment_id: paymentId,
  razorpay_subscription_id: subId,
  razorpay_signature: sign(`${paymentId}|${subId}`),
});

test("autopay verify: authenticated subscription (start in future) is authorized", async () => {
  const s = withSubscription();
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 200);
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
});

test("autopay verify: active subscription whose first charge maps to its invoice is authorized", async () => {
  const s = withSubscription({}, { status: "active" });
  H.seedCharge("sub_1", "pay_a"); // payment -> invoice -> sub_1
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 200);
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
  // Verify only records authorization; it never extends the paid period.
  assert.equal(getDoc(s._id).maintenancePaymentIds.length, 0);
});

test("authorization is not payment: an ACTIVE subscription alone records authorization but NO maintenance payment", async () => {
  const dueSoon = new Date(Date.now() - 1 * DAY); // overdue
  const s = withSubscription({ maintenanceNextDueDate: dueSoon }, { status: "active" }); // pay_a has no invoice
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 200);
  const d = getDoc(s._id);
  assert.equal(d.maintenanceAutopay, "authorized");
  assert.equal(d.maintenanceNextDueDate.getTime(), dueSoon.getTime(), "due date not extended");
  assert.deepEqual(d.maintenancePaymentIds, [], "no maintenance payment recorded");
  assert.equal(d.lastMaintenancePaidAt, undefined);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 0);
  assert.equal(r.json.data.lastMaintenancePaidAt, null, "status keeps authorization and payment separate");
  assert.equal(r.json.data.maintenanceAutopay, "authorized");
});

test("authorization is not payment: authenticated/activated webhooks authorize but never extend maintenance", async () => {
  const dueSoon = new Date(Date.now() - 1 * DAY);
  const s = withSubscription({ maintenanceNextDueDate: dueSoon });
  for (const ev of ["subscription.authenticated", "subscription.activated"]) {
    const r = await webhook({ event: ev, payload: { subscription: { entity: { id: "sub_1", status: ev.endsWith("activated") ? "active" : "authenticated", current_end: unixFromNow(30) } } } });
    assert.equal(r.status, 200);
  }
  const d = getDoc(s._id);
  assert.equal(d.maintenanceAutopay, "authorized");
  assert.equal(d.maintenanceNextDueDate.getTime(), dueSoon.getTime());
  assert.deepEqual(d.maintenancePaymentIds, []);
});

test("autopay verify: payment whose invoice belongs to ANOTHER subscription is rejected", async () => {
  const s = withSubscription({}, { status: "active" });
  H.seedCharge("sub_1", "pay_a", { belongsTo: "sub_somebody_else" });
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 400);
  assert.equal(getDoc(s._id).maintenanceAutopay, "none");
});

test("autopay verify: authentication-only payment (authenticated, no invoice) is accepted but extends nothing", async () => {
  const s = withSubscription();
  const before = getDoc(s._id).maintenanceNextDueDate.getTime();
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 200);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before);
});

test("autopay verify: an authorization payment that is not 'captured' (e.g. refunded auth charge) is accepted", async () => {
  const s = withSubscription();
  rz.payments.pay_a = { id: "pay_a", status: "refunded" };
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 200);
});

test("autopay verify: a valid HMAC alone does not authorize (checkout not completed)", async () => {
  const s = withSubscription({}, { status: "created" });
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 409);
  assert.equal(getDoc(s._id).maintenanceAutopay, "none");
});

test("autopay verify: cancelled/halted subscription or failed payment is rejected", async () => {
  for (const status of ["cancelled", "halted", "expired", "pending"]) {
    H.resetDb();
    const s = withSubscription({}, { status });
    const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
    assert.equal(r.status, 400, status);
    assert.equal(getDoc(s._id).maintenanceAutopay, "none");
  }
  H.resetDb();
  const s = withSubscription();
  rz.payments.pay_a = { id: "pay_a", status: "failed" };
  const r = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(r.status, 400);
  assert.equal(getDoc(s._id).maintenanceAutopay, "none");
});

test("autopay verify: subscription must belong to the current stockist", async () => {
  const s = withSubscription({}, { notes: { kind: "stockist_maintenance", stockistId: "507f1f77bcf86cd799999999" } });
  const wrongOwner = await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody());
  assert.equal(wrongOwner.status, 400);

  // Another stockist presenting this subscription id (valid HMAC) is also rejected.
  const other = seedStockist({ registrationFeeStatus: "paid", maintenanceSubscriptionId: "sub_other" });
  const notMine = await call("POST", "/autopay/verify", payToken(other._id), subVerifyBody());
  assert.equal(notMine.status, 400);
  assert.equal(getDoc(other._id).maintenanceAutopay, "none");
});

test("autopay verify: wrong plan or bad signature is rejected", async () => {
  const s = withSubscription({}, { plan_id: "plan_other" });
  assert.equal((await call("POST", "/autopay/verify", payToken(s._id), subVerifyBody())).status, 400);
  H.resetDb();
  const t = withSubscription();
  const bad = await call("POST", "/autopay/verify", payToken(t._id), { ...subVerifyBody(), razorpay_signature: "0".repeat(64) });
  assert.equal(bad.status, 400);
  assert.equal(getDoc(t._id).maintenanceAutopay, "none");
});

// ================================================ duplicate subscriptions
const paidStockist = (overrides = {}) =>
  seedStockist({ registrationFeeStatus: "paid", registrationPaidAt: new Date(), maintenanceNextDueDate: new Date(Date.now() + 30 * DAY), ...overrides });

test("subscription: frontend retry reuses the same subscription (no second one)", async () => {
  const s = paidStockist();
  const t = payToken(s._id);
  const a = await call("POST", "/autopay/subscription", t);
  const b = await call("POST", "/autopay/subscription", t);
  assert.equal(a.status, 200);
  assert.equal(b.json.subscriptionId, a.json.subscriptionId);
  assert.equal(b.json.reused, true);
  assert.equal(rz.counts.subsCreate, 1);
  assert.equal(getDoc(s._id).maintenanceSubscriptionLockedAt, null, "lock released");
});

test("subscription: concurrent requests create exactly one subscription", async () => {
  const s = paidStockist();
  rz.subCreateDelayMs = 40; // widen the race window
  const t = payToken(s._id);
  const rs = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/autopay/subscription", t)));
  assert.equal(rz.counts.subsCreate, 1, "only one Razorpay subscription may be created");
  const ok = rs.filter((r) => r.status === 200);
  const busy = rs.filter((r) => r.status === 409);
  assert.equal(ok.length + busy.length, rs.length);
  assert.ok(busy.every((r) => r.json.retryable === true));
  assert.equal(getDoc(s._id).maintenanceSubscriptionLockedAt, null);
  // After the burst a retry simply reuses it.
  const again = await call("POST", "/autopay/subscription", t);
  assert.equal(again.json.subscriptionId, ok[0].json.subscriptionId);
  assert.equal(rz.counts.subsCreate, 1);
});

test("subscription: already authenticated/active subscription is not duplicated", async () => {
  for (const status of ["authenticated", "active"]) {
    H.resetDb();
    rz.reset();
    const s = paidStockist({ maintenanceSubscriptionId: "sub_1" });
    rz.subs.sub_1 = { id: "sub_1", plan_id: "plan_test", status, notes: {} };
    const r = await call("POST", "/autopay/subscription", payToken(s._id));
    assert.equal(r.json.alreadyAuthorized, true, status);
    assert.equal(rz.counts.subsCreate, 0, status);
    assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
  }
});

// ---- per-status behaviour (actual Razorpay subscription state decides)
function existingSub(status, extra = {}, stockistExtra = {}) {
  const s = paidStockist({ maintenanceSubscriptionId: "sub_old", maintenanceSubscriptionIds: ["sub_old"], ...stockistExtra });
  rz.subs.sub_old = { id: "sub_old", plan_id: "plan_test", status, notes: { kind: "stockist_maintenance", stockistId: s._id }, ...extra };
  return s;
}

test("subscription states: halted (unrecoverable) is cancelled and confirmed BEFORE a replacement is created", async () => {
  for (const status of ["halted"]) {
    H.resetDb();
    rz.reset();
    const s = existingSub(status);
    const dueBefore = getDoc(s._id).maintenanceNextDueDate.getTime();
    const r = await call("POST", "/autopay/subscription", payToken(s._id));
    assert.equal(r.status, 200, status);
    assert.equal(rz.counts.subsCancel, 1, `${status}: old subscription cancelled`);
    assert.equal(rz.subs.sub_old.status, "cancelled", status);
    assert.equal(rz.counts.subsCreate, 1, status);
    const d = getDoc(s._id);
    assert.notEqual(d.maintenanceSubscriptionId, "sub_old");
    assert.deepEqual(d.maintenanceSubscriptionIds.slice(0, 2), ["sub_old", d.maintenanceSubscriptionId], "history keeps the replaced id");
    assert.equal(d.maintenanceNextDueDate.getTime(), dueBefore, `${status}: billing due date preserved`);
  }
});

test("pending: the subscription is PRESERVED - not cancelled, not replaced, no duplicates across retries", async () => {
  const s = existingSub("pending");
  const t = payToken(s._id);
  const dueBefore = getDoc(s._id).maintenanceNextDueDate.getTime();
  const rs = await Promise.all([1, 2, 3, 4].map(() => call("POST", "/autopay/subscription", t)));
  for (const r of rs) assert.ok(r.status === 409, "pending => 409, never a new subscription");
  const settled = rs.filter((r) => r.json.pending === true);
  assert.ok(settled.length >= 1);
  assert.ok(settled.every((r) => r.json.retryable === true && r.json.accountStatus === "autopay_pending"));
  assert.equal(rz.counts.subsCancel, 0, "pending is NOT cancelled");
  assert.equal(rz.counts.subsCreate, 0, "no duplicate subscription during retries");
  assert.equal(rz.subs.sub_old.status, "pending");
  const d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, "sub_old");
  assert.equal(d.maintenanceAutopay, "pending");
  assert.equal(d.maintenanceNextDueDate.getTime(), dueBefore);
  assert.equal(d.maintenanceSubscriptionLockedAt, null);
  assert.equal((await call("GET", "/status", t)).json.data.maintenanceAutopay, "pending", "pending is visible");
});

test("pending: retrying recovers by itself when Razorpay's retry succeeds (-> active, never replaced)", async () => {
  const s = existingSub("pending");
  const t = payToken(s._id);
  assert.equal((await call("POST", "/autopay/subscription", t)).status, 409);
  rz.subs.sub_old.status = "active"; // Razorpay's own retry succeeded
  const r = await call("POST", "/autopay/subscription", t);
  assert.equal(r.json.alreadyAuthorized, true);
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
  assert.equal(rz.counts.subsCreate + rz.counts.subsCancel, 0);
});

test("pending: only once it becomes halted (unrecoverable) is it cancelled, confirmed, then replaced", async () => {
  const s = existingSub("pending");
  const t = payToken(s._id);
  assert.equal((await call("POST", "/autopay/subscription", t)).status, 409);
  rz.subs.sub_old.status = "halted"; // Razorpay gave up retrying
  const r = await call("POST", "/autopay/subscription", t);
  assert.equal(r.status, 200);
  assert.equal(rz.counts.subsCancel, 1);
  assert.equal(rz.counts.subsCreate, 1);
  assert.notEqual(getDoc(s._id).maintenanceSubscriptionId, "sub_old");
});

test("pending: webhook keeps the pending state (it is not treated as halted); admin sync realigns state without side effects", async () => {
  const s = withSubscription();
  rz.subs.sub_1.status = "pending";
  await webhook({ event: "subscription.pending", payload: { subscription: { entity: { id: "sub_1" } } } });
  assert.equal(getDoc(s._id).maintenanceAutopay, "pending");
  rz.subs.sub_1.status = "active"; // webhook for recovery was missed
  const due = getDoc(s._id).maintenanceNextDueDate.getTime();
  const sync = await admin("POST", `/admin/${s._id}/autopay/sync`);
  assert.equal(sync.status, 200);
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), due, "sync never touches the due date");
  assert.equal(rz.counts.subsCancel + rz.counts.subsCreate + rz.counts.subsResume, 0);
});

test("subscription states: cancel rejected by Razorpay but state is already terminal => replacement allowed", async () => {
  const s = existingSub("halted");
  rz.cancelBehaviour = "error"; // 400 from cancel
  const r = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(r.status, 409, "still halted after cancel error => not confirmed => no replacement");
  assert.equal(rz.counts.subsCreate, 0);
  rz.subs.sub_old.status = "cancelled"; // e.g. cancelled elsewhere in the meantime
  const again = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(again.status, 200);
  assert.equal(rz.counts.subsCreate, 1);
});

test("subscription states: cancelled/completed/expired are replaced without a cancel call", async () => {
  for (const status of ["cancelled", "completed", "expired"]) {
    H.resetDb();
    rz.reset();
    const s = existingSub(status);
    const r = await call("POST", "/autopay/subscription", payToken(s._id));
    assert.equal(r.status, 200, status);
    assert.equal(rz.counts.subsCancel, 0, status);
    assert.equal(rz.counts.subsCreate, 1, status);
  }
});

test("subscription states: created is reused; authenticated/active are never replaced", async () => {
  const created = existingSub("created");
  const reuse = await call("POST", "/autopay/subscription", payToken(created._id));
  assert.equal(reuse.json.subscriptionId, "sub_old");
  assert.equal(reuse.json.reused, true);

  for (const status of ["authenticated", "active"]) {
    H.resetDb();
    rz.reset();
    const s = existingSub(status);
    const r = await call("POST", "/autopay/subscription", payToken(s._id));
    assert.equal(r.json.alreadyAuthorized, true, status);
    assert.equal(rz.counts.subsCreate + rz.counts.subsCancel, 0, status);
  }
});

test("subscription states: unknown status, foreign owner or different plan do nothing risky", async () => {
  const weird = existingSub("some_new_status");
  assert.equal((await call("POST", "/autopay/subscription", payToken(weird._id))).status, 409);

  H.resetDb(); rz.reset();
  const foreign = existingSub("active", { notes: { stockistId: "507f1f77bcf86cd799999999" } });
  assert.equal((await call("POST", "/autopay/subscription", payToken(foreign._id))).status, 409);

  H.resetDb(); rz.reset();
  const otherPlan = existingSub("active", { plan_id: "plan_legacy" });
  assert.equal((await call("POST", "/autopay/subscription", payToken(otherPlan._id))).status, 409);
  assert.equal(rz.counts.subsCreate + rz.counts.subsCancel, 0);
});

test("subscription: repeated + concurrent setup while a replacement is needed creates exactly one", async () => {
  const s = existingSub("halted");
  rz.subCreateDelayMs = 40;
  const t = payToken(s._id);
  const rs = await Promise.all(Array.from({ length: 5 }, () => call("POST", "/autopay/subscription", t)));
  assert.equal(rz.counts.subsCreate, 1);
  assert.equal(rz.counts.subsCancel, 1, "old subscription cancelled once");
  assert.ok(rs.every((r) => r.status === 200 || r.status === 409));
  const after = await call("POST", "/autopay/subscription", t);
  assert.equal(after.json.reused, true);
  assert.equal(rz.counts.subsCreate, 1);
});

test("subscription: provider outage while checking the existing subscription creates nothing", async () => {
  const s = paidStockist({ maintenanceSubscriptionId: "sub_1" });
  rz.subs.sub_1 = { id: "sub_1", plan_id: "plan_test", status: "created", notes: {} };
  rz.unavailable = true;
  const r = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(r.status, 502);
  assert.equal(rz.counts.subsCreate, 0);
  assert.equal(getDoc(s._id).maintenanceSubscriptionLockedAt, null);
});

test("subscription: start date follows the due date (future => later start, overdue => immediate)", async () => {
  const future = paidStockist();
  const f = await call("POST", "/autopay/subscription", payToken(future._id));
  assert.ok(f.json.startsAt, "future due date => billing starts then");
  const overdue = paidStockist({ maintenanceNextDueDate: new Date(Date.now() - 2 * DAY) });
  const o = await call("POST", "/autopay/subscription", payToken(overdue._id));
  assert.equal(o.json.startsAt, null, "overdue => first charge immediately");
});

test("subscription: applies to admin-created stockists too; legacy stockists are not billed", async () => {
  const admin = paidStockist({ registrationFeeWaived: true });
  assert.equal((await call("POST", "/autopay/subscription", payToken(admin._id))).status, 200);
  const legacy = seedStockist({ maintenanceRequired: false, registrationFeeStatus: "paid" });
  assert.equal((await call("POST", "/autopay/subscription", payToken(legacy._id))).status, 400);
  const unpaid = seedStockist();
  assert.equal((await call("POST", "/autopay/subscription", payToken(unpaid._id))).status, 400);
});

// ============================================= maintenance webhook retries
// opts (see seedCharge) can break exactly one link of payment -> invoice -> subscription.
// The webhook payload itself is NOT trusted: the controller re-fetches from Razorpay.
const charged = (subId, paymentId, currentEndDays, opts = {}) => {
  // The billed period is on the invoice Razorpay returns, not only in the event.
  if (opts.seed !== false) H.seedCharge(subId, paymentId, { ...opts, invoice: { billing_end: unixFromNow(currentEndDays), ...opts.invoice } });
  return {
    event: "subscription.charged",
    payload: {
      subscription: { entity: { id: subId, current_end: unixFromNow(currentEndDays) } },
      payment: { entity: { id: paymentId, amount: FEE, currency: "INR", status: "captured" } },
    },
  };
};

test("maintenance webhook: charge extends the due date once; duplicate deliveries cannot extend twice", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const ev = charged("sub_1", "pay_c1", 30);
  assert.equal((await webhook(ev)).status, 200);
  const after1 = getDoc(s._id);
  assert.ok(after1.maintenanceNextDueDate > new Date(Date.now() + 29 * DAY));
  assert.equal(after1.maintenancePaymentIds.length, 1);

  for (let i = 0; i < 3; i++) assert.equal((await webhook(ev)).status, 200); // retries
  const after2 = getDoc(s._id);
  assert.equal(after2.maintenanceNextDueDate.getTime(), after1.maintenanceNextDueDate.getTime());
  assert.deepEqual(after2.maintenancePaymentIds, ["pay_c1"]);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 1);
});

test("maintenance webhook: simultaneous duplicate deliveries apply once", async () => {
  const s = withSubscription();
  const ev = charged("sub_1", "pay_c1", 30);
  const rs = await Promise.all([webhook(ev), webhook(ev), webhook(ev)]);
  assert.ok(rs.every((r) => r.status === 200));
  assert.deepEqual(getDoc(s._id).maintenancePaymentIds, ["pay_c1"]);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 1);
});

test("maintenance webhook: an older out-of-order charge can never move the due date backwards", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  await webhook(charged("sub_1", "pay_new", 60));
  const due = getDoc(s._id).maintenanceNextDueDate;
  await webhook(charged("sub_1", "pay_old", 30)); // delayed earlier event
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), due.getTime());
});

test("maintenance webhook: payment amount / currency / status are checked against Razorpay, not the payload", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const before = getDoc(s._id).maintenanceNextDueDate.getTime();
  const bad = [
    charged("sub_1", "p1", 30, { payment: { amount: 100 } }),
    charged("sub_1", "p2", 30, { payment: { currency: "USD" } }),
    charged("sub_1", "p3", 30, { payment: { status: "authorized" } }),
    charged("sub_1", "p4", 30, { invoice: { status: "issued" } }),
    charged("sub_1", "p5", 30, { invoice: { amount_paid: 500 } }),
    { event: "subscription.charged", payload: { subscription: { entity: { id: "sub_1", current_end: unixFromNow(30) } } } }, // no payment
    // current_end missing => cannot tell which period was paid
    (H.seedCharge("sub_1", "p6"), {
      event: "subscription.charged",
      payload: { subscription: { entity: { id: "sub_1" } }, payment: { entity: { id: "p6" } } },
    }),
  ];
  for (const ev of bad) assert.equal((await webhook(ev)).status, 422);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before);
  assert.deepEqual(getDoc(s._id).maintenancePaymentIds, []);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 0);
});

// ============================================ invoice <-> subscription mapping
test("maintenance webhook: valid HMAC but payment has NO invoice_id => rejected, nothing extended", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const before = getDoc(s._id).maintenanceNextDueDate.getTime();
  const r = await webhook(charged("sub_1", "pay_noinv", 30, { noInvoice: true }));
  assert.equal(r.status, 422);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before);
  assert.deepEqual(getDoc(s._id).maintenancePaymentIds, []);
});

test("maintenance webhook: invoice that belongs to ANOTHER subscription => rejected", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const before = getDoc(s._id).maintenanceNextDueDate.getTime();
  // (a) Razorpay's subscription filter says the invoice is billed to someone else
  const viaFilter = await webhook(charged("sub_1", "pay_x1", 30, { belongsTo: "sub_other" }));
  assert.equal(viaFilter.status, 422);
  // (b) the invoice entity itself names a different subscription
  const viaEntity = await webhook(charged("sub_1", "pay_x2", 30, { invoiceEntitySub: "sub_other" }));
  assert.equal(viaEntity.status, 422);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before);
});

test("maintenance webhook: payment attached to the WRONG invoice => rejected", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const before = getDoc(s._id).maintenanceNextDueDate.getTime();
  // payment points at an invoice that was actually paid by a different payment
  const wrong = await webhook(charged("sub_1", "pay_w1", 30, { invoicePaymentId: "pay_someone_else" }));
  assert.equal(wrong.status, 422);
  // payment.invoice_id points at an invoice id that does not exist
  const missing = await webhook(charged("sub_1", "pay_w2", 30, { paymentInvoiceId: "inv_does_not_exist" }));
  assert.equal(missing.status, 422);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before);
  assert.deepEqual(getDoc(s._id).maintenancePaymentIds, []);
});

test("maintenance webhook: Razorpay outage while verifying answers 5xx (retry) and extends nothing", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const ev = charged("sub_1", "pay_o1", 30);
  const before = getDoc(s._id).maintenanceNextDueDate.getTime();
  rz.unavailable = true;
  assert.equal((await webhook(ev)).status, 500);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before);
  rz.unavailable = false; // Razorpay retries later
  assert.equal((await webhook(ev)).status, 200);
  assert.ok(getDoc(s._id).maintenanceNextDueDate > new Date(Date.now() + 29 * DAY));
});

test("maintenance webhook: a valid CURRENT-subscription payment updates maintenance exactly once", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const ev = charged("sub_1", "pay_ok", 30);
  const r = await webhook(ev);
  assert.equal(r.status, 200);
  assert.equal(r.json.ignored, undefined);
  const d = getDoc(s._id);
  assert.ok(d.maintenanceNextDueDate > new Date(Date.now() + 29 * DAY));
  assert.ok(d.maintenanceNextDueDate < new Date(Date.now() + 31 * DAY));
  assert.deepEqual(d.maintenancePaymentIds, ["pay_ok"]);
  assert.equal(d.lastMaintenancePaymentId, "pay_ok");
  assert.equal(eventsOf("stockist_maintenance_charged").length, 1);
  // delivered again (and concurrently): still exactly once
  await Promise.all([webhook(ev), webhook(ev)]);
  assert.deepEqual(getDoc(s._id).maintenancePaymentIds, ["pay_ok"]);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 1);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), d.maintenanceNextDueDate.getTime());
});

// ======================================== replaced (stale) subscription events
test("stale webhook: events from a REPLACED subscription never change billing, are acknowledged and audited", async () => {
  const s = existingSub("halted");
  const t = payToken(s._id);
  const replaced = await call("POST", "/autopay/subscription", t); // sub_old -> new subscription
  assert.equal(replaced.status, 200);
  const newId = getDoc(s._id).maintenanceSubscriptionId;
  assert.notEqual(newId, "sub_old");

  const before = getDoc(s._id);
  // charge, activation and halt events for the OLD subscription arrive late
  const staleCharge = charged("sub_old", "pay_stale", 30);
  const rs = [
    await webhook(staleCharge),
    await webhook({ event: "subscription.activated", payload: { subscription: { entity: { id: "sub_old" } } } }),
    await webhook({ event: "subscription.halted", payload: { subscription: { entity: { id: "sub_old" } } } }),
    await webhook({ event: "subscription.cancelled", payload: { subscription: { entity: { id: "sub_old" } } } }),
  ];
  for (const r of rs) {
    assert.equal(r.status, 200, "acknowledged so Razorpay stops retrying");
    assert.equal(r.json.ignored, "stale_subscription", "and clearly NOT reported as processed");
  }
  const after = getDoc(s._id);
  assert.equal(after.maintenanceSubscriptionId, newId);
  assert.equal(after.maintenanceNextDueDate.getTime(), before.maintenanceNextDueDate.getTime());
  assert.deepEqual(after.maintenancePaymentIds, []);
  assert.equal(after.maintenanceAutopay, before.maintenanceAutopay);
  assert.equal(after.lastMaintenancePaymentId, before.lastMaintenancePaymentId);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 0, "never counted as a processed payment");

  const audit = eventsOf("stockist_stale_subscription_event");
  assert.equal(audit.length, 4);
  assert.equal(audit[0].metadata.subscriptionId, "sub_old");
  assert.equal(audit[0].metadata.currentSubscriptionId, newId);
  assert.equal(audit[0].metadata.paymentId, "pay_stale");
  assert.match(audit[0].metadata.note, /review|refund/i);

  // duplicate delivery of the same stale event is just as harmless
  assert.equal((await webhook(staleCharge)).status, 200);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before.maintenanceNextDueDate.getTime());

  // while events for the CURRENT subscription still work normally
  const current = await webhook(charged(newId, "pay_new", 30));
  assert.equal(current.status, 200);
  assert.equal(current.json.ignored, undefined);
  assert.deepEqual(getDoc(s._id).maintenancePaymentIds, ["pay_new"]);
});

test("stale webhook: a subscription id unknown to every stockist is acknowledged without side effects", async () => {
  const s = withSubscription();
  const before = getDoc(s._id);
  const r = await webhook(charged("sub_nobody", "pay_n", 30, { seed: false }));
  assert.equal(r.status, 200);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 0);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), before.maintenanceNextDueDate.getTime());
});

test("maintenance webhook: halted marks autopay halted; unknown subscription is acknowledged", async () => {
  const s = withSubscription();
  rz.subs.sub_1.status = "halted";
  assert.equal((await webhook({ event: "subscription.halted", payload: { subscription: { entity: { id: "sub_1" } } } })).status, 200);
  assert.equal(getDoc(s._id).maintenanceAutopay, "halted");
  assert.equal((await webhook(charged("sub_unknown", "pay_z", 30))).status, 200);
});

// =============================================================== paused
test("paused: the merchant's pause is preserved - not cancelled, no replacement, status shows paused", async () => {
  const s = existingSub("paused");
  const t = payToken(s._id);
  const dueBefore = getDoc(s._id).maintenanceNextDueDate.getTime();
  const rs = [await call("POST", "/autopay/subscription", t), await call("POST", "/autopay/subscription", t)];
  for (const r of rs) {
    assert.equal(r.status, 409);
    assert.equal(r.json.paused, true);
    assert.equal(r.json.accountStatus, "autopay_paused");
  }
  assert.equal(rz.counts.subsCancel, 0, "paused subscription is NOT cancelled");
  assert.equal(rz.counts.subsCreate, 0, "no replacement while paused (no duplicate active subscriptions)");
  assert.equal(rz.subs.sub_old.status, "paused");
  const d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, "sub_old");
  assert.equal(d.maintenanceAutopay, "paused");
  assert.equal(d.maintenanceNextDueDate.getTime(), dueBefore);
  const st = await call("GET", "/status", t);
  assert.equal(st.json.data.maintenanceAutopay, "paused", "paused is visible to the stockist");
});

test("paused: maintenance is NOT waived - due date and 7-day grace continue, then normal blocking applies", async () => {
  const s = existingSub("paused", {}, { maintenanceAutopay: "paused" });
  const t = payToken(s._id);
  const { getBillingState } = require("../config/stockistBilling");
  const due = getDoc(s._id).maintenanceNextDueDate.getTime();

  // before due: fine
  assert.equal(getBillingState(getDoc(s._id), new Date(due - DAY)).blocked, false);
  // after due, inside the 7 days: grace (still not blocked)
  const grace = getBillingState(getDoc(s._id), new Date(due + 3 * DAY));
  assert.equal(grace.inGrace, true);
  assert.equal(grace.blocked, false);
  // after grace: blocked although the subscription is paused
  assert.equal(getBillingState(getDoc(s._id), new Date(due + 8 * DAY)).blocked, true);

  // pausing changes nothing about the due date
  await call("POST", "/autopay/subscription", t);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), due);

  // and the live status endpoint reports an overdue paused stockist as blocked
  await require("../models/Stockist").updateOne({ _id: s._id }, { $set: { maintenanceNextDueDate: new Date(Date.now() - 10 * DAY) } });
  const st = await call("GET", "/status", t);
  assert.equal(st.json.data.maintenanceAutopay, "paused");
  assert.equal(st.json.data.blocked, true);
});

test("paused: explicit recovery path is admin-only resume; stockist/payment tokens cannot resume", async () => {
  const s = existingSub("paused", {}, { maintenanceAutopay: "paused" });
  const noAuth = await call("POST", `/admin/${s._id}/autopay/resume`, payToken(s._id));
  assert.equal(noAuth.status, 401, "a payment token is not an admin login");
  assert.equal(rz.counts.subsResume, 0);

  const ok = await admin("POST", `/admin/${s._id}/autopay/resume`);
  assert.equal(ok.status, 200);
  assert.equal(rz.subs.sub_old.status, "active");
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
  assert.equal(getDoc(s._id).maintenanceSubscriptionId, "sub_old", "same subscription, no replacement");
  assert.equal(rz.counts.subsCreate, 0);

  const again = await admin("POST", `/admin/${s._id}/autopay/resume`); // idempotent
  assert.equal(again.json.noop, true);
  assert.equal(rz.counts.subsResume, 1);
});

test("paused: webhooks keep the paused/resumed state; a failed resume changes nothing", async () => {
  const s = withSubscription();
  rz.subs.sub_1.status = "paused";
  await webhook({ event: "subscription.paused", payload: { subscription: { entity: { id: "sub_1" } } } });
  assert.equal(getDoc(s._id).maintenanceAutopay, "paused");
  rz.subs.sub_1.status = "active";
  await webhook({ event: "subscription.resumed", payload: { subscription: { entity: { id: "sub_1" } } } });
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");

  const p2 = existingSub("paused", {}, { maintenanceAutopay: "paused" });
  rz.resumeBehaviour = "error";
  const bad = await admin("POST", `/admin/${p2._id}/autopay/resume`);
  assert.equal(bad.status, 409);
  assert.equal(getDoc(p2._id).maintenanceAutopay, "paused");
});

test("paused: a replacement is only possible once the subscription is genuinely cancelled", async () => {
  const s = existingSub("paused");
  assert.equal((await call("POST", "/autopay/subscription", payToken(s._id))).status, 409);
  rz.subs.sub_old.status = "cancelled"; // e.g. the merchant cancelled it
  const r = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(r.status, 200);
  assert.equal(rz.counts.subsCreate, 1);
  assert.equal(rz.counts.subsCancel, 0);
});

// ================================================== stale charges and refunds
// Stockist whose subscription was replaced: sub_old (stale) -> new current one.
async function replacedStockist() {
  const s = existingSub("halted");
  const replaced = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(replaced.status, 200);
  const newId = getDoc(s._id).maintenanceSubscriptionId;
  rz.counts.paymentsFetch = 0;
  return { s, newId };
}

test("stale captured charge: does NOT extend maintenance, is recorded, and is refunded exactly once", async () => {
  const { s } = await replacedStockist();
  const before = getDoc(s._id);
  const ev = charged("sub_old", "pay_stale", 30);

  const r = await webhook(ev);
  assert.equal(r.status, 200);
  assert.equal(r.json.ignored, "stale_subscription");

  const d = getDoc(s._id);
  assert.equal(d.maintenanceNextDueDate.getTime(), before.maintenanceNextDueDate.getTime(), "current billing untouched");
  assert.deepEqual(d.maintenancePaymentIds, []);
  assert.equal(eventsOf("stockist_maintenance_charged").length, 0);

  const rec = H.getRefund("pay_stale");
  assert.equal(rec.status, "processed");
  assert.equal(rec.subscriptionId, "sub_old");
  assert.equal(rec.amount, FEE);
  assert.equal(rz.counts.refundCreate, 1);
  assert.equal(rz.refunds.pay_stale[0].amount, FEE);
  assert.equal(rz.refunds.pay_stale[0].notes.reason, "stale_subscription_charge");
  assert.equal(eventsOf("stockist_refund_processed").length, 1);
});

test("stale charge refund is not duplicated: redelivery and concurrent delivery create one refund", async () => {
  const { s } = await replacedStockist();
  const ev = charged("sub_old", "pay_stale", 30);
  await Promise.all([webhook(ev), webhook(ev), webhook(ev)]);
  for (let i = 0; i < 2; i++) assert.equal((await webhook(ev)).status, 200);
  assert.equal(rz.counts.refundCreate, 1);
  assert.equal(H.allRefunds().filter((x) => x.paymentId === "pay_stale").length, 1);
  assert.equal(rz.refunds.pay_stale.length, 1);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime() > 0, true);
});

test("stale refund: a pending refund stays single and tracks Razorpay's result via refund webhooks", async () => {
  await replacedStockist();
  rz.refundBehaviour = "pending";
  const ev = charged("sub_old", "pay_stale", 30);
  await webhook(ev);
  await webhook(ev);
  assert.equal(H.getRefund("pay_stale").status, "pending");
  assert.equal(rz.counts.refundCreate, 1);

  const refundId = rz.refunds.pay_stale[0].id;
  rz.refunds.pay_stale[0].status = "processed";
  const done = await webhook({ event: "refund.processed", payload: { refund: { entity: { id: refundId, payment_id: "pay_stale", status: "processed" } } } });
  assert.equal(done.status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  // a late/out-of-order "failed" can't undo a processed refund
  await webhook({ event: "refund.failed", payload: { refund: { entity: { id: refundId, payment_id: "pay_stale", status: "failed" } } } });
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(rz.counts.refundCreate, 1);
});

test("stale refund: failures are tracked; admin retry is idempotent and checks Razorpay first", async () => {
  await replacedStockist();
  rz.refundBehaviour = "reject";
  await webhook(charged("sub_old", "pay_stale", 30));
  assert.equal(H.getRefund("pay_stale").status, "failed");
  assert.equal(rz.counts.refundCreate, 0);
  assert.equal(eventsOf("stockist_refund_failed").length, 1);
  // a redelivered webhook does not hammer Razorpay again
  await webhook(charged("sub_old", "pay_stale", 30, { seed: false }));
  assert.equal(rz.counts.refundCreate, 0);

  rz.refundBehaviour = "processed";
  const retry = await admin("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(retry.status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(rz.counts.refundCreate, 1);

  const again = await admin("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(again.json.noop, true);
  assert.equal(rz.counts.refundCreate, 1, "no second refund");
});

test("stale refund: unknown outcome is reconciled by adopting Razorpay's existing refund (never a second one)", async () => {
  await replacedStockist();
  rz.refundBehaviour = "unavailable"; // our request's outcome is unknown
  await webhook(charged("sub_old", "pay_stale", 30));
  assert.equal(H.getRefund("pay_stale").status, "pending");
  assert.equal(rz.counts.refundCreate, 0);

  // In reality Razorpay did create it. The row is old enough to be retried.
  rz.refunds.pay_stale = [{ id: "rfnd_real", payment_id: "pay_stale", amount: FEE, status: "processed" }];
  rz.refundBehaviour = "processed";
  const row = [...H.allRefunds()].find((x) => x.paymentId === "pay_stale");
  assert.ok(row.requestedAt, "claimed earlier");
  // too fresh: not retryable yet
  const early = await admin("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(early.status, 409);
  // age the claim, then retry
  await require("../models/StockistRefund").updateOne({ paymentId: "pay_stale" }, { $set: { requestedAt: new Date(Date.now() - 3600 * 1000) } });
  const retry = await admin("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(retry.status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(H.getRefund("pay_stale").razorpayRefundId, "rfnd_real");
  assert.equal(rz.counts.refundCreate, 0, "adopted the existing refund instead of creating another");
});

test("stale charge that is failed / uncaptured / unverifiable is recorded but NEVER refunded", async () => {
  await replacedStockist();
  const cases = [
    ["pay_failed", { payment: { status: "failed" } }],
    ["pay_auth", { payment: { status: "authorized" } }],
    ["pay_noinv", { noInvoice: true }],
    ["pay_otherinv", { belongsTo: "sub_unrelated" }],
    ["pay_badamt", { payment: { amount: 5 } }],
  ];
  for (const [id, opts] of cases) {
    const r = await webhook(charged("sub_old", id, 30, opts));
    assert.equal(r.status, 200, id);
    assert.equal(r.json.ignored, "stale_subscription", id);
    assert.equal(H.getRefund(id).status, "not_eligible", id);
  }
  assert.equal(rz.counts.refundCreate, 0);
  assert.equal(eventsOf("stockist_refund_not_eligible").length, cases.length);
  // an admin cannot force a refund for an unverified payment either
  const forced = await admin("POST", "/admin/refunds/pay_auth/retry");
  assert.equal(forced.status, 409);
  assert.equal(rz.counts.refundCreate, 0);
});

test("stale charge first seen uncaptured is promoted and refunded once it is verifiably captured", async () => {
  await replacedStockist();
  await webhook(charged("sub_old", "pay_late", 30, { payment: { status: "authorized" } }));
  assert.equal(H.getRefund("pay_late").status, "not_eligible");
  assert.equal(rz.counts.refundCreate, 0);

  rz.payments.pay_late.status = "captured"; // captured later; Razorpay redelivers
  await webhook(charged("sub_old", "pay_late", 30, { seed: false }));
  assert.equal(H.getRefund("pay_late").status, "processed");
  assert.equal(rz.counts.refundCreate, 1);
});

test("a payment already credited while its subscription was current is not refunded when redelivered after a replacement", async () => {
  const s = withSubscription({ maintenanceNextDueDate: new Date(Date.now() - 1 * DAY) });
  const legit = charged("sub_1", "pay_legit", 30);
  assert.equal((await webhook(legit)).status, 200); // credited while current
  const due = getDoc(s._id).maintenanceNextDueDate.getTime();

  rz.subs.sub_1.status = "halted"; // later the subscription is replaced
  const replaced = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(replaced.status, 200);
  const r = await webhook(legit); // late redelivery, now "stale"
  assert.equal(r.json.ignored, "stale_subscription");
  assert.equal(H.getRefund("pay_legit"), null, "legitimately credited payment is never refunded");
  assert.equal(rz.counts.refundCreate, 0);
  assert.equal(getDoc(s._id).maintenanceNextDueDate.getTime(), due);
});

test("stale charge: Razorpay outage during verification answers 5xx and refunds nothing (retry later)", async () => {
  await replacedStockist();
  const ev = charged("sub_old", "pay_stale", 30);
  rz.unavailable = true;
  assert.equal((await webhook(ev)).status, 500);
  assert.equal(H.getRefund("pay_stale"), null);
  rz.unavailable = false;
  assert.equal((await webhook(ev)).status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(rz.counts.refundCreate, 1);
});

test("refund admin routes require an admin login", async () => {
  await replacedStockist();
  await webhook(charged("sub_old", "pay_stale", 30));
  const noToken = await call("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(noToken.status, 401);
  const asPaymentToken = await call("POST", "/admin/refunds/pay_stale/retry", payToken("507f1f77bcf86cd7994999999"));
  assert.equal(asPaymentToken.status, 401);
});

// ================================================= refund reliability
const REFUND_HOUR = 3600 * 1000;
const Refunds = () => require("../models/StockistRefund");
async function ageClaim(paymentId, ms) {
  await Refunds().updateOne({ paymentId }, { $set: { requestedAt: new Date(Date.now() - ms) } });
}

test("refund: an unknown outcome stays PENDING (never failed, never duplicated) and shows why", async () => {
  await replacedStockist();
  rz.refundBehaviour = "unavailable"; // request outcome unknown
  const ev = charged("sub_old", "pay_stale", 30);
  assert.equal((await webhook(ev)).status, 200);
  const rec = H.getRefund("pay_stale");
  assert.equal(rec.status, "pending");
  assert.match(rec.lastError, /unknown/i);
  assert.equal(rz.counts.refundCreate, 0);
  // redeliveries do not issue a second request while the first is unresolved
  await webhook(ev);
  await webhook(ev);
  assert.equal(H.getRefund("pay_stale").status, "pending");
  assert.equal(rz.counts.refundCreate, 0);
  assert.equal(rz.refundListCalls === undefined, true);
});

test("refund retry: Razorpay is queried first and an existing refund is adopted (no second refund)", async () => {
  await replacedStockist();
  rz.refundBehaviour = "unavailable";
  await webhook(charged("sub_old", "pay_stale", 30));
  rz.counts.refundList = 0;
  // Razorpay did create it after all
  rz.refunds.pay_stale = [{ id: "rfnd_real", payment_id: "pay_stale", amount: FEE, status: "pending" }];
  rz.refundBehaviour = "processed";
  await ageClaim("pay_stale", REFUND_HOUR);
  const retry = await admin("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(retry.status, 200);
  assert.ok(rz.counts.refundList >= 1, "refund list queried before any create");
  assert.equal(rz.counts.refundCreate, 0, "no duplicate refund");
  const rec = H.getRefund("pay_stale");
  assert.equal(rec.razorpayRefundId, "rfnd_real");
  assert.equal(rec.status, "pending", "adopted refund keeps Razorpay's real (pending) status");
});

test("refund retry: when Razorpay truly has none, exactly one refund is created", async () => {
  await replacedStockist();
  rz.refundBehaviour = "unavailable";
  await webhook(charged("sub_old", "pay_stale", 30));
  rz.refundBehaviour = "processed";
  await ageClaim("pay_stale", REFUND_HOUR);
  await Promise.all([admin("POST", "/admin/refunds/pay_stale/retry"), admin("POST", "/admin/refunds/pay_stale/retry")]);
  assert.equal(rz.counts.refundCreate, 1);
  assert.equal(H.getRefund("pay_stale").status, "processed");
});

test("refund webhooks: created / processed / failed are idempotent across retries and concurrent delivery", async () => {
  await replacedStockist();
  rz.refundBehaviour = "pending";
  await webhook(charged("sub_old", "pay_stale", 30));
  const refundId = rz.refunds.pay_stale[0].id;
  const ev = (event, status) => ({ event, payload: { refund: { entity: { id: refundId, payment_id: "pay_stale", status } } } });

  assert.equal((await webhook(ev("refund.created", "pending"))).status, 200);
  assert.equal(H.getRefund("pay_stale").status, "pending");
  assert.equal((await webhook(ev("refund.speed_changed", "pending"))).status, 200);

  rz.refunds.pay_stale[0].status = "processed";
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => webhook(ev("refund.processed", "processed"))));
  assert.ok(rs.every((r) => r.status === 200));
  for (let i = 0; i < 2; i++) assert.equal((await webhook(ev("refund.processed", "processed"))).status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(eventsOf("stockist_refund_processed").length, 1, "state change recorded once");

  // stale/out-of-order failure cannot undo a processed refund
  assert.equal((await webhook(ev("refund.failed", "failed"))).status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(rz.counts.refundCreate, 1);
});

test("refund webhooks: failure is tracked with a reason, idempotently, and stays manually retryable", async () => {
  await replacedStockist();
  rz.refundBehaviour = "pending";
  await webhook(charged("sub_old", "pay_stale", 30));
  const refundId = rz.refunds.pay_stale[0].id;
  const failed = { event: "refund.failed", payload: { refund: { entity: { id: refundId, payment_id: "pay_stale", status: "failed" } } } };
  rz.refunds.pay_stale[0].status = "failed";
  await Promise.all([webhook(failed), webhook(failed), webhook(failed)]);
  const rec = H.getRefund("pay_stale");
  assert.equal(rec.status, "failed");
  assert.match(rec.lastError, /settlement balance/i);
  assert.equal(eventsOf("stockist_refund_failed").length, 1);

  // manual retry: the failed Razorpay refund is not "live", so a new one is created once
  rz.refunds.pay_stale[0].status = "failed";
  rz.refundBehaviour = "processed";
  const retry = await admin("POST", "/admin/refunds/pay_stale/retry");
  assert.equal(retry.status, 200);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(rz.counts.refundCreate, 2);
});

test("refund webhooks: unsigned / wrongly signed deliveries change nothing", async () => {
  await replacedStockist();
  rz.refundBehaviour = "pending";
  await webhook(charged("sub_old", "pay_stale", 30));
  const refundId = rz.refunds.pay_stale[0].id;
  const raw = JSON.stringify({ event: "refund.processed", payload: { refund: { entity: { id: refundId, payment_id: "pay_stale", status: "processed" } } } });
  const base = server.address().port;
  for (const sig of [undefined, "0".repeat(64)]) {
    const res = await fetch(`http://127.0.0.1:${base}/api/payment/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(sig ? { "x-razorpay-signature": sig } : {}) },
      body: raw,
    });
    assert.equal(res.status, 400);
  }
  assert.equal(H.getRefund("pay_stale").status, "pending");
});

test("refund webhooks: refunds that are not ours fall through to the existing flow", async () => {
  const r = await webhook({ event: "refund.processed", payload: { refund: { entity: { id: "rfnd_other", payment_id: "pay_unrelated", status: "processed" } } } });
  assert.equal(r.status, 200);
});

test("admin sees refund status and failure reason; non-admin cannot", async () => {
  await replacedStockist();
  rz.refundBehaviour = "reject";
  await webhook(charged("sub_old", "pay_f", 30));
  await webhook(charged("sub_old", "pay_ne", 30, { payment: { status: "authorized" } }));
  rz.refundBehaviour = "processed";
  await webhook(charged("sub_old", "pay_ok", 30));

  const all = await admin("GET", "/admin/refunds");
  assert.equal(all.status, 200);
  assert.equal(all.json.count, 3);
  const failed = await admin("GET", "/admin/refunds?status=failed");
  assert.deepEqual(failed.json.data.map((r) => r.paymentId), ["pay_f"]);
  assert.match(failed.json.data[0].failureReason, /rejected/i);
  const ne = (await admin("GET", "/admin/refunds/pay_ne")).json.data;
  assert.equal(ne.status, "not_eligible");
  assert.equal(ne.reason, "payment_authorized");
  assert.equal((await admin("GET", "/admin/refunds/pay_ok")).json.data.status, "processed");
  assert.equal((await admin("GET", "/admin/refunds/pay_missing")).status, 404);

  const anon = await fetch(`http://127.0.0.1:${server.address().port}/api/stockist-payment/admin/refunds`);
  assert.equal(anon.status, 401);
});

// ---- sweeper (reconciliation job; there is no scheduler, see docs)
test("sweeper: re-checks an old unknown-outcome refund, adopting Razorpay's refund instead of creating one", async () => {
  const { sweepRefunds } = require("../controllers/stockistPaymentController");
  await replacedStockist();
  rz.refundBehaviour = "unavailable";
  await webhook(charged("sub_old", "pay_stale", 30));

  // too recent: left alone (a request may still be in flight at Razorpay)
  assert.equal((await sweepRefunds()).skipped, 1);
  assert.equal(rz.counts.refundCreate, 0);

  rz.refunds.pay_stale = [{ id: "rfnd_real", payment_id: "pay_stale", amount: FEE, status: "processed" }];
  rz.refundBehaviour = "processed";
  await ageClaim("pay_stale", 2 * REFUND_HOUR);
  const out = await sweepRefunds();
  assert.equal(out.adopted, 1);
  assert.equal(H.getRefund("pay_stale").status, "processed");
  assert.equal(rz.counts.refundCreate, 0, "no duplicate refund");
  assert.equal((await sweepRefunds()).checked, 0, "nothing pending any more; sweeping again is a no-op");
});

test("sweeper: creates exactly one refund when Razorpay truly has none; concurrent sweeps do not duplicate", async () => {
  const { sweepRefunds } = require("../controllers/stockistPaymentController");
  await replacedStockist();
  rz.refundBehaviour = "unavailable";
  await webhook(charged("sub_old", "pay_stale", 30));
  rz.refundBehaviour = "processed";
  await ageClaim("pay_stale", 2 * REFUND_HOUR);
  await Promise.all([sweepRefunds(), sweepRefunds(), sweepRefunds()]);
  assert.equal(rz.counts.refundCreate, 1);
  assert.equal(H.getRefund("pay_stale").status, "processed");
});

test("sweeper: refreshes a pending refund whose webhook was missed; never auto-retries failed or not_eligible", async () => {
  const { sweepRefunds } = require("../controllers/stockistPaymentController");
  await replacedStockist();
  rz.refundBehaviour = "pending";
  await webhook(charged("sub_old", "pay_pend", 30));
  rz.refundBehaviour = "reject";
  await webhook(charged("sub_old", "pay_fail", 30));
  await webhook(charged("sub_old", "pay_ne", 30, { payment: { status: "failed" } }));

  rz.refunds.pay_pend[0].status = "processed"; // refund.processed webhook never arrived
  await ageClaim("pay_pend", REFUND_HOUR);
  rz.refundBehaviour = "processed";
  const out = await sweepRefunds();
  assert.equal(out.refreshed, 1);
  assert.equal(H.getRefund("pay_pend").status, "processed");
  assert.equal(H.getRefund("pay_fail").status, "failed", "failed refunds wait for a manual retry");
  assert.equal(H.getRefund("pay_ne").status, "not_eligible");
  assert.equal(rz.counts.refundCreate, 1, "only the one accepted refund; the sweeper added none");
  assert.equal(rz.refunds.pay_fail, undefined);
});

test("sweeper: admin trigger works and is admin-only", async () => {
  const ok = await admin("POST", "/admin/refunds/sweep");
  assert.equal(ok.status, 200);
  assert.equal(ok.json.checked, 0);
  const anon = await fetch(`http://127.0.0.1:${server.address().port}/api/stockist-payment/admin/refunds/sweep`, { method: "POST" });
  assert.equal(anon.status, 401);
});

// ======================================================= billing-state safety
const { getBillingState, addOneMonth, BILLING_START } = require("../config/stockistBilling");

test("billing state: legacy stockists keep existing behaviour (never billed or blocked)", () => {
  for (const legacy of [{}, { maintenanceRequired: false }, { maintenanceRequired: false, registrationFeeStatus: "paid", maintenanceNextDueDate: new Date(0) }]) {
    const st = getBillingState(legacy);
    assert.equal(st.required, false);
    assert.equal(st.blocked, false);
    assert.equal(st.registrationDue, false);
  }
});

test("billing state: missing/invalid due date does not create an indefinite bypass", () => {
  const base = { maintenanceRequired: true, registrationFeeStatus: "paid" };

  // derived from registrationPaidAt: still in the first month => not blocked
  const recent = getBillingState({ ...base, registrationPaidAt: new Date(), maintenanceNextDueDate: null });
  assert.equal(recent.blocked, false);
  assert.equal(recent.dueDateDerived, true);

  // derived date long past => blocked (this used to be a free pass)
  const longAgo = new Date(Date.now() - 90 * DAY);
  // billing never starts before BILLING_START, so evaluate well after it
  const afterStart = new Date(Math.max(Date.now(), BILLING_START.getTime()) + 60 * DAY);
  for (const bad of [null, undefined, "not-a-date", new Date("invalid")]) {
    const st = getBillingState({ ...base, registrationPaidAt: longAgo, maintenanceNextDueDate: bad }, afterStart);
    assert.equal(st.blocked, true, String(bad));
    assert.equal(st.dueDateDerived, true);
  }

  // falls back to createdAt when registrationPaidAt is missing
  const viaCreated = getBillingState({ ...base, createdAt: longAgo }, afterStart);
  assert.equal(viaCreated.blocked, true);

  // nothing to derive from: fail closed
  const none = getBillingState({ ...base });
  assert.equal(none.blocked, true);
  assert.equal(none.invalidBillingData, true);
});

test("billing state: admin-created stockists still follow monthly maintenance + 7-day grace", () => {
  const paidAt = new Date();
  const s = { maintenanceRequired: true, registrationFeeStatus: "paid", registrationFeeWaived: true, registrationPaidAt: paidAt, maintenanceNextDueDate: addOneMonth(paidAt) };
  const due = s.maintenanceNextDueDate.getTime();
  assert.equal(getBillingState(s, new Date(due - DAY)).blocked, false);
  const grace = getBillingState(s, new Date(due + 3 * DAY));
  assert.equal(grace.inGrace, true);
  assert.equal(grace.blocked, false);
  assert.equal(getBillingState(s, new Date(due + 8 * DAY)).blocked, true);
});
