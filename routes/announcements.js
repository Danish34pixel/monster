const express = require("express");
const mongoose = require("mongoose");
const Announcement = require("../models/Announcement");
const AnnouncementRead = require("../models/AnnouncementRead");
const { authenticate, isAdmin } = require("../middleware/auth");
const { describeError } = require("../utils/safeLog");

const router = express.Router();
const ELIGIBLE_ROLES = new Set([
  "medical_owner",
  "user",
  "stockist",
  "purchaser",
  "staff",
]);
const DEFAULT_ROLES = [
  "medical_owner",
  "user",
  "stockist",
  "purchaser",
  "staff",
];

const normalizeRole = (role) => {
  const compact = String(role || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  if (
    ["medicalowner", "medicalretailer", "retailer", "medical"].includes(compact)
  )
    return "medical_owner";
  return compact || "user";
};

const parseRoles = (value) => {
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

const validateRoles = (value) => {
  const roles = parseRoles(value);
  if (!roles || roles.length === 0)
    throw new Error("At least one target role is required.");
  const normalized = [...new Set(roles.map(normalizeRole))];
  if (normalized.includes("medical_owner")) normalized.push("user");
  const unique = [...new Set(normalized)];
  if (unique.some((role) => !ELIGIBLE_ROLES.has(role)))
    throw new Error("Invalid target role.");
  return unique;
};

const isReleased = (announcement) =>
  announcement.status === "released" ||
  (announcement.status === undefined && announcement.isActive === true);

const adminData = (announcement) => ({
  ...announcement,
  status:
    announcement.status || (announcement.isActive ? "released" : "paused"),
});

const releasedForRole = (role) => ({
  $and: [
    {
      $or: [
        { status: "released" },
        { status: { $exists: false }, isActive: true },
      ],
    },
    {
      targetRoles: {
        $in: role === "medical_owner" ? ["medical_owner", "user"] : [role],
      },
    },
  ],
});

router.get("/active", authenticate, async (req, res) => {
  const role = normalizeRole(req.user?.role);
  if (!ELIGIBLE_ROLES.has(role)) return res.json({ success: true, data: [] });
  try {
    const announcements = await Announcement.find(releasedForRole(role))
      .sort({ releasedAt: -1, createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ success: true, data: announcements });
  } catch (error) {
    console.error("Active announcements error:", describeError(error));
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch announcements." });
  }
});

router.get("/", authenticate, async (req, res) => {
  try {
    if (!isAdminUser(req)) {
      const role = normalizeRole(req.user?.role);
      if (!ELIGIBLE_ROLES.has(role))
        return res.json({ success: true, data: [] });
      const announcements = await Announcement.find(releasedForRole(role))
        .sort({ releasedAt: -1, createdAt: -1 })
        .limit(100)
        .lean();
      const reads = await AnnouncementRead.find({
        user: req.user._id,
        announcement: { $in: announcements.map((item) => item._id) },
      })
        .select("announcement")
        .lean();
      const readIds = new Set(reads.map((read) => String(read.announcement)));
      return res.json({
        success: true,
        data: announcements.map((item) => ({
          ...item,
          isRead: readIds.has(String(item._id)),
        })),
      });
    }
    const announcements = await Announcement.find()
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return res.json({ success: true, data: announcements.map(adminData) });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch announcements." });
  }
});

const isAdminUser = (req) =>
  String(req.user?.role || "").toLowerCase() === "admin";

router.get("/unread-count", authenticate, async (req, res) => {
  const role = normalizeRole(req.user?.role);
  if (isAdminUser(req) || !ELIGIBLE_ROLES.has(role))
    return res.json({ success: true, count: 0 });
  try {
    const applicable = await Announcement.find(releasedForRole(role))
      .select("_id")
      .lean();
    const readCount = await AnnouncementRead.countDocuments({
      user: req.user._id,
      announcement: { $in: applicable.map((item) => item._id) },
    });
    return res.json({
      success: true,
      count: Math.max(0, applicable.length - readCount),
    });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch unread count." });
  }
});

router.post("/:id/read", authenticate, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res
        .status(404)
        .json({ success: false, message: "Announcement not found." });
    }
    const role = normalizeRole(req.user?.role);
    if (isAdminUser(req) || !ELIGIBLE_ROLES.has(role)) {
      return res
        .status(403)
        .json({ success: false, message: "Access denied." });
    }
    const announcement = await Announcement.findOne({
      _id: req.params.id,
      ...releasedForRole(role),
    })
      .select("_id")
      .lean();
    if (!announcement)
      return res
        .status(404)
        .json({ success: false, message: "Announcement not found." });
    await AnnouncementRead.updateOne(
      { user: req.user._id, announcement: announcement._id },
      {
        $setOnInsert: {
          user: req.user._id,
          announcement: announcement._id,
          readAt: new Date(),
        },
      },
      { upsert: true },
    );
    return res.json({ success: true });
  } catch (error) {
    if (error?.code === 11000) return res.json({ success: true });
    return res
      .status(500)
      .json({
        success: false,
        message: "Failed to mark announcement as read.",
      });
  }
});

router.get("/:id", authenticate, isAdmin, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id))
    return res
      .status(404)
      .json({ success: false, message: "Announcement not found." });
  const announcement = await Announcement.findById(req.params.id).lean();
  if (!announcement)
    return res
      .status(404)
      .json({ success: false, message: "Announcement not found." });
  return res.json({ success: true, data: adminData(announcement) });
});

router.post("/", authenticate, isAdmin, async (req, res) => {
  try {
    const title = String(req.body?.title || "").trim();
    const message = String(req.body?.message || "").trim();
    if (!title)
      return res
        .status(400)
        .json({ success: false, message: "Title is required." });
    if (!message)
      return res
        .status(400)
        .json({ success: false, message: "Message is required." });
    const targetRoles = validateRoles(req.body?.targetRoles || DEFAULT_ROLES);
    const status = ["draft", "released", "paused"].includes(req.body?.status)
      ? req.body.status
      : "draft";
    const announcement = await Announcement.create({
      title,
      message,
      targetRoles,
      status,
      isActive: status === "released",
      releasedAt: status === "released" ? new Date() : null,
      createdBy: req.user._id,
    });
    return res.status(201).json({ success: true, data: announcement });
  } catch (error) {
    return res
      .status(400)
      .json({
        success: false,
        message: error.message || "Failed to create announcement.",
      });
  }
});

router.put("/:id", authenticate, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id))
      return res
        .status(404)
        .json({ success: false, message: "Announcement not found." });
    const title = String(req.body?.title || "").trim();
    const message = String(req.body?.message || "").trim();
    if (!title || !message)
      return res
        .status(400)
        .json({ success: false, message: "Title and message are required." });
    const update = {
      title,
      message,
      targetRoles: validateRoles(req.body?.targetRoles || DEFAULT_ROLES),
    };
    if (["draft", "released", "paused"].includes(req.body?.status))
      update.status = req.body.status;
    if (update.status === "released") {
      update.releasedAt = new Date();
      update.isActive = true;
    } else if (update.status) {
      update.isActive = false;
    }
    const announcement = await Announcement.findByIdAndUpdate(
      req.params.id,
      { $set: update },
      { returnDocument: "after", runValidators: true },
    );
    if (!announcement)
      return res
        .status(404)
        .json({ success: false, message: "Announcement not found." });
    return res.json({ success: true, data: announcement });
  } catch (error) {
    return res
      .status(400)
      .json({
        success: false,
        message: error.message || "Failed to update announcement.",
      });
  }
});

const setStatus = (status) => async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id))
    return res
      .status(404)
      .json({ success: false, message: "Announcement not found." });
  const update = {
    status,
    isActive: status === "released",
    ...(status === "released" ? { releasedAt: new Date() } : {}),
  };
  const announcement = await Announcement.findByIdAndUpdate(
    req.params.id,
    { $set: update },
    { returnDocument: "after" },
  );
  if (!announcement)
    return res
      .status(404)
      .json({ success: false, message: "Announcement not found." });
  return res.json({ success: true, data: announcement });
};

router.patch("/:id/release", authenticate, isAdmin, setStatus("released"));
router.patch("/:id/pause", authenticate, isAdmin, setStatus("paused"));
router.delete("/:id", authenticate, isAdmin, async (req, res) => {
  const announcement = await Announcement.findByIdAndDelete(req.params.id);
  if (!announcement)
    return res
      .status(404)
      .json({ success: false, message: "Announcement not found." });
  return res.json({ success: true });
});

module.exports = router;
