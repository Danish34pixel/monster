const jwt = require("jsonwebtoken");
const { JWT_SECRET } = require("../config/security");

// Short-lived, payment-only token. It carries NO login privileges: the normal
// `authenticate` middleware resolves tokens by `role`, and "stockist_payment"
// matches no account, so this token is rejected everywhere except the
// stockist-payment routes.
const PURPOSE = "stockist_payment";

function issueStockistPaymentToken(stockist) {
  return jwt.sign(
    { userId: String(stockist._id), role: PURPOSE, purpose: PURPOSE },
    JWT_SECRET,
    { expiresIn: process.env.STOCKIST_PAYMENT_TOKEN_TTL || "2h" },
  );
}

function verifyStockistPaymentToken(token) {
  const decoded = jwt.verify(token, JWT_SECRET);
  if (decoded.purpose !== PURPOSE) throw new jwt.JsonWebTokenError("wrong token purpose");
  return decoded;
}

module.exports = { issueStockistPaymentToken, verifyStockistPaymentToken };
