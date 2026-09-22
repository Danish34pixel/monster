const mongoose = require("mongoose");

const AnnouncementSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 200 },
    message: { type: String, required: true, trim: true, maxlength: 1000 },
    targetRoles: {
      type: [String],
      default: ["medical_owner", "user", "stockist", "purchaser", "staff"],
      index: true,
    },
    status: {
      type: String,
      enum: ["draft", "released", "paused"],
      default: "draft",
      index: true,
    },
    releasedAt: { type: Date, default: null },
    isActive: { type: Boolean, default: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, required: true },
    readBy: [{ type: mongoose.Schema.Types.ObjectId }],
  },
  { timestamps: true },
);

module.exports = mongoose.model("Announcement", AnnouncementSchema);
