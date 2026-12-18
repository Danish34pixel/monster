const User = require("../models/User");
const Stockist = require("../models/Stockist");
const Purchaser = require("../models/Purchaser");
const Staff = require("../models/Staff");
const { verifyAccessToken } = require("../utils/tokenService");
const { checkTrialStatus } = require("../utils/trialStatus");
const { getBillingState } = require("../config/stockistBilling");

async function resolveUserFromToken(decoded) {
  const { userId, role } = decoded;
  if (!userId) return null;

  if (role === "stockist") {
    const stockist = await Stockist.findById(userId).select(
      "-password -resetPasswordToken -resetPasswordExpires",
    );
    if (!stockist) return null;
    const obj = stockist.toObject();
    obj.role = "stockist";
    return obj;
  }

  if (role === "purchaser") {
    const purchaser = await Purchaser.findById(userId).select(
      "-password -resetPasswordToken -resetPasswordExpires",
    );
    if (!purchaser) return null;
    const obj = purchaser.toObject();
    obj.role = "purchaser";
    return obj;
  }

  if (role === "staff") {
    const staff = await Staff.findById(userId).select(
      "-password -resetPasswordToken -resetPasswordExpires",
    );
    if (!staff) return null;
    const obj = staff.toObject();
    obj.role = "staff";
    return obj;
  }

  const user = await User.findById(userId).select(
    "-password -resetPasswordToken -resetPasswordExpires",
  );
  if (!user) return null;
  const obj = user.toObject();
  obj.role = obj.role || "user";
  return obj;
}

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      console.warn(`[auth] 401 NO TOKEN — ${req.method} ${req.path}`);
      return res.status(401).json({
        success: false,
        message: "Access denied. No token provided.",
      });
    }

    const token = authHeader.slice(7);
    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch (verifyErr) {
      console.warn(`[auth] 401 VERIFY FAIL — ${req.method} ${req.path} — ${verifyErr.name}: ${verifyErr.message} — token prefix: ${token.slice(0, 20)}...`);
      throw verifyErr;
    }
    const user = await resolveUserFromToken(decoded);

    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Token is valid but user no longer exists.",
      });
    }

    // Stockists whose monthly maintenance is overdue beyond the grace period
    // lose API access until they pay (legacy stockists are never affected).
    if (user.role === "stockist" && getBillingState(user).blocked) {
      return res.status(402).json({
        success: false,
        accountStatus: "maintenance_overdue",
        message: "Your monthly maintenance charge is overdue. Please pay to regain access.",
      });
    }

    req.user = user;
    req.auth = decoded;
    return next();
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res
        .status(401)
        .json({ success: false, message: "Token expired." });
    }
    if (error.name === "JsonWebTokenError") {
      return res
        .status(401)
        .json({ success: false, message: "Invalid token." });
    }
    return res
      .status(500)
      .json({ success: false, message: "Token verification failed." });
  }
};

const optionalAuthenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      req.user = null;
      req.auth = null;
      return next();
    }

    const token = authHeader.slice(7);
    const decoded = verifyAccessToken(token);
    const user = await resolveUserFromToken(decoded);
    if (!user) {
      req.user = null;
      req.auth = null;
      return next();
    }

    req.user = user;
    req.auth = decoded;
    return next();
  } catch (error) {
    // Optional auth should not reject public requests on token issues.
    req.user = null;
    req.auth = null;
    return next();
  }
};

const isAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({
      success: false,
      message: "Access denied. Admin privileges required.",
    });
  }
  return next();
};

const isAdminOrStockist = (req, res, next) => {
  if (!req.user || !["admin", "stockist"].includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      message: "Access denied. Admin or stockist privileges required.",
    });
  }
  return next();
};

const SUBSCRIPTION_ROLES = new Set(["medical_owner", "user", "purchaser"]);

function accountModelForRole(role) {
  return role === "purchaser" ? Purchaser : User;
}

// Returns null if the account may use the app, else { body } for a 403.
// Applies to subscription roles only (medical owner / purchaser).
async function evaluateAccess(user) {
  if (!user || !SUBSCRIPTION_ROLES.has(user.role)) return null;
  const status = user.accountStatus;

  // Lazily expire an in-progress trial (only for accounts that never paid).
  if (status === "active" && !user.subscriptionEndDate) {
    const trial = checkTrialStatus(user);
    if (trial.applicable && !trial.trialActive) {
      const Model = accountModelForRole(user.role);
      await Model.findByIdAndUpdate(user._id, {
        isTrialActive: false,
        paymentRequired: true,
        accountStatus: "pending_payment",
      }).catch(() => {});
      return {
        body: {
          success: false,
          message: "Your trial period has ended. Please contact support for help with your account.",
          accountStatus: "pending_payment",
          trialActive: false,
          paymentRequired: true,
          trialEndDate: trial.trialEndDate,
        },
      };
    }
  }

  // Paid subscription that has run out.
  if (status === "active" && user.subscriptionEndDate && new Date(user.subscriptionEndDate) < new Date()) {
    return {
      body: {
        success: false,
        message: "Your access has expired. Please contact support for help with your account.",
        accountStatus: "subscription_expired",
        subscriptionEndDate: user.subscriptionEndDate,
      },
    };
  }

  if (status && status !== "active") {
    return {
      body: { success: false, message: "Account not yet active.", accountStatus: status },
    };
  }
  return null;
}

// Mounted at app level (before route-level authenticate), so it resolves the
// bearer token itself. Anonymous requests pass through; routes still enforce
// their own authenticate. Billing/auth routes are intentionally not gated so
// expired users can still renew on the website or delete their account.
const requireActiveAccount = (req, res, next) => {
  optionalAuthenticate(req, res, async () => {
    try {
      const blocked = await evaluateAccess(req.user);
      if (blocked) return res.status(403).json(blocked.body);
      return next();
    } catch (err) {
      return next(err);
    }
  });
};

module.exports = {
  authenticate,
  optionalAuthenticate,
  isAdmin,
  isAdminOrStockist,
  requireActiveAccount,
  evaluateAccess,
};
