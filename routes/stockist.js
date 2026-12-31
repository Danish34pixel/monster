const express = require("express");
const router = express.Router();
const stockistController = require("../controllers/stockistController");
const billingController = require("../controllers/stockistPaymentController");
const { authenticate, optionalAuthenticate, isAdmin, isAdminOrStockist } = require("../middleware/auth");
const { stockistImages, uploadLimiter } = require("../middleware/stockistImages");
const { validateBody } = require("../middleware/validate");
const { passwordVerifyLimiter } = require("../middleware/rateLimiters");
const { stockistCreateSchema } = require("../validation/schemas");

// Public list endpoint so signup/discovery screens can load stockists
// without requiring a logged-in token.
router.get("/", optionalAuthenticate, stockistController.getStockists);
router.get("/by-medicine", stockistController.searchByMedicine);
router.get("/me", authenticate, stockistController.getMyProfile);
router.get("/me/billing", authenticate, billingController.getMyBilling);
router.get("/:id", authenticate, stockistController.getStockistById);

router.post("/", authenticate, isAdmin, validateBody(stockistCreateSchema), stockistController.createStockist);

router.post(
  "/register",
  // Public endpoint, but a valid admin bearer token is detected here so
  // admin-created stockists can be exempted from the onboarding fee.
  optionalAuthenticate,
  uploadLimiter(),
  stockistImages("profileImage", "drugLicenseImage"),
  stockistController.registerStockist
);

// These only store an image and return its URL; nothing is replaced or deleted.
const standalone = uploadLimiter();
router.post(
  "/upload-license",
  authenticate,
  isAdminOrStockist,
  standalone,
  stockistImages("licenseImage"),
  stockistController.uploadLicenseImage
);
router.post(
  "/upload-profile",
  authenticate,
  isAdminOrStockist,
  standalone,
  stockistImages("profileImage"),
  stockistController.uploadProfileImage
);

router.post("/verify-password", authenticate, passwordVerifyLimiter, stockistController.verifyStockistPassword);

router.patch("/:id/approve", authenticate, isAdmin, stockistController.approveStockist);
router.patch("/:id/decline", authenticate, isAdmin, stockistController.declineStockist);

module.exports = router;
