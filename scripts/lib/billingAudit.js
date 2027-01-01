// Shared READ-ONLY helpers for the stockist billing migration scripts.
const mongoose = require("mongoose");
const Stockist = require("../../models/Stockist");
const { getBillingStart, effectiveDueDate, newPolicyChargesEarly } = require("../../config/stockistBilling");

async function connect() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
  if (!uri) {
    console.error("MongoDB connection string not set (MONGO_URI / MONGODB_URI / DB_URI).");
    process.exit(1);
  }
  await mongoose.connect(uri);
}

function razorpayClient() {
  const Razorpay = require("razorpay");
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    console.error("RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are required for --razorpay.");
    process.exit(1);
  }
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
}

// Billed stockists whose registration fee is paid.
const eligibleFilter = () => ({ maintenanceRequired: true, registrationFeeStatus: "paid" });

const iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : null);

/**
 * action:
 *   ok                  due date and subscription both start on/after the billing start
 *   replace             subscription would charge before the billing start, or before a new-policy
 *                       stockist's first payment date -> safe replacement
 *   create              no subscription: stockist must set up autopay (dated at the billing start)
 *   replacement_pending a replacement is already waiting for the stockist to authorise it
 *   manual_review       paused / pending / halted / unknown: not touched automatically
 *   needs_razorpay      run again with --razorpay (database-only view cannot judge the subscription)
 */
async function classify(s, rz) {
  const start = getBillingStart();
  const row = {
    stockistId: String(s._id),
    name: s.name || "",
    email: s.email || "",
    dbDueDate: s.maintenanceNextDueDate ? new Date(s.maintenanceNextDueDate).toISOString() : null,
    dbDueBeforeStart: !s.maintenanceNextDueDate || new Date(s.maintenanceNextDueDate) < start,
    subscriptionId: s.maintenanceSubscriptionId || null,
    autopay: s.maintenanceAutopay || "none",
    replacementStatus: (s.maintenanceReplacement && s.maintenanceReplacement.status) || "none",
    replacementSubscriptionId: (s.maintenanceReplacement && s.maintenanceReplacement.subscriptionId) || null,
    rzStatus: null,
    rzStartAt: null,
    rzChargeAt: null,
    rzPaidCount: null,
    rzPlan: null,
    action: null,
    note: "",
  };
  if (row.replacementStatus === "pending") {
    row.action = "replacement_pending";
    return row;
  }
  if (!row.subscriptionId) {
    row.action = "create";
    return row;
  }
  if (!rz) {
    row.action = "needs_razorpay";
    return row;
  }
  try {
    const sub = await rz.subscriptions.fetch(row.subscriptionId);
    row.rzStatus = sub.status;
    row.rzStartAt = iso(sub.start_at);
    row.rzChargeAt = iso(sub.charge_at);
    row.rzPaidCount = sub.paid_count;
    row.rzPlan = sub.plan_id;
    const next = Number(sub.charge_at || sub.start_at) || 0;
    const early =
      ((Number(sub.paid_count) || 0) === 0 && (next ? next * 1000 < start.getTime() : Date.now() < start.getTime())) ||
      newPolicyChargesEarly(s, sub);
    if (["created", "authenticated", "active"].includes(sub.status)) row.action = early ? "replace" : "ok";
    else if (["cancelled", "completed", "expired"].includes(sub.status)) row.action = "create";
    else row.action = "manual_review";
    if (row.action === "ok" && row.dbDueBeforeStart) row.note = "subscription is fine but the database due date is before the billing start (run shiftStockistDueDates)";
  } catch (e) {
    row.action = "manual_review";
    row.note = "razorpay fetch failed: " + ((e && e.error && e.error.description) || e.message);
  }
  return row;
}

async function loadRows({ razorpay }) {
  const rz = razorpay ? razorpayClient() : null;
  const stockists = await Stockist.find(eligibleFilter()).lean();
  const rows = [];
  for (const s of stockists) rows.push(await classify(s, rz));
  return rows;
}

module.exports = { connect, razorpayClient, eligibleFilter, loadRows, classify, effectiveDueDate, getBillingStart };
