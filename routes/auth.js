const express = require("express");
const escapeRegex = require("../utils/escapeRegex");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Stockist = require("../models/Stockist");
const Staff = require("../models/Staff");
const { logEvent } = require("../utils/eventLog");
const { describeError } = require("../utils/safeLog");
const logger = require("../utils/logger");
const { getBillingState, maintenanceDueDate } = require("../config/stockistBilling");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");

// Roles that must pay before login is granted
const SUBSCRIPTION_ROLES = new Set(["medical_owner", "user", "purchaser"]);
const { uploadToCloudinary } = require("../config/cloudinary");
const {
  upload,
  validateUploadedFiles,
  handleUploadError,
} = require("../middleware/upload");
const { authenticate, resolveSession } = require("../middleware/auth");
const { validateBody } = require("../middleware/validate");
const {
  authLimiter,
  passwordResetLimiter,
  refreshLimiter,
} = require("../middleware/rateLimiters");
const {
  signupSchema,
  loginSchema,
  refreshSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  resetPasswordTokenBodySchema,
  updateProfileSchema,
  purchaserSignupSchema,
} = require("../validation/schemas");
const {
  forgotPassword,
  resetPassword,
  resetPasswordWithToken,
} = require("../controllers/passwordController");
const { verifyRefreshToken } = require("../utils/tokenService");
const {
  issueSession,
  rotateSession,
  revokeSession,
  tokenVersionMatches,
} = require("../services/sessionService");
const { isAccessRevoked } = require("../utils/accountStatus");
const {
  loginKey,
  reserveLoginAttempt,
  clearLoginAttempts,
  passwordMatches,
  LOCKED_RESPONSE,
} = require("../utils/loginThrottle");
const { computeTrialEndDate, checkTrialStatus } = require("../utils/trialStatus");

const router = express.Router();

function sanitizeUser(userDoc, role) {
  if (!userDoc) return null;
  const obj =
    typeof userDoc.toObject === "function"
      ? userDoc.toObject()
      : { ...userDoc };
  delete obj.password;
  delete obj.resetPasswordToken;
  delete obj.resetPasswordExpires;
  // Clients keep this object in browser or app storage, so identity documents
  // stay out of it. Screens that show them fetch the record itself.
  for (const field of ["aadharNo", "aadharImage", "aadharCard", "aadharPublicId", "imagePublicId"]) {
    delete obj[field];
  }
  if (role) obj.role = role;
  return obj;
}

const optionalSingleUpload = (fieldName) => (req, res, next) => {
  if (req.is("multipart/form-data")) {
    return upload.single(fieldName)(req, res, next);
  }
  return next();
};

async function resolveStaffWorkplaceFromPayload(payload = {}) {
  const typeRaw = payload.workForType || payload.worksUnderType;
  const nameRaw = payload.workForName || payload.worksUnderName;
  const idRaw = payload.workForId || payload.workFor;
  const type = String(typeRaw || "")
    .trim()
    .toLowerCase();
  const normalizedType = type === "retailer" ? "medical" : type;
  const name = String(nameRaw || "").trim();
  const id = idRaw && String(idRaw).length === 24 ? idRaw : undefined;

  if (!["stockist", "medical"].includes(normalizedType)) {
    throw new Error("Please select where you work: stockist or medical.");
  }
  if (!name) {
    throw new Error("Please provide stockist/medical name.");
  }

  let resolvedId = id;
  if (!resolvedId) {
    if (normalizedType === "stockist") {
      const stockist = await Stockist.findOne({
        name: { $regex: `^${escapeRegex(name)}$`, $options: "i" },
        approved: true,
        status: "approved",
      })
        .select("_id")
        .lean();
      if (stockist) resolvedId = stockist._id;
    } else {
      const medical = await User.findOne({
        medicalName: { $regex: `^${escapeRegex(name)}$`, $options: "i" },
        approved: true,
      })
        .select("_id")
        .lean();
      if (medical) resolvedId = medical._id;
    }
  }

  if (!resolvedId) {
    throw new Error(
      normalizedType === "stockist"
        ? "Selected wholesaler was not found. Please enter a valid stockist name."
        : "Selected retailer was not found. Please enter a valid medical name.",
    );
  }

  return {
    workForType: normalizedType,
    workForId: resolvedId,
    workForName: name,
    stockist: normalizedType === "stockist" ? resolvedId : undefined,
  };
}

async function resolveAccountByRole(email, role) {
  if (role === "stockist") {
    const stockist = await Stockist.findOne({ email }).select("+password");
    if (!stockist || !stockist.password) return null;
    return { role: "stockist", user: stockist };
  }

  if (role === "purchaser") {
    const purchaser = await Purchaser.findOne({ email }).select("+password");
    if (!purchaser || !purchaser.password) return null;
    return { role: "purchaser", user: purchaser };
  }

  if (role === "staff") {
    const staff = await Staff.findOne({ email }).select("+password");
    if (!staff || !staff.password) return null;
    return { role: "staff", user: staff };
  }

  const owner = await User.findOne({ email }).select("+password");
  if (!owner || !owner.password) return null;
  return { role: owner.role || "user", user: owner };
}

router.post(
  "/signup",
  authLimiter,
  optionalSingleUpload("drugLicenseImage"),
  validateUploadedFiles,
  handleUploadError,
  async (req, res) => {
    try {
      const parse = signupSchema.safeParse(req.body || {});
      if (!parse.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid request payload",
          errors: parse.error.issues.map((i) => i.message),
        });
      }

      const payload = parse.data;
      const email = payload.email.toLowerCase();
      const drugLicenseNo = payload.drugLicenseNo.toUpperCase();

      const existingUser = await User.findOne({
        $or: [{ email }, { drugLicenseNo }],
      }).lean();

      if (existingUser) {
        return res.status(409).json({
          success: false,
          message:
            existingUser.email === email
              ? "Email already registered"
              : "Drug license number already registered",
        });
      }

      let drugLicenseImageUrl;
      if (req.file) {
        const uploadResult = await uploadToCloudinary(
          req.file,
          "medtek/licenses",
        );
        drugLicenseImageUrl = uploadResult.url;
      } else if (payload.drugLicenseImage) {
        drugLicenseImageUrl = payload.drugLicenseImage;
      } else {
        return res.status(400).json({
          success: false,
          message:
            "drugLicenseImage is required. Upload a file or provide a valid image URL.",
        });
      }

      const hashedPassword = await bcrypt.hash(payload.password, 12);

      // No free trial: the account stays locked until a plan is paid for.
      const user = await User.create({
        medicalName: payload.medicalName,
        ownerName: payload.ownerName,
        address: payload.address,
        email,
        contactNo: payload.contactNo,
        drugLicenseNo,
        drugLicenseImage: drugLicenseImageUrl,
        password: hashedPassword,
        role: "medical_owner",
        accountStatus: "pending_payment",
        paymentStatus: "unpaid",
        isTrialActive: false,
        paymentRequired: true,
      });

      logEvent(user._id, "User", "signup_submitted", {
        email,
        role: "medical_owner",
        paymentRequired: true,
      });

      const tokens = await issueSession(user, "medical_owner");
      return res.status(201).json({
        success: true,
        message: "Registered. Please choose a plan and pay to activate your account.",
        user: sanitizeUser(user, "medical_owner"),
        ...tokens,
        accountStatus: "pending_payment",
        trialActive: false,
        paymentRequired: true,
      });
    } catch (error) {
      console.error("Signup error:", describeError(error));
      if (error && error.code === 11000) {
        return res
          .status(409)
          .json({ success: false, message: "Duplicate value detected" });
      }
      return res.status(500).json({
        success: false,
        message: "Server error during registration",
      });
    }
  },
);

router.get("/medical-owners", async (req, res) => {
  try {
    const data = await User.find({ approved: true })
      .select("medicalName ownerName")
      .sort({ medicalName: 1 })
      .lean();
    return res.json({
      success: true,
      data: (data || []).map((u) => ({
        _id: u._id,
        name: u.medicalName,
        ownerName: u.ownerName,
      })),
    });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to load medical owners" });
  }
});

router.post(
  "/staff-signup",
  authLimiter,
  upload.fields([
    { name: "image", maxCount: 1 },
    { name: "aadharCard", maxCount: 1 },
  ]),
  validateUploadedFiles,
  handleUploadError,
  async (req, res) => {
    try {
      if (!req.files || !req.files.image || !req.files.aadharCard) {
        return res
          .status(400)
          .json({
            success: false,
            message: "Image and Aadhar card are required",
          });
      }

      const {
        fullName,
        contact,
        email,
        address,
        password,
        currentWorkingPlace,
        isFresher,
      } = req.body;
      if (!fullName || !contact || !email || !password) {
        return res
          .status(400)
          .json({ success: false, message: "All fields are required" });
      }

      const normalizedEmail = email.toLowerCase();
      const existing = await Staff.findOne({ email: normalizedEmail });
      if (existing) {
        return res
          .status(409)
          .json({ success: false, message: "Email already registered" });
      }

      if (String(password).length < 8 || String(password).length > 128) {
        return res
          .status(400)
          .json({ success: false, message: "Password must be 8 to 128 characters." });
      }

      // Checked before the identity documents are uploaded, so a refused signup
      // leaves no copy of them in cloud storage.
      const workplace = await resolveStaffWorkplaceFromPayload(req.body || {});
      const hashedPassword = await bcrypt.hash(String(password), 12);
      const [imgRes, aadharRes] = await Promise.all([
        uploadToCloudinary(req.files.image[0], "medtek/staff"),
        uploadToCloudinary(req.files.aadharCard[0], "medtek/staff"),
      ]);

      const staff = await Staff.create({
        fullName,
        contact,
        email: normalizedEmail,
        address,
        password: hashedPassword,
        currentWorkingPlace,
        isFresher: isFresher === "true" || isFresher === true,
        image: imgRes.url,
        aadharCard: aadharRes.url,
        imagePublicId: imgRes.public_id,
        aadharPublicId: aadharRes.public_id,
        approved: false,
        approvalStatus: "pending",
        ...workplace,
      });

      return res.status(201).json({
        success: true,
        message: "Registration submitted. Your account is under verification by your organization.",
        status: "pending",
        user: sanitizeUser(staff, "staff"),
      });
    } catch (error) {
      if (
        String(error.message || "").includes("Please select") ||
        String(error.message || "").includes("Please provide") ||
        String(error.message || "").includes("not found")
      ) {
        return res.status(400).json({ success: false, message: error.message });
      }
      return res
        .status(500)
        .json({ success: false, message: "Server error during staff signup" });
    }
  },
);

router.get("/staff-status/:id", async (req, res) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid id" });
    }
    const staff = await Staff.findById(req.params.id)
      .select("approvalStatus workForName")
      .lean();
    if (!staff) return res.status(404).json({ success: false, message: "Not found" });
    return res.json({
      success: true,
      status: staff.approvalStatus || "approved",
      workForName: staff.workForName,
    });
  } catch {
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post(
  "/login",
  authLimiter,
  validateBody(loginSchema, {
    failure: { status: 401, message: "Invalid credentials" },
  }),
  async (req, res) => {
    try {
      const { email, password, role } = req.body;
      const normalizedEmail = email.toLowerCase();

      // Per-account lockout, checked and counted before anything is looked up.
      const bucket = role === "medicalOwner" ? "user" : role;
      const throttleKey = loginKey(bucket, normalizedEmail);
      // Never the email or the password: accountRef only groups attempts.
      const loginFailed = (reason) =>
        logger.warn("security.login_failed", { reason, role, ip: req.ip, accountRef: throttleKey.slice(0, 12) });
      if (!(await reserveLoginAttempt(throttleKey))) {
        loginFailed("locked");
        return res.status(429).json(LOCKED_RESPONSE);
      }

      const account = await resolveAccountByRole(normalizedEmail, role);
      const isMatch = await passwordMatches(password, account?.user.password);
      if (!account || !isMatch) {
        loginFailed("invalid_credentials");
        return res
          .status(401)
          .json({ success: false, message: "Invalid credentials" });
      }
      await clearLoginAttempts(throttleKey);
      const { user } = account;

      if (account.role === "stockist") {
        const billing = getBillingState(user);
        const declined = user.declined === true || user.status === "declined";
        if (!declined && (billing.registrationDue || billing.blocked)) {
          // Payment-only token so the client can continue to checkout; this
          // is not a login token.
          return res.status(403).json({
            success: false,
            accountStatus: billing.registrationDue ? "pending_payment" : "maintenance_overdue",
            message: billing.registrationDue
              ? "Please pay the Rs.100 registration fee to continue."
              : "Your monthly maintenance charge is overdue. Please pay to regain access.",
            paymentToken: issueStockistPaymentToken(user),
            maintenanceNextDueDate: maintenanceDueDate(user),
          });
        }
        if (declined || user.status !== "approved") {
          return res.status(403).json({
            success: false,
            message:
              declined
                ? "Your registration was declined by admin."
                : "Your account is under review. Please wait for admin approval.",
          });
        }
      }

      if (account.role === "staff") {
        const status =
          user.approvalStatus || (user.approved ? "approved" : "pending");
        if (status !== "approved") {
          return res.status(403).json({
            success: false,
            message:
              status === "declined"
                ? "Your staff request was declined by the selected organization."
                : "Your staff account is pending approval from your organization.",
            status,
          });
        }
      }

      // An account an admin has declined gets no session at all. ("rejected"
      // accounts are answered with their own message by the gate below.)
      if (SUBSCRIPTION_ROLES.has(account.role) && user.declined === true && user.accountStatus !== "rejected") {
        return res.status(403).json({
          success: false,
          message: "Your account has been declined. Please contact support.",
          accountStatus: "rejected",
        });
      }

      // Subscription gate: medical_owner and purchaser must be active
      if (SUBSCRIPTION_ROLES.has(account.role)) {
        const acctStatus = user.accountStatus;
        if (acctStatus && acctStatus !== "active") {
          const messages = {
            pending_payment: "Payment required. Please choose a plan and pay to activate your account.",
            pending_admin_verification: "Your account is awaiting admin verification.",
            rejected: "Your account has been rejected. Please contact support.",
          };
          logEvent(user._id, account.role === "purchaser" ? "Purchaser" : "User", "login_blocked", {
            reason: acctStatus,
          });
          // Issue tokens so the app can continue on to the payment flow /
          // poll approval status — except for "rejected", which is a dead
          // end with no follow-up action.
          const blockedResponse = {
            success: false,
            message: messages[acctStatus] || "Account not active.",
            accountStatus: acctStatus,
          };
          if (!isAccessRevoked(user, account.role)) {
            Object.assign(blockedResponse, await issueSession(user, account.role));
            blockedResponse.user = sanitizeUser(user, account.role);
          }
          return res.status(403).json(blockedResponse);
        }

        // Check subscription expiry for active accounts
        if (acctStatus === "active" && user.subscriptionEndDate) {
          const expired = new Date(user.subscriptionEndDate) < new Date();
          if (expired) {
            logEvent(user._id, account.role === "purchaser" ? "Purchaser" : "User", "login_blocked", {
              reason: "subscription_expired",
              expiredAt: user.subscriptionEndDate,
            });
            return res.status(403).json({
              success: false,
              message: "Your access has expired. Please contact support for help with your account.",
              accountStatus: "subscription_expired",
              subscriptionEndDate: user.subscriptionEndDate,
              ...(await issueSession(user, account.role)),
              user: sanitizeUser(user, account.role),
            });
          }
        }

        // Check trial expiry for accounts that have never completed a real
        // paid subscription (subscriptionEndDate is only set once they have).
        if (acctStatus === "active" && !user.subscriptionEndDate) {
          const trial = checkTrialStatus(user);
          if (trial.applicable && !trial.trialActive) {
            user.isTrialActive = false;
            user.paymentRequired = true;
            user.accountStatus = "pending_payment";
            await user.save();

            logEvent(user._id, account.role === "purchaser" ? "Purchaser" : "User", "login_blocked", {
              reason: "trial_expired",
              trialEndDate: trial.trialEndDate,
            });
            return res.status(403).json({
              success: false,
              message:
                "Your trial period has ended. Please contact support for help with your account.",
              accountStatus: "pending_payment",
              trialActive: false,
              paymentRequired: true,
              trialEndDate: trial.trialEndDate,
              ...(await issueSession(user, account.role)),
              user: sanitizeUser(user, account.role),
            });
          }
        }
      }

      const { accessToken, refreshToken } = await issueSession(user, account.role);

      logEvent(user._id, account.role === "purchaser" ? "Purchaser" : "User", "login_success", {
        role: account.role,
      });

      return res.json({
        success: true,
        message: "Login successful",
        accessToken,
        refreshToken,
        user: sanitizeUser(user, account.role),
      });
    } catch (error) {
      return res
        .status(500)
        .json({ success: false, message: "Server error during login" });
    }
  },
);

router.post(
  "/refresh",
  refreshLimiter,
  validateBody(refreshSchema),
  async (req, res) => {
    try {
      const { refreshToken } = req.body;
      const decoded = verifyRefreshToken(refreshToken);

      const account = await resolveAccountByRole(
        String(decoded.email).toLowerCase(),
        decoded.role,
      );
      const invalid = () =>
        res.status(401).json({ success: false, message: "Invalid refresh token" });

      if (!account || String(account.user._id) !== String(decoded.userId)) return invalid();

      const current = { ...account.user.toObject(), role: decoded.role };
      if (!tokenVersionMatches(decoded, current) || isAccessRevoked(current, decoded.role)) {
        return invalid();
      }

      const { evaluateAccess } = require("../middleware/auth");
      const blocked = await evaluateAccess(current);
      if (blocked) return res.status(403).json(blocked.body);

      const tokens = await rotateSession(account.user, decoded.role, decoded, refreshToken);
      if (!tokens) return invalid();
      return res.json({ success: true, ...tokens });
    } catch (error) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid refresh token" });
    }
  },
);

// Permanent self-service account deletion (required by Apple 5.1.1(v) / Google Play).
router.delete("/me", authenticate, async (req, res) => {
  try {
    await require("../utils/accountDeletion").deleteAccount(req.user);
    return res.json({ success: true, message: "Account deleted" });
  } catch (err) {
    return res
      .status(err.status || 500)
      .json({ success: false, message: err.status ? err.message : "Failed to delete account" });
  }
});

router.get("/me", authenticate, async (req, res) => {
  return res.json({
    success: true,
    user: sanitizeUser(req.user, req.user.role),
  });
});

router.get("/status/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || id.length !== 24)
      return res.status(400).json({ success: false, message: "Invalid ID" });

    const stockist = await Stockist.findById(id)
      .select("approved declined status")
      .lean();
    if (stockist) return res.json({ success: true, data: stockist });

    const user = await User.findById(id)
      .select("approved declined status")
      .lean();
    if (user) return res.json({ success: true, data: user });

    const purchaser = await Purchaser.findById(id)
      .select("approved verified status")
      .lean();
    if (purchaser)
      return res.json({
        success: true,
        data: {
          approved: purchaser.approved || purchaser.verified,
          declined: false,
          status: purchaser.approved ? "approved" : "processing",
        },
      });

    const staff = await Staff.findById(id)
      .select("approved approvalStatus")
      .lean();
    if (staff) {
      const status =
        staff.approvalStatus || (staff.approved ? "approved" : "processing");
      return res.json({
        success: true,
        data: {
          approved: status === "approved",
          declined: status === "declined",
          status,
        },
      });
    }

    return res
      .status(404)
      .json({ success: false, message: "Record not found" });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

router.post(
  "/forgot-password",
  passwordResetLimiter,
  validateBody(forgotPasswordSchema),
  forgotPassword,
);
router.post(
  "/reset-password",
  passwordResetLimiter,
  validateBody(resetPasswordSchema),
  resetPassword,
);

// Link-based reset flow: token travels in the URL (emailed reset link),
// new password pair travels in the body.
router.post(
  "/reset-password/:token",
  passwordResetLimiter,
  validateBody(resetPasswordTokenBodySchema),
  resetPasswordWithToken,
);

router.put(
  "/profile",
  authenticate,
  upload.single("drugLicenseImage"),
  validateUploadedFiles,
  handleUploadError,
  async (req, res) => {
    try {
      if (req.user.role !== "user" && req.user.role !== "admin") {
        return res
          .status(403)
          .json({
            success: false,
            message: "Only medical owners can update profile",
          });
      }

      const parse = updateProfileSchema.safeParse(req.body || {});
      if (!parse.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid request payload",
          errors: parse.error.issues.map((i) => i.message),
        });
      }

      const updateData = { ...parse.data };
      if (req.file) {
        const uploadResult = await uploadToCloudinary(
          req.file,
          "medtek/licenses",
        );
        updateData.drugLicenseImage = uploadResult.url;
      }

      const updatedUser = await User.findByIdAndUpdate(
        req.user._id,
        updateData,
        {
          returnDocument: "after",
          runValidators: true,
        },
      ).select("-password -resetPasswordToken -resetPasswordExpires");

      return res.json({
        success: true,
        message: "Profile updated successfully",
        user: sanitizeUser(updatedUser, updatedUser.role || "user"),
      });
    } catch (error) {
      return res
        .status(500)
        .json({
          success: false,
          message: "Server error while updating profile",
        });
    }
  },
);

// Ends this login only. Accepts the access token, the refresh token in the
// body, or both, so a client whose access token has expired can still revoke
// its session. A token issued before sessions existed has no session id, so
// logging out with it ends every session of the account.
router.post("/logout", async (req, res) => {
  try {
    const header = req.headers.authorization || "";
    let ended = false;

    if (header.startsWith("Bearer ")) {
      const session = await resolveSession(header.slice(7)).catch((err) => {
        if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") return null;
        throw err;
      });
      if (session && !session.failure) {
        await endSession(session.user._id, session.user.role, session.decoded.sid);
        ended = true;
      }
    }

    const { refreshToken } = req.body || {};
    if (typeof refreshToken === "string" && refreshToken) {
      ended = (await endSessionByRefreshToken(refreshToken)) || ended;
    }

    if (!ended) {
      return res.status(401).json({ success: false, message: "No active session to end." });
    }
    return res.json({ success: true, message: "Logout successful" });
  } catch (error) {
    console.error("Logout error:", describeError(error));
    return res.status(500).json({ success: false, message: "Logout failed" });
  }
});

const modelForRole = (role) =>
  ({ stockist: Stockist, purchaser: Purchaser, staff: Staff })[role] || User;

async function endSession(accountId, role, sid) {
  if (sid) return revokeSession(sid);
  await modelForRole(role).updateOne({ _id: accountId }, { $inc: { tokenVersion: 1 } });
}

// True when the token was genuine and can no longer be used afterwards.
async function endSessionByRefreshToken(token) {
  let decoded;
  try {
    decoded = verifyRefreshToken(token);
  } catch {
    return false;
  }
  if (decoded.sid) {
    await revokeSession(decoded.sid);
    return true;
  }
  const account = await modelForRole(decoded.role).findById(decoded.userId).lean();
  if (!account || !tokenVersionMatches(decoded, account)) return false;
  await endSession(account._id, decoded.role, null);
  return true;
}

router.post(
  "/purchaser-signup",
  authLimiter,
  upload.fields([
    { name: "aadharImage", maxCount: 1 },
    { name: "personalPhoto", maxCount: 1 },
  ]),
  validateUploadedFiles,
  handleUploadError,
  async (req, res) => {
    try {
      const parse = purchaserSignupSchema.safeParse(req.body || {});
      if (!parse.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid request payload",
          errors: parse.error.issues.map((i) => i.message),
        });
      }

      if (
        !req.files ||
        !req.files.aadharImage ||
        !req.files.personalPhoto ||
        req.files.aadharImage.length === 0 ||
        req.files.personalPhoto.length === 0
      ) {
        return res.status(400).json({
          success: false,
          message: "Aadhar image and personal photo are required",
        });
      }

      const payload = parse.data;
      const email = payload.email.toLowerCase();
      const [userEx, stockistEx, purchaserEx, staffEx] = await Promise.all([
        User.findOne({ email }).lean(),
        Stockist.findOne({ email }).lean(),
        Purchaser.findOne({ email }).lean(),
        Staff.findOne({ email }).lean(),
      ]);

      if (userEx || stockistEx || purchaserEx || staffEx) {
        return res
          .status(409)
          .json({ success: false, message: "Email already registered" });
      }

      const [aadharUpload, photoUpload] = await Promise.all([
        uploadToCloudinary(
          req.files.aadharImage[0],
          "medi-trap/purchasers/aadhar",
        ),
        uploadToCloudinary(
          req.files.personalPhoto[0],
          "medi-trap/purchasers/photo",
        ),
      ]);

      const hashedPassword = await bcrypt.hash(payload.password, 12);

      // No free trial: the account stays locked until a plan is paid for.
      const purchaser = await Purchaser.create({
        fullName: payload.fullName,
        email,
        address: payload.address,
        contactNo: payload.contactNo,
        password: hashedPassword,
        aadharImage: aadharUpload.url,
        photo: photoUpload.url,
        approved: true,
        verified: true,
        accountStatus: "pending_payment",
        paymentStatus: "unpaid",
        isTrialActive: false,
        paymentRequired: true,
      });

      logEvent(purchaser._id, "Purchaser", "signup_submitted", {
        email,
        role: "purchaser",
        paymentRequired: true,
      });

      const tokens = await issueSession(purchaser, "purchaser");

      return res.status(201).json({
        success: true,
        message: "Registered. Please choose a plan and pay to activate your account.",
        ...tokens,
        accountStatus: "pending_payment",
        trialActive: false,
        paymentRequired: true,
        purchaser: {
          _id: purchaser._id,
          fullName: purchaser.fullName,
          accountStatus: "pending_payment",
        },
      });
    } catch (error) {
      console.error("Purchaser signup error:", describeError(error));
      return res
        .status(500)
        .json({ success: false, message: "Internal Server Error" });
    }
  },
);

router.__test = { resolveStaffWorkplaceFromPayload };
module.exports = router;
