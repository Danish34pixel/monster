// BE-11: a correctly signed webhook whose body disagrees with Razorpay changes
// nothing. Fake Razorpay and in-memory records; no MongoDB, no network.
const H = require("./helpers/billingHarness");
const test = require("node:test");
const assert = require("node:assert/strict");

const { rz, seedStockist, getDoc, eventsOf, capturedPayment, FEE, seedCharge } = H;
const DAY = 86400000;
const unix = (days) => Math.floor((Date.now() + days * DAY) / 1000);

let server, webhook;
test.before(async () => {
  H.installFakeDb();
  const listening = await H.listen(H.buildApp());
  server = listening.server;
  ({ webhook } = H.api(listening.base));
});
test.after(() => { server.closeAllConnections(); server.close(); });
test.beforeEach(() => { H.resetDb(); rz.reset(); });

const unpaid = () => seedStockist({ registrationOrderId: "order_1", registrationOrderIds: ["order_1"] });
const captured = (payment) => ({ event: "payment.captured", payload: { payment: { entity: payment } } });

test("registration: the body cannot mark a fee paid that Razorpay does not show as paid", async () => {
  const s = unpaid();
  const claim = captured(capturedPayment("pay_1", "order_1"));
  for (const provider of [
    undefined, // Razorpay has never heard of it
    capturedPayment("pay_1", "order_1", { status: "authorized" }),
    capturedPayment("pay_1", "order_1", { status: "failed" }),
    capturedPayment("pay_1", "order_1", { amount: 100 }),
    capturedPayment("pay_1", "order_1", { currency: "USD" }),
    capturedPayment("pay_1", "order_of_someone_else"),
  ]) {
    rz.payments = provider ? { pay_1: provider } : {};
    assert.equal((await webhook(claim)).status, 422, JSON.stringify(provider));
    assert.equal(getDoc(s._id).registrationFeeStatus, "unpaid");
  }
  rz.unavailable = true;
  assert.equal((await webhook(claim)).status, 500, "Razorpay retries");
  rz.unavailable = false;
  rz.payments = { pay_1: capturedPayment("pay_1", "order_1") };
  assert.equal((await webhook(claim)).status, 200);
  assert.equal(getDoc(s._id).registrationFeeStatus, "paid");
});

const billed = (status, extra = {}) => {
  const s = seedStockist({
    registrationFeeStatus: "paid", maintenanceSubscriptionId: "sub_1", maintenanceSubscriptionIds: ["sub_1"],
    maintenanceAutopay: "authorized", maintenanceNextDueDate: new Date(Date.now() - DAY), ...extra,
  });
  rz.subs.sub_1 = { id: "sub_1", plan_id: "plan_test", status, notes: { stockistId: s._id } };
  return s;
};
const subEvent = (name, id = "sub_1") => ({ event: `subscription.${name}`, payload: { subscription: { entity: { id } } } });

test("subscription state: the event name is not believed, Razorpay's status is", async () => {
  const s = billed("active");
  for (const name of ["paused", "halted", "pending", "cancelled", "completed", "expired"]) {
    assert.equal((await webhook(subEvent(name))).status, 200);
    assert.equal(getDoc(s._id).maintenanceAutopay, "authorized", name);
  }
  for (const type of ["stockist_autopay_paused", "stockist_maintenance_failed"]) assert.equal(eventsOf(type).length, 0);

  rz.subs.sub_1.status = "cancelled"; // a late "activated" must not revive it
  assert.equal((await webhook(subEvent("activated"))).status, 200);
  assert.equal(getDoc(s._id).maintenanceAutopay, "cancelled");
});

test("subscription state: unknown, foreign or unreachable subscriptions change nothing", async () => {
  const s = billed("active");
  rz.subs.sub_1.notes = { stockistId: "someone_else" };
  assert.equal((await webhook(subEvent("halted"))).status, 422);
  delete rz.subs.sub_1;
  assert.equal((await webhook(subEvent("halted"))).status, 422);
  rz.unavailable = true;
  assert.equal((await webhook(subEvent("halted"))).status, 500);
  assert.equal(getDoc(s._id).maintenanceAutopay, "authorized");
});

test("a pending replacement is only failed if Razorpay says it is dead", async () => {
  const s = billed("active", {
    maintenanceSubscriptionIds: ["sub_1", "sub_2"],
    maintenanceReplacement: { status: "pending", subscriptionId: "sub_2", previousSubscriptionId: "sub_1" },
  });
  rz.subs.sub_2 = { id: "sub_2", plan_id: "plan_test", status: "created", notes: { stockistId: s._id } };
  assert.equal((await webhook(subEvent("cancelled", "sub_2"))).status, 200);
  assert.equal(getDoc(s._id).maintenanceReplacement.status, "pending");
  rz.subs.sub_2.status = "cancelled";
  assert.equal((await webhook(subEvent("cancelled", "sub_2"))).status, 200);
  assert.equal(getDoc(s._id).maintenanceReplacement.status, "failed");
});

const chargedEvent = (claimedEnd) => ({
  event: "subscription.charged",
  payload: { subscription: { entity: { id: "sub_1", current_end: claimedEnd } }, payment: { entity: { id: "pay_c" } } },
});

test("charge: the paid period comes from Razorpay's invoice, not the body", async () => {
  const s = billed("active");
  const billingEnd = unix(30);
  seedCharge("sub_1", "pay_c", { invoice: { billing_end: billingEnd } });
  assert.equal((await webhook(chargedEvent(unix(3650)))).status, 200);
  assert.equal(new Date(getDoc(s._id).maintenanceNextDueDate).getTime(), billingEnd * 1000);
});

test("charge: without an invoice period the live subscription is used, unless it is failing", async () => {
  const s = billed("pending");
  seedCharge("sub_1", "pay_c");
  rz.subs.sub_1.current_end = unix(60);
  const before = new Date(getDoc(s._id).maintenanceNextDueDate).getTime();
  assert.equal((await webhook(chargedEvent(unix(3650)))).status, 422);
  assert.equal(new Date(getDoc(s._id).maintenanceNextDueDate).getTime(), before);
  rz.subs.sub_1.status = "active";
  assert.equal((await webhook(chargedEvent(unix(3650)))).status, 200);
  assert.equal(new Date(getDoc(s._id).maintenanceNextDueDate).getTime(), rz.subs.sub_1.current_end * 1000);
});

test("refund status comes from Razorpay's refund list", async () => {
  const s = billed("active");
  const StockistRefund = require("../models/StockistRefund");
  await StockistRefund.create({ paymentId: "pay_r", stockistId: s._id, status: "pending", razorpayRefundId: "rfnd_1", amount: FEE });
  rz.refunds.pay_r = [{ id: "rfnd_1", payment_id: "pay_r", status: "pending" }];
  const claim = (id, status) => ({ event: `refund.${status}`, payload: { refund: { entity: { id, payment_id: "pay_r", status } } } });

  for (const event of [claim("rfnd_1", "processed"), claim("rfnd_1", "failed"), claim("rfnd_forged", "processed")]) {
    assert.equal((await webhook(event)).status, 200);
    assert.equal(H.getRefund("pay_r").status, "pending", event.event);
  }
  rz.refunds.pay_r[0].status = "processed";
  assert.equal((await webhook(claim("rfnd_1", "processed"))).status, 200);
  assert.equal(H.getRefund("pay_r").status, "processed");
});
