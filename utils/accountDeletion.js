const mongoose = require("mongoose");
const { createRazorpay } = require("../config/razorpay");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Stockist = require("../models/Stockist");
const Staff = require("../models/Staff");
const UrgentRequest = require("../models/UrgentRequest");
const UrgentRequestMessage = require("../models/UrgentRequestMessage");
const DemandMessage = require("../models/DemandMessage");
const AnnouncementRead = require("../models/AnnouncementRead");
const EventLog = require("../models/EventLog");
const ChatBlock = require("../models/ChatBlock");
const PurchaseCardRequest = require("../models/PurchaseCardRequest");

const MODELS = { user: User, medical_owner: User, purchaser: Purchaser, stockist: Stockist, staff: Staff };

// Payment records are kept for tax law (see public/legal/privacy-policy.html).
// Their events hold ids, amounts and dates, no name or contact detail.
const FINANCIAL_EVENTS = /^(payment_|stockist_)/;

// What a stockist paid is stored on the account itself, which is about to go.
const billingSummary = (s) => ({
  registrationPaymentId: s.registrationPaymentId,
  registrationOrderId: s.registrationOrderId,
  registrationPaidAt: s.registrationPaidAt,
  registrationFeeStatus: s.registrationFeeStatus,
  subscriptionIds: [...new Set([s.maintenanceSubscriptionId, ...(s.maintenanceSubscriptionIds || [])].filter(Boolean))],
  maintenanceNextDueDate: s.maintenanceNextDueDate,
  credit: s.maintenanceCredit,
  overduePayments: (s.overdueOrders || []).filter((o) => o.paymentId),
});

// A subscription in one of these states can never charge again.
const ENDED = new Set(["cancelled", "completed", "expired"]);
const LOCK_MS = 60 * 1000; // the same claim the auto-pay endpoints take

const refusal = (status, message) => Object.assign(new Error(message), { status });

let client;
const razorpay = () =>
  (client ||= createRazorpay());

// Read-only: throws unless Razorpay confirms that every subscription ever
// recorded for this stockist has ended. Nothing is cancelled here.
async function assertNothingCanCharge(stockist) {
  const replacement = stockist.maintenanceReplacement || {};
  const ids = new Set(
    [
      stockist.maintenanceSubscriptionId,
      ...(stockist.maintenanceSubscriptionIds || []),
      replacement.subscriptionId,
      replacement.previousSubscriptionId,
    ].filter(Boolean),
  );
  for (const id of ids) {
    let sub;
    try {
      sub = await razorpay().subscriptions.fetch(id);
    } catch {
      throw refusal(503, "We could not confirm that your auto-pay has ended, so your account was not deleted. Please try again later or contact support.");
    }
    if (!sub || sub.id !== id || !ENDED.has(sub.status)) {
      throw refusal(409, "Your account has an auto-pay subscription that can still charge you. Please contact support to cancel it, then delete your account.");
    }
  }
}

/**
 * Permanently deletes an account and personal data linked to it. Payment,
 * refund and adjustment records and payment events are kept.
 */
async function deleteAccount(account) {
  const role = account.role;
  if (role === "admin") {
    const err = new Error("Admin accounts cannot be self-deleted");
    err.status = 403;
    throw err;
  }
  const Model = MODELS[role];
  if (!Model) {
    const err = new Error("Unsupported account type");
    err.status = 400;
    throw err;
  }
  const id = new mongoose.Types.ObjectId(String(account._id));

  if (role !== "stockist") return deleteRecords(Model, id, role);

  // Hold the subscription claim so no new subscription can appear meanwhile.
  const stockist = await Stockist.findOneAndUpdate(
    {
      _id: id,
      $or: [{ maintenanceSubscriptionLockedAt: null }, { maintenanceSubscriptionLockedAt: { $lt: new Date(Date.now() - LOCK_MS) } }],
    },
    { $set: { maintenanceSubscriptionLockedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!stockist) throw refusal(409, "An auto-pay change is in progress. Please try again in a minute.");
  try {
    await assertNothingCanCharge(stockist);
    if (stockist.registrationPaymentId || stockist.maintenanceSubscriptionId || (stockist.overdueOrders || []).length) {
      // Waited for: without this record the account is not deleted.
      await EventLog.create({
        userId: id,
        userModel: "Stockist",
        eventType: "stockist_billing_closed",
        metadata: billingSummary(stockist.toObject()),
      });
    }
    await deleteRecords(Model, id, role);
  } catch (err) {
    await Stockist.updateOne({ _id: id }, { $set: { maintenanceSubscriptionLockedAt: null } });
    throw err;
  }
}

async function deleteRecords(Model, id, role) {
  // Linked data (best effort; each step independent)
  const tasks = [
    UrgentRequestMessage.deleteMany({ senderId: id }),
    DemandMessage.deleteMany({ senderId: id }),
    AnnouncementRead.deleteMany({ user: id }),
    EventLog.deleteMany({ userId: id, eventType: { $not: FINANCIAL_EVENTS } }),
    ChatBlock.deleteMany({ $or: [{ blockerId: id }, { blockedId: id }] }),
  ];
  if (role === "user" || role === "medical_owner") {
    const requests = await UrgentRequest.find({ createdBy: id }).select("_id").lean();
    const ids = requests.map((r) => r._id);
    tasks.push(
      UrgentRequestMessage.deleteMany({ requestId: { $in: ids } }),
      UrgentRequest.deleteMany({ createdBy: id }),
      PurchaseCardRequest.deleteMany({ requester: id }),
      Staff.deleteMany({ workForId: id }),
    );
  }
  if (role === "stockist") tasks.push(Staff.deleteMany({ workForId: id }));
  if (role === "purchaser") tasks.push(PurchaseCardRequest.deleteMany({ "requesterDisplay.purchaserId": id }));

  await Promise.allSettled(tasks);
  await Model.findByIdAndDelete(id);
}

module.exports = { deleteAccount };
