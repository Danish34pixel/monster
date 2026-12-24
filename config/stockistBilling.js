// Stockist billing rules — single source of truth. Amounts are in paise.
const REGISTRATION_FEE_PAISE = Number(process.env.STOCKIST_REGISTRATION_FEE_PAISE || 10000); // Rs.100
const MAINTENANCE_FEE_PAISE = Number(process.env.STOCKIST_MAINTENANCE_FEE_PAISE || 10000); // Rs.100 / month
const GRACE_DAYS = Number(process.env.STOCKIST_GRACE_DAYS || 7);
const DAY_MS = 86400000;
// Monthly maintenance never starts before this date (1 April 2027, IST by default).
const BILLING_START = new Date(process.env.STOCKIST_BILLING_START || "2027-04-01T00:00:00+05:30");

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

// First maintenance due date: registration + 1 month, but never before BILLING_START.
function firstMaintenanceDue(date) {
  const d = addOneMonth(date);
  return Number.isNaN(BILLING_START.getTime()) || d >= BILLING_START ? d : new Date(BILLING_START);
}

function parseDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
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
 */
function getBillingState(stockist, now = new Date()) {
  const none = { required: false, registrationDue: false, inGrace: false, blocked: false, dueDate: null, blockAt: null, dueDateDerived: false, invalidBillingData: false };
  if (!stockist || !stockist.maintenanceRequired) return none;

  if (stockist.registrationFeeStatus !== "paid") {
    return { ...none, required: true, registrationDue: true };
  }

  let due = parseDate(stockist.maintenanceNextDueDate);
  let derived = false;
  if (!due) {
    const base = parseDate(stockist.registrationPaidAt) || parseDate(stockist.createdAt);
    if (base) {
      due = firstMaintenanceDue(base);
      derived = true;
    }
  }
  if (!due) {
    // No way to know when payment is due: fail closed, never fail open.
    return { ...none, required: true, blocked: true, invalidBillingData: true };
  }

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
  GRACE_DAYS,
  addOneMonth,
  firstMaintenanceDue,
  BILLING_START,
  parseDate,
  getBillingState,
};
