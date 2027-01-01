const { rateLimit } = require("express-rate-limit");
const logger = require("../utils/logger");
const { redact } = require("../utils/safeLog");

const jsonRateLimitHandler = (message) => (req, res) => {
  logger.warn("security.rate_limited", {
    path: redact(req.baseUrl + req.path),
    ip: req.ip,
    userId: req.user && String(req.user._id || req.user.id),
  });
  return res.status(429).json({
    success: false,
    message,
  });
};

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.AUTH_RATE_LIMIT_MAX || 10),
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler("Too many authentication attempts. Please try again later."),
});

const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.PASSWORD_RESET_RATE_LIMIT_MAX || 5),
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler("Too many password reset attempts. Please try again later."),
});

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.REFRESH_RATE_LIMIT_MAX || 30),
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler("Too many token refresh attempts. Please try again later."),
});

// Prevent rapid-fire accept hammering; 10 attempts per minute per IP is
// generous for legitimate one-tap use but blocks script loops.
const acceptLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.ACCEPT_RATE_LIMIT_MAX || 10),
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler("Too many accept attempts. Please slow down."),
});

const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.PAYMENT_RATE_LIMIT_MAX || 20),
  standardHeaders: true,
  legacyHeaders: false,
  handler: jsonRateLimitHandler("Too many payment attempts. Please try again later."),
});

// Keyed by account (mount after `authenticate`).
const demandCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.DEMAND_RATE_LIMIT_MAX || 30),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id || req.user.id),
  handler: jsonRateLimitHandler("Too many demands created. Please try again later."),
});

// Keyed by account (mount after `authenticate`), so changing IP does not help.
const passwordVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.STOCKIST_PASSWORD_RATE_LIMIT_MAX || 10),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id || req.user.id),
  handler: jsonRateLimitHandler("Too many attempts. Please try again later."),
});

// Per account, for actions that create records other people receive.
const perAccountLimiter = (envName, fallback, message) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env[envName] || fallback),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => String(req.user._id || req.user.id),
    handler: jsonRateLimitHandler(message),
  });

const purchasingCardLimiter = perAccountLimiter(
  "PURCHASING_CARD_RATE_LIMIT_MAX",
  5,
  "Too many purchasing card requests. Please try again later.",
);
const urgentCreateLimiter = perAccountLimiter(
  "URGENT_REQUEST_RATE_LIMIT_MAX",
  30,
  "Too many urgent requests. Please try again later.",
);
const chatLimiter = perAccountLimiter(
  "CHAT_RATE_LIMIT_MAX",
  200,
  "Too many messages. Please slow down.",
);

module.exports = {
  purchasingCardLimiter,
  urgentCreateLimiter,
  chatLimiter,
  passwordVerifyLimiter,
  demandCreateLimiter,
  authLimiter,
  passwordResetLimiter,
  refreshLimiter,
  acceptLimiter,
  paymentLimiter,
};
