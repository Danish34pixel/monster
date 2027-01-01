const mongoose = require("mongoose");
const { passwordResetTokenPlugin } = require("../utils/passwordResetToken");

const StockistSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    contactPerson: { type: String, trim: true, maxlength: 120 },
    phone: { type: String, trim: true, maxlength: 20 },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      unique: true,
      sparse: true,
      maxlength: 120,
    },
    password: { type: String, select: false },
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
    // Raised to invalidate every token issued to this account.
    tokenVersion: { type: Number, default: 0 },
    // Raised by a password reset to end earlier payment-only tokens. No default,
    // so records that never had a reset do not gain the field.
    paymentTokenVersion: { type: Number },
    // Lockout state for POST /api/stockist/verify-password.
    passwordCheckFailures: { type: Number, default: 0, select: false },
    passwordCheckLockUntil: { type: Date, default: null, select: false },
    address: {
      street: { type: String, trim: true, maxlength: 200 },
      city: { type: String, trim: true, maxlength: 120 },
      state: { type: String, trim: true, maxlength: 120 },
      pincode: { type: String, trim: true, maxlength: 12 },
    },
    licenseNumber: { type: String, trim: true, maxlength: 60 },
    licenseExpiry: { type: Date },
    licenseImageUrl: { type: String, trim: true },
    dob: { type: Date },
    bloodGroup: { type: String, trim: true, maxlength: 5 },
    // List of medicine names this stockist carries in inventory
    medicines: [{ type: String, trim: true }],
    availableItems: [
      {
        name: { type: String, trim: true },
      },
    ],
    profileImageUrl: { type: String, trim: true },
    roleType: { type: String, trim: true, maxlength: 40 },
    cntxNumber: { type: String, trim: true, maxlength: 40 },
    approved: { type: Boolean, default: false },
    declined: { type: Boolean, default: false },
    declinedAt: Date,
    status: {
      type: String,
      // "processing" kept so legacy documents stay valid.
      enum: ["pending", "processing", "approved", "declined"],
      default: "pending",
    },
    approvedAt: Date,
    approvedBy: { type: String, trim: true },
    companies: [{ type: mongoose.Schema.Types.ObjectId, ref: "Company" }],
    companyNames: [{ type: String, trim: true }],

    // ---- Billing (Rs.100 registration + Rs.100/month maintenance) ----
    // Defaults describe LEGACY stockists (created before billing existed):
    // registration "paid" and maintenance not required, so they stay free.
    // registerStockist() explicitly sets "unpaid" / true for new signups.
    registrationFeeStatus: {
      type: String,
      enum: ["unpaid", "paid"],
      default: "paid",
    },
    // true when an admin created the account (onboarding fee waived)
    registrationFeeWaived: { type: Boolean, default: false },
    registrationOrderId: { type: String, trim: true },
    // Every Razorpay order created for the registration fee. A payment against
    // ANY of them is accepted, so a retry never orphans an earlier paid order.
    registrationOrderIds: [{ type: String, trim: true }],
    registrationPaymentId: { type: String, trim: true },
    registrationPaidAt: { type: Date, default: null },
    // Set by the server only (see config/stockistBilling.js). Absent on
    // stockists under the previous Rs.100 policy; no default on purpose.
    billingPolicy: { type: String, enum: ["free4_50"] },
    // The previous registration fee, held as maintenance credit, with its
    // full history. Written only by services/stockistCreditService.js.
    maintenanceCredit: {
      type: new mongoose.Schema(
        {
          paymentId: String,
          grantedPaise: Number,
          balancePaise: Number,
          grantedAt: Date,
          rejected: Boolean,
          reason: String,
          entries: [new mongoose.Schema({ key: String, type: { type: String }, amountPaise: Number, at: Date }, { _id: false })],
        },
        { _id: false },
      ),
      default: undefined,
    },
    maintenanceRequired: { type: Boolean, default: false },
    // End of the period that is paid for. Maintenance is overdue once this
    // date has passed (plus the grace period, see config/stockistBilling.js).
    maintenanceNextDueDate: { type: Date, default: null },
    maintenanceSubscriptionId: { type: String, trim: true },
    // Every subscription ever created for this stockist (current + replaced),
    // so webhooks from a replaced subscription can be recognised as stale.
    maintenanceSubscriptionIds: [{ type: String, trim: true }],
    maintenanceAutopay: {
      type: String,
      enum: ["none", "authorized", "pending", "paused", "halted", "cancelled"],
      default: "none",
    },
    // Safe replacement of a maintenance subscription (e.g. one that would charge
    // before the billing start). The OLD subscription stays current until the NEW
    // one is verified as authorized and correctly dated; only then are they swapped
    // and the old one cancelled. status: pending -> cancelling_old -> completed,
    // or pending -> failed (old subscription untouched).
    maintenanceReplacement: {
      status: { type: String, enum: ["none", "pending", "cancelling_old", "completed", "failed"], default: "none" },
      subscriptionId: { type: String, trim: true },
      previousSubscriptionId: { type: String, trim: true },
      startedAt: { type: Date, default: null },
      finishedAt: { type: Date, default: null },
      failureReason: { type: String, trim: true },
      requestedBy: { type: String, trim: true },
    },
    // Audit trail of every replacement step (capped to the most recent 50).
    maintenanceReplacementLog: [
      new mongoose.Schema(
        { at: Date, action: String, oldSubscriptionId: String, newSubscriptionId: String, note: String, by: String },
        { _id: false },
      ),
    ],
    // Short-lived claim held while a Razorpay subscription is being created,
    // so concurrent requests cannot create two subscriptions.
    maintenanceSubscriptionLockedAt: { type: Date, default: null },
    // Recent charge payment ids already applied (webhook retry protection).
    maintenancePaymentIds: [{ type: String, trim: true }],
    lastMaintenancePaymentId: { type: String, trim: true },
    lastMaintenancePaidAt: { type: Date, default: null },
    // How far each charge moved the due date, so a refund can undo exactly that.
    maintenanceCharges: {
      type: [new mongoose.Schema({ paymentId: String, grantedMs: Number }, { _id: false })],
      default: undefined,
    },
    // One-time Rs.50 payments for an overdue month, one entry per Razorpay order.
    // Separate from the recurring charges above. paymentId and the fields after
    // it are set together, once, when the captured payment is verified.
    overdueOrders: {
      type: [
        new mongoose.Schema(
          {
            orderId: String,
            amountPaise: Number,
            createdAt: Date,
            paymentId: String,
            paidAt: Date,
            dueBefore: Date, // the due date this payment settled
            paidThrough: Date, // the 1st it moved the due date to
            // Start of each earlier unpaid period waived by this payment. Void
            // while the payment is refunded or disputed.
            waivedPeriods: { type: [Date], default: undefined },
            waivedPaise: Number,
            withheldDue: Date, // due date just before a refund or dispute took it back
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    // Payments currently refunded or disputed.
    withheldPaymentIds: { type: [{ type: String }], default: undefined },
  },
  { strict: true, timestamps: true }
);

StockistSchema.plugin(passwordResetTokenPlugin);

StockistSchema.set("toJSON", {
  transform: function (doc, ret) {
    delete ret.password;
    delete ret.resetPasswordToken;
    delete ret.resetPasswordExpires;
    delete ret.passwordCheckFailures;
    delete ret.passwordCheckLockUntil;
    return ret;
  },
});

module.exports = mongoose.model("Stockist", StockistSchema);
