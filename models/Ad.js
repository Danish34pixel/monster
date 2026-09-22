const mongoose = require("mongoose");

const AdSchema = new mongoose.Schema(
  {
    image: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    stockists: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Stockist",
      },
    ],
    status: {
      type: String,
      enum: ["draft", "released", "paused"],
      default: "draft",
      index: true,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, required: true },
    releasedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

module.exports = mongoose.model("Ad", AdSchema);
