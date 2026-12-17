const mongoose = require("mongoose");

const ChatBlockSchema = new mongoose.Schema(
  {
    blockerId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    blockedId: { type: mongoose.Schema.Types.ObjectId, required: true },
  },
  { timestamps: true },
);
ChatBlockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });

module.exports = mongoose.model("ChatBlock", ChatBlockSchema);
