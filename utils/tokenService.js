const jwt = require("jsonwebtoken");
const {
  JWT_SECRET,
  JWT_REFRESH_SECRET,
  ACCESS_TOKEN_TTL,
  REFRESH_TOKEN_TTL,
} = require("../config/security");

// The only algorithm these tokens are signed with; anything else is refused.
const VERIFY = { algorithms: ["HS256"] };

function issueAccessToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL });
}

function issueRefreshToken(payload) {
  return jwt.sign(payload, JWT_REFRESH_SECRET, { expiresIn: REFRESH_TOKEN_TTL });
}

function verifyAccessToken(token) {
  return jwt.verify(token, JWT_SECRET, VERIFY);
}

function verifyRefreshToken(token) {
  return jwt.verify(token, JWT_REFRESH_SECRET, VERIFY);
}

function buildTokenPayload(user, role) {
  return {
    userId: String(user._id),
    email: user.email,
    role,
    tv: Number(user.tokenVersion || 0),
  };
}

module.exports = {
  issueAccessToken,
  issueRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  buildTokenPayload,
};
