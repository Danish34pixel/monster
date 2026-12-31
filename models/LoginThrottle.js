const mongoose = require("mongoose");

// Failed-login counter for one account identifier. `_id` is a keyed hash, so
// no email address is stored. Rows exist for unknown identifiers too.
const LoginThrottleSchema = new mongoose.Schema(
  {
    _id: { type: String },
    failures: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

LoginThrottleSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("LoginThrottle", LoginThrottleSchema);
