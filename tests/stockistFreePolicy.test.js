// New stockist billing policy: free registration, 4 calendar months free, then
// Rs.50/month; a previously paid Rs.100 registration fee becomes credit; existing
// Rs.100 subscribers are left alone. Real (throwaway) MongoDB, fake Razorpay.
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";
process.env.RAZORPAY_STOCKIST_PLAN_ID = "plan_old_100";
process.env.RAZORPAY_STOCKIST_NEW_PLAN_ID = "plan_new_50";
process.env.STOCKIST_PAYMENTS_ENABLED = "true";
process.env.STOCKIST_BILLING_START = "2000-01-01T00:00:00+05:30";
process.env.PAYMENT_RATE_LIMIT_MAX = "1000000";

const H = require("./helpers/mongoHarness");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// ---------------------------------------------------------- fake Razorpay
const rz = { payments: {}, subs: {}, invoices: {}, plans: {}, down: false, created: [], cancelled: [] };
const gone = () => Object.assign(new Error("not found"), { statusCode: 400 });
const pick = (bag, id) => {
  if (rz.down) throw new Error("ECONNRESET");
  if (!bag[id]) throw gone();
  return { ...bag[id] };
};
class FakeRazorpay {
  constructor() {
    this.plans = { fetch: async (id) => pick(rz.plans, id) };
    this.payments = { fetch: async (id) => pick(rz.payments, id) };
    this.invoices = {
      fetch: async (id) => pick(rz.invoices, id),
      all: async (q) => ({ items: Object.values(rz.invoices).filter((i) => i.sub === q.subscription_id && i.payment_id === q.payment_id) }),
    };
    this.subscriptions = {
      fetch: async (id) => pick(rz.subs, id),
      create: async (body) => {
        if (rz.down) throw new Error("ECONNRESET");
        const sub = { id: `sub_${rz.created.length + 1}`, status: "created", paid_count: 0, ...body, charge_at: body.start_at };
        rz.subs[sub.id] = sub;
        rz.created.push(body);
        return { ...sub };
      },
      cancel: async (id) => {
        rz.cancelled.push(id);
        return pick(rz.subs, id);
      },
    };
  }
}
require("razorpay");
require.cache[require.resolve("razorpay")].exports = FakeRazorpay;

const Stockist = require("../models/Stockist");
const billing = require("../config/stockistBilling");
const { settleCredit } = require("../services/stockistCreditService");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");
const { checkEnvironment } = require("../config/environment");

const at = (ist) => new Date(`${ist}+05:30`);
const day = (ist) => at(`${ist}T00:00:00`);
const DAY = 86400000;
const razorpay = () => new FakeRazorpay();

before(() =>
  H.start([
    ["/api/stockist-payment", require("../routes/stockistPayment")],
    ["/api/payment", require("../routes/payment")],
    ["/api/stockist", require("../routes/stockist")],
    ["/api/auth", require("../routes/auth")],
  ]),
);
after(() => H.stop());
beforeEach(() => {
  Object.assign(rz, { payments: {}, subs: {}, invoices: {}, down: false, created: [], cancelled: [] });
  rz.plans = {
    plan_old_100: { period: "monthly", interval: 1, item: { amount: 10000, currency: "INR" } },
    plan_new_50: { period: "monthly", interval: 1, item: { amount: 5000, currency: "INR" } },
  };
});

const load = (s) => Stockist.findById(s._id).lean();
const pay = (s) => issueStockistPaymentToken(s);
const subscribe = (s) => H.call("POST", "/api/stockist-payment/autopay/subscription", { token: pay(s) });
const status = async (s) => (await H.call("GET", "/api/stockist-payment/status", { token: pay(s) })).body.data;

let seq = 0;
// A stockist who paid the previous Rs.100 registration fee on `paidAt`.
async function payer(paidAt, extra = {}, payment = {}) {
  seq += 1;
  const paymentId = `pay_reg_${seq}`;
  const orderId = `order_reg_${seq}`;
  rz.payments[paymentId] = { id: paymentId, order_id: orderId, amount: 10000, currency: "INR", status: "captured", ...payment };
  return H.makeStockist({
    maintenanceRequired: true,
    registrationPaymentId: paymentId,
    registrationOrderId: orderId,
    registrationOrderIds: [orderId],
    registrationPaidAt: paidAt,
    maintenanceNextDueDate: billing.firstMaintenanceDue(paidAt),
    ...extra,
  });
}
const fresh = (registeredAt, extra = {}) =>
  H.makeStockist({
    maintenanceRequired: true,
    registrationFeeWaived: true,
    registrationPaidAt: registeredAt,
    billingPolicy: "free4_50",
    maintenanceNextDueDate: billing.maintenanceDate(registeredAt),
    ...extra,
  });

test("four calendar months in IST: example, month ends, leap years, late-night signups", () => {
  const due = (reg, n) => billing.maintenanceDate(at(reg), n);
  assert.deepEqual(due("2027-01-10T10:00:00"), day("2027-05-10"));
  assert.deepEqual(due("2027-10-31T10:00:00"), day("2028-02-29"), "leap year, clamped");
  assert.deepEqual(due("2027-10-31T10:00:00", 1), day("2028-03-31"), "no drift to the 29th");
  assert.deepEqual(due("2026-10-31T10:00:00"), day("2027-02-28"), "not a leap year");
  assert.deepEqual(due("2028-02-29T10:00:00"), day("2028-06-29"));
  // 00:30 IST is still the previous day in UTC: the IST date is what counts.
  assert.deepEqual(due("2027-01-10T00:30:00"), day("2027-05-10"));
  assert.deepEqual(due("2027-01-09T23:59:00"), day("2027-05-09"));
});

test("nothing is charged before the billing start, even if the free months end earlier", () => {
  process.env.STOCKIST_BILLING_START = "2027-04-01T00:00:00+05:30";
  try {
    assert.deepEqual(billing.maintenanceDate(at("2026-09-15T12:00:00")), day("2027-04-01"));
    assert.deepEqual(billing.maintenanceDate(at("2026-09-15T12:00:00"), 2), day("2027-06-01"));
    assert.deepEqual(billing.maintenanceDate(at("2027-01-10T12:00:00")), day("2027-05-10"));
  } finally {
    process.env.STOCKIST_BILLING_START = "2000-01-01T00:00:00+05:30";
  }
});

test("free period: not due, not blocked, and the subscription cannot charge early", async () => {
  const s = await fresh(new Date());
  const freeEnd = billing.maintenanceDate(s.registrationPaidAt);
  assert.equal(billing.getBillingState(s, new Date(freeEnd - DAY)).inGrace, false);
  assert.equal(billing.getBillingState(s, new Date(freeEnd - DAY)).blocked, false);
  assert.equal(billing.getBillingState(s, new Date(freeEnd.getTime() + 3 * DAY)).inGrace, true);
  assert.equal(billing.getBillingState(s, new Date(freeEnd.getTime() + 8 * DAY)).blocked, true);

  const r = await subscribe(s);
  assert.equal(r.status, 200);
  assert.equal(r.body.amount, 5000);
  assert.equal(rz.created.length, 1);
  assert.equal(rz.created[0].plan_id, "plan_new_50");
  assert.equal(rz.created[0].start_at, freeEnd.getTime() / 1000);
});

test("client fields cannot change the price, plan or first charge date", async () => {
  const s = await fresh(new Date());
  const r = await H.call("POST", "/api/stockist-payment/autopay/subscription", {
    token: pay(s),
    body: { plan_id: "plan_old_100", amount: 100, start_at: 1, maintenanceCredit: { balancePaise: 999999 } },
  });
  assert.equal(r.status, 200);
  assert.equal(rz.created[0].plan_id, "plan_new_50");
  assert.equal(rz.created[0].start_at, billing.maintenanceDate(s.registrationPaidAt).getTime() / 1000);
  assert.equal((await load(s)).maintenanceCredit, undefined);
});

test("repeated and concurrent set-up requests create one subscription", async () => {
  const s = await fresh(new Date());
  await Promise.all([subscribe(s), subscribe(s), subscribe(s)]);
  await subscribe(s);
  assert.equal(rz.created.length, 1);
  assert.equal((await load(s)).maintenanceSubscriptionIds.length, 1);
});

test("the new plan is refused unless it really is Rs.50 monthly and separate", async () => {
  const s = await fresh(new Date());
  // A plan id not seen before, so nothing is remembered from earlier tests.
  process.env.RAZORPAY_STOCKIST_NEW_PLAN_ID = "plan_wrong";
  rz.plans.plan_wrong = { period: "monthly", interval: 1, item: { amount: 10000, currency: "INR" } };
  try {
    assert.equal((await subscribe(s)).status, 503);
    for (const bad of ["", "plan_old_100", "plan_missing"]) {
      process.env.RAZORPAY_STOCKIST_NEW_PLAN_ID = bad;
      assert.equal((await subscribe(s)).status, 503, bad);
    }
  } finally {
    process.env.RAZORPAY_STOCKIST_NEW_PLAN_ID = "plan_new_50";
  }
  assert.equal(rz.created.length, 0);
});

test("preflight reports a missing or shared new plan id", () => {
  const base = { MONGODB_URI: "x", STOCKIST_PAYMENTS_ENABLED: "true", RAZORPAY_STOCKIST_PLAN_ID: "a" };
  const problems = (env) => checkEnvironment(env).deployProblems.filter((p) => p.includes("STOCKIST"));
  assert.equal(problems(base).length, 1);
  assert.equal(problems({ ...base, RAZORPAY_STOCKIST_NEW_PLAN_ID: "a" }).length, 1);
  assert.equal(problems({ ...base, RAZORPAY_STOCKIST_NEW_PLAN_ID: "b" }).length, 0);
});

test("verified Rs.100 payment: Rs.100 credit, two adjustments, then the first payment", async () => {
  const s = await payer(at("2027-01-10T11:00:00"));
  const original = rz.payments[s.registrationPaymentId];
  // Correct before anything is recorded.
  assert.deepEqual(billing.getBillingState(s, day("2027-05-20")).dueDate, day("2027-07-10"));
  assert.equal(billing.getBillingState(s, day("2027-07-01")).blocked, false);

  const run = async (now) => (await settleCredit(await Stockist.findById(s._id), razorpay, now)).stockist;
  let d = await run(day("2027-05-09"));
  assert.equal(d.maintenanceCredit.balancePaise, 10000, "nothing is used during the free months");
  assert.equal(d.billingPolicy, "free4_50");
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-07-10"));

  d = await run(day("2027-05-10"));
  assert.equal(d.maintenanceCredit.balancePaise, 5000);
  d = await run(day("2027-06-10"));
  d = await run(day("2027-08-01")); // repeating changes nothing
  assert.equal(d.maintenanceCredit.balancePaise, 0);
  assert.deepEqual(
    d.maintenanceCredit.entries.map((e) => [e.type, e.amountPaise]),
    [["grant", 10000], ["debit", 5000], ["debit", 5000]],
  );
  // The original payment record is untouched and nothing was refunded.
  assert.equal(d.registrationPaymentId, s.registrationPaymentId);
  assert.equal(d.registrationPaidAt.getTime(), s.registrationPaidAt.getTime());
  assert.equal(rz.payments[s.registrationPaymentId], original);
});

test("concurrent settling grants and adjusts once", async () => {
  const s = await payer(at("2027-01-10T11:00:00"));
  const doc = await Stockist.findById(s._id);
  await Promise.all(Array.from({ length: 6 }, () => settleCredit(doc, razorpay, day("2027-08-01"))));
  await Promise.all(Array.from({ length: 6 }, async () => settleCredit(await Stockist.findById(s._id), razorpay, day("2027-08-01"))));
  const d = await load(s);
  assert.equal(d.maintenanceCredit.balancePaise, 0);
  assert.equal(d.maintenanceCredit.entries.length, 3);
});

test("credit holder is subscribed to the Rs.50 plan from the first actual payment date", async () => {
  const s = await payer(new Date());
  const r = await subscribe(s);
  assert.equal(r.status, 200);
  assert.equal(rz.created[0].plan_id, "plan_new_50");
  assert.equal(rz.created[0].start_at, billing.maintenanceDate(s.registrationPaidAt, 2).getTime() / 1000);
  const data = await status(s);
  assert.equal(data.maintenanceFee, 50);
  assert.equal(data.credit.remaining, 100);
  assert.equal(data.credit.schedule.length, 2);
  assert.equal(new Date(data.firstPaymentDate).getTime(), billing.maintenanceDate(s.registrationPaidAt, 2).getTime());
});

test("unverified registration payments never create credit", async () => {
  for (const bad of [{ status: "failed" }, { amount: 100 }, { currency: "USD" }, { amount_refunded: 10000 }, { order_id: "order_other" }]) {
    const s = await payer(new Date(), {}, bad);
    await status(s);
    const d = await load(s);
    assert.equal(d.billingPolicy, undefined, JSON.stringify(bad));
    assert.equal(d.maintenanceCredit.rejected, true);
    assert.equal(billing.creditSummary(d), null);
    assert.equal(billing.monthlyFeePaise(d), 10000);
  }
  // Waived, never paid, refunded and disputed accounts get nothing either.
  const waived = await payer(new Date(), { registrationFeeWaived: true });
  const noPayment = await payer(new Date(), { registrationPaymentId: undefined });
  const withheld = await payer(new Date(), {});
  await Stockist.updateOne({ _id: withheld._id }, { $set: { withheldPaymentIds: [withheld.registrationPaymentId] } });
  for (const s of [waived, noPayment, withheld]) {
    await status(s);
    assert.equal((await load(s)).maintenanceCredit, undefined);
  }
});

test("Razorpay being unreachable records nothing and creates nothing", async () => {
  const s = await payer(new Date());
  rz.down = true;
  assert.equal((await subscribe(s)).status, 502);
  assert.equal(rz.created.length, 0);
  assert.equal((await load(s)).maintenanceCredit, undefined);
  rz.down = false;
  await status(s);
  assert.equal((await load(s)).maintenanceCredit.balancePaise, 10000);
});

test("existing Rs.100 subscriber: record, subscription, plan and dates are unchanged", async () => {
  const s = await payer(at("2027-01-10T11:00:00"), {
    maintenanceSubscriptionId: "sub_old",
    maintenanceSubscriptionIds: ["sub_old"],
    maintenanceAutopay: "authorized",
    maintenanceNextDueDate: new Date(Date.now() + 20 * DAY),
  });
  rz.subs.sub_old = { id: "sub_old", plan_id: "plan_old_100", status: "active", paid_count: 3, notes: { stockistId: String(s._id) } };
  const before_ = await load(s);

  const data = await status(s);
  assert.equal(data.maintenanceFee, 100);
  assert.equal(data.credit.state, "on_hold");
  assert.equal(data.credit.remaining, 100);
  const r = await subscribe(s);
  assert.equal(r.body.alreadyAuthorized, true);

  const after_ = await load(s);
  for (const k of ["maintenanceSubscriptionId", "maintenanceSubscriptionIds", "maintenanceNextDueDate", "billingPolicy", "maintenanceCredit"]) {
    assert.deepEqual(after_[k], before_[k], k);
  }
  assert.equal(rz.created.length, 0);
  assert.equal(rz.cancelled.length, 0);
});

// ------------------------------------------------------------ Rs.50 charges
const sign = (raw) => crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest("hex");
async function webhook(event) {
  // The harness parses JSON without keeping the raw bytes, so call the handler.
  const controller = require("../controllers/stockistPaymentController");
  return controller.handleWebhookEvent(event);
}
async function charged(s, paymentId, { amount = 5000, createdAt = new Date(), periodEnd }) {
  const id = `inv_${paymentId}`;
  rz.payments[paymentId] = { id: paymentId, status: "captured", amount, currency: "INR", invoice_id: id, created_at: Math.floor(createdAt / 1000) };
  rz.invoices[id] = { id, sub: s.maintenanceSubscriptionId, payment_id: paymentId, status: "paid", amount_paid: amount, currency: "INR", billing_end: Math.floor(periodEnd / 1000) };
  return webhook({
    event: "subscription.charged",
    payload: { subscription: { entity: { id: s.maintenanceSubscriptionId } }, payment: { entity: { id: paymentId } } },
  });
}

test("first Rs.50 charge moves the due date once; duplicates and Rs.100 amounts do not", async () => {
  const registeredAt = new Date(Date.now() - 130 * DAY); // free months are over
  const s = await fresh(registeredAt, { maintenanceSubscriptionId: "sub_new", maintenanceSubscriptionIds: ["sub_new"] });
  const periodEnd = billing.maintenanceDate(registeredAt, 1);
  const wrong = await charged(s, "pay_100", { amount: 10000, periodEnd });
  assert.equal(wrong.ok, false);
  for (let i = 0; i < 3; i++) assert.equal((await charged(s, "pay_50", { periodEnd })).ok, true);
  const d = await load(s);
  assert.deepEqual(d.maintenancePaymentIds, ["pay_50"]);
  assert.equal(d.maintenanceNextDueDate.getTime(), Math.floor(periodEnd / 1000) * 1000);
});

test("failed payments: grace period then block, as before", async () => {
  const registeredAt = new Date(Date.now() - 200 * DAY);
  const due = new Date(Date.now() - 3 * DAY);
  const s = await fresh(registeredAt, { maintenanceNextDueDate: due, maintenanceSubscriptionId: "sub_f", maintenanceSubscriptionIds: ["sub_f"] });
  rz.subs.sub_f = { id: "sub_f", status: "halted", notes: { stockistId: String(s._id) } };
  await webhook({ event: "subscription.halted", payload: { subscription: { entity: { id: "sub_f" } } } });
  const d = await load(s);
  assert.equal(d.maintenanceAutopay, "halted");
  assert.equal(billing.getBillingState(d).inGrace, true);
  assert.equal(billing.getBillingState(d, new Date(due.getTime() + 8 * DAY)).blocked, true);
});

test("signed-in billing: stockists see their own, with a set-up token only when useful", async () => {
  const s = await fresh(new Date());
  const { accessToken } = await H.login(s, "stockist");
  const r = await H.call("GET", "/api/stockist/me/billing", { token: accessToken });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.maintenanceFee, 50);
  assert.equal(r.body.data.registrationFee, 0);
  assert.equal(r.body.data.credit, null);
  assert.ok(r.body.paymentToken);
  assert.equal((await H.call("GET", "/api/stockist/me/billing")).status, 401);
  const owner = await H.makeOwner();
  const ownerLogin = await H.login(owner, "medicalOwner");
  assert.equal((await H.call("GET", "/api/stockist/me/billing", { token: ownerLogin.accessToken })).status, 403);
});

test("register free, admin approves, stockist signs in and is not asked to pay", async () => {
  const { issueAccessToken } = require("../utils/tokenService");
  const admin = await H.makeOwner({ role: "admin" });
  const token = issueAccessToken({ userId: String(admin._id), email: admin.email, role: "admin" });
  const email = `signup-${process.pid}@example.com`;
  const reg = await H.call("POST", "/api/stockist/register", {
    body: { name: "New Distributors", phone: "9123456780", email, password: H.PASSWORD },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.paymentRequired, false);
  assert.equal(reg.body.paymentToken, undefined);

  const id = reg.body.data._id;
  assert.equal((await H.call("PATCH", `/api/stockist/${id}/approve`, { token })).status, 200);
  await H.login({ email }, "stockist");
  const saved = await Stockist.findById(id).lean();
  assert.equal(saved.billingPolicy, "free4_50");
  assert.equal(saved.maintenanceNextDueDate.getTime(), billing.maintenanceDate(saved.registrationPaidAt).getTime());
  assert.equal(rz.created.length, 0);
});

test("credit changes leave an audit trail: who, whom, how much, why and which payment", async () => {
  const { flushEvents } = require("../utils/eventLog");
  const EventLog = require("../models/EventLog");
  const paid = at("2026-10-15T10:00:00");
  const good = await payer(paid);
  const bad = await payer(paid, {}, { amount_refunded: 10000 });
  const [goodId, badId] = [good.registrationPaymentId, bad.registrationPaymentId];
  const later = at("2027-02-15T00:00:00"); // the first credited month
  for (const s of [good, bad]) await settleCredit(await Stockist.findById(s._id), razorpay, later);
  await settleCredit(await Stockist.findById(good._id), razorpay, later);
  await flushEvents();

  const trail = async (s) =>
    (await EventLog.find({ userId: s._id }).sort({ createdAt: 1, _id: 1 }).lean()).map(({ eventType, metadata, createdAt }) => {
      assert.ok(createdAt);
      assert.equal(metadata.actor, "system");
      assert.equal(metadata.stockistId, String(s._id));
      return [eventType, metadata.amountPaise, metadata.reason, metadata.reference, metadata.paymentId];
    });
  assert.deepEqual(await trail(good), [
    ["stockist_credit_granted", 10000, "verified_registration_fee", `grant:${goodId}`, goodId],
    ["stockist_credit_applied", 5000, "monthly_maintenance", "debit:0", goodId],
  ]);
  assert.deepEqual(await trail(bad), [["stockist_credit_refused", 0, "payment_refunded", badId, badId]]);
});
