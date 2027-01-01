// First payment date of a new stockist: four full calendar months free (IST), then
// the next 1st of a month, then every 1st. Expected dates are written out by hand
// from the business rule. Pure date rules; the flow is in stockistFreePolicy.test.js.
process.env.STOCKIST_BILLING_START = "2000-01-01T00:00:00+05:30";
process.env.STOCKIST_PAYMENTS_ENABLED = "true";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const billing = require("../config/stockistBilling");

const at = (ist) => new Date(`${ist}+05:30`);
const day = (ist) => at(`${ist}T00:00:00`);
const due = (ist, n) => billing.maintenanceDate(at(ist), n);

function check(rows) {
  for (const [registered, complete, first] of rows) {
    const reg = registered.includes("T") ? registered : `${registered}T10:00:00`;
    assert.deepEqual(billing.addCalendarMonthsIST(at(reg), 4), day(complete), `${registered}: four months complete`);
    assert.deepEqual(due(reg), day(first), `${registered}: first payment`);
  }
}

test("the examples in the business requirement", () => {
  check([
    ["2027-01-01", "2027-05-01", "2027-05-01"],
    ["2027-01-10", "2027-05-10", "2027-06-01"],
    ["2027-01-15", "2027-05-15", "2027-06-01"],
    ["2027-01-28", "2027-05-28", "2027-06-01"],
    ["2027-02-01", "2027-06-01", "2027-06-01"],
    ["2027-10-31", "2028-02-29", "2028-03-01"],
  ]);
});

test("registered on the last day of a month, including both kinds of February", () => {
  check([
    ["2027-01-31", "2027-05-31", "2027-06-01"],
    ["2027-05-31", "2027-09-30", "2027-10-01"],
    ["2026-10-31", "2027-02-28", "2027-03-01"], // not a leap year
    ["2026-10-28", "2027-02-28", "2027-03-01"],
    ["2027-10-29", "2028-02-29", "2028-03-01"], // leap year
    ["2027-02-28", "2027-06-28", "2027-07-01"],
    ["2028-02-29", "2028-06-29", "2028-07-01"],
  ]);
});

test("December to January and other year changes", () => {
  check([
    ["2026-12-31", "2027-04-30", "2027-05-01"],
    ["2027-01-01", "2027-05-01", "2027-05-01"],
    ["2027-08-31", "2027-12-31", "2028-01-01"],
    ["2027-09-01", "2028-01-01", "2028-01-01"],
    ["2027-09-02", "2028-01-02", "2028-02-01"],
  ]);
});

test("the IST date counts, not the UTC date", () => {
  check([
    ["2027-01-10T00:30:00", "2027-05-10", "2027-06-01"],
    ["2027-02-01T00:30:00", "2027-06-01", "2027-06-01"], // 31 January in UTC
    ["2027-02-01T00:00:00", "2027-06-01", "2027-06-01"],
    ["2027-01-31T23:59:59.999", "2027-05-31", "2027-06-01"],
    ["2027-01-01T00:00:00", "2027-05-01", "2027-05-01"],
    ["2026-12-31T23:59:59.999", "2027-04-30", "2027-05-01"],
    ["2027-01-01T23:59:59.999", "2027-05-01", "2027-05-01"], // the whole of the 1st counts as the 1st
    ["2027-01-02T00:00:00", "2027-05-02", "2027-06-01"], // one millisecond later
  ]);
});

test("for every day of eight years: a 1st at 00:00 IST, at most a month after completion, never before it", () => {
  for (let t = day("2024-01-01").getTime(); t < day("2032-01-01").getTime(); t += 86400000) {
    for (const reg of [new Date(t), new Date(t + 86399999)]) {
      const complete = billing.addCalendarMonthsIST(reg, 4);
      const first = billing.maintenanceDate(reg);
      const ist = new Date(first.getTime() + 19800000);
      assert.match(ist.toISOString(), /-01T00:00:00\.000Z$/, reg.toISOString());
      assert.ok(first >= complete, reg.toISOString());
      assert.ok(first - complete < 31 * 86400000, reg.toISOString());
    }
  }
});

test("later payments are on consecutive 1sts", () => {
  const expected = ["2028-03-01", "2028-04-01", "2028-05-01", "2028-06-01", "2028-07-01", "2028-08-01", "2028-09-01",
    "2028-10-01", "2028-11-01", "2028-12-01", "2029-01-01", "2029-02-01", "2029-03-01"];
  assert.deepEqual(expected.map((_, n) => due("2027-10-31T10:00:00", n)), expected.map(day));
});

test("billing start later than, equal to and earlier than the end of the free months", () => {
  process.env.STOCKIST_BILLING_START = "2027-08-01T00:00:00+05:30";
  try {
    assert.deepEqual(due("2027-01-10T10:00:00"), day("2027-08-01"));
    assert.deepEqual(due("2027-01-10T10:00:00", 1), day("2027-09-01"));
    assert.deepEqual(due("2027-04-01T10:00:00"), day("2027-08-01"));
    assert.deepEqual(due("2027-04-02T10:00:00"), day("2027-09-01"));
  } finally {
    process.env.STOCKIST_BILLING_START = "2000-01-01T00:00:00+05:30";
  }
});

test("grace starts after the 1st and blocking follows seven days later", () => {
  const s = { maintenanceRequired: true, registrationFeeStatus: "paid", registrationFeeWaived: true, billingPolicy: "free4_50", registrationPaidAt: at("2027-01-10T10:00:00") };
  // Right date whether it is stored correctly, stored by the earlier rule, or missing.
  for (const stored of [day("2027-06-01"), day("2027-05-10"), null]) {
    const state = (ist) => {
      const { dueDate, inGrace, blocked } = billing.getBillingState({ ...s, maintenanceNextDueDate: stored }, at(ist));
      assert.deepEqual(dueDate, day("2027-06-01"));
      return [inGrace, blocked];
    };
    assert.deepEqual(state("2027-05-31T23:59:59"), [false, false]);
    assert.deepEqual(state("2027-06-01T00:00:00"), [false, false]);
    assert.deepEqual(state("2027-06-01T00:00:01"), [true, false]);
    assert.deepEqual(state("2027-06-08T00:00:00"), [true, false]);
    assert.deepEqual(state("2027-06-08T00:00:01"), [false, true]);
  }
});

test("a later paid-through date is kept as it is", () => {
  const s = { maintenanceRequired: true, registrationFeeStatus: "paid", registrationFeeWaived: true, billingPolicy: "free4_50", registrationPaidAt: at("2027-01-10T10:00:00"), maintenanceNextDueDate: day("2027-09-01") };
  assert.deepEqual(billing.maintenanceDueDate(s), day("2027-09-01"));
});

test("previous Rs.100 policy: stored dates, derived dates and price are unchanged", () => {
  const s = { maintenanceRequired: true, registrationFeeStatus: "paid", registrationPaidAt: at("2027-01-10T10:00:00"), registrationPaymentId: "pay_1", maintenanceSubscriptionId: "sub_1" };
  for (const stored of ["2027-02-10T10:00:00", "2027-03-01T00:00:00"]) {
    assert.deepEqual(billing.getBillingState({ ...s, maintenanceNextDueDate: at(stored) }).dueDate, at(stored));
  }
  assert.deepEqual(billing.getBillingState(s).dueDate, day("2027-03-01"), "one month, then the next 1st");
  assert.equal(billing.firstPaymentDate(s), null);
  assert.equal(billing.monthlyFeePaise(s), 10000);
  assert.equal(billing.newPolicyChargesEarly(s, { paid_count: 0, charge_at: 1 }), false);
});
