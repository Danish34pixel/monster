// Stockist billing rules — single source of truth. Amounts are in paise.
const REGISTRATION_FEE_PAISE = Number(process.env.STOCKIST_REGISTRATION_FEE_PAISE || 10000); // Rs.100
const MAINTENANCE_FEE_PAISE = Number(process.env.STOCKIST_MAINTENANCE_FEE_PAISE || 10000); // Rs.100 / month
const GRACE_DAYS = Number(process.env.STOCKIST_GRACE_DAYS || 7);
const DAY_MS = 86400000;
const IST_OFFSET_MS = 330 * 60 * 1000; // Asia/Kolkata is UTC+05:30 all year (no DST)
const DEFAULT_BILLING_START = "2027-04-01T00:00:00+05:30";

// Current policy. Stockists registered under it pay no registration fee, get
// FREE_MONTHS calendar months free and then NEW_MAINTENANCE_FEE_PAISE a month.
// The two constants above are the PREVIOUS policy, which existing subscribers
// keep. A verified previous registration fee becomes maintenance credit.
const NEW_POLICY = "free4_50";
const NEW_REGISTRATION_FEE_PAISE = 0;
const FREE_MONTHS = 4;
const NEW_MAINTENANCE_FEE_PAISE = 5000; // Rs.50 / month
// Months of maintenance that the previous registration fee pays for.
const CREDIT_MONTHS = Math.floor(REGISTRATION_FEE_PAISE / NEW_MAINTENANCE_FEE_PAISE);

// Master switch for stockist payments (registration fee + monthly maintenance).
// OFF unless STOCKIST_PAYMENTS_ENABLED=true: registration is free and nobody is
// blocked. Read on every call, like STOCKIST_BILLING_START.
function paymentsEnabled() {
  return String(process.env.STOCKIST_PAYMENTS_ENABLED || "").trim().toLowerCase() === "true";
}

/**
 * The first date monthly maintenance may be charged: 00:00 IST on the 1st of a
 * month. Read from STOCKIST_BILLING_START on every call (cheap) so a misconfigured
 * value is caught by `npm run preflight` and can never silently disable the
 * rule: an unparsable or non-"1st 00:00 IST" value THROWS instead of falling back.
 */
function getBillingStart() {
  const raw = process.env.STOCKIST_BILLING_START || DEFAULT_BILLING_START;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`STOCKIST_BILLING_START is not a valid date: "${raw}"`);
  }
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const aligned =
    ist.getUTCDate() === 1 && ist.getUTCHours() === 0 && ist.getUTCMinutes() === 0 &&
    ist.getUTCSeconds() === 0 && ist.getUTCMilliseconds() === 0;
  if (!aligned) {
    throw new Error(`STOCKIST_BILLING_START must be 00:00 IST on the 1st of a month (e.g. ${DEFAULT_BILLING_START}), got "${raw}"`);
  }
  return d;
}

// "Next month": same calendar day one month later (clamped to month end).
function addOneMonth(date) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

// The earliest 00:00 IST on a 1st-of-month that is at or after `date`.
function nextFirstOfMonthIST(date) {
  const t = new Date(date).getTime();
  const ist = new Date(t + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const thisFirst = Date.UTC(y, m, 1) - IST_OFFSET_MS;
  return new Date(t <= thisFirst ? thisFirst : Date.UTC(y, m + 1, 1) - IST_OFFSET_MS);
}

// First maintenance due date for a stockist who just registered: one month
// after registration, never before the billing start, and always on a 1st
// (00:00 IST) so every stockist is billed on the same monthly calendar.
function firstMaintenanceDue(date) {
  const start = getBillingStart();
  const base = addOneMonth(date);
  return base <= start ? new Date(start) : nextFirstOfMonthIST(base);
}

// 00:00 IST on the same IST calendar day, `months` later (clamped to month end).
// Counted from the original date each time, so a 31st does not drift to the 28th.
function addCalendarMonthsIST(date, months) {
  const ist = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(ist.getUTCDate(), lastDay)) - IST_OFFSET_MS);
}

// The n-th maintenance date of a new-policy stockist (0 = first day after the
// free period). Nothing is ever due before the billing start.
function maintenanceDate(registeredAt, n = 0) {
  const start = getBillingStart();
  return addCalendarMonthsIST(registeredAt, FREE_MONTHS) >= start
    ? addCalendarMonthsIST(registeredAt, FREE_MONTHS + n)
    : addCalendarMonthsIST(start, n);
}

const hasSubscription = (s) =>
  Boolean(s.maintenanceSubscriptionId) || Boolean(s.maintenanceSubscriptionIds && s.maintenanceSubscriptionIds.length);

// A registration fee that was really collected: only the server writes these
// fields, after checking the payment with Razorpay. Never from request input.
const paidRegistrationFee = (s) =>
  Boolean(
    s && s.maintenanceRequired && s.registrationFeeStatus === "paid" && !s.registrationFeeWaived &&
    s.registrationPaymentId && parseDate(s.registrationPaidAt) &&
    !(s.withheldPaymentIds || []).includes(s.registrationPaymentId),
  );

// Paid the previous fee and has no subscription yet: the credit can be applied.
const isCreditEligible = (s) =>
  paidRegistrationFee(s) && !s.billingPolicy && !s.maintenanceCredit && !hasSubscription(s);

const isNewPolicy = (s) => Boolean(s && (s.billingPolicy === NEW_POLICY || isCreditEligible(s)));

const monthlyFeePaise = (s) => (isNewPolicy(s) ? NEW_MAINTENANCE_FEE_PAISE : MAINTENANCE_FEE_PAISE);

// The stored due date, except for an eligible credit that is not yet recorded.
function maintenanceDueDate(s) {
  if (isCreditEligible(s)) return maintenanceDate(s.registrationPaidAt, CREDIT_MONTHS);
  return parseDate(s.maintenanceNextDueDate);
}

// What the previous registration fee is worth to this stockist, or null.
// state: "active" | "used" | "on_hold" (has a previous-price subscription, which
// is left exactly as it is, so the credit is kept but not applied).
function creditSummary(s) {
  if (!s) return null;
  const c = s.maintenanceCredit;
  if (c && c.rejected) return null;
  const granted = Boolean(c && c.grantedPaise);
  const eligible = isCreditEligible(s);
  if (!granted && !eligible) {
    if (!paidRegistrationFee(s) || s.billingPolicy || !hasSubscription(s)) return null;
    return { state: "on_hold", totalPaise: REGISTRATION_FEE_PAISE, remainingPaise: REGISTRATION_FEE_PAISE, schedule: [] };
  }
  const applied = new Set(((c && c.entries) || []).filter((e) => e.type === "debit").map((e) => e.key));
  const total = granted ? c.grantedPaise : REGISTRATION_FEE_PAISE;
  const remaining = granted ? c.balancePaise : REGISTRATION_FEE_PAISE;
  return {
    state: remaining > 0 ? "active" : "used",
    totalPaise: total,
    remainingPaise: remaining,
    schedule: Array.from({ length: Math.floor(total / NEW_MAINTENANCE_FEE_PAISE) }, (_, n) => ({
      date: maintenanceDate(s.registrationPaidAt, n),
      amountPaise: NEW_MAINTENANCE_FEE_PAISE,
      applied: applied.has(`debit:${n}`),
    })),
  };
}

function parseDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

// A stored due date earlier than the billing start is treated AS the billing
// start: nobody is charged or blocked for maintenance before then.
function effectiveDueDate(value) {
  const start = getBillingStart();
  const d = parseDate(value);
  return d && d > start ? d : new Date(start);
}

/**
 * Unix seconds for a Razorpay subscription's `start_at`, or undefined when the
 * first charge should happen right after authorization (already overdue).
 * Never earlier than the billing start.
 */
function subscriptionStartAtSeconds(dueValue, nowMs = Date.now()) {
  const eff = effectiveDueDate(dueValue);
  return eff.getTime() > nowMs + 15 * 60 * 1000 ? Math.floor(eff.getTime() / 1000) : undefined;
}

/**
 * Billing state for a stockist document / plain object.
 *
 * - Legacy stockists (maintenanceRequired falsy) are never billed or blocked.
 * - A billed stockist whose registration fee is paid but whose
 *   maintenanceNextDueDate is missing/invalid is NOT given a free pass: the due
 *   date is derived from registrationPaidAt (or createdAt) + 1 month. If no
 *   usable date exists at all the account is treated as blocked until a charge
 *   sets a valid date.
 * - No due date is ever earlier than the billing start (see effectiveDueDate).
 */
function getBillingState(stockist, now = new Date()) {
  const none = { required: false, registrationDue: false, inGrace: false, blocked: false, dueDate: null, blockAt: null, dueDateDerived: false, invalidBillingData: false };
  if (!paymentsEnabled() || !stockist || !stockist.maintenanceRequired) return none;

  if (stockist.registrationFeeStatus !== "paid") {
    return { ...none, required: true, registrationDue: true };
  }

  let due = maintenanceDueDate(stockist);
  let derived = false;
  if (!due) {
    const base = parseDate(stockist.registrationPaidAt) || parseDate(stockist.createdAt);
    if (base) {
      due = isNewPolicy(stockist) ? maintenanceDate(base) : firstMaintenanceDue(base);
      derived = true;
    }
  }
  if (!due) {
    // No way to know when payment is due: fail closed, never fail open.
    return { ...none, required: true, blocked: true, invalidBillingData: true };
  }
  due = effectiveDueDate(due);

  const blockAt = new Date(due.getTime() + GRACE_DAYS * DAY_MS);
  return {
    ...none,
    required: true,
    inGrace: now > due && now <= blockAt,
    blocked: now > blockAt,
    dueDate: due,
    blockAt,
    dueDateDerived: derived,
  };
}

module.exports = {
  REGISTRATION_FEE_PAISE,
  MAINTENANCE_FEE_PAISE,
  NEW_POLICY,
  NEW_REGISTRATION_FEE_PAISE,
  NEW_MAINTENANCE_FEE_PAISE,
  FREE_MONTHS,
  CREDIT_MONTHS,
  addCalendarMonthsIST,
  maintenanceDate,
  hasSubscription,
  paidRegistrationFee,
  isCreditEligible,
  isNewPolicy,
  monthlyFeePaise,
  maintenanceDueDate,
  creditSummary,
  GRACE_DAYS,
  IST_OFFSET_MS,
  DEFAULT_BILLING_START,
  paymentsEnabled,
  getBillingStart,
  // Back-compat for callers that read the value as a property.
  get BILLING_START() { return getBillingStart(); },
  addOneMonth,
  nextFirstOfMonthIST,
  firstMaintenanceDue,
  effectiveDueDate,
  subscriptionStartAtSeconds,
  parseDate,
  getBillingState,
};
