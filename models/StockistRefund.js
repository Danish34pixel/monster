const mongoose = require("mongoose");

// One row per maintenance payment that must go back: a stale charge of a replaced
// subscription, or a one-time overdue payment that arrived when nothing was due. `paymentId` is UNIQUE, which is what makes refund requests
// idempotent: a duplicate webhook can never create a second row, so it can
// never trigger a second refund.
const StockistRefundSchema = new mongoose.Schema(
  {
    paymentId: { type: String, required: true, unique: true, trim: true },
    stockistId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    subscriptionId: { type: String, trim: true }, // the replaced subscription that was charged
    currentSubscriptionId: { type: String, trim: true },
    invoiceId: { type: String, trim: true },
    amount: { type: Number },
    currency: { type: String, trim: true },
    // pending      : verified captured stale charge; refund requested / awaiting Razorpay result
    // processed    : Razorpay confirmed the refund
    // failed       : Razorpay refund failed or was rejected (manual / admin retry needed)
    // not_eligible : could not be verified as a captured charge of the replaced subscription,
    //                so it is NEVER refunded automatically (needs human review)
    status: {
      type: String,
      enum: ["pending", "processed", "failed", "not_eligible"],
      required: true,
    },
    reason: { type: String, trim: true }, // why it is not eligible, or why it is refunded
    razorpayRefundId: { type: String, trim: true },
    razorpayRefundStatus: { type: String, trim: true },
    // Set atomically when a refund request is claimed; guards concurrent callers.
    requestedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, trim: true },
  },
  { timestamps: true },
);

module.exports = mongoose.model("StockistRefund", StockistRefundSchema);
