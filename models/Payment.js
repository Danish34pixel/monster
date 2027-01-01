const mongoose = require("mongoose");

// One record per Razorpay order created for a retailer / purchaser plan
// purchase. Server-side facts only: nothing here is taken from the browser, and
// no Razorpay credentials are ever stored.
// (Stockist onboarding / maintenance billing is tracked on the Stockist model.)
const paymentSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    userModel: { type: String, enum: ["User", "Purchaser"], required: true },
    planKey: { type: String, required: true },
    paymentType: { type: String, enum: ["onboarding", "subscription"], required: true },
    amount: { type: Number, required: true }, // paise
    currency: { type: String, default: "INR" },
    razorpayOrderId: { type: String, required: true, unique: true },
    razorpayPaymentId: { type: String },
    status: {
      type: String,
      enum: ["pending", "authorized", "captured", "failed"],
      default: "pending",
    },
    method: { type: String },
    paidAt: { type: Date },
    verifiedAt: { type: Date },
    verifiedVia: { type: String, enum: ["verify", "webhook"] },
    // Set exactly once, atomically, when the subscription is granted.
    activated: { type: Boolean, default: false },
    // "granting" from the claim until the account has its access, then "done".
    // A claim left at "granting" by a crash is finished by the next webhook or
    // verify call; "review" needs a person. Older records do not have it.
    grantState: { type: String, enum: ["granting", "done", "review", null] },
    grantClaimedAt: { type: Date },
    subscriptionStartDate: { type: Date },
    subscriptionEndDate: { type: Date },
    failureReason: { type: String },
  },
  { timestamps: true },
);

// A Razorpay payment id can only ever activate one record.
paymentSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true });

module.exports = mongoose.models.Payment || mongoose.model("Payment", paymentSchema);
