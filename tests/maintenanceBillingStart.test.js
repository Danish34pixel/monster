// Run: npm test
// Unified maintenance billing start (1 April 2027, 00:00 IST, then the 1st of every
// month) and the safe replacement of subscriptions that would charge earlier.
// Razorpay and the database are mocked (tests/helpers/billingHarness.js): no live
// credentials, no network, no MongoDB.
const H = require("./helpers/billingHarness");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const cfg = require("../config/stockistBilling");

const { rz, seedStockist, getDoc, eventsOf, payToken, sign, FEE } = H;
const REAL_START = "2027-04-01T00:00:00+05:30";
const DAY = 86400000;
const IST = 330 * 60 * 1000;
const istParts = (d) => {
  const x = new Date(new Date(d).getTime() + IST);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), min: x.getUTCMinutes() };
};

// ===================================================== pure schedule rules
// These do not depend on the wall clock: every date is passed in explicitly.
beforeEach(() => {
  process.env.STOCKIST_BILLING_START = REAL_START;
  H.resetDb();
  rz.reset();
});

test("billing start is 1 April 2027 00:00 IST = unix 1806517800", () => {
  assert.equal(Math.floor(cfg.getBillingStart().getTime() / 1000), 1806517800);
  assert.equal(cfg.getBillingStart().toISOString(), "2027-03-31T18:30:00.000Z");
});

test("every eligible stockist registered before April is first billed on 1 April 2027", () => {
  for (const reg of ["2026-12-24T10:00:00Z", "2027-01-15T00:00:00Z", "2027-02-28T23:59:00Z", "2027-03-01T00:00:00+05:30"]) {
    assert.equal(cfg.firstMaintenanceDue(new Date(reg)).getTime(), 1806517800 * 1000, reg);
  }
});

test("later registrations are first billed on a 1st (00:00 IST), at least a month after registering", () => {
  const cases = [
    ["2027-03-31T00:00:00Z", { y: 2027, m: 5, d: 1 }], // +1 month = 30 Apr -> next 1st = 1 May
    ["2027-06-10T05:00:00Z", { y: 2027, m: 8, d: 1 }], // +1 month = 10 Jul -> 1 Aug
    ["2027-07-01T00:00:00+05:30", { y: 2027, m: 8, d: 1 }], // +1 month = exactly 1 Aug 00:00 IST -> itself
  ];
  for (const [reg, want] of cases) {
    const due = cfg.firstMaintenanceDue(new Date(reg));
    assert.deepEqual(istParts(due), { ...want, h: 0, min: 0 }, reg);
  }
});

test("monthly renewals fall on the 1st (Asia/Kolkata), across month and year ends", () => {
  let d = cfg.getBillingStart();
  const seen = [];
  for (let i = 0; i < 12; i++) {
    seen.push(istParts(d));
    d = cfg.nextFirstOfMonthIST(new Date(d.getTime() + 1)); // the next 1st strictly after d
  }
  assert.ok(seen.every((p) => p.d === 1 && p.h === 0 && p.min === 0));
  assert.deepEqual(seen.slice(0, 3).map((p) => [p.y, p.m]), [[2027, 4], [2027, 5], [2027, 6]]);
  assert.deepEqual(seen[9], { y: 2028, m: 1, d: 1, h: 0, min: 0 });
});

test("timezone edges: 18:29:59Z on 31 Mar is still before 1 April IST; one second later is not", () => {
  assert.equal(cfg.nextFirstOfMonthIST(new Date("2027-03-31T18:29:59Z")).toISOString(), "2027-03-31T18:30:00.000Z");
  assert.equal(cfg.nextFirstOfMonthIST(new Date("2027-03-31T18:30:00Z")).toISOString(), "2027-03-31T18:30:00.000Z");
  assert.equal(cfg.nextFirstOfMonthIST(new Date("2027-03-31T18:30:01Z")).toISOString(), "2027-04-30T18:30:00.000Z");
});

test("no stockist is blocked or charged before 1 April: an earlier stored due date counts as 1 April", () => {
  const s = { maintenanceRequired: true, registrationFeeStatus: "paid", maintenanceNextDueDate: new Date("2027-01-24T00:00:00Z") };
  const jan30 = cfg.getBillingState(s, new Date("2027-02-15T00:00:00Z"));
  assert.equal(jan30.blocked, false);
  assert.equal(jan30.inGrace, false);
  assert.equal(jan30.dueDate.getTime(), 1806517800 * 1000);
  assert.equal(cfg.getBillingState(s, new Date("2027-04-05T00:00:00+05:30")).inGrace, true); // due 1 Apr, 7-day grace
  assert.equal(cfg.getBillingState(s, new Date("2027-04-09T00:00:00+05:30")).blocked, true);
  // null due date is derived from registration, also never before the start
  const d = cfg.getBillingState({ ...s, maintenanceNextDueDate: null, registrationPaidAt: new Date("2026-12-24T00:00:00Z") }, new Date("2027-02-01T00:00:00Z"));
  assert.equal(d.blocked, false);
  assert.equal(d.dueDate.getTime(), 1806517800 * 1000);
});

test("registration fee stays independent; admin-created and legacy exemptions are untouched", () => {
  const now = new Date("2027-02-01T00:00:00Z");
  const unpaid = cfg.getBillingState({ maintenanceRequired: true, registrationFeeStatus: "unpaid" }, now);
  assert.equal(unpaid.registrationDue, true); // registration is due NOW, not delayed to April
  assert.equal(unpaid.dueDate, null);
  const legacy = cfg.getBillingState({ maintenanceRequired: false, registrationFeeStatus: "unpaid" }, new Date("2030-01-01"));
  assert.equal(legacy.required, false);
  assert.equal(legacy.blocked, false);
  const adminCreated = { maintenanceRequired: true, registrationFeeStatus: "paid", registrationFeeWaived: true, maintenanceNextDueDate: cfg.firstMaintenanceDue(new Date("2026-12-24")) };
  assert.equal(cfg.getBillingState(adminCreated, now).registrationDue, false);
  assert.equal(cfg.getBillingState(adminCreated, now).dueDate.getTime(), 1806517800 * 1000);
});

test("subscription start_at is never before the billing start", () => {
  const now = new Date("2026-12-24T00:00:00Z").getTime();
  assert.equal(cfg.subscriptionStartAtSeconds(new Date("2027-01-24"), now), 1806517800);
  assert.equal(cfg.subscriptionStartAtSeconds(null, now), 1806517800);
  assert.equal(cfg.subscriptionStartAtSeconds(new Date("2027-06-01T00:00:00+05:30"), now), Math.floor(new Date("2027-06-01T00:00:00+05:30") / 1000));
  // after the start and overdue: first charge right after authorisation
  assert.equal(cfg.subscriptionStartAtSeconds(new Date("2027-05-01"), new Date("2027-05-20").getTime()), undefined);
});

test("an invalid or non-1st STOCKIST_BILLING_START fails loudly instead of disabling the rule", () => {
  process.env.STOCKIST_BILLING_START = "not-a-date";
  assert.throws(() => cfg.getBillingStart(), /not a valid date/);
  assert.throws(() => cfg.firstMaintenanceDue(new Date()), /not a valid date/);
  process.env.STOCKIST_BILLING_START = "2027-04-02T00:00:00+05:30";
  assert.throws(() => cfg.getBillingStart(), /1st of a month/);
  process.env.STOCKIST_BILLING_START = "2027-04-01T00:00:00Z"; // 05:30 IST, not midnight
  assert.throws(() => cfg.getBillingStart(), /1st of a month/);
});

// ============================================ subscription replacement flow
// The billing start is moved to the first of a month at least ~2 months ahead of
// the real clock so these tests keep meaning the same thing whenever they run.
let server, call, webhook, admin, START_ISO, START_SEC;
before(async () => {
  H.installFakeDb();
  const l = await H.listen(H.buildApp());
  server = l.server;
  ({ call, webhook, admin } = H.api(l.base));
});
after(() => server && server.close());

function useFutureStart() {
  const d = cfg.nextFirstOfMonthIST(new Date(Date.now() + 60 * DAY));
  START_ISO = new Date(d.getTime() + IST).toISOString().slice(0, 10) + "T00:00:00+05:30";
  START_SEC = Math.floor(d.getTime() / 1000);
  process.env.STOCKIST_BILLING_START = START_ISO;
}
const EARLY_SEC = () => Math.floor(Date.now() / 1000) + 5 * 86400; // an "old" subscription dated far too early

// A billed stockist whose Razorpay subscription would charge too early.
function seedEarly({ status = "authenticated", subId = "sub_old", stockist = {} } = {}) {
  const s = seedStockist({
    registrationFeeStatus: "paid",
    registrationPaidAt: new Date(Date.now() - 20 * DAY),
    maintenanceNextDueDate: new Date(Date.now() + 5 * DAY),
    maintenanceSubscriptionId: subId,
    maintenanceSubscriptionIds: [subId],
    maintenanceAutopay: status === "authenticated" ? "authorized" : "none",
    ...stockist,
  });
  rz.subs[subId] = { id: subId, plan_id: "plan_test", status, notes: { stockistId: String(s._id) }, start_at: EARLY_SEC(), charge_at: EARLY_SEC(), paid_count: 0 };
  return s;
}
const created = () => Object.values(rz.subs).filter((x) => x.id !== "sub_old");
const authorise = (id, extra = {}) => Object.assign(rz.subs[id], { status: "authenticated", ...extra });
const evt = (event, id) => ({ event, payload: { subscription: { entity: { id } } } });

test("authenticated (UPI) subscription: replaced by a new one dated at the billing start; old kept until authorised", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });

  const r = await admin("POST", `/admin/${s._id}/autopay/replace`);
  assert.equal(r.status, 200);
  assert.equal(r.json.action, "authorization_required");
  const [fresh] = created();
  assert.equal(fresh.start_at, START_SEC, "new subscription's first charge is the billing start");
  assert.equal(fresh.plan_id, "plan_test");
  assert.equal(r.json.subscriptionId, fresh.id);

  // Nothing switched yet and the old one was NOT cancelled merely because a replacement exists.
  let d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, "sub_old");
  assert.equal(d.maintenanceReplacement.status, "pending");
  assert.equal(rz.counts.subsCancel, 0);
  assert.equal(rz.subs.sub_old.status, "authenticated");

  // The stockist authorises the new mandate; Razorpay tells us.
  authorise(fresh.id);
  assert.equal((await webhook(evt("subscription.authenticated", fresh.id))).status, 200);
  d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, fresh.id);
  assert.equal(d.maintenanceAutopay, "authorized");
  assert.equal(d.maintenanceReplacement.status, "completed");
  assert.equal(d.maintenanceReplacement.previousSubscriptionId, "sub_old");
  assert.equal(rz.subs.sub_old.status, "cancelled");
  assert.ok(new Date(d.maintenanceNextDueDate).getTime() >= START_SEC * 1000);
  assert.deepEqual(new Set(d.maintenanceSubscriptionIds), new Set(["sub_old", fresh.id]));
  assert.deepEqual(d.maintenanceReplacementLog.map((x) => x.action), ["replacement_created", "replacement_swapped", "old_cancelled"]);
});

test("created (never authorised) subscription is replaced too: it cannot be updated", async () => {
  useFutureStart();
  const s = seedEarly({ status: "created" });
  const r = await admin("POST", `/admin/${s._id}/autopay/replace`);
  assert.equal(r.json.action, "authorization_required");
  const [fresh] = created();
  assert.equal(fresh.start_at, START_SEC);
  assert.equal(rz.counts.subsCancel, 0); // old stays until the new one is authorised
  authorise(fresh.id);
  assert.equal((await webhook(evt("subscription.authenticated", fresh.id))).status, 200);
  assert.equal(getDoc(s._id).maintenanceSubscriptionId, fresh.id);
  assert.equal(rz.subs.sub_old.status, "cancelled");
});

test("a subscription that already starts on time is left alone", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  rz.subs.sub_old.start_at = rz.subs.sub_old.charge_at = START_SEC;
  const r = await admin("POST", `/admin/${s._id}/autopay/replace`);
  assert.equal(r.json.action, "not_needed");
  assert.equal(rz.counts.subsCreate, 0);
});

test("stockist's own autopay screen starts the replacement instead of saying 'already enabled'", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  const r = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(r.status, 200);
  assert.notEqual(r.json.alreadyAuthorized, true);
  const [fresh] = created();
  assert.equal(r.json.subscriptionId, fresh.id);
  assert.equal(new Date(r.json.startsAt).getTime(), START_SEC * 1000);
  assert.equal(getDoc(s._id).maintenanceSubscriptionId, "sub_old");
  // client-side verification after checkout completes the swap
  authorise(fresh.id);
  const body = { razorpay_payment_id: "pay_auth", razorpay_subscription_id: fresh.id, razorpay_signature: sign(`pay_auth|${fresh.id}`) };
  const v = await call("POST", "/autopay/verify", payToken(s._id), body);
  assert.equal(v.status, 200);
  assert.equal(getDoc(s._id).maintenanceSubscriptionId, fresh.id);
  assert.equal(rz.subs.sub_old.status, "cancelled");
});

test("failed replacement (new subscription cancelled/expired) never touches the old one", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  await admin("POST", `/admin/${s._id}/autopay/replace`);
  const [first] = created();
  rz.subs[first.id].status = "cancelled";
  assert.equal((await webhook(evt("subscription.cancelled", first.id))).status, 200);
  let d = getDoc(s._id);
  assert.equal(d.maintenanceReplacement.status, "failed");
  assert.equal(d.maintenanceSubscriptionId, "sub_old");
  assert.equal(d.maintenanceAutopay, "authorized");
  assert.equal(rz.subs.sub_old.status, "authenticated");
  assert.equal(rz.counts.subsCancel, 0);
  assert.equal(eventsOf("stockist_replacement_failed").length, 1);

  // a fresh attempt is possible afterwards
  const again = await admin("POST", `/admin/${s._id}/autopay/replace`);
  assert.equal(again.json.action, "authorization_required");
  assert.notEqual(again.json.subscriptionId, first.id);
  assert.equal(created().length, 2);
});

test("replacement with the wrong first-charge date is rejected, the old subscription is kept", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  await admin("POST", `/admin/${s._id}/autopay/replace`);
  const [fresh] = created();
  authorise(fresh.id, { start_at: EARLY_SEC(), charge_at: EARLY_SEC() }); // tampered / wrong
  assert.equal((await webhook(evt("subscription.authenticated", fresh.id))).status, 200);
  const d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, "sub_old");
  assert.equal(d.maintenanceReplacement.status, "failed");
  assert.equal(d.maintenanceReplacement.failureReason, "replacement_wrong_start");
  assert.equal(rz.subs.sub_old.status, "authenticated"); // old untouched
  assert.equal(rz.subs[fresh.id].status, "cancelled"); // only our own bad new one is cancelled
});

test("duplicate and concurrent replacement requests create exactly one new subscription", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  rz.subCreateDelayMs = 20;
  const rs = await Promise.all([
    admin("POST", `/admin/${s._id}/autopay/replace`),
    admin("POST", `/admin/${s._id}/autopay/replace`),
    call("POST", "/autopay/subscription", payToken(s._id)),
    call("POST", "/autopay/subscription", payToken(s._id)),
    admin("POST", `/admin/${s._id}/autopay/replace`),
  ]);
  assert.equal(rz.counts.subsCreate, 1, "only one Razorpay subscription is ever created");
  assert.ok(rs.every((r) => [200, 409].includes(r.status)));
  assert.equal(created().length, 1);
  // sequential repeat reuses the same pending subscription
  rz.subCreateDelayMs = 0;
  const again = await admin("POST", `/admin/${s._id}/autopay/replace`);
  assert.equal(again.json.subscriptionId, created()[0].id);
  assert.equal(again.json.reused, true);
  assert.equal(rz.counts.subsCreate, 1);
});

test("duplicate and concurrent webhooks swap once and cancel the old subscription once", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  await admin("POST", `/admin/${s._id}/autopay/replace`);
  const [fresh] = created();
  authorise(fresh.id);
  const ev = evt("subscription.authenticated", fresh.id);
  const rs = await Promise.all([webhook(ev), webhook(ev), webhook(ev), webhook(evt("subscription.activated", fresh.id))]);
  assert.ok(rs.every((r) => r.status === 200));
  for (let i = 0; i < 3; i++) assert.equal((await webhook(ev)).status, 200); // late retries
  const d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, fresh.id);
  assert.equal(d.maintenanceReplacementLog.filter((x) => x.action === "replacement_swapped").length, 1);
  assert.equal(d.maintenanceSubscriptionIds.filter((x) => x === fresh.id).length, 1);
  assert.equal(rz.subs.sub_old.status, "cancelled");
});

test("old subscription events after replacement cannot overwrite the new mapping or bill the stockist", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  await admin("POST", `/admin/${s._id}/autopay/replace`);
  const [fresh] = created();
  authorise(fresh.id);
  await webhook(evt("subscription.authenticated", fresh.id));
  const before = getDoc(s._id);

  // Razorpay's cancellation notice for the OLD subscription
  assert.equal((await webhook(evt("subscription.cancelled", "sub_old"))).status, 200);
  // ...and even a late charge on it
  H.seedCharge("sub_old", "pay_oldcharge", { payment: { created_at: Math.floor(Date.now() / 1000) } });
  const ch = {
    event: "subscription.charged",
    payload: { subscription: { entity: { id: "sub_old", current_end: Math.floor(Date.now() / 1000) + 30 * 86400 } }, payment: { entity: { id: "pay_oldcharge" } } },
  };
  assert.equal((await webhook(ch)).status, 200);

  const after2 = getDoc(s._id);
  assert.equal(after2.maintenanceSubscriptionId, fresh.id);
  assert.equal(after2.maintenanceAutopay, "authorized"); // not flipped to "cancelled" by the old subscription
  assert.equal(new Date(after2.maintenanceNextDueDate).getTime(), new Date(before.maintenanceNextDueDate).getTime());
  assert.deepEqual(after2.maintenancePaymentIds, []);
  assert.equal(H.getRefund("pay_oldcharge").subscriptionId, "sub_old"); // reconciled via the stale-charge path
});

test("if cancelling the old subscription fails it stays 'cancelling_old' and is completed on retry", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  await admin("POST", `/admin/${s._id}/autopay/replace`);
  const [fresh] = created();
  authorise(fresh.id);
  rz.cancelBehaviour = "error";
  assert.equal((await webhook(evt("subscription.authenticated", fresh.id))).status, 200);
  let d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, fresh.id); // new one is already the only current one
  assert.equal(d.maintenanceReplacement.status, "cancelling_old");
  assert.equal(rz.subs.sub_old.status, "authenticated");

  rz.cancelBehaviour = "cancel";
  const { finishPendingReplacements } = require("../controllers/stockistPaymentController");
  const out = await finishPendingReplacements();
  assert.equal(out.completed, 1);
  d = getDoc(s._id);
  assert.equal(d.maintenanceReplacement.status, "completed");
  assert.equal(rz.subs.sub_old.status, "cancelled");
});

test("Razorpay outage during finalisation changes nothing and is retried (webhook answers 5xx)", async () => {
  useFutureStart();
  const s = seedEarly({ status: "authenticated" });
  await admin("POST", `/admin/${s._id}/autopay/replace`);
  const [fresh] = created();
  authorise(fresh.id);
  rz.unavailable = true;
  assert.equal((await webhook(evt("subscription.authenticated", fresh.id))).status >= 500, true);
  assert.equal(getDoc(s._id).maintenanceSubscriptionId, "sub_old");
  rz.unavailable = false;
  assert.equal((await webhook(evt("subscription.authenticated", fresh.id))).status, 200);
  assert.equal(getDoc(s._id).maintenanceSubscriptionId, fresh.id);
});

test("stockist without any subscription: a new one is created dated at the billing start, no replacement involved", async () => {
  useFutureStart();
  const s = seedStockist({
    registrationFeeStatus: "paid",
    registrationPaidAt: new Date(Date.now() - 10 * DAY),
    maintenanceNextDueDate: new Date(Date.now() + 20 * DAY), // earlier than the billing start
  });
  const r = await call("POST", "/autopay/subscription", payToken(s._id));
  assert.equal(r.status, 200);
  const [fresh] = created();
  assert.equal(fresh.start_at, START_SEC);
  const d = getDoc(s._id);
  assert.equal(d.maintenanceSubscriptionId, fresh.id);
  assert.notEqual(d.maintenanceReplacement && d.maintenanceReplacement.status, "pending");

  // the same with a null due date
  const s2 = seedStockist({ registrationFeeStatus: "paid", registrationPaidAt: new Date(), maintenanceNextDueDate: null });
  assert.equal((await call("POST", "/autopay/subscription", payToken(s2._id))).status, 200);
  assert.equal(created()[1].start_at, START_SEC);
});

test("a maintenance charge captured before the billing start is never recorded as paid", async () => {
  useFutureStart();
  const s = seedStockist({
    registrationFeeStatus: "paid",
    maintenanceNextDueDate: new Date(START_SEC * 1000),
    maintenanceSubscriptionId: "sub_cur",
    maintenanceSubscriptionIds: ["sub_cur"],
    maintenanceAutopay: "authorized",
  });
  rz.subs.sub_cur = { id: "sub_cur", plan_id: "plan_test", status: "active", notes: { stockistId: String(s._id) }, start_at: START_SEC, charge_at: START_SEC, paid_count: 1 };
  H.seedCharge("sub_cur", "pay_early", { payment: { created_at: Math.floor(Date.now() / 1000) } });
  const ev = {
    event: "subscription.charged",
    payload: { subscription: { entity: { id: "sub_cur", current_end: START_SEC + 30 * 86400 } }, payment: { entity: { id: "pay_early" } } },
  };
  assert.equal((await webhook(ev)).status, 200);
  assert.equal((await webhook(ev)).status, 200); // duplicate delivery
  const d = getDoc(s._id);
  assert.equal(new Date(d.maintenanceNextDueDate).getTime(), START_SEC * 1000, "due date not extended");
  assert.deepEqual(d.maintenancePaymentIds, []);
  assert.equal(d.lastMaintenancePaymentId, undefined);
  assert.equal(eventsOf("stockist_early_charge").length >= 1, true);
  assert.ok(H.getRefund("pay_early"), "captured early charge is reconciled (refund tracked)");
  assert.equal(H.allRefunds().length, 1);
});

test("a charge on or after the billing start is applied normally and renews on the 1st", async () => {
  process.env.STOCKIST_BILLING_START = "2000-01-01T00:00:00+05:30"; // billing already running
  const dueAt = cfg.nextFirstOfMonthIST(new Date());
  const s = seedStockist({
    registrationFeeStatus: "paid",
    maintenanceNextDueDate: dueAt,
    maintenanceSubscriptionId: "sub_cur",
    maintenanceSubscriptionIds: ["sub_cur"],
    maintenanceAutopay: "authorized",
  });
  rz.subs.sub_cur = { id: "sub_cur", plan_id: "plan_test", status: "active", notes: { stockistId: String(s._id) } };
  const nextFirst = cfg.nextFirstOfMonthIST(new Date(dueAt.getTime() + 1));
  H.seedCharge("sub_cur", "pay_ok", {
    payment: { created_at: Math.floor(Date.now() / 1000) },
    invoice: { billing_end: Math.floor(nextFirst.getTime() / 1000) },
  });
  const ev = {
    event: "subscription.charged",
    payload: { subscription: { entity: { id: "sub_cur", current_end: Math.floor(nextFirst.getTime() / 1000) } }, payment: { entity: { id: "pay_ok" } } },
  };
  assert.equal((await webhook(ev)).status, 200);
  const d = getDoc(s._id);
  assert.equal(new Date(d.maintenanceNextDueDate).getTime(), nextFirst.getTime());
  assert.equal(istParts(d.maintenanceNextDueDate).d, 1);
  assert.deepEqual(d.maintenancePaymentIds, ["pay_ok"]);
});
