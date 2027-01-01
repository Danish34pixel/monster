const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const Stockist = require("../models/Stockist");
const { bumpTokenVersion } = require("../services/sessionService");
const { reserveAttempt, clearAttempts } = require("../utils/passwordCheckThrottle");
const { describeError } = require("../utils/safeLog");
const { recordAdminAction } = require("../utils/adminAudit");
const Medicine = require("../models/Medicine");
const User = require("../models/User");
const { uploadToCloudinary } = require("../config/cloudinary");
const { firstMaintenanceDue, paymentsEnabled, maintenanceDate, NEW_POLICY } = require("../config/stockistBilling");
const {
  issueAccessToken,
  issueRefreshToken,
  buildTokenPayload,
} = require("../utils/tokenService");

function sanitizeStockist(stockist) {
  if (!stockist) return null;
  const obj =
    typeof stockist.toObject === "function"
      ? stockist.toObject()
      : { ...stockist };
  delete obj.password;
  delete obj.resetPasswordToken;
  delete obj.resetPasswordExpires;
  return obj;
}

function normalizeMedicineKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function extractStockistMedicineNames(stockist = {}) {
  const names = [];

  if (Array.isArray(stockist.medicines)) {
    for (const item of stockist.medicines) {
      if (typeof item === "string") {
        names.push(item);
      } else if (item && typeof item === "object") {
        names.push(item.name || item.medicineName || item.label || "");
      }
    }
  }

  if (Array.isArray(stockist.availableItems)) {
    for (const item of stockist.availableItems) {
      if (typeof item === "string") {
        names.push(item);
      } else if (item && typeof item === "object") {
        names.push(item.name || item.medicineName || item.label || "");
      }
    }
  }

  return names.filter(Boolean);
}

function buildStockistPayload(body = {}) {
  const payload = {
    name: body.name,
    contactPerson: body.contactPerson,
    phone: body.phone,
    email: body.email ? String(body.email).toLowerCase().trim() : undefined,
    licenseNumber: body.licenseNumber,
    roleType: body.roleType,
    cntxNumber: body.cntxNumber,
  };

  if (body.address) {
    if (typeof body.address === "object") {
      payload.address = {
        street: body.address.street,
        city: body.address.city,
        state: body.address.state,
        pincode: body.address.pincode,
      };
    } else if (typeof body.address === "string") {
      // Fallback for legacy string format: "Street, City, State - Pincode"
      const parts = body.address.split(",");
      payload.address = {
        street: parts[0]?.trim() || "",
        city: parts[1]?.trim() || "",
        state: parts[2]?.split("-")[0]?.trim() || "",
        pincode: parts[2]?.split("-")[1]?.trim() || "",
      };
    }
  }

  if (body.dob) {
    const d = new Date(body.dob);
    if (!Number.isNaN(d.getTime())) payload.dob = d;
  }

  if (body.licenseExpiry) {
    const d = new Date(body.licenseExpiry);
    if (!Number.isNaN(d.getTime())) payload.licenseExpiry = d;
  }

  return payload;
}

async function ensureUnique(email, phone) {
  if (email) {
    const [userExists, stockistExists] = await Promise.all([
      User.findOne({ email }).lean(),
      Stockist.findOne({ email }).lean(),
    ]);
    if (userExists || stockistExists) {
      throw new Error("Email already in use");
    }
  }

  if (phone) {
    const [userExistsByPhone, stockistExistsByPhone] = await Promise.all([
      User.findOne({ contactNo: phone }).lean(),
      Stockist.findOne({ phone }).lean(),
    ]);
    if (userExistsByPhone || stockistExistsByPhone) {
      throw new Error("Phone number already in use");
    }
  }
}

exports.getStockists = async (req, res) => {
  try {
    let { page = 1, limit = 10 } = req.query;
    page = Math.max(1, parseInt(page, 10) || 1);
    limit = Math.min(1000, Math.max(1, parseInt(limit, 10) || 10));

    const isAdmin = req.user && req.user.role === "admin";
    const filter = isAdmin ? {} : { approved: true, status: "approved" };
    const projection = isAdmin
      ? "name contactPerson phone email address status approved declined approvedAt companies createdAt updatedAt"
      : "name contactPerson phone address.city address.state status approved companies createdAt updatedAt";

    const totalStockists = await Stockist.countDocuments(filter);
    const data = await Stockist.find(filter)
      .select(projection)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    return res.json({
      success: true,
      currentPage: page,
      totalPages: Math.ceil(totalStockists / limit),
      totalStockists,
      count: data.length,
      data,
    });
  } catch (err) {
    console.error("list stockists error:", describeError(err));
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch stockists" });
  }
};

// GET /api/stockist/by-medicine?name=paracetamol
// Returns approved stockists whose medicines[] contains the search term.
// Falls back to all approved stockists if no specific inventory match found
// unless strict=true is passed.
exports.searchByMedicine = async (req, res) => {
  try {
    const rawName = String(req.query.name || "").trim();
    const strict = String(req.query.strict || "").toLowerCase() === "true";
    if (!rawName) {
      return res
        .status(400)
        .json({ success: false, message: "name query parameter is required" });
    }

    const queryKey = normalizeMedicineKey(rawName);
    const approvedStockists = await Stockist.find({
      status: "approved",
      approved: true,
    })
      .select(
        "name contactPerson phone cntxNumber address.city address.state medicines availableItems",
      )
      .lean();

    // Bulk-imported inventory lives on Medicine.stockists (not on the stockist
    // document), so include stockists linked that way too.
    const linkedDocs = await Medicine.find({ name: rawName })
      .collation({ locale: "en", strength: 2 })
      .select("stockists")
      .limit(500)
      .lean();
    const linkedStockistIds = new Set(
      linkedDocs.flatMap((m) => (m.stockists || []).map(String)),
    );

    const exactMatches = approvedStockists.filter((stockist) => {
      if (linkedStockistIds.has(String(stockist._id))) return true;
      const medNames = extractStockistMedicineNames(stockist);
      return medNames.some((name) => normalizeMedicineKey(name) === queryKey);
    });

    if (exactMatches.length > 0) {
      return res.json({
        success: true,
        count: exactMatches.length,
        data: exactMatches,
        matchType: "inventory",
      });
    }

    if (strict) {
      return res.json({
        success: true,
        count: 0,
        data: [],
        matchType: "inventory",
      });
    }

    return res.json({
      success: true,
      count: approvedStockists.length,
      data: approvedStockists,
      matchType: "general",
    });
  } catch (err) {
    console.error("searchByMedicine error:", describeError(err));
    return res.status(500).json({ success: false, message: "Search failed" });
  }
};

exports.uploadLicenseImage = async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No file uploaded" });
    }

    const result = await uploadToCloudinary(req.file, "stockist/licenses");
    return res
      .status(200)
      .json({ success: true, url: result.url, public_id: result.public_id });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "License upload failed" });
  }
};

exports.uploadProfileImage = async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No file uploaded" });
    }

    const result = await uploadToCloudinary(req.file, "stockist/profile");
    return res
      .status(200)
      .json({ success: true, url: result.url, public_id: result.public_id });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "Profile upload failed" });
  }
};

// Every new stockist: no registration fee, then the free months, then monthly
// maintenance at the current price.
function freeRegistration(now = new Date()) {
  return {
    registrationFeeStatus: "paid", // nothing is owed
    registrationFeeWaived: true,
    registrationPaidAt: now, // the registration date the free months count from
    billingPolicy: NEW_POLICY,
    maintenanceRequired: true,
    maintenanceNextDueDate: maintenanceDate(now),
  };
}

exports.createStockist = async (req, res) => {
  try {
    const payload = buildStockistPayload(req.body || {});
    if (!payload.name) {
      return res
        .status(400)
        .json({ success: false, message: "Stockist name is required." });
    }

    await ensureUnique(payload.email, payload.phone);

    if (req.body.password) {
      payload.password = await bcrypt.hash(String(req.body.password), 12);
    }

    payload.status = "approved";
    payload.approved = true;
    payload.declined = false;

    // Set server-side only; request body fields are never copied here.
    Object.assign(payload, freeRegistration());

    const stockist = await Stockist.create(payload);
    return res
      .status(201)
      .json({ success: true, data: sanitizeStockist(stockist) });
  } catch (err) {
    // Two identical requests can both pass the lookup; the unique index decides.
    if (err && err.code === 11000) {
      return res.status(409).json({ success: false, message: "Email already in use" });
    }
    if (String(err.message || "").includes("already in use")) {
      return res.status(400).json({ success: false, message: err.message });
    }
    return res
      .status(500)
      .json({ success: false, message: "Failed to create stockist" });
  }
};

exports.registerStockist = async (req, res) => {
  try {
    const payload = buildStockistPayload(req.body || {});
    if (!payload.name) {
      return res
        .status(400)
        .json({ success: false, message: "Stockist name is required." });
    }
    if (!payload.phone || payload.phone.trim().length < 7 || payload.phone.trim().length > 20) {
      return res.status(400).json({
        success: false,
        message: "A valid contact number (7-20 characters) is required.",
      });
    }

    // Login refuses passwords under 8 characters, so such an account could never
    // be used. An omitted password is still accepted, as before.
    const password = req.body.password ? String(req.body.password) : "";
    if (password && (password.length < 8 || password.length > 128)) {
      return res.status(400).json({ success: false, message: "Password must be 8 to 128 characters." });
    }

    // Run the independent slow steps concurrently: uniqueness check, password
    // hashing, and the Cloudinary uploads. ensureUnique rejects first on
    // duplicates, so no account is created in that case.
    const profileFile = req.files && req.files.profileImage && req.files.profileImage[0];
    const licenseFile = req.files && req.files.drugLicenseImage && req.files.drugLicenseImage[0];

    const [, hashedPassword, profileUpload, licenseUpload] = await Promise.all([
      ensureUnique(payload.email, payload.phone),
      req.body.password ? bcrypt.hash(String(req.body.password), 12) : null,
      profileFile ? uploadToCloudinary(profileFile, "stockist/profile") : null,
      licenseFile ? uploadToCloudinary(licenseFile, "stockist/licenses") : null,
    ]);

    if (hashedPassword) payload.password = hashedPassword;
    if (profileUpload) payload.profileImageUrl = profileUpload.url;
    if (licenseUpload) payload.licenseImageUrl = licenseUpload.url;

    // Self-registration must be verified by an admin before the stockist can
    // log in (login rejects any status other than "approved"). No tokens are
    // issued until then; the client waits on GET /api/auth/status/:id.
    payload.status = "pending";
    payload.approved = false;
    payload.declined = false;

    // No registration fee and no checkout, however the account is created.
    Object.assign(payload, freeRegistration());

    const stockist = await Stockist.create(payload);

    return res.status(201).json({
      success: true,
      message: "Registration received. Your account is pending admin approval.",
      paymentRequired: false,
      data: sanitizeStockist(stockist),
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ success: false, message: "Email already in use" });
    }
    if (String(err.message || "").includes("already in use")) {
      return res.status(400).json({ success: false, message: err.message });
    }
    console.error("Stockist registration failed:", describeError(err));
    return res
      .status(500)
      .json({ success: false, message: "Failed to register stockist" });
  }
};

// A stockist may re-check only their own password. Guessing is limited per
// account (see utils/passwordCheckThrottle.js).
exports.verifyStockistPassword = async (req, res) => {
  try {
    const { id, password } = req.body || {};
    if (!id || !password || !mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "id and password are required" });
    }

    // Checked before any lookup, so the answer says nothing about other ids.
    if (req.user.role !== "stockist" || String(req.user._id) !== String(id)) {
      return res.status(403).json({ success: false, message: "Access denied." });
    }

    if (!(await reserveAttempt(req.user._id))) {
      return res.status(429).json({
        success: false,
        message: "Too many failed attempts. Please try again later.",
      });
    }

    const stockist = await Stockist.findById(req.user._id).select("+password");
    const match = Boolean(
      stockist &&
        stockist.password &&
        (await bcrypt.compare(String(password), String(stockist.password))),
    );
    if (!match) {
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }

    await clearAttempts(req.user._id);
    return res.status(200).json({
      success: true,
      data: {
        _id: stockist._id,
        name: stockist.name,
        contactPerson: stockist.contactPerson,
        phone: stockist.phone,
        email: stockist.email,
        address: stockist.address || {},
      },
    });
  } catch (err) {
    console.error("verifyStockistPassword error:", describeError(err));
    return res
      .status(500)
      .json({ success: false, message: "Password verification failed" });
  }
};

exports.getMyProfile = async (req, res) => {
  if (!req.user || req.user.role !== "stockist") {
    return res
      .status(403)
      .json({ success: false, message: "Stockist access required." });
  }
  return res.status(200).json({ success: true, data: sanitizeStockist(req.user) });
};

exports.getStockistById = async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Stockist id required" });
    }

    const stockist = await Stockist.findById(id)
      .select(
        "name contactPerson phone email address profileImageUrl licenseImageUrl roleType status approved declined approvedAt companies createdAt updatedAt",
      )
      .populate({
        path: "companies",
        select: "name description active stockistNames",
      })
      .lean();

    if (!stockist) {
      return res
        .status(404)
        .json({ success: false, message: "Stockist not found" });
    }

    // Other accounts see approved stockists only, without the licence document.
    const viewer = req.user || {};
    const isSelf = viewer.role === "stockist" && String(viewer._id) === String(stockist._id);
    const isOwnStaff = viewer.role === "staff" && String(viewer.stockist) === String(stockist._id);
    if (viewer.role !== "admin" && !isSelf) {
      const listed = stockist.approved === true && stockist.status === "approved";
      if (!listed && !isOwnStaff) {
        return res
          .status(404)
          .json({ success: false, message: "Stockist not found" });
      }
      delete stockist.licenseImageUrl;
    }

    return res.status(200).json({ success: true, data: stockist });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch stockist" });
  }
};

exports.approveStockist = async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Stockist id required" });
    }

    const stockist = await Stockist.findById(id);
    if (!stockist) {
      return res
        .status(404)
        .json({ success: false, message: "Stockist not found" });
    }

    if (stockist.registrationFeeStatus !== "paid") {
      if (paymentsEnabled()) {
        return res.status(400).json({
          success: false,
          message: "Registration fee has not been paid by this stockist yet",
        });
      }
      // Signed up before payments were switched off: waive the fee for good, so
      // turning payments back on does not ask an approved stockist for it.
      const now = new Date();
      stockist.registrationFeeStatus = "paid";
      stockist.registrationFeeWaived = true;
      stockist.registrationPaidAt = now;
      stockist.maintenanceNextDueDate = firstMaintenanceDue(now);
    }

    stockist.approved = true;
    stockist.declined = false;
    stockist.status = "approved";
    stockist.approvedAt = new Date();
    stockist.approvedBy = String(req.user._id);
    await stockist.save();
    await recordAdminAction(req, "approve", { targetStockist: stockist._id });

    return res.json({
      success: true,
      message: "Stockist approved",
      data: sanitizeStockist(stockist),
    });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to approve stockist" });
  }
};

exports.declineStockist = async (req, res) => {
  try {
    const { id } = req.params || {};
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Stockist id required" });
    }

    const stockist = await Stockist.findById(id);
    if (!stockist) {
      return res
        .status(404)
        .json({ success: false, message: "Stockist not found" });
    }

    stockist.declined = true;
    stockist.approved = false;
    stockist.status = "declined";
    bumpTokenVersion(stockist);
    stockist.declinedAt = new Date();
    await stockist.save();
    await recordAdminAction(req, "decline", { targetStockist: stockist._id });

    return res.json({
      success: true,
      message: "Stockist declined",
      data: sanitizeStockist(stockist),
    });
  } catch (err) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to decline stockist" });
  }
};
