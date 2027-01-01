// The only path that records a purchasing-card approval (in-app and email link).
const PurchaseCardRequest = require("../models/PurchaseCardRequest");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");

const REQUIRED_APPROVALS = 3;

const listedApprovalCount = (request) => {
  const listed = new Set((request.stockists || []).map(String));
  return new Set(
    (request.approvals || []).map((a) => String(a.stockist)).filter((id) => listed.has(id)),
  ).size;
};

// Moves a request to "approved" exactly once and grants the card.
async function finalizeIfReady(request) {
  if (listedApprovalCount(request) < REQUIRED_APPROVALS) return false;

  const approved = await PurchaseCardRequest.findOneAndUpdate(
    { _id: request._id, status: "pending" },
    { $set: { status: "approved", approvedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!approved) return false; // another approval finalized it

  const userDoc = await User.findById(approved.requester);
  if (userDoc) {
    userDoc.hasPurchasingCard = true;
    userDoc.purchasingCardRequested = false;
    await userDoc.save();
  }

  const purchaserId = approved.requesterDisplay && approved.requesterDisplay.purchaserId;
  if (purchaserId) {
    await Purchaser.findByIdAndUpdate(purchaserId, { approved: true, verified: true }).catch(
      (e) => console.warn("Could not mark Purchaser approved:", e && e.message),
    );
  }
  return true;
}

// Returns { outcome, approvals }. outcome is one of:
// "not_found" | "not_pending" | "duplicate" | "recorded" | "approved"
async function recordApproval(requestId, stockistId) {
  const id = String(stockistId);
  const updated = await PurchaseCardRequest.findOneAndUpdate(
    {
      _id: requestId,
      status: "pending",
      stockists: id,
      "approvals.stockist": { $ne: id },
    },
    { $push: { approvals: { stockist: id, approvedAt: new Date() } } },
    { returnDocument: "after" },
  );

  if (!updated) {
    const current = await PurchaseCardRequest.findById(requestId).lean();
    if (!current || !(current.stockists || []).some((s) => String(s) === id)) {
      return { outcome: "not_found" };
    }
    if (current.status !== "pending") return { outcome: "not_pending" };
    // Already approved by this stockist. Finish a transition that an earlier
    // interrupted call may have left undone.
    await finalizeIfReady(current);
    return { outcome: "duplicate", approvals: listedApprovalCount(current) };
  }

  const approvals = listedApprovalCount(updated);
  const granted = await finalizeIfReady(updated);
  return { outcome: granted ? "approved" : "recorded", approvals };
}

module.exports = { recordApproval, REQUIRED_APPROVALS };
