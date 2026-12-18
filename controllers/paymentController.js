const crypto = require("crypto");
const Razorpay = require("razorpay");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const { getPlan, isValidPlanKey } = require("../config/subscriptionPlans");
const { logEvent } = require("../utils/eventLog");

let _razorpay;
const getRazorpay = () => {
  if (!_razorpay) {
    _razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
  }
  return _razorpay;
};

async function resolveAccount(userId, role) {
  if (role === "purchaser") {
    const p = await Purchaser.findById(userId);
    return p ? { doc: p, model: "Purchaser" } : null;
  }
  const u = await User.findById(userId);
  return u ? { doc: u, model: "User" } : null;
}

function applySubscription(doc, planKey) {
  const plan = getPlan(planKey);
  const now = new Date();
  // Renewal while still active extends from the current end date.
  const currentEnd = doc.subscriptionEndDate ? new Date(doc.subscriptionEndDate) : null;
  const base = currentEnd && currentEnd > now ? currentEnd : now;
  doc.subscriptionPlan = planKey;
  doc.subscriptionStartDate = now;
  doc.subscriptionEndDate = new Date(base.getTime() + plan.durationInDays * 86400000);
  doc.planAmount = plan.amount;
  doc.paidAt = now;
  doc.pendingPlanKey = undefined;
  doc.paymentStatus = "paid";
  // Payment is what grants access; no separate admin approval step.
  doc.accountStatus = "active";
  doc.paymentRequired = false;
  doc.isTrialActive = false;
}

// POST /api/payment/create-order
exports.createOrder = async (req, res) => {
  try {
    const { planKey } = req.body;

    if (!planKey || !isValidPlanKey(planKey)) {
      return res.status(400).json({
        success: false,
        message: `Invalid plan. Choose: monthly, quarterly, or half_yearly`,
      });
    }

    const plan = getPlan(planKey);
    const { _id: userId, role } = req.user;

    const resolved = await resolveAccount(userId, role);
    if (!resolved) return res.status(404).json({ success: false, message: "Account not found" });

    const { doc, model } = resolved;

    // Allow re-purchase for renewal (expired or returning users)
    // Block only if already paid AND subscription still active
    if (
      doc.paymentStatus === "paid" &&
      doc.accountStatus !== "active" // still pending admin — don't block
    ) {
      // Already in pending_admin_verification — no need to re-pay
    }

    // Receipt ≤ 40 chars: "r_" + last 8 of userId + "_" + last 8 of timestamp = 19 chars
    const receipt = `r_${String(userId).slice(-8)}_${Date.now().toString().slice(-8)}`;

    const order = await getRazorpay().orders.create({
      amount: plan.amount,
      currency: "INR",
      receipt,
      notes: { planKey, userId: String(userId), role },
    });

    doc.razorpayOrderId = order.id;
    doc.pendingPlanKey = planKey;
    doc.planAmount = plan.amount;
    await doc.save();

    logEvent(userId, model, "payment_initiated", {
      orderId: order.id,
      amount: plan.amount,
      planKey,
      role,
    });

    return res.json({
      success: true,
      orderId: order.id,
      amount: plan.amount,
      currency: "INR",
      keyId: process.env.RAZORPAY_KEY_ID,
      plan: { key: planKey, label: plan.label, amount: plan.amount },
    });
  } catch (err) {
    console.error("[payment] create-order error:", err.message, err);
    return res.status(500).json({ success: false, message: "Failed to create payment order" });
  }
};

// POST /api/payment/verify
exports.verify = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;
    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Missing payment fields" });
    }

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const { _id: userId, role } = req.user;
    const resolved = await resolveAccount(userId, role);
    const model = resolved?.model || (role === "purchaser" ? "Purchaser" : "User");

    // Guard against length mismatch before timingSafeEqual
    const expBuf = Buffer.from(expected, "hex");
    const sigBuf = Buffer.from(razorpay_signature, "hex");
    const sigValid =
      expBuf.length === sigBuf.length &&
      crypto.timingSafeEqual(expBuf, sigBuf);

    if (!sigValid) {
      console.warn("[payment] signature mismatch userId:", userId);
      logEvent(userId, model, "payment_failed", {
        reason: "signature_mismatch",
        orderId: razorpay_order_id,
      });
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    if (!resolved) return res.status(404).json({ success: false, message: "Account not found" });
    const { doc } = resolved;

    // The order must be the one we created for this account.
    if (doc.razorpayOrderId !== razorpay_order_id) {
      return res.status(400).json({ success: false, message: "Order does not belong to this account" });
    }

    // Idempotent per payment id (webhook may have processed it already).
    if (doc.razorpayPaymentId !== razorpay_payment_id) {
      const planKey = doc.pendingPlanKey;
      if (!planKey || !isValidPlanKey(planKey)) {
        return res.status(409).json({ success: false, message: "No pending plan for this order" });
      }
      applySubscription(doc, planKey);
      doc.razorpayPaymentId = razorpay_payment_id;
      await doc.save();
    }

    logEvent(userId, model, "payment_verified_signature", {
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      planKey: doc.subscriptionPlan,
    });

    return res.json({
      success: true,
      message: "Payment verified. Your account is active.",
      accountStatus: doc.accountStatus,
      subscriptionPlan: doc.subscriptionPlan,
      subscriptionEndDate: doc.subscriptionEndDate,
    });
  } catch (err) {
    console.error("[payment] verify error:", err.message, err);
    return res.status(500).json({ success: false, message: "Payment verification error" });
  }
};

// POST /api/payment/webhook
exports.webhook = async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const body = req.rawBody;
    if (!body || !signature) return res.status(400).json({ success: false });

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(body)
      .digest("hex");

    const expBuf = Buffer.from(expected, "hex");
    const sigBuf = Buffer.from(signature, "hex");
    if (
      expBuf.length !== sigBuf.length ||
      !crypto.timingSafeEqual(expBuf, sigBuf)
    ) {
      return res.status(400).json({ success: false, message: "Webhook signature invalid" });
    }

    const event = JSON.parse(body);

    // Stockist registration / maintenance (subscription) events
    const stockistResult = await require("./stockistPaymentController").handleWebhookEvent(event);
    if (stockistResult && stockistResult.handled) {
      if (stockistResult.ok !== false) {
        return res.json({ success: true, ...(stockistResult.stale ? { ignored: "stale_subscription" } : {}) });
      }
      // Validation failed: do NOT acknowledge, so the event is not treated as processed.
      return res.status(stockistResult.status || 422).json({
        success: false,
        message: stockistResult.message || "Event rejected",
      });
    }

    if (!["payment.captured", "order.paid"].includes(event.event)) {
      return res.json({ success: true });
    }

    const orderId =
      event.payload?.payment?.entity?.order_id ||
      event.payload?.order?.entity?.id;
    const paymentId = event.payload?.payment?.entity?.id;
    const notePlanKey =
      event.payload?.payment?.entity?.notes?.planKey ||
      event.payload?.order?.entity?.notes?.planKey;

    if (!orderId) return res.json({ success: true });

    let doc = await User.findOne({ razorpayOrderId: orderId });
    let model = "User";
    if (!doc) {
      doc = await Purchaser.findOne({ razorpayOrderId: orderId });
      model = "Purchaser";
    }

    if (!doc) {
      console.warn("[webhook] order not found:", orderId);
      return res.json({ success: true });
    }

    if (paymentId && doc.razorpayPaymentId !== paymentId) {
      const planKey = doc.pendingPlanKey || notePlanKey;
      if (!planKey || !isValidPlanKey(planKey)) {
        console.warn("[webhook] no plan for order:", orderId);
        return res.json({ success: true });
      }
      applySubscription(doc, planKey);
      doc.razorpayPaymentId = paymentId;
      await doc.save();
      logEvent(doc._id, model, "payment_verified_webhook", {
        orderId,
        paymentId,
        planKey: doc.subscriptionPlan,
      });
    }

    return res.json({ success: true });
  } catch (err) {
    console.error("[payment] webhook error:", err.message, err);
    return res.status(500).json({ success: false });
  }
};
