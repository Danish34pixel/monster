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
const rz = { payments: {}, subs: {}, invoices: {}, plans: {}, down: false, created: [], cancelled: [], refunded: [], nextId: 0 };
const gone = () => Object.assign(new Error("not found"), { statusCode: 400 });
const pick = (bag, id) => {
  if (rz.down) throw new Error("ECONNRESET");
  if (!bag[id]) throw gone();
  return { ...bag[id] };
};
class FakeRazorpay {
  constructor() {
    this.plans = { fetch: async (id) => pick(rz.plans, id) };
    this.payments = {
      fetch: async (id) => pick(rz.payments, id),
      fetchMultipleRefund: async (id) => ({ items: rz.refunded.filter((r) => r.payment_id === id) }),
      refund: async (id, { amount }) => {
        const refund = { id: `rfnd_${id}`, payment_id: id, amount, status: "processed" };
        rz.refunded.push(refund);
        return refund;
      },
    };
    this.invoices = {
      fetch: async (id) => pick(rz.invoices, id),
      all: async (q) => ({ items: Object.values(rz.invoices).filter((i) => i.sub === q.subscription_id && i.payment_id === q.payment_id) }),
    };
    this.subscriptions = {
      fetch: async (id) => pick(rz.subs, id),
      create: async (body) => {
        if (rz.down) throw new Error("ECONNRESET");
        const sub = { id: `sub_${(rz.nextId += 1)}`, status: "created", paid_count: 0, ...body, charge_at: body.start_at };
        rz.subs[sub.id] = sub;
        rz.created.push(body);
        return { ...sub };
      },
      cancel: async (id) => {
        rz.cancelled.push(id);
        if (rz.subs[id]) rz.subs[id].status = "cancelled";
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
  Object.assign(rz, { payments: {}, subs: {}, invoices: {}, down: false, created: [], cancelled: [], refunded: [] });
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

test("four calendar months in IST, then the next 1st (details: stockistFirstPaymentDate.test.js)", () => {
  const due = (reg, n) => billing.maintenanceDate(at(reg), n);
  assert.deepEqual(due("2027-01-10T10:00:00"), day("2027-06-01"));
  assert.deepEqual(due("2027-10-31T10:00:00"), day("2028-03-01"), "complete 29 Feb 2028");
  assert.deepEqual(due("2027-10-31T10:00:00", 1), day("2028-04-01"));
  assert.deepEqual(due("2026-10-31T10:00:00"), day("2027-03-01"), "complete 28 Feb 2027");
  assert.deepEqual(due("2028-02-29T10:00:00"), day("2028-07-01"));
});

test("nothing is charged before the billing start, even if the free months end earlier", () => {
  process.env.STOCKIST_BILLING_START = "2027-04-01T00:00:00+05:30";
  try {
    assert.deepEqual(billing.maintenanceDate(at("2026-09-15T12:00:00")), day("2027-04-01"));
    assert.deepEqual(billing.maintenanceDate(at("2026-09-15T12:00:00"), 2), day("2027-06-01"));
    assert.deepEqual(billing.maintenanceDate(at("2027-01-10T12:00:00")), day("2027-06-01"));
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
  assert.deepEqual(billing.getBillingState(s, day("2027-05-20")).dueDate, day("2027-08-01"));
  assert.equal(billing.getBillingState(s, day("2027-08-01")).inGrace, false);
  assert.equal(billing.getBillingState(s, at("2027-08-01T00:00:01")).inGrace, true);

  const run = async (now) => (await settleCredit(await Stockist.findById(s._id), razorpay, now)).stockist;
  let d = await run(at("2027-05-31T23:59:59"));
  assert.equal(d.maintenanceCredit.balancePaise, 10000, "nothing is used before 1 June");
  assert.equal(d.billingPolicy, "free4_50");
  assert.deepEqual(d.maintenanceNextDueDate, day("2027-08-01"));

  d = await run(day("2027-06-01"));
  assert.equal(d.maintenanceCredit.balancePaise, 5000);
  d = await run(at("2027-06-30T23:59:59"));
  assert.equal(d.maintenanceCredit.balancePaise, 5000, "the second month is not used early");
  d = await run(day("2027-07-01"));
  d = await run(day("2027-08-01")); // repeating changes nothing
  assert.equal(d.maintenanceCredit.balancePaise, 0);
  assert.deepEqual(
    d.maintenanceCredit.entries.map((e) => [e.type, e.amountPaise]),
    [["grant", 10000], ["debit", 5000], ["debit", 5000]],
  );
  assert.deepEqual(d.maintenanceCredit.entries.slice(1).map((e) => e.at), [day("2027-06-01"), day("2027-07-01")]);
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
  const registeredAt = new Date(Date.now() - 160 * DAY); // the first payment date has passed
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
  const later = at("2027-03-01T00:00:00"); // the first credited month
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

// -------------------------------------- first payment date across the whole flow
// These use fixed dates far in the future so the result never depends on today.
const isFirstIST = (d) => {
  const ist = new Date(new Date(d).getTime() + billing.IST_OFFSET_MS);
  return ist.getUTCDate() === 1 && ist.getTime() % DAY === 0;
};
const REG = "2091-01-10T10:00:00"; // four months complete 10 May 2091
const DUE = day("2091-06-01");
const secs = (d) => d.getTime() / 1000;

test("start_at, due date and billing summary all give the same 1st of the month", async () => {
  const s = await fresh(at(REG));
  assert.equal((await subscribe(s)).status, 200);
  assert.equal(rz.created[0].start_at, secs(DUE));
  assert.deepEqual((await load(s)).maintenanceNextDueDate, DUE);
  const data = await status(s);
  for (const k of ["freeUntil", "firstPaymentDate", "maintenanceNextDueDate"]) assert.deepEqual(new Date(data[k]), DUE, k);
});

test("a date saved under the earlier same-day rule is read as the next 1st and never rewritten", async () => {
  const old = day("2091-05-10");
  const s = await fresh(at(REG), { maintenanceNextDueDate: old });
  assert.deepEqual(billing.getBillingState(s, at("2091-05-25T12:00:00")).dueDate, DUE);
  assert.equal(billing.getBillingState(s, at("2091-05-25T12:00:00")).blocked, false, "the old date would have blocked on 17 May");
  assert.deepEqual(new Date((await status(s)).maintenanceNextDueDate), DUE);
  await subscribe(s);
  assert.equal(rz.created[0].start_at, secs(DUE));
  assert.deepEqual((await load(s)).maintenanceNextDueDate, old, "the record is unchanged");
});

test("credited months fall on two 1sts and auto-pay starts on the third", async () => {
  const s = await payer(at(REG));
  await subscribe(s);
  assert.equal(rz.created[0].start_at, secs(day("2091-08-01")));
  const data = await status(s);
  assert.deepEqual(data.credit.schedule.map((e) => new Date(e.date)), [DUE, day("2091-07-01")]);
  assert.deepEqual(new Date(data.firstPaymentDate), day("2091-08-01"));
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2091-08-01"));
});

test("an unpaid subscription dated by the earlier rule is replaced, and only then cancelled", async () => {
  for (const was of ["created", "authenticated"]) {
    Object.assign(rz, { subs: {}, created: [], cancelled: [] });
    const s = await fresh(at(REG), {
      maintenanceNextDueDate: day("2091-05-10"),
      maintenanceSubscriptionId: "sub_early",
      maintenanceSubscriptionIds: ["sub_early"],
    });
    const notes = { stockistId: String(s._id) };
    const early = secs(day("2091-05-10"));
    rz.subs.sub_early = { id: "sub_early", plan_id: "plan_new_50", status: was, paid_count: 0, start_at: early, charge_at: early, notes };
    const r = await subscribe(s);
    const id = r.body.subscriptionId;
    assert.notEqual(id, "sub_early", was);
    assert.equal(rz.created[0].start_at, secs(DUE));
    assert.equal(rz.cancelled.length, 0, "the old one stays until the new one is authorised");

    rz.subs[id].status = "authenticated";
    await webhook({ event: "subscription.authenticated", payload: { subscription: { entity: { id, notes } } } });
    const d = await load(s);
    assert.equal(d.maintenanceSubscriptionId, id, was);
    assert.equal(d.maintenanceReplacement.status, "completed");
    assert.deepEqual(rz.cancelled, ["sub_early"]);
    assert.equal(rz.created.length, 1);
  }
});

test("a correctly dated or already paid Rs.50 subscription is not replaced", async () => {
  const s = await fresh(at(REG), { maintenanceSubscriptionId: "sub_ok", maintenanceSubscriptionIds: ["sub_ok"] });
  const notes = { stockistId: String(s._id) };
  for (const sub of [
    { paid_count: 0, start_at: secs(DUE), charge_at: secs(DUE) },
    { paid_count: 1, start_at: secs(day("2091-05-10")), charge_at: secs(day("2091-05-10")) },
  ]) {
    rz.subs.sub_ok = { id: "sub_ok", plan_id: "plan_new_50", status: "active", notes, ...sub };
    assert.equal((await subscribe(s)).body.alreadyAuthorized, true);
  }
  assert.equal(rz.created.length, 0);
  assert.equal(rz.cancelled.length, 0);
});

test("charges: too early is refused, the first and later ones keep the due date on the 1st", async () => {
  const s = await fresh(at(REG), { maintenanceSubscriptionId: "sub_c", maintenanceSubscriptionIds: ["sub_c"] });
  const early = await charged(s, "pay_early", { createdAt: day("2091-05-10"), periodEnd: day("2091-06-10") });
  assert.equal(early.early, true);
  assert.deepEqual(rz.refunded.map((r) => [r.payment_id, r.amount]), [["pay_early", 5000]]);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, DUE);
  for (const [n, from, to] of [[1, "2091-06-01", "2091-07-01"], [2, "2091-07-01", "2091-08-01"], [3, "2091-08-01", "2091-09-01"]]) {
    await charged(s, `pay_m${n}`, { createdAt: day(from), periodEnd: day(to) });
    const d = await load(s);
    assert.deepEqual(d.maintenanceNextDueDate, day(to));
    assert.ok(isFirstIST(d.maintenanceNextDueDate));
  }
});

test("a charge during the credited months is refused as early", async () => {
  const s = await payer(at(REG));
  await status(s); // records the credit
  await Stockist.updateOne({ _id: s._id }, { $set: { maintenanceSubscriptionId: "sub_cr", maintenanceSubscriptionIds: ["sub_cr"] } });
  const d = await load(s);
  assert.equal((await charged(d, "pay_credit_month", { createdAt: DUE, periodEnd: day("2091-07-01") })).early, true);
  assert.equal((await charged(d, "pay_first", { createdAt: day("2091-08-01"), periodEnd: day("2091-09-01") })).early, undefined);
  assert.deepEqual((await load(s)).maintenanceNextDueDate, day("2091-09-01"));
});

// KNOWN LIMIT, see docs/NEW_STOCKIST_FIRST_PAYMENT_DATE_FIX.md: an overdue month is
// collected at once, so Razorpay's cycle then follows the day auto-pay was set up.
test("auto-pay set up after the due date charges the overdue month immediately", async () => {
  const s = await fresh(new Date(Date.now() - 200 * DAY));
  await subscribe(s);
  assert.equal(rz.created.length, 1);
  assert.equal(rz.created[0].start_at, undefined);
});

test("the overdue sign-in reply and the billing audit use the same first payment date", async () => {
  // Registered 200 days ago with a due date saved by the earlier rule.
  const registeredAt = new Date(Date.now() - 200 * DAY);
  const s = await fresh(registeredAt, { maintenanceNextDueDate: billing.addCalendarMonthsIST(registeredAt, 4) });
  const r = await H.call("POST", "/api/auth/login", { body: { email: s.email, password: H.PASSWORD, role: "stockist" } });
  assert.equal(r.status, 403);
  assert.equal(r.body.accountStatus, "maintenance_overdue");
  assert.ok(isFirstIST(r.body.maintenanceNextDueDate));
  assert.equal(new Date(r.body.maintenanceNextDueDate).getTime(), billing.maintenanceDate(registeredAt).getTime());

  const { classify } = require("../scripts/lib/billingAudit");
  const future = await fresh(at(REG), { maintenanceSubscriptionId: "sub_audit", maintenanceSubscriptionIds: ["sub_audit"] });
  for (const [start, action] of [[day("2091-05-10"), "replace"], [DUE, "ok"]]) {
    rz.subs.sub_audit = { id: "sub_audit", plan_id: "plan_new_50", status: "authenticated", paid_count: 0, charge_at: secs(start) };
    assert.equal((await classify(future, razorpay())).action, action);
  }
});
