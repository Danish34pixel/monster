const mongoose = require("mongoose");

// One document per login. Holds the id of the only refresh token that may be
// rotated; revoking the document ends that login's access and refresh tokens.
const AuthSessionSchema = new mongoose.Schema(
  {
    _id: { type: String },
    accountId: { type: String, required: true, index: true },
    jti: { type: String, required: true },
    previousJti: { type: String },
    rotatedAt: { type: Date },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// MongoDB removes a session once its refresh token can no longer be valid.
AuthSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("AuthSession", AuthSessionSchema);
