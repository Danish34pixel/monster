const mongoose = require("mongoose");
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
