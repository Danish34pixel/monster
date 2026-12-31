const mongoose = require("mongoose");
const Razorpay = require("razorpay");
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

// A subscription in one of these states can never charge again.
const ENDED = new Set(["cancelled", "completed", "expired"]);
const LOCK_MS = 60 * 1000; // the same claim the auto-pay endpoints take

const refusal = (status, message) => Object.assign(new Error(message), { status });

let client;
const razorpay = () =>
  (client ||= new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET }));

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
 * Permanently deletes an account and personal data linked to it.
 * Payment fields live on the account document; invoice/payment records that
 * must be retained for tax law should be exported to your accounting system
 * before deletion if you need them beyond what Razorpay already keeps.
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
    { new: true },
  );
  if (!stockist) throw refusal(409, "An auto-pay change is in progress. Please try again in a minute.");
  try {
    await assertNothingCanCharge(stockist);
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
    EventLog.deleteMany({ userId: id }),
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
