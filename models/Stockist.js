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
  },
  { strict: true, timestamps: true }
);

StockistSchema.plugin(passwordResetTokenPlugin);

StockistSchema.set("toJSON", {
  transform: function (doc, ret) {
    delete ret.password;
    delete ret.resetPasswordToken;
    delete ret.resetPasswordExpires;
    return ret;
  },
});

module.exports = mongoose.model("Stockist", StockistSchema);
