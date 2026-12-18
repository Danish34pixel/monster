const express = require("express");
const { authenticate } = require("../middleware/auth");
const { paymentLimiter } = require("../middleware/rateLimiters");
const { createOrder, verify, webhook } = require("../controllers/paymentController");

const router = express.Router();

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
