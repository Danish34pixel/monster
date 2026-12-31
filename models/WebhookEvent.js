const mongoose = require("mongoose");

// Razorpay event ids already processed (delivery is at-least-once).
const schema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    type: { type: String },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 },
  },
  { versionKey: false },
);

module.exports = mongoose.models.WebhookEvent || mongoose.model("WebhookEvent", schema);
