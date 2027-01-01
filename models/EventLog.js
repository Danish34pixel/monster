const mongoose = require("mongoose");

const eventLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    userModel: { type: String, enum: ["User", "Purchaser", "Stockist"], required: true },
    eventType: {
      type: String,
      enum: [
        "signup_submitted",
        "payment_initiated",
        "payment_success",
        "payment_failed",
        "payment_verified_signature",
        "payment_verified_webhook",
        "admin_verified",
        "admin_rejected",
        "login_success",
        "login_blocked",
        "stockist_registration_paid",
        "stockist_autopay_authorized",
        "stockist_maintenance_charged",
        "stockist_maintenance_failed",
        "stockist_stale_subscription_event",
        "stockist_autopay_paused",
        "stockist_autopay_resumed",
        "stockist_refund_requested",
        "stockist_refund_processed",
        "stockist_refund_failed",
        "stockist_refund_not_eligible",
        "stockist_replacement_started",
        "stockist_replacement_swapped",
        "stockist_replacement_completed",
        "stockist_replacement_failed",
        "stockist_early_charge",
        // One-time payment of an overdue month.
        "stockist_overdue_paid",
        "stockist_overdue_waived",
        "stockist_overdue_not_due",
        // Previously paid registration fee, used as maintenance credit.
        "stockist_credit_granted",
        "stockist_credit_applied",
        "stockist_credit_refused",
        // What was paid, kept when a stockist account is deleted.
        "stockist_billing_closed",
        "payment_access_withheld",
        "payment_access_restored",
      ],
      required: true,
    },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

eventLogSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model("EventLog", eventLogSchema);
