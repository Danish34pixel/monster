const express = require("express");
const { authenticate } = require("../middleware/auth");
const { paymentLimiter } = require("../middleware/rateLimiters");
const { createOrder, verify, webhook } = require("../controllers/paymentController");

const { SUBSCRIPTION_PLANS } = require("../config/subscriptionPlans");

const router = express.Router();

// Public: plan list so the frontend never hardcodes prices
router.get("/plans", (req, res) =>
  res.json({
    success: true,
    plans: Object.entries(SUBSCRIPTION_PLANS).map(([key, p]) => ({
      key, label: p.label, amount: p.amount, rupees: p.amount / 100, durationInDays: p.durationInDays,
    })),
  })
);

// Raw body needed for webhook signature verification
router.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  (req, res, next) => {
    // The global express.json() parser (server.js) normally runs first and has
    // already stored the original bytes in req.rawBody; keep them. Only fall
    // back to the raw-parsed body when the global parser did not run.
    if (!Buffer.isBuffer(req.rawBody) && Buffer.isBuffer(req.body)) {
      req.rawBody = req.body.toString("utf8");
    }
    next();
  },
  webhook
);

router.post("/create-order", authenticate, paymentLimiter, createOrder);
router.post("/verify", authenticate, paymentLimiter, verify);

module.exports = router;
