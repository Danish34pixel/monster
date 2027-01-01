const crypto = require("crypto");
const { createRazorpay } = require("../config/razorpay");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Payment = require("../models/Payment");
const WebhookEvent = require("../models/WebhookEvent");
const adjustments = require("../services/paymentAdjustmentService");
const { getPlan, isValidPlanKey } = require("../config/subscriptionPlans");
const { logEvent } = require("../utils/eventLog");
const logger = require("../utils/logger");

// A claim older than this belongs to a process that died.
const GRANT_STALE_MS = 2 * 60 * 1000;
// How long a second caller waits for the first to finish.
const GRANT_WAIT_MS = 3000;

let _razorpay;
const getRazorpay = () => {
  if (!_razorpay) {
    _razorpay = createRazorpay();
  }
  return _razorpay;
};

// Never log whole provider errors; keep only the description.
const safeMsg = (err) =>
  String((err && err.error && err.error.description) || (err && err.message) || "unknown").slice(0, 200);

function safeEqualHex(a, b) {
  try {
    const x = Buffer.from(String(a), "hex");
    const y = Buffer.from(String(b), "hex");
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
  } catch (e) {
    return false;
  }
}

async function resolveAccount(userId, role) {
  if (role === "purchaser") {
    const p = await Purchaser.findById(userId);
    return p ? { doc: p, model: "Purchaser" } : null;
  }
  const u = await User.findById(userId);
  return u ? { doc: u, model: "User" } : null;
}

const toRole = (model) => (model === "Purchaser" ? "purchaser" : "user");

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
  // Payment is what grants access; no separate admin approval step. It never
  // overturns an admin's rejection: the money is recorded, access stays off.
  const rejected = doc.accountStatus === "rejected" || doc.declined === true;
  if (!rejected) doc.accountStatus = "active";
  doc.paymentRequired = false;
  doc.isTrialActive = false;
  return { start: doc.subscriptionStartDate, end: doc.subscriptionEndDate };
}

// Orders created before the Payment collection existed live only on the
// account document; adopt them so in-flight payments still settle.
async function adoptLegacyOrder(account, orderId) {
  const { doc, model } = account;
  if (!doc || doc.razorpayOrderId !== orderId || !isValidPlanKey(doc.pendingPlanKey)) return null;
  const plan = getPlan(doc.pendingPlanKey);
  try {
    return await Payment.create({
      userId: doc._id,
      userModel: model,
      planKey: doc.pendingPlanKey,
      paymentType: doc.paidAt ? "subscription" : "onboarding",
      amount: plan.amount,
      currency: "INR",
      razorpayOrderId: orderId,
    });
  } catch (e) {
    return Payment.findOne({ razorpayOrderId: orderId });
  }
}

// Saves only if the fields the calculation was based on are unchanged, so two
// orders settling together cannot lose a period, and a rejection made in the
// meantime is not overwritten.
async function grantSubscription(account, { planKey, orderId, paymentId }) {
  let { doc } = account;
  for (let attempt = 1; ; attempt++) {
    // Already applied, although the answer to that write was lost.
    if (doc.razorpayPaymentId === paymentId) {
      return { doc, dates: { start: doc.subscriptionStartDate, end: doc.subscriptionEndDate } };
    }
    const seen = {
      subscriptionEndDate: doc.subscriptionEndDate || null,
      accountStatus: doc.accountStatus || null,
    };
    const dates = applySubscription(doc, planKey);
    doc.razorpayPaymentId = paymentId;
    doc.razorpayOrderId = orderId;
    doc.$where = seen;
    try {
      await doc.save();
      return { doc, dates };
    } catch (err) {
      if (err.name !== "DocumentNotFoundError" || attempt >= 5) throw err;
      const fresh = await resolveAccount(doc._id, toRole(account.model));
      if (!fresh) throw new Error("account missing");
      doc = fresh.doc;
    }
  }
}

const inProgress = {
  ok: false,
  status: 409,
  code: "in_progress",
  retryable: true,
  message: "Payment is being confirmed. Please check again in a moment.",
};
const needsReview = {
  ok: false,
  status: 409,
  code: "needs_review",
  message: "Payment received. Please contact support to complete your activation.",
};

// Gives the account what a claimed payment bought.
async function completeGrant({ claimed, account, orderId, paymentId }) {
  const acct = account || (await resolveAccount(claimed.userId, toRole(claimed.userModel)));
  let result;
  try {
    if (!acct) throw new Error("account missing");
    if (!getPlan(claimed.planKey)) throw new Error("plan missing");
    result = await grantSubscription(acct, { planKey: claimed.planKey, orderId, paymentId });
  } catch (err) {
    logger.alert("payment.grant_failed", { orderId, paymentId, reason: safeMsg(err) });
    // Release the claim so a retry (or the webhook) can finish the job.
    await Payment.updateOne({ _id: claimed._id }, { $set: { activated: false, grantState: null } }).catch(() => {});
    throw err;
  }
  // The access is granted from here on: a failure below must not release the
  // claim. It stays "granting" and the next call only repeats these steps.
  const { doc, dates } = result;
  await Payment.updateOne(
    { _id: claimed._id },
    { $set: { subscriptionStartDate: dates.start, subscriptionEndDate: dates.end, grantState: "done" } },
  );
  await adjustments.syncAccess(paymentId);
  return { ok: true, rec: claimed, doc, model: acct.model };
}

// Finishes a grant whose process died between the claim and the end.
async function recoverGrant({ rec, orderId, paymentId }) {
  const claimed = await Payment.findOneAndUpdate(
    { _id: rec._id, grantState: "granting", grantClaimedAt: rec.grantClaimedAt },
    { $set: { grantClaimedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!claimed) return inProgress;
  const account = await resolveAccount(claimed.userId, toRole(claimed.userModel));
  if (account && account.doc.razorpayPaymentId !== paymentId) {
    // The account remembers its latest payment only. If another one was settled
    // since, whether this one was applied cannot be told: never grant twice.
    const other = await Payment.findOne({
      userId: claimed.userId,
      _id: { $ne: claimed._id },
      activated: true,
      updatedAt: { $gte: claimed.verifiedAt },
    });
    if (other) {
      await Payment.updateOne({ _id: claimed._id }, { $set: { grantState: "review" } });
      logger.alert("payment.grant_needs_review", { orderId, paymentId, userId: String(claimed.userId) });
      return needsReview;
    }
  }
  logger.warn("payment.grant_recovered", { orderId, paymentId, userId: String(claimed.userId) });
  return completeGrant({ claimed, account, orderId, paymentId });
}

// The order was already claimed, here or by another caller. Success is only
// reported once the access really exists.
async function resolveClaimed({ rec, orderId, paymentId, account }) {
  const deadline = Date.now() + GRANT_WAIT_MS;
  while (rec && rec.activated && rec.grantState === "granting") {
    if (Date.now() - new Date(rec.grantClaimedAt).getTime() > GRANT_STALE_MS) {
      return recoverGrant({ rec, orderId, paymentId });
    }
    if (Date.now() > deadline) return inProgress;
    await new Promise((resolve) => setTimeout(resolve, 100));
    rec = await Payment.findOne({ razorpayOrderId: orderId });
  }
  if (!rec || !rec.activated) return inProgress; // released; the caller retries
  if (rec.grantState === "review") return needsReview;
  await adjustments.syncAccess(paymentId);
  const fresh = account && (await resolveAccount(rec.userId, toRole(rec.userModel)));
  return { ok: true, duplicate: true, rec, doc: fresh ? fresh.doc : account && account.doc };
}

/**
 * The single place a subscription is granted (verify endpoint and webhook both
 * call it). Never trusts the browser: the payment is fetched from Razorpay and
 * must be captured, for this order, amount and currency. Activation is claimed
 * atomically on the Payment record, so it can happen at most once per order.
 * Returns { ok, status, code, message, retryable?, duplicate?, doc? }.
 */
async function settlePayment({ orderId, paymentId, account, via }) {
  let rec = await Payment.findOne({ razorpayOrderId: orderId });
  if (!rec && account) rec = await adoptLegacyOrder(account, orderId);
  if (!rec) {
    return { ok: false, status: 400, code: "unknown_order", message: "Order does not belong to this account" };
  }

  if (account && (String(rec.userId) !== String(account.doc._id) || rec.userModel !== account.model)) {
    return { ok: false, status: 400, code: "user_mismatch", message: "Order does not belong to this account" };
  }
  if (rec.activated) return resolveClaimed({ rec, orderId, paymentId, account });

  let prov;
  try {
    prov = await getRazorpay().payments.fetch(paymentId);
  } catch (err) {
    console.error("[payment] provider lookup failed:", safeMsg(err));
    return {
      ok: false,
      status: 502,
      code: "provider_unavailable",
      retryable: true,
      message: "Could not confirm the payment right now. If money was deducted it will be confirmed automatically.",
    };
  }

  const mismatch = async (code) => {
    await Payment.updateOne({ _id: rec._id, activated: false }, { $set: { failureReason: code } });
    return { ok: false, status: 400, code, message: "Payment verification failed" };
  };
  if (!prov || prov.id !== paymentId || prov.order_id !== orderId) return mismatch("order_mismatch");
  if (Number(prov.amount) !== rec.amount) return mismatch("amount_mismatch");
  if (String(prov.currency || "").toUpperCase() !== String(rec.currency || "INR").toUpperCase()) {
    return mismatch("currency_mismatch");
  }

  if (prov.status === "failed") {
    await Payment.updateOne(
      { _id: rec._id, activated: false },
      {
        $set: {
          status: "failed",
          failureReason: String(prov.error_description || prov.error_code || "payment_failed").slice(0, 200),
          method: prov.method,
        },
      },
    );
    return { ok: false, status: 400, code: "payment_failed", message: "Payment was not successful." };
  }
  if (prov.status === "refunded" || Number(prov.amount_refunded || 0) >= rec.amount) {
    return { ok: false, status: 400, code: "payment_refunded", message: "This payment has been refunded." };
  }
  if (prov.status !== "captured") {
    if (prov.status === "authorized") {
      await Payment.updateOne({ _id: rec._id, activated: false }, { $set: { status: "authorized", method: prov.method } });
    }
    return {
      ok: false,
      status: 409,
      code: `status_${prov.status}`,
      retryable: true,
      message: "Payment is not confirmed yet. If money was deducted it will be confirmed automatically.",
    };
  }

  // Atomic claim: only one caller (verify or webhook) can win.
  const now = new Date();
  let claimed;
  try {
    claimed = await Payment.findOneAndUpdate(
      { _id: rec._id, activated: false },
      {
        $set: {
          activated: true,
          grantState: "granting",
          grantClaimedAt: now,
          status: "captured",
          razorpayPaymentId: paymentId,
          method: prov.method,
          paidAt: now,
          verifiedAt: now,
          verifiedVia: via,
        },
      },
      { returnDocument: "after" },
    );
  } catch (err) {
    if (err && err.code === 11000) {
      return { ok: false, status: 400, code: "payment_reused", message: "Payment verification failed" };
    }
    throw err;
  }
  if (!claimed) {
    rec = await Payment.findOne({ razorpayOrderId: orderId });
    return resolveClaimed({ rec, orderId, paymentId, account });
  }
  return completeGrant({ claimed, account, orderId, paymentId });
}

// POST /api/payment/create-order
exports.createOrder = async (req, res) => {
  try {
    const { planKey, amount } = req.body || {};

    if (!planKey || !isValidPlanKey(planKey)) {
      return res.status(400).json({
        success: false,
        message: `Invalid plan. Choose: monthly, quarterly, or half_yearly`,
      });
    }

    const plan = getPlan(planKey);
    // The price is always the server's. A client that sends a different
    // amount is wrong or tampering; refuse instead of silently ignoring.
    if (amount !== undefined && Number(amount) !== plan.amount) {
      return res.status(400).json({ success: false, message: "Invalid amount for the selected plan" });
    }
    const { _id: userId, role } = req.user;

    const resolved = await resolveAccount(userId, role);
    if (!resolved) return res.status(404).json({ success: false, message: "Account not found" });

    const { doc, model } = resolved;

    // Receipt ≤ 40 chars: "r_" + last 8 of userId + "_" + last 8 of timestamp = 19 chars
    const receipt = `r_${String(userId).slice(-8)}_${Date.now().toString().slice(-8)}`;

    const order = await getRazorpay().orders.create({
      amount: plan.amount,
      currency: "INR",
      receipt,
      notes: { planKey, userId: String(userId), role },
    });

    await Payment.create({
      userId,
      userModel: model,
      planKey,
      paymentType: doc.paidAt ? "subscription" : "onboarding",
      amount: plan.amount,
      currency: "INR",
      razorpayOrderId: order.id,
    });

    // Kept for backward compatibility with older records/webhooks.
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
    console.error("[payment] create-order error:", safeMsg(err));
    return res.status(500).json({ success: false, message: "Failed to create payment order" });
  }
};

// POST /api/payment/verify
exports.verify = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body || {};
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

    if (!safeEqualHex(expected, razorpay_signature)) {
      console.warn("[payment] signature mismatch userId:", userId);
      logEvent(userId, model, "payment_failed", {
        reason: "signature_mismatch",
        orderId: razorpay_order_id,
      });
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    if (!resolved) return res.status(404).json({ success: false, message: "Account not found" });

    const r = await settlePayment({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      account: resolved,
      via: "verify",
    });

    if (!r.ok) {
      logEvent(userId, model, "payment_failed", {
        reason: r.code,
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
      });
      return res.status(r.status).json({ success: false, retryable: !!r.retryable, message: r.message });
    }

    if (!r.duplicate) {
      logEvent(userId, model, "payment_verified_signature", {
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id,
        planKey: resolved.doc.subscriptionPlan,
      });
    }

    const doc = r.doc || resolved.doc;
    return res.json({
      success: true,
      message:
        doc.accountStatus === "active"
          ? "Payment verified. Your account is active."
          : "Payment received. Please contact support about your account.",
      accountStatus: doc.accountStatus,
      subscriptionPlan: doc.subscriptionPlan,
      subscriptionEndDate: doc.subscriptionEndDate,
    });
  } catch (err) {
    console.error("[payment] verify error:", safeMsg(err));
    return res.status(500).json({ success: false, message: "Payment verification error" });
  }
};

const webhookSignatureOk = (req) => {
  const signature = req.headers["x-razorpay-signature"];
  if (!req.rawBody || !signature) return false;
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET || "")
    .update(req.rawBody)
    .digest("hex");
  return Boolean(process.env.RAZORPAY_WEBHOOK_SECRET) && safeEqualHex(expected, signature);
};

// POST /api/payment/webhook. An event id is remembered only after it has been
// processed successfully, so a failed delivery is still retried.
exports.webhook = async (req, res) => {
  const header = req.headers["x-razorpay-event-id"];
  const eventId = header && webhookSignatureOk(req) ? String(header).slice(0, 100) : null;
  try {
    if (eventId && (await WebhookEvent.exists({ eventId }))) {
      return res.json({ success: true, duplicate: true });
    }
    let status = 200;
    let body;
    await processWebhook(req, {
      status(code) { status = code; return this; },
      json(payload) { body = payload; return this; },
    });
    if (eventId && status < 300) {
      await WebhookEvent.create({ eventId }).catch((e) => {
        if (!(e && e.code === 11000)) throw e;
      });
    }
    return res.status(status).json(body);
  } catch (err) {
    console.error("Webhook error:", safeMsg(err));
    return res.status(500).json({ success: false });
  }
};

async function processWebhook(req, res) {
  try {
    const signature = req.headers["x-razorpay-signature"];
    const body = req.rawBody;
    if (!body || !signature) return res.status(400).json({ success: false });

    const expected = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(body)
      .digest("hex");

    if (!safeEqualHex(expected, signature)) {
      logger.warn("security.webhook_signature_invalid", { ip: req.ip });
      return res.status(400).json({ success: false, message: "Webhook signature invalid" });
    }

    const event = JSON.parse(body);

    if (adjustments.isAdjustmentEvent(event.event)) {
      // The stockist handler also tracks the refunds this server itself asks for.
      if (event.event.startsWith("refund.")) {
        await require("./stockistPaymentController").handleWebhookEvent(event);
      }
      const out = await adjustments.handleAdjustmentEvent(event, req.headers["x-razorpay-event-id"]);
      // A purchase that was never granted (refunded first, then reversed).
      if (out.paymentId && out.orderId && !out.withheld) {
        const pending = await Payment.findOne({ razorpayOrderId: out.orderId });
        if (pending && !pending.activated) {
          await settlePayment({ orderId: out.orderId, paymentId: out.paymentId, account: null, via: "webhook" });
        }
      }
      return res.json({ success: true });
    }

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

    if (!["payment.captured", "order.paid", "payment.failed"].includes(event.event)) {
      return res.json({ success: true });
    }

    const payEntity = event.payload?.payment?.entity;
    const orderId = payEntity?.order_id || event.payload?.order?.entity?.id;
    let paymentId = payEntity?.id;
    if (!orderId) return res.json({ success: true });

    // Make sure this order is ours (adopt pre-Payment-collection orders).
    let rec = await Payment.findOne({ razorpayOrderId: orderId });
    if (!rec) {
      let doc = await User.findOne({ razorpayOrderId: orderId });
      let model = "User";
      if (!doc) {
        doc = await Purchaser.findOne({ razorpayOrderId: orderId });
        model = "Purchaser";
      }
      if (doc) rec = await adoptLegacyOrder({ doc, model }, orderId);
    }
    if (!rec) {
      console.warn("[webhook] order not found:", orderId);
      return res.json({ success: true });
    }

    if (event.event === "payment.failed") {
      // Never touches the subscription; a later successful attempt on the same
      // order can still activate it.
      // Recorded only if Razorpay agrees that this payment of this order failed.
      if (!paymentId) return res.json({ success: true });
      let failed;
      try {
        failed = await getRazorpay().payments.fetch(paymentId);
      } catch (err) {
        console.error("[webhook] provider lookup failed:", safeMsg(err));
        return res.status(500).json({ success: false });
      }
      if (!failed || failed.id !== paymentId || failed.order_id !== orderId) {
        return res.status(422).json({ success: false, message: "Event rejected" });
      }
      if (failed.status !== "failed") return res.json({ success: true });
      await Payment.updateOne(
        { razorpayOrderId: orderId, activated: false },
        {
          $set: {
            status: "failed",
            failureReason: String(failed.error_description || failed.error_code || "payment_failed").slice(0, 200),
            method: failed.method,
          },
        },
      );
      logEvent(rec.userId, rec.userModel, "payment_failed", { orderId, paymentId, via: "webhook" });
      return res.json({ success: true });
    }

    if (!paymentId) {
      // order.paid without an embedded payment: ask Razorpay.
      try {
        const list = await getRazorpay().orders.fetchPayments(orderId);
        const good = ((list && list.items) || []).find((p) => p.status === "captured");
        paymentId = good && good.id;
      } catch (err) {
        console.error("[webhook] provider lookup failed:", safeMsg(err));
        return res.status(500).json({ success: false });
      }
      if (!paymentId) return res.json({ success: true });
    }

    const r = await settlePayment({ orderId, paymentId, account: null, via: "webhook" });
    if (r.ok) {
      if (!r.duplicate) {
        logEvent(rec.userId, rec.userModel, "payment_verified_webhook", { orderId, paymentId, planKey: rec.planKey });
      }
      return res.json({ success: true });
    }
    if (r.code === "needs_review") return res.json({ success: true }); // alerted; retrying cannot help
    if (r.code === "provider_unavailable" || r.code === "in_progress") return res.status(500).json({ success: false }); // Razorpay retries
    if (r.retryable) return res.json({ success: true }); // authorized: captured event follows
    console.warn("[webhook] rejected:", r.code, orderId);
    return res.status(422).json({ success: false, message: "Event rejected" });
  } catch (err) {
    console.error("[payment] webhook error:", safeMsg(err));
    return res.status(500).json({ success: false });
  }
};

// Exposed for tests of concurrent settlement.
exports.__test = { settlePayment };
