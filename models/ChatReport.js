const mongoose = require("mongoose");

// User reports of chat messages (Apple 1.2 / Google UGC policy). Reviewed by admins.
const ChatReportSchema = new mongoose.Schema(
  {
    reporterId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    reportedUserId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    requestId: { type: mongoose.Schema.Types.ObjectId, ref: "UrgentRequest" },
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: "UrgentRequestMessage" },
    messageText: { type: String, maxlength: 1000 },
    reason: { type: String, trim: true, maxlength: 300, default: "" },
    status: { type: String, enum: ["open", "reviewed", "actioned"], default: "open" },
  },
  { timestamps: true },
);

module.exports = mongoose.model("ChatReport", ChatReportSchema);
