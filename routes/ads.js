const express = require("express");
const fs = require("fs");
const mongoose = require("mongoose");
const Ad = require("../models/Ad");
const Stockist = require("../models/Stockist");
const { uploadToCloudinary } = require("../config/cloudinary");
const { authenticate, isAdmin } = require("../middleware/auth");
const { adUpload, handleUploadError, validateAdContent } = require("../middleware/upload");
const { describeError } = require("../utils/safeLog");

const router = express.Router();
const ELIGIBLE_ROLES = new Set([
  "retailer",
  "medical_owner",
  "user",
  "stockist",
  "purchaser",
  "staff",
]);

const removeTempFile = async (file) => {
  if (!file?.path) return;
  try {
    await fs.promises.unlink(file.path);
  } catch (error) {
    if (error.code !== "ENOENT")
      console.error("Ads temp cleanup failed:", describeError(error));
  }
};

const validateText = (body) => {
  const title = String(body?.title || "").trim();
  const description = String(body?.description || "").trim();
  if (!title) return "Title is required.";
  if (!description) return "Description is required.";
  return null;
};

const parseStockistIds = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
};

const validateStockists = async (value, { required = true } = {}) => {
  const ids = parseStockistIds(value);
  if (!ids || (required && ids.length === 0)) {
    throw new Error("At least one stockist is required.");
  }
  const uniqueIds = [...new Set(ids.map((id) => String(id).trim()))];
  if (uniqueIds.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new Error("One or more stockist IDs are invalid.");
  }
  const stockists = await Stockist.find({ _id: { $in: uniqueIds } })
    .select("_id")
    .lean();
  if (stockists.length !== uniqueIds.length) {
    throw new Error("One or more stockists were not found.");
  }
  return uniqueIds;
};

const publicAd = (ad) => ({
  _id: ad._id,
  image: ad.image,
  title: ad.title,
  description: ad.description,
  status: ad.status,
  createdAt: ad.createdAt,
  updatedAt: ad.updatedAt,
  releasedAt: ad.releasedAt,
  stockists: (ad.stockists || []).map((stockist) => ({
    _id: stockist?._id || stockist,
    name: stockist?.name || stockist?.contactPerson || "Stockist",
  })),
});

router.get("/active", authenticate, async (req, res) => {
  if (!ELIGIBLE_ROLES.has(String(req.user?.role || "").toLowerCase())) {
    return res.status(403).json({
      success: false,
      message: "Ads are not available for this role.",
    });
  }
  try {
    const activeFilter = { status: "released" };
    if (String(req.user.role).toLowerCase() === "stockist") {
      activeFilter.$or = [
        { stockists: req.user._id },
        { stockists: { $exists: false } },
        { stockists: { $size: 0 } },
      ];
    }
    const ads = await Ad.find(activeFilter)
      .populate("stockists", "name contactPerson")
      .sort({ releasedAt: -1, createdAt: -1 })
      .limit(20)
      .lean();
    return res.json({ success: true, data: ads.map(publicAd) });
  } catch (error) {
    console.error("Active ads error:", describeError(error));
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch active ads." });
  }
});

router.get("/", authenticate, isAdmin, async (req, res) => {
  try {
    const ads = await Ad.find()
      .populate("stockists", "name contactPerson")
      .sort({ createdAt: -1 })
      .lean();
    return res.json({ success: true, data: ads });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch ads." });
  }
});

router.get("/:id", authenticate, isAdmin, async (req, res) => {
  const ad = await Ad.findById(req.params.id)
    .populate("stockists", "name contactPerson")
    .lean();
  if (!ad)
    return res.status(404).json({ success: false, message: "Ad not found." });
  return res.json({ success: true, data: ad });
});

router.post(
  "/",
  authenticate,
  isAdmin,
  (req, res, next) =>
    adUpload.single("image")(req, res, (error) => {
      if (error) return handleUploadError(error, req, res, next);
      next();
    }),
  validateAdContent,
  async (req, res) => {
    try {
      const textError = validateText(req.body);
      if (textError)
        return res.status(400).json({ success: false, message: textError });
      if (!req.file)
        return res
          .status(400)
          .json({ success: false, message: "Image is required." });
      const stockistIds = await validateStockists(req.body.stockists);
      const cloudinaryResponse = await uploadToCloudinary(req.file, "ads");
      const status = ["draft", "released", "paused"].includes(req.body.status)
        ? req.body.status
        : "draft";
      const ad = await Ad.create({
        image: cloudinaryResponse.secure_url,
        title: String(req.body.title).trim(),
        description: String(req.body.description).trim(),
        stockists: stockistIds,
        status,
        createdBy: req.user._id,
        releasedAt: status === "released" ? new Date() : null,
      });
      return res.status(201).json({ success: true, data: ad });
    } catch (error) {
      console.error("Create ad error:", describeError(error));
      if (
        error.message.includes("stockist") ||
        error.message.includes("Stockist")
      ) {
        return res.status(400).json({ success: false, message: error.message });
      }
      return res
        .status(500)
        .json({ success: false, message: "Failed to create ad." });
    } finally {
      await removeTempFile(req.file);
    }
  },
);

router.put("/:id", authenticate, isAdmin, async (req, res) => {
  const textError = validateText(req.body);
  if (textError)
    return res.status(400).json({ success: false, message: textError });
  let stockistIds;
  try {
    stockistIds = await validateStockists(req.body.stockists);
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
  const update = {
    title: String(req.body.title).trim(),
    description: String(req.body.description).trim(),
    stockists: stockistIds,
  };
  if (["draft", "released", "paused"].includes(req.body.status)) {
    update.status = req.body.status;
  }
  if (update.status === "released") update.releasedAt = new Date();
  const ad = await Ad.findByIdAndUpdate(
    req.params.id,
    { $set: update },
    {
      returnDocument: "after",
      runValidators: true,
    },
  );
  if (!ad)
    return res.status(404).json({ success: false, message: "Ad not found." });
  return res.json({ success: true, data: ad });
});

const setStatus = (status) => async (req, res) => {
  const update = {
    status,
    ...(status === "released" ? { releasedAt: new Date() } : {}),
  };
  const ad = await Ad.findByIdAndUpdate(
    req.params.id,
    { $set: update },
    { returnDocument: "after" },
  );
  if (!ad)
    return res.status(404).json({ success: false, message: "Ad not found." });
  return res.json({ success: true, data: ad });
};

router.patch("/:id/release", authenticate, isAdmin, setStatus("released"));
router.patch("/:id/pause", authenticate, isAdmin, setStatus("paused"));
router.delete("/:id", authenticate, isAdmin, async (req, res) => {
  const ad = await Ad.findByIdAndDelete(req.params.id);
  if (!ad)
    return res.status(404).json({ success: false, message: "Ad not found." });
  return res.json({ success: true });
});

module.exports = router;
