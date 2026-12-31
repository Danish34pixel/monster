const mongoose = require("mongoose");

// What has happened to a Razorpay payment after capture: refunds and disputes,
// for plan purchases and stockist charges alike. One row per payment; the
// history is the audit trail.
const schema = new mongoose.Schema(
  {
    paymentId: { type: String, required: true, unique: true },
    orderId: { type: String },
    providerStatus: { type: String },
    amount: { type: Number, default: 0 }, // paise
    amountRefunded: { type: Number, default: 0 },
    amountRetained: { type: Number, default: 0 }, // amount - amountRefunded
    currency: { type: String },
    disputes: [
      new mongoose.Schema(
        { disputeId: String, status: String, phase: String, amount: Number, updatedAt: Date },
        { _id: false },
      ),
    ],
    history: [
      new mongoose.Schema(
        { at: Date, event: String, eventId: String, amountRefunded: Number, disputeId: String, disputeStatus: String },
        { _id: false },
      ),
    ],
    // Raised on every write, so a handler holding an older read must retry.
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

module.exports = mongoose.models.PaymentAdjustment || mongoose.model("PaymentAdjustment", schema);
