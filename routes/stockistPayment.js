const crypto = require("crypto");
const express = require("express");
const { renderStockistCheckoutPage } = require("../utils/stockistCheckoutPage");
const { authenticate, isAdmin } = require("../middleware/auth");
const { paymentLimiter } = require("../middleware/rateLimiters");
const { verifyStockistPaymentToken, isStockistPaymentTokenCurrent } = require("../utils/stockistPaymentToken");
const c = require("../controllers/stockistPaymentController");

const router = express.Router();

// Accepts ONLY the payment-purpose token issued at registration / by a
// blocked login. It is not a login token.
async function requireStockistPaymentToken(req, res, next) {
  const expired = () =>
    res.status(401).json({ success: false, message: "Payment session expired. Please log in again." });
  try {
    const h = req.headers.authorization || "";
    if (!h.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "Payment session missing." });
    }
    req.stockistPayment = verifyStockistPaymentToken(h.slice(7));
  } catch (err) {
    return expired();
  }
  // A lookup failure goes to the error handler (500), not "expired".
  if (!(await isStockistPaymentTokenCurrent(req.stockistPayment))) return expired();
  return next();
}

// Public hosted checkout page (HTML). The token lives in the URL #fragment and
// is only used by the page's own fetch() calls to the routes below.
router.get("/checkout", (req, res) => {
  const nonce = crypto.randomBytes(16).toString("base64");
  // Helmet's default CSP blocks Razorpay; override it for this one page only.
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      `script-src 'self' 'nonce-${nonce}' https://checkout.razorpay.com`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https:",
      "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com https://checkout.razorpay.com",
      "frame-src https://api.razorpay.com https://checkout.razorpay.com",
      "form-action 'self' https://api.razorpay.com",
      "base-uri 'none'",
      "object-src 'none'",
    ].join("; "),
  );
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.type("html").send(renderStockistCheckoutPage(nonce));
});

// Admin-only recovery paths (normal admin login token, NOT the payment token).
// Resuming a paused subscription is the merchant's call; refund retries are
// idempotent (they check Razorpay's refund list first).
router.post("/admin/:stockistId/autopay/resume", authenticate, isAdmin, c.adminResumeAutopay);
router.post("/admin/:stockistId/autopay/sync", authenticate, isAdmin, c.adminSyncAutopay);
router.post("/admin/:stockistId/autopay/replace", authenticate, isAdmin, c.adminStartReplacement);
router.post("/admin/:stockistId/autopay/replacement/finalize", authenticate, isAdmin, c.adminFinalizeReplacement);
router.get("/admin/refunds", authenticate, isAdmin, c.adminListRefunds);
router.post("/admin/refunds/sweep", authenticate, isAdmin, c.adminSweepRefunds);
router.get("/admin/refunds/:paymentId", authenticate, isAdmin, c.adminGetRefund);
router.post("/admin/refunds/:paymentId/retry", authenticate, isAdmin, c.adminRetryRefund);

router.use(requireStockistPaymentToken);
router.get("/status", c.getStatus);
router.post("/registration/order", paymentLimiter, c.createRegistrationOrder);
router.post("/registration/verify", paymentLimiter, c.verifyRegistration);
router.get("/overdue/status", c.getOverdueStatus);
router.post("/overdue/order", paymentLimiter, c.createOverdueOrder);
router.post("/overdue/verify", paymentLimiter, c.verifyOverduePayment);
router.post("/autopay/subscription", paymentLimiter, c.createAutopaySubscription);
router.post("/autopay/verify", paymentLimiter, c.verifyAutopay);

module.exports = router;
