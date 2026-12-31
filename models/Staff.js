const mongoose = require("mongoose");
const { passwordResetTokenPlugin } = require("../utils/passwordResetToken");

const StaffSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true },
    contact: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true },
    address: { type: String, trim: true },
    image: { type: String, trim: true },
    aadharCard: { type: String, trim: true },
    // Store Cloudinary public IDs so we can delete images from Cloudinary if needed
    imagePublicId: { type: String, trim: true },
    aadharPublicId: { type: String, trim: true },
    password: { type: String }, // For staff login
    // Raised to invalidate every token issued to this account.
    tokenVersion: { type: Number, default: 0 },
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
    approved: { type: Boolean, default: true },
    approvalStatus: {
      type: String,
      enum: ["pending", "approved", "declined"],
      default: "approved",
    },
    workForType: {
      type: String,
      enum: ["stockist", "medical"],
      required: true,
    },
    workForId: { type: mongoose.Schema.Types.ObjectId },
    workForName: { type: String, trim: true, required: true },
    approvedAt: { type: Date },
    approvedBy: { type: mongoose.Schema.Types.ObjectId },
    declinedAt: { type: Date },
    declinedBy: { type: mongoose.Schema.Types.ObjectId },
    currentWorkingPlace: { type: String, trim: true },
    isFresher: { type: Boolean, default: false },
    stockist: { type: mongoose.Schema.Types.ObjectId, ref: "Stockist" },
  },
  { timestamps: true }
);

StaffSchema.plugin(passwordResetTokenPlugin);

StaffSchema.set("toJSON", {
  transform: function (doc, ret) {
    delete ret.aadharCard;       
    delete ret.address;          
    delete ret.imagePublicId;
    delete ret.aadharPublicId;
    delete ret.password;
    delete ret.resetPasswordToken;
    delete ret.resetPasswordExpires;
    return ret;
  },
});

module.exports = mongoose.model("Staff", StaffSchema);
