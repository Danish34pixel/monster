// One-time payment of an overdue month, then auto-pay from the next 1st. Real
// (throwaway) MongoDB, fake Razorpay, a fixed clock. Webhooks go through the real
// handler with a real signature. Expected dates are written out by hand.
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";
process.env.RAZORPAY_STOCKIST_PLAN_ID = "plan_old_100";
process.env.RAZORPAY_STOCKIST_NEW_PLAN_ID = "plan_new_50";
process.env.STOCKIST_PAYMENTS_ENABLED = "true";
process.env.STOCKIST_BILLING_START = "2000-01-01T00:00:00+05:30";
process.env.PAYMENT_RATE_LIMIT_MAX = "1000000";

const H = require("./helpers/mongoHarness");
const { test, before, after, beforeEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const vm = require("node:vm");

const at = (ist) => new Date(`${ist}+05:30`);
const day = (ist) => at(`${ist}T00:00:00`);
const secs = (d) => Math.floor(d / 1000);
const clock = (ist) => mock.timers.setTime((ist.includes("T") ? at(ist) : at(`${ist}T12:00:00`)).getTime());

// ---------------------------------------------------------- fake Razorpay
const rz = {};
let n = 0;
const pick = (bag, id) => {
  if (rz.down) throw new Error("ECONNRESET");
  if (!bag[id]) throw Object.assign(new Error("not found"), { statusCode: 400 });
  return { ...bag[id] };
};
class FakeRazorpay {
  constructor() {
    this.plans = { fetch: async () => ({ period: "monthly", interval: 1, item: { amount: 5000, currency: "INR" } }) };
    this.orders = {
      create: async (body) => {
        if (rz.down) throw new Error("ECONNRESET");
        const o = { id: `order_${(n += 1)}`, status: "created", ...body };
        rz.orders[o.id] = o;
        return { ...o };
      },
      fetch: async (id) => pick(rz.orders, id),
      fetchPayments: async (id) => ({ items: Object.values(rz.payments).filter((p) => p.order_id === id) }),
    };
    this.payments = {
      fetch: async (id) => pick(rz.payments, id),
      fetchMultipleRefund: async (id) => ({ items: rz.refunds.filter((r) => r.payment_id === id) }),
      refund: async (id, { amount, notes }) => {
        const r = { id: `rfnd_${(n += 1)}`, payment_id: id, amount, notes, status: "processed" };
        rz.refunds.push(r);
        return r;
      },
    };
    this.disputes = { fetch: async (id) => pick(rz.disputes, id) };
    this.invoices = {
      fetch: async (id) => pick(rz.invoices, id),
      all: async (q) => ({ items: Object.values(rz.invoices).filter((i) => i.sub === q.subscription_id && i.payment_id === q.payment_id) }),
    };
    this.subscriptions = {
      create: async (body) => {
        const sub = { id: `sub_${(n += 1)}`, status: "created", paid_count: 0, ...body, charge_at: body.start_at, ...rz.createOverride };
        rz.subs[sub.id] = sub;
        rz.created.push(body);
        return { ...sub };
      },
      fetch: async (id) => pick(rz.subs, id),
      cancel: async (id) => Object.assign(rz.subs[id], { status: "cancelled" }),
    };
  }
}
require("razorpay");
require.cache[require.resolve("razorpay")].exports = FakeRazorpay;

const Stockist = require("../models/Stockist");
const StockistRefund = require("../models/StockistRefund");
const billing = require("../config/stockistBilling");
const payments = require("../controllers/paymentController");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");
const { renderStockistCheckoutPage } = require("../utils/stockistCheckoutPage");

before(async () => {
  await H.start([
    ["/api/stockist-payment", require("../routes/stockistPayment")],
    ["/api/stockist", require("../routes/stockist")],
    ["/api/auth", require("../routes/auth")],
  ]);
  await Promise.all([StockistRefund.init(), require("../models/PaymentAdjustment").init(), require("../models/WebhookEvent").init()]);
  mock.timers.enable({ apis: ["Date"], now: at("2027-06-10T12:00:00") });
});
after(async () => {
  mock.timers.reset();
  await H.stop();
});
beforeEach(() => {
  Object.assign(rz, { orders: {}, payments: {}, subs: {}, invoices: {}, disputes: {}, refunds: [], created: [], createOverride: {}, down: false });
  clock("2027-06-10");
});

// --------------------------------------------------------------- helpers
// Registered 10 January 2027, so the first payment is due on 1 June 2027.
const stockist = (extra = {}) =>
  H.makeStockist({
    maintenanceRequired: true, registrationFeeWaived: true, billingPolicy: "free4_50",
    registrationPaidAt: at("2027-01-10T10:00:00"), maintenanceNextDueDate: day("2027-06-01"), ...extra,
  });
const load = (s) => Stockist.findById(s._id).lean();
const post = (s, path, body) => H.call("POST", `/api/stockist-payment${path}`, { token: issueStockistPaymentToken(s), body });
const get = async (s, path) => (await H.call("GET", `/api/stockist-payment${path}`, { token: issueStockistPaymentToken(s) })).body.data;
const order = (s, body) => post(s, "/overdue/order", body);
const subscribe = (s) => post(s, "/autopay/subscription");

// The customer pays at Razorpay; nothing has told our server yet.
function pays(orderId, changes = {}) {
  const p = { id: `pay_${(n += 1)}`, order_id: orderId, amount: 5000, currency: "INR", status: "captured", amount_refunded: 0, created_at: secs(Date.now()), ...changes };
  rz.payments[p.id] = p;
  if (rz.orders[orderId]) rz.orders[orderId].status = p.status === "captured" ? "paid" : "attempted";
  return p;
}
const sign = (orderId, paymentId, secret = process.env.RAZORPAY_KEY_SECRET) =>
  crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
const verify = (s, orderId, paymentId, signature = sign(orderId, paymentId)) =>
  post(s, "/overdue/verify", { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature });

async function webhook(event, payload, { eventId = `evt_${(n += 1)}`, secret = process.env.RAZORPAY_WEBHOOK_SECRET } = {}) {
  const rawBody = Buffer.from(JSON.stringify({ event, payload }));
  const headers = { "x-razorpay-signature": crypto.createHmac("sha256", secret).update(rawBody).digest("hex"), "x-razorpay-event-id": eventId };
  const out = { status: 200 };
  await payments.webhook({ headers, rawBody }, { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; } });
  return out;
}
const captured = (p, options) => webhook("payment.captured", { payment: { entity: { id: p.id, order_id: p.order_id } } }, options);
async function payNow(s) {
  const o = await order(s);
  assert.equal(o.body.paymentRequired, true, JSON.stringify(o.body));
  const p = pays(o.body.orderId);
  const v = await verify(s, o.body.orderId, p.id);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return { p, v };
}
async function recurringCharge(s, from, to) {
  const d = await load(s);
  const p = { id: `pay_${(n += 1)}`, status: "captured", amount: 5000, currency: "INR", amount_refunded: 0, invoice_id: `inv_${n}`, created_at: secs(from) };
  rz.payments[p.id] = p;
  rz.invoices[p.invoice_id] = { id: p.invoice_id, sub: d.maintenanceSubscriptionId, payment_id: p.id, status: "paid", amount_paid: 5000, currency: "INR", billing_end: secs(to) };
  const r = await webhook("subscription.charged", { subscription: { entity: { id: d.maintenanceSubscriptionId } }, payment: { entity: { id: p.id } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return p;
}

// ------------------------------------------------------------ the main flow
test("due 1 June, paid once on 10 June, auto-pay from 1 July, then every 1st", async () => {
  const s = await stockist();
  const early = await subscribe(s);
  assert.deepEqual([early.status, early.body.overduePaymentRequired, rz.created.length], [409, true, 0]);

  const o = await order(s);
  assert.deepEqual([o.status, o.body.amount, o.body.currency], [200, 5000, "INR"]);
  assert.equal(rz.orders[o.body.orderId].notes.stockistId, String(s._id));
  assert.equal((await subscribe(s)).status, 409, "an order alone is not a payment");
  assert.equal(rz.created.length, 0);

  const p = pays(o.body.orderId);
  const v = await verify(s, o.body.orderId, p.id);
  assert.equal(v.status, 200);
  assert.equal(v.body.data.overdue, null);
  assert.deepEqual(new Date(v.body.data.nextRecurringDate), day("2027-07-01"));
  let d = await load(s);
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-07-01"));
  assert.deepEqual(d.maintenancePaymentIds ?? [], [], "kept apart from recurring charges");
  assert.equal(d.lastMaintenancePaymentId, undefined);
  assert.equal(d.overdueOrders[0].paymentId, p.id);

  const sub = await subscribe(s);
  assert.equal(sub.status, 200);
  assert.equal(rz.created.length, 1);
  assert.equal(rz.created[0].plan_id, "plan_new_50");
  assert.equal(rz.created[0].start_at, secs(day("2027-07-01")));

  for (const [from, to] of [["2027-07-01", "2027-08-01"], ["2027-08-01", "2027-09-01"]]) {
    clock(from);
    await recurringCharge(s, day(from), day(to));
    d = await load(s);
    assert.deepEqual(d.maintenanceNextDueDate, day(to));
  }
  assert.equal(rz.refunds.length, 0);
});

test("the next 1st in IST: month ends, year end, leap year and midnight", async () => {
  for (const [due, paid, next] of [
    ["2027-06-01", "2027-06-01T00:00:01", "2027-07-01"],
    ["2027-06-01", "2027-06-30T23:59:59", "2027-07-01"],
    ["2027-06-01", "2027-07-01T00:00:00", "2027-08-01"], // 30 June in UTC
    ["2027-12-01", "2027-12-31T23:59:59", "2028-01-01"],
    ["2028-01-01", "2028-01-31T10:00:00", "2028-02-01"],
    ["2028-02-01", "2028-02-29T23:30:00", "2028-03-01"],
  ]) {
    const s = await stockist({ maintenanceNextDueDate: day(due) });
    clock(paid);
    await payNow(s);
    assert.deepEqual((await load(s)).maintenanceNextDueDate, day(next), paid);
  }
});

test("several months overdue: one payment, earlier periods waived and on record", async () => {
  const s = await stockist();
  clock("2027-08-10");
  const waived = [day("2027-06-01"), day("2027-07-01")];
  const o = (await order(s)).body;
  assert.equal(o.amount, 5000);
  assert.deepEqual(o.waivedPeriods.map((x) => new Date(x)), waived, "shown before paying");
  assert.equal(o.recurringAmount, 5000);
  assert.deepEqual(new Date(o.nextRecurringDate), day("2027-09-01"));
  assert.equal((await load(s)).overdueOrders[0].waivedPeriods, undefined, "nothing is waived before payment");
  const { p } = await payNow(s);
  await captured(p); // a replay waives nothing more
  const d = await load(s);
  assert.deepEqual([d.overdueOrders[0].waivedPeriods, d.overdueOrders[0].waivedPaise], [waived, 10000]);
  const entry = (await get(s, "/overdue/status")).payments[0];
  assert.deepEqual([entry.status, entry.waivedAmount, entry.waivedPeriods.length], ["paid", 100, 2]);
  await require("../utils/eventLog").flushEvents();
  const events = await require("../models/EventLog").find({ userId: s._id, eventType: "stockist_overdue_waived" }).lean();
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].metadata.periods, events[0].metadata.amountPaise, events[0].metadata.paymentId], [waived, 10000, p.id]);
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-09-01"));
  assert.deepEqual([d.overdueOrders[0].dueBefore, d.overdueOrders[0].paidThrough], [day("2027-06-01"), day("2027-09-01")]);
  assert.equal((await order(s)).body.paymentRequired, false);
});

test("which periods are waived", () => {
  const split = (due, paid) => billing.settleOverdue(day(due), at(paid)).waivedPeriods;
  assert.deepEqual(split("2027-06-01", "2027-06-30T23:59:59"), [], "one month overdue: nothing waived");
  assert.deepEqual(split("2027-06-01", "2027-07-01T00:00:00"), [day("2027-06-01")]);
  assert.deepEqual(split("2027-11-01", "2028-02-29T12:00:00"), [day("2027-11-01"), day("2027-12-01"), day("2028-01-01")]);
  assert.deepEqual(split("2027-07-10", "2027-07-12T12:00:00"), []);
});

test("paid the day before the 1st: auto-pay still starts on that 1st", async () => {
  const s = await stockist();
  clock("2027-06-30");
  await payNow(s);
  const sub = await subscribe(s);
  assert.deepEqual([sub.status, sub.body.amount, new Date(sub.body.startsAt)], [200, 5000, day("2027-07-01")]);
  clock("2027-07-01");
  await recurringCharge(s, day("2027-07-01"), day("2027-08-01"));
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-08-01"));
  assert.equal(rz.refunds.length, 0);
});

test("the date paid counts, not when we hear about it", async () => {
  const s = await stockist();
  const o = await order(s);
  const p = pays(o.body.orderId);
  clock("2027-07-03"); // the webhook was delayed
  assert.equal((await captured(p)).status, 200);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

test("free months: nothing to pay, and auto-pay starts on the due date", async () => {
  clock("2027-05-20");
  const s = await stockist();
  const o = await order(s);
  assert.deepEqual([o.status, o.body.paymentRequired], [200, false]);
  assert.equal(Object.keys(rz.orders).length, 0);
  assert.equal((await subscribe(s)).status, 200);
  assert.equal(rz.created[0].start_at, secs(day("2027-06-01")));
});

test("minutes before the due date auto-pay is refused, never moved", async () => {
  const s = await stockist();
  clock("2027-05-31T23:50:00");
  const r = await subscribe(s);
  assert.deepEqual([r.status, r.body.retryable, r.body.overduePaymentRequired], [409, true, undefined]);
  clock("2027-05-31T23:45:00");
  assert.equal((await subscribe(s)).status, 200);
  assert.deepEqual(rz.created.map((c) => c.start_at), [secs(day("2027-06-01"))]);
});

test("a start date changed by Razorpay is not accepted", async () => {
  clock("2027-05-20");
  const s = await stockist();
  rz.createOverride = { start_at: secs(day("2027-06-02")) };
  assert.equal((await subscribe(s)).status, 502);
  assert.equal((await load(s)).maintenanceSubscriptionId, undefined);
  assert.equal(Object.values(rz.subs)[0].status, "cancelled");
});

// ------------------------------------------------------- bad or unfinished payments
test("bad signatures, amounts, currencies and states settle nothing", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const good = pays(orderId);
  assert.equal((await verify(s, orderId, good.id, "00")).status, 400);
  assert.equal((await verify(s, orderId, good.id, sign(orderId, good.id, "other"))).status, 400);
  assert.equal((await post(s, "/overdue/verify", {})).status, 400);
  assert.equal((await post(s, "/overdue/verify", { razorpay_order_id: { $ne: 1 }, razorpay_payment_id: "x", razorpay_signature: "y" })).status, 400);
  delete rz.payments[good.id];
  for (const [bad, status] of [
    [{ amount: 4900 }, 400], [{ amount: 10000 }, 400], [{ currency: "USD" }, 400], [{ status: "failed" }, 400],
    [{ status: "refunded" }, 400], [{ status: "authorized" }, 409], [{ order_id: "order_other" }, 400],
  ]) {
    const p = pays(orderId, bad);
    assert.equal((await verify(s, orderId, p.id)).status, status, JSON.stringify(bad));
    const hook = await webhook("payment.captured", { payment: { entity: { id: p.id, order_id: orderId, amount: 5000, status: "captured" } } });
    assert.equal(hook.status, 422, JSON.stringify(bad));
    delete rz.payments[p.id];
  }
  assert.equal((await captured({ id: "pay_unknown", order_id: orderId })).status, 422);
  const d = await load(s);
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-06-01"));
  assert.equal(d.overdueOrders[0].paymentId, undefined);
  assert.equal(rz.refunds.length, 0);
  assert.equal((await subscribe(s)).status, 409);
});

test("cancelled or failed attempts reuse the same order", async () => {
  const s = await stockist();
  const first = (await order(s)).body.orderId;
  assert.equal((await order(s)).body.orderId, first, "checkout closed");
  const failed = pays(first, { status: "failed" });
  assert.equal((await webhook("payment.failed", { payment: { entity: failed } })).status, 200);
  assert.equal((await order(s)).body.orderId, first);
  assert.equal(Object.keys(rz.orders).length, 1);
  const p = pays(first);
  assert.equal((await verify(s, first, p.id)).status, 200);
});

test("while a payment is being confirmed, no second payment is offered", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const p = pays(orderId, { status: "authorized" });
  const again = await order(s);
  assert.deepEqual([again.status, again.body.retryable, again.body.orderId], [409, true, undefined]);
  p.status = "captured";
  const r = await order(s); // refreshed the page; the webhook never came
  assert.deepEqual([r.body.paymentRequired, r.body.alreadyPaid], [false, true]);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

test("one stockist cannot use another's order or payment", async () => {
  const [a, b] = [await stockist(), await stockist()];
  const orderA = (await order(a)).body.orderId;
  const p = pays(orderA);
  assert.equal((await verify(b, orderA, p.id)).status, 400);
  const orderB = (await order(b)).body.orderId;
  assert.notEqual(orderA, orderB);
  assert.equal((await verify(b, orderB, p.id)).status, 400, "payment belongs to the other order");
  assert.deepEqual((await load(b)).maintenanceNextDueDate, day("2027-06-01"));
  assert.equal((await verify(a, orderA, p.id)).status, 200);
});

test("the client cannot choose the amount, period or account", async () => {
  const [s, other] = [await stockist(), await stockist()];
  const r = await order(s, { amount: 1, currency: "USD", dueDate: "2020-01-01", paidThrough: "2099-01-01", stockistId: String(other._id) });
  assert.equal(r.body.amount, 5000);
  assert.equal(rz.orders[r.body.orderId].notes.stockistId, String(s._id));
  assert.equal((await load(other)).overdueOrders, undefined);
});

test("only the payment token is accepted", async () => {
  const s = await stockist({ maintenanceNextDueDate: day("2027-06-01") });
  clock("2027-06-03"); // in grace, so a normal sign-in works
  const { accessToken } = await H.login(s, "stockist");
  for (const [method, path] of [["POST", "order"], ["POST", "verify"], ["GET", "status"]]) {
    assert.equal((await H.call(method, `/api/stockist-payment/overdue/${path}`)).status, 401);
    assert.equal((await H.call(method, `/api/stockist-payment/overdue/${path}`, { token: accessToken })).status, 401);
  }
});

// ------------------------------------------------- duplicates, races and replays
test("concurrent requests create one order; concurrent set-up creates one subscription", async () => {
  const s = await stockist();
  const replies = await Promise.all(Array.from({ length: 6 }, () => order(s)));
  assert.equal(Object.keys(rz.orders).length, 1);
  assert.ok(replies.every((r) => r.status === 200 || r.status === 409));
  const { orderId } = (await order(s)).body;
  await verify(s, orderId, pays(orderId).id);
  await Promise.all(Array.from({ length: 5 }, () => subscribe(s)));
  assert.equal((await subscribe(s)).status, 200);
  assert.equal(rz.created.length, 1);
});

test("browser, webhooks and replays race: settled once, every answer is success", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const p = pays(orderId);
  const results = await Promise.all([
    verify(s, orderId, p.id), captured(p), verify(s, orderId, p.id), captured(p),
    webhook("order.paid", { order: { entity: { id: orderId, amount: 5000 } } }), order(s),
  ]);
  assert.ok(results.slice(0, 5).every((r) => r.status === 200), JSON.stringify(results));
  clock("2027-07-05"); // a late replay must not buy another month
  await captured(p);
  assert.equal((await verify(s, orderId, p.id)).body.alreadyPaid, true);
  const d = await load(s);
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-07-01"));
  assert.equal(d.overdueOrders.length, 1);
  assert.equal(rz.refunds.length, 0);
});

test("checkout closed after paying: the webhook alone settles it; forged webhooks do not", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const p = pays(orderId);
  assert.equal((await captured(p, { secret: "wrong" })).status, 400);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-06-01"));
  rz.down = true;
  assert.equal((await captured(p, { eventId: "evt_retry" })).status, 500, "Razorpay will retry");
  rz.down = false;
  assert.equal((await captured(p, { eventId: "evt_retry" })).status, 200);
  assert.equal((await captured(p, { eventId: "evt_retry" })).body.duplicate, true);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

test("a payment that arrives when nothing is owed is refunded once", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  await Stockist.updateOne({ _id: s._id }, { $set: { maintenanceNextDueDate: day("2027-07-01") } }); // settled another way
  const p = pays(orderId);
  const [v] = await Promise.all([verify(s, orderId, p.id), captured(p)]);
  assert.equal(v.body.refunding, true);
  await captured(p);
  assert.deepEqual(rz.refunds.map((r) => [r.payment_id, r.amount, r.notes.reason]), [[p.id, 5000, "overdue_payment_not_due"]]);
  assert.equal((await StockistRefund.findOne({ paymentId: p.id })).status, "processed");
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

test("the account changing between read and write: nothing is overwritten, extra money goes back", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const p = pays(orderId);
  const original = Stockist.updateOne;
  let raced = false;
  Stockist.updateOne = async function (filter, ...rest) {
    if (!raced && filter.withheldPaymentIds) {
      raced = true; // another payment settles the account at the last moment
      await original.call(Stockist, { _id: s._id }, { $set: { maintenanceNextDueDate: day("2027-08-01") } });
    }
    return original.call(Stockist, filter, ...rest);
  };
  try {
    assert.equal((await verify(s, orderId, p.id)).body.refunding, true);
  } finally {
    Stockist.updateOne = original;
  }
  assert.equal(raced, true);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-08-01"));
  assert.equal(rz.refunds.length, 1);
});

// ------------------------------------------------- an existing subscription
test("no one-time payment while Razorpay may still collect the same month", async () => {
  const s = await stockist({ maintenanceSubscriptionId: "sub_x", maintenanceSubscriptionIds: ["sub_x"] });
  const set = (sub) => (rz.subs.sub_x = { id: "sub_x", plan_id: "plan_new_50", notes: { stockistId: String(s._id) }, ...sub });
  const june = secs(day("2027-06-01"));
  for (const sub of [
    { status: "authenticated", paid_count: 0, charge_at: june },
    { status: "active", paid_count: 1, charge_at: secs(day("2027-07-01")) },
    { status: "pending", paid_count: 1 },
    { status: "paused", paid_count: 1 },
  ]) {
    set(sub);
    assert.equal((await order(s)).status, 409, sub.status);
  }
  assert.equal(Object.keys(rz.orders).length, 0);
  set({ status: "halted", paid_count: 1 });
  await payNow(s);
  assert.equal((await subscribe(s)).status, 200);
  assert.equal(rz.subs.sub_x.status, "cancelled");
  assert.equal(rz.created[0].start_at, secs(day("2027-07-01")));
});

test("a never-authorised subscription whose date has passed is not offered again", async () => {
  const s = await stockist({ maintenanceSubscriptionId: "sub_y", maintenanceSubscriptionIds: ["sub_y"] });
  for (const start of [secs(day("2027-06-01")), undefined]) {
    rz.created.length = 0;
    await Stockist.updateOne({ _id: s._id }, { $set: { maintenanceNextDueDate: day("2027-06-01"), maintenanceSubscriptionId: "sub_y" }, $unset: { maintenanceReplacement: 1, overdueOrders: 1 } });
    rz.subs.sub_y = { id: "sub_y", status: "created", plan_id: "plan_new_50", paid_count: 0, start_at: start, charge_at: start, notes: { stockistId: String(s._id) } };
    assert.equal((await subscribe(s)).status, 409);
    await payNow(s);
    const r = await subscribe(s);
    assert.equal(r.status, 200);
    assert.notEqual(r.body.subscriptionId, "sub_y");
    assert.equal(rz.created[0].start_at, secs(day("2027-07-01")));
  }
});

test("a recurring charge for a month already paid once is refunded, not counted", async () => {
  const s = await stockist({ maintenanceSubscriptionId: "sub_z", maintenanceSubscriptionIds: ["sub_z"] });
  rz.subs.sub_z = { id: "sub_z", status: "halted", plan_id: "plan_new_50", paid_count: 0 };
  await payNow(s);
  const p = await recurringCharge(s, at("2027-06-12T10:00:00"), at("2027-07-12T00:00:00"));
  assert.deepEqual(rz.refunds.map((r) => r.payment_id), [p.id]);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

test("a due date that is not a 1st: auto-pay still starts on a 1st", async () => {
  const s = await stockist({ maintenanceNextDueDate: day("2027-07-10") });
  assert.equal((await subscribe(s)).status, 200);
  assert.equal(rz.created[0].start_at, secs(day("2027-08-01")));
  const d = await load(s);
  Object.assign(rz.subs[d.maintenanceSubscriptionId], { status: "authenticated" });
  clock("2027-07-12"); // the days in between are paid once
  await payNow(s);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-08-01"));
});

// ------------------------------------------------------- refunds and disputes
const refundEvent = (p, options) => {
  Object.assign(rz.payments[p.id], { amount_refunded: 5000, status: "refunded" });
  return webhook("refund.processed", { refund: { entity: { id: `rfnd_${(n += 1)}`, payment_id: p.id } } }, options);
};

test("refunding the one-time payment makes the month owed again; it can be paid again", async () => {
  const s = await stockist();
  const { p } = await payNow(s);
  await refundEvent(p);
  await refundEvent(p); // a second event, same fact
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-06-01"));
  assert.equal((await get(s, "/overdue/status")).payments[0].status, "refunded_or_disputed");
  await captured(p); // a replay cannot bring the month back
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-06-01"));
  assert.equal((await subscribe(s)).status, 409);
  const second = await payNow(s);
  assert.notEqual(second.p.order_id, p.order_id);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

test("a refund that arrives before the payment is settled grants nothing", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const p = pays(orderId);
  await refundEvent(p);
  assert.equal((await verify(s, orderId, p.id)).status, 400);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-06-01"));
});

test("a dispute suspends the month; winning restores it without adding a month", async () => {
  const s = await stockist();
  const { p } = await payNow(s);
  await subscribe(s);
  const dispute = (type, status) => {
    rz.disputes.disp_1 = { id: "disp_1", payment_id: p.id, amount: 5000, phase: "chargeback", status };
    return webhook(`payment.dispute.${type}`, { dispute: { entity: { id: "disp_1" } } });
  };
  await dispute("created", "open");
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-06-01"));
  assert.equal((await order(s)).status, 403, "no second charge while it is undecided");
  clock("2027-07-01");
  await recurringCharge(s, day("2027-07-01"), day("2027-08-01"));
  await dispute("won", "won");
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-08-01"));
});

test("a later refund takes back whole months, so due dates stay on the 1st", async () => {
  const s = await stockist();
  const { p } = await payNow(s);
  await subscribe(s);
  clock("2027-07-01");
  await recurringCharge(s, day("2027-07-01"), day("2027-08-01"));
  await refundEvent(p);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-07-01"));
});

// ------------------------------------------------------------- who it applies to
test("previous Rs.100 policy: no one-time payment; overdue auto-pay works as before", async () => {
  const s = await stockist({ billingPolicy: undefined, registrationFeeWaived: true });
  assert.equal((await order(s)).body.paymentRequired, false);
  assert.equal((await get(s, "/status")).overdue, null);
  assert.equal((await subscribe(s)).status, 200);
  assert.equal(rz.created[0].plan_id, "plan_old_100");
  assert.equal(rz.created[0].start_at, undefined);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2027-06-01"));
});

test("maintenance credit covers its months first", async () => {
  rz.payments.pay_reg = { id: "pay_reg", order_id: "order_reg", amount: 10000, currency: "INR", status: "captured" };
  const s = await stockist({
    billingPolicy: undefined, registrationFeeWaived: false, registrationPaymentId: "pay_reg",
    registrationOrderId: "order_reg", registrationOrderIds: ["order_reg"],
  });
  clock("2027-07-20"); // credit: 1 June and 1 July
  assert.equal((await order(s)).body.paymentRequired, false);
  clock("2027-08-10"); // first payment was due 1 August
  await payNow(s);
  const d = await load(s);
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-09-01"));
  assert.equal(d.maintenanceCredit.balancePaise, 0);
});

test("declined stockists cannot start a payment, but money already paid is settled", async () => {
  const s = await stockist();
  const { orderId } = (await order(s)).body;
  const p = pays(orderId);
  await Stockist.updateOne({ _id: s._id }, { $set: { status: "declined", declined: true } });
  assert.equal((await order(s)).status, 403);
  assert.equal((await subscribe(s)).status, 403);
  assert.equal((await captured(p)).status, 200);
  const d = await load(s);
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-07-01"));
  assert.equal(d.status, "declined");
  await assert.rejects(H.login(s, "stockist"), /403/);
});

test("blocked after grace, and paying restores sign-in", async () => {
  const s = await stockist(); // 10 June: grace ended on 8 June
  await assert.rejects(H.login(s, "stockist"), /overdue/);
  await payNow(s);
  await H.login(s, "stockist");
});

test("payments switched off: nothing is owed and no order is made", async () => {
  const s = await stockist();
  process.env.STOCKIST_PAYMENTS_ENABLED = "false";
  try {
    assert.equal((await order(s)).body.paymentRequired, false);
    assert.equal(Object.keys(rz.orders).length, 0);
  } finally {
    process.env.STOCKIST_PAYMENTS_ENABLED = "true";
  }
});

test("Razorpay unreachable: nothing is created or recorded", async () => {
  const s = await stockist();
  rz.down = true;
  assert.equal((await order(s)).status, 502);
  assert.equal((await load(s)).overdueOrders, undefined);
});

// ------------------------------------------------------------- the hosted page
// Runs the page's real script against the real endpoints, with a minimal DOM.
function openPage(s, checkout) {
  const el = () => ({ style: {}, children: [], textContent: "", appendChild(c) { this.children.push(c); }, set innerHTML(v) { this.children = []; } });
  const ids = { msg: el(), rows: el(), go: el() };
  let busy = 0;
  const token = issueStockistPaymentToken(s);
  const context = {
    location: { origin: "http://page.test", hash: `#t=${encodeURIComponent(token)}`, hostname: "page.test" },
    document: { getElementById: (id) => ids[id], createElement: el },
    setTimeout: () => {}, Date, JSON, Object, Error, Promise, decodeURIComponent,
    fetch: async (url, o) => {
      busy += 1;
      const r = await H.call(o.method, url.replace("http://page.test", ""), { token: o.headers.Authorization.slice(7), body: o.body && JSON.parse(o.body) });
      busy -= 1;
      return { ok: r.status < 400, json: async () => r.body };
    },
    Razorpay: function (opts) { this.on = () => {}; this.open = () => checkout(opts); },
  };
  vm.runInNewContext(renderStockistCheckoutPage("x").match(/<script nonce="x">([\s\S]*?)<\/script>/)[1], context);
  const settle = async () => {
    for (let quiet = 0; quiet < 3; quiet = busy ? 0 : quiet + 1) await new Promise((r) => setTimeout(r, 15));
  };
  const rows = () => Object.fromEntries(ids.rows.children.map((d) => d.children.map((c) => c.textContent)));
  return { ids, rows, settle, click: async () => { ids.go.onclick(); await settle(); } };
}

test("checkout page: cancel, pay, refresh, enable auto-pay, next payment date", async () => {
  const s = await stockist();
  let cancel = true;
  const shown = [];
  const checkout = (o) => {
    shown.push(o.description);
    if (cancel) return o.modal.ondismiss();
    if (o.order_id) {
      const p = pays(o.order_id);
      return o.handler({ razorpay_payment_id: p.id, razorpay_order_id: o.order_id, razorpay_signature: sign(o.order_id, p.id) });
    }
    rz.subs[o.subscription_id].status = "authenticated";
    rz.payments.pay_auth = { id: "pay_auth", status: "captured" };
    return o.handler({ razorpay_payment_id: "pay_auth", razorpay_subscription_id: o.subscription_id, razorpay_signature: sign("pay_auth", o.subscription_id) });
  };
  let page = openPage(s, checkout);
  await page.settle();
  // Everything is on the page before any payment: once now, then how much and when.
  assert.equal(page.rows()["One-time payment now"], "₹50");
  assert.match(page.rows()["Next recurring payment"], /^₹50 on 1 Jul\w* 2027$/);
  assert.match(page.ids.msg.textContent, /Pay ₹50 once now\. This does not start auto-pay\..*₹50 is charged on 1 Jul\w* 2027 and then on the 1st of every month/);
  assert.equal(page.rows()["Waived, nothing to pay"], undefined);
  assert.equal(page.ids.go.textContent, "Pay ₹50 once");
  await page.click();
  assert.equal(page.ids.msg.textContent, "Payment was cancelled.");
  assert.equal(page.ids.go.disabled, false);

  page = openPage(s, checkout); // refreshed
  await page.settle();
  cancel = false;
  await page.click();
  assert.match(page.ids.msg.textContent, /Overdue maintenance received/);
  assert.equal(page.rows()["One-time payment now"], undefined);

  page = openPage(s, checkout); // refreshed again: only auto-pay is left
  await page.settle();
  assert.equal(page.ids.go.textContent, "Set up auto-pay (₹50/month)");
  assert.match(page.ids.msg.textContent, /Enable auto-pay: ₹50 on 1 Jul\w* 2027 and then on the 1st of every month/);
  await page.click();
  assert.equal(shown.at(-2), "One-time overdue maintenance");
  assert.match(shown.at(-1), /^₹50 per month from 1 Jul\w* 2027$/);
  assert.match(page.ids.msg.textContent, /All set\. Next payment: 1 Jul\w* 2027/);
  assert.equal(Object.keys(rz.orders).length, 1);
  assert.equal(rz.created.length, 1);
  assert.equal(Object.values(rz.payments).filter((p) => p.order_id).length, 1);
});

test("checkout page names the waived months before payment", async () => {
  const s = await stockist();
  clock("2027-08-10");
  const page = openPage(s, () => {});
  await page.settle();
  assert.match(page.rows()["Waived, nothing to pay"], /^Jun\w* 2027, Jul\w* 2027$/);
  assert.match(page.rows()["Next recurring payment"], /^₹50 on 1 Sep\w* 2027$/);
});
