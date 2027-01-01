const jwt = require("jsonwebtoken");
const { JWT_SECRET } = require("../config/security");
const Stockist = require("../models/Stockist");

// Short-lived, payment-only token. It carries NO login privileges: the normal
// `authenticate` middleware resolves tokens by `role`, and "stockist_payment"
// matches no account, so this token is rejected everywhere except the
// stockist-payment routes.
const PURPOSE = "stockist_payment";

const versionOf = (stockist) => Number(stockist.paymentTokenVersion || 0);

// Call on a password reset, before saving. Other account types are ignored.
function revokeStockistPaymentTokens(account) {
  if (account instanceof Stockist) account.$inc("paymentTokenVersion", 1);
}

// False once the password was reset after the token was issued, or the
// stockist no longer exists. Reads only.
async function isStockistPaymentTokenCurrent(decoded) {
  const stockist = await Stockist.findById(decoded.userId);
  return Boolean(stockist) && Number(decoded.ptv || 0) === versionOf(stockist);
}

function issueStockistPaymentToken(stockist) {
  return jwt.sign(
    { userId: String(stockist._id), role: PURPOSE, purpose: PURPOSE, ptv: versionOf(stockist) },
    JWT_SECRET,
    { expiresIn: process.env.STOCKIST_PAYMENT_TOKEN_TTL || "2h" },
  );
}

function verifyStockistPaymentToken(token) {
  const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
  if (decoded.purpose !== PURPOSE) throw new jwt.JsonWebTokenError("wrong token purpose");
  return decoded;
}

module.exports = {
  issueStockistPaymentToken,
  verifyStockistPaymentToken,
  revokeStockistPaymentTokens,
  isStockistPaymentTokenCurrent,
};
