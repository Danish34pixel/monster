const mongoose = require("mongoose");

const AnnouncementReadSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    announcement: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Announcement",
      required: true,
      index: true,
    },
    readAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

AnnouncementReadSchema.index({ user: 1, announcement: 1 }, { unique: true });

module.exports = mongoose.model("AnnouncementRead", AnnouncementReadSchema);
