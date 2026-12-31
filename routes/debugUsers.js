const crypto = require("crypto");

// GET /api/debug/users: mounted only when NODE_ENV=development (see app.js).
// Never returns password hashes, reset tokens or contact details.
const SAFE_FIELDS = "_id role approved declined accountStatus createdAt";

module.exports = async function debugUsers(req, res) {
  try {
    const expected = Buffer.from(String(process.env.DEBUG_TOKEN || ""));
    if (!expected.length) {
      return res.status(403).json({ success: false, message: "Debug token is not configured" });
    }
    const supplied = Buffer.from(String(req.headers["x-debug-token"] || ""));
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      return res.status(403).json({ success: false, message: "Invalid debug token" });
    }

    const User = require("../models/User");
    const count = await User.countDocuments();
    const sample = await User.find().select(SAFE_FIELDS).sort({ createdAt: -1 }).limit(10).lean();
    return res.json({ success: true, count, sample });
  } catch (e) {
    console.error("/api/debug/users error:", e && e.name);
    return res.status(500).json({ success: false, message: "Debug endpoint failed" });
  }
};
