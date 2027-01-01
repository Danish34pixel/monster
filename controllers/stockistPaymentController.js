const crypto = require("crypto");
const { createRazorpay } = require("../config/razorpay");
const Stockist = require("../models/Stockist");
const adjustments = require("../services/paymentAdjustmentService");
const StockistRefund = require("../models/StockistRefund");
const { logEvent } = require("../utils/eventLog");
const {
  REGISTRATION_FEE_PAISE,
  MAINTENANCE_FEE_PAISE,
  NEW_MAINTENANCE_FEE_PAISE,
  maintenanceDate,
  firstPaymentDate,
  maintenanceDueDate,
  newPolicyChargesEarly,
  autopayStartDate,
  overdueMaintenance,
  settleOverdue,
  isNewPolicy,
  monthlyFeePaise,
  creditSummary,
  paymentsEnabled,
  GRACE_DAYS,
  firstMaintenanceDue,
  getBillingStart,
  effectiveDueDate,
  subscriptionStartAtSeconds,
  parseDate,
  getBillingState,
} = require("../config/stockistBilling");
const { settleCredit } = require("../services/stockistCreditService");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");

const SUBSCRIPTION_LOCK_MS = 60 * 1000;
const NOT_HANDLED = { handled: false };
const ACK = { handled: true, ok: true };

let _razorpay;
const getRazorpay = () => {
  if (!_razorpay) {
    _razorpay = createRazorpay();
  }
  return _razorpay;
};

// ----------------------------------------------------------------- plans

// Previous-price subscribers keep RAZORPAY_STOCKIST_PLAN_ID; new-policy
// stockists only ever get RAZORPAY_STOCKIST_NEW_PLAN_ID. "" = not usable.
function planIdFor(s) {
  const previous = process.env.RAZORPAY_STOCKIST_PLAN_ID || "";
  if (!isNewPolicy(s)) return previous;
  const next = process.env.RAZORPAY_STOCKIST_NEW_PLAN_ID || "";
  return next !== previous ? next : "";
}

// Before anyone is subscribed to the new plan, Razorpay must confirm it really
// is Rs.50 every month. Returns "ok", "unavailable" or "wrong".
const confirmedPlans = new Set();
async function checkNewPlan(planId) {
  if (confirmedPlans.has(planId)) return "ok";
  const r = await providerCall(() => getRazorpay().plans.fetch(planId));
  if (!r.ok) return r.unavailable ? "unavailable" : "wrong";
  const plan = r.value || {};
  const item = plan.item || {};
  const right =
    plan.period === "monthly" && Number(plan.interval) === 1 &&
    Number(item.amount) === NEW_MAINTENANCE_FEE_PAISE && String(item.currency).toUpperCase() === "INR";
  if (!right) {
    console.error("[stockist-payment] RAZORPAY_STOCKIST_NEW_PLAN_ID is not a monthly Rs.50 INR plan");
    return "wrong";
  }
  confirmedPlans.add(planId);
  return "ok";
}

// Razorpay needs start_at in the future, and the stockist needs time to authorise.
const AUTOPAY_MIN_LEAD_MS = 15 * 60 * 1000;

// When the next subscription must start: { startAt } in Unix seconds, or
// { refused } when it cannot be created now. Under the new policy startAt is
// always a 1st, 00:00 IST, and is never left out or moved. Under the previous
// policy it may be undefined: an overdue month is charged once authorised.
function autopaySchedule(s) {
  if (!isNewPolicy(s)) return { startAt: subscriptionStartAtSeconds(s.maintenanceNextDueDate) };
  const now = Date.now();
  if (effectiveDueDate(maintenanceDueDate(s)).getTime() <= now) return { refused: "overdue" };
  const start = autopayStartDate(s).getTime();
  return start - now < AUTOPAY_MIN_LEAD_MS ? { refused: "too_close" } : { startAt: start / 1000 };
}

const SCHEDULE_REFUSED = {
  overdue: {
    status: 409,
    json: {
      success: false,
      overduePaymentRequired: true,
      message: "Please pay your overdue maintenance first. You can set up auto-pay right after that.",
    },
  },
  too_close: {
    status: 409,
    json: {
      success: false,
      retryable: true,
      message: "Your maintenance falls due in a few minutes, which is too soon to schedule auto-pay. Please try again shortly after midnight.",
    },
  },
};

// A never-authorised subscription can only be offered again if it still starts on the right day.
const startsOnSchedule = (s, sub) => !isNewPolicy(s) || Number(sub.start_at) === autopaySchedule(s).startAt;

// Creates a subscription and makes sure Razorpay kept the start date we asked for.
async function createSubscription(body) {
  const made = await providerCall(() => getRazorpay().subscriptions.create(body));
  if (!made.ok || !body.start_at || !made.value.start_at || Number(made.value.start_at) === body.start_at) return made;
  console.error("[stockist-payment] Razorpay changed start_at; subscription not used:", made.value.id);
  await cancelAndConfirm(made.value.id).catch(() => null);
  return { ok: false, unavailable: true };
}

// ---------------------------------------------------------------- helpers

function safeEqualHex(a, b) {
  try {
    const x = Buffer.from(String(a), "hex");
    const y = Buffer.from(String(b), "hex");
    return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
  } catch {
    return false;
  }
}

const hmac = (secret, data) =>
  crypto.createHmac("sha256", secret).update(data).digest("hex");

// Wraps a Razorpay SDK call. Razorpay answers 4xx for unknown/invalid ids;
// anything else (network, 5xx, 429) means "could not reach/trust the provider".
async function providerCall(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    const code = err && err.statusCode;
    const description = (err && err.error && err.error.description) || (err && err.message) || "unknown error";
    console.warn("[stockist-payment] razorpay call failed:", code || "no-status", description);
    if (code && code >= 400 && code < 500 && code !== 429) return { ok: false, notFound: true };
    return { ok: false, unavailable: true };
  }
}

const UNAVAILABLE = (res) =>
  res.status(502).json({
    success: false,
    retryable: true,
    message: "Could not reach the payment provider. Please try again in a moment.",
  });

function billingSummary(s) {
  const state = getBillingState(s);
  const newPolicy = isNewPolicy(s);
  const credit = creditSummary(s);
  const registeredAt = parseDate(s.registrationPaidAt) || parseDate(s.createdAt);
  const creditMonths = credit && credit.state !== "on_hold" ? credit.schedule.length : 0;
  const owed = overdueMaintenance(s);
  const lastPaidTimes = [s.lastMaintenancePaidAt, ...settledOverdue(s).map((o) => o.paidAt)].filter(Boolean).map((d) => new Date(d).getTime());
  return {
    billingEnabled: paymentsEnabled(),
    newPolicy,
    registrationFeeStatus: s.registrationFeeStatus,
    registrationFeeWaived: !!s.registrationFeeWaived,
    registrationFee: s.registrationFeeWaived ? 0 : REGISTRATION_FEE_PAISE / 100,
    maintenanceFee: monthlyFeePaise(s) / 100,
    // Nothing is charged before this date (a 1st): the day after the last free day.
    freeUntil: newPolicy && registeredAt ? maintenanceDate(registeredAt) : null,
    // First date money is actually collected (after the free months and credit).
    firstPaymentDate: newPolicy && registeredAt ? maintenanceDate(registeredAt, creditMonths) : null,
    credit: credit && {
      state: credit.state,
      total: credit.totalPaise / 100,
      remaining: credit.remainingPaise / 100,
      schedule: credit.schedule.map((e) => ({ date: e.date, amount: e.amountPaise / 100, applied: e.applied })),
    },
    maintenanceRequired: !!s.maintenanceRequired,
    maintenanceAutopay: s.maintenanceAutopay || "none",
    // Authorization (maintenanceAutopay) and payment (lastMaintenancePaidAt /
    // maintenanceNextDueDate) are deliberately separate facts.
    // The latest recurring or one-time payment.
    lastMaintenancePaidAt: lastPaidTimes.length ? new Date(Math.max(...lastPaidTimes)) : null,
    maintenanceNextDueDate: state.dueDate || maintenanceDueDate(s) || null,
    // Must be paid once, by itself, before auto-pay can be set up.
    overdue: owed && { amount: owed.amountPaise / 100, dueDate: owed.dueDate, paidThrough: owed.paidThrough, waivedPeriods: owed.waivedPeriods },
    nextRecurringDate: newPolicy && state.required ? (owed ? owed.paidThrough : autopayStartDate(s)) : null,
    graceDays: GRACE_DAYS,
    registrationDue: state.registrationDue,
    inGrace: state.inGrace,
    blocked: state.blocked,
    blockAt: state.blockAt,
    status: s.status,
  };
}

async function loadStockist(req, res) {
  const s = await Stockist.findById(req.stockistPayment.userId);
  if (!s) {
    res.status(404).json({ success: false, message: "Stockist not found" });
    return null;
  }
  return s;
}

// A declined stockist may still confirm money already paid, but cannot start a
// new charge with a payment token issued before the decision.
function refuseNewCharge(s, res) {
  if (s.declined !== true && s.status !== "declined") return false;
  res.status(403).json({ success: false, message: "Your registration was declined by admin." });
  return true;
}

function knownOrderIds(s) {
  const ids = new Set(Array.from(s.registrationOrderIds || []));
  if (s.registrationOrderId) ids.add(s.registrationOrderId);
  return ids;
}

/**
 * Validates a Razorpay payment object against the registration-fee rules
 * (or another exact amount, for a one-time overdue payment).
 * Returns { ok:true } or { ok:false, code, message, retryable }.
 * `retryable` = the payment may still become valid (e.g. authorized but not
 * yet captured), so the caller should not treat it as a permanent rejection.
 */
function checkRegistrationPayment(payment, allowedOrderIds, amountPaise = REGISTRATION_FEE_PAISE) {
  if (!payment || typeof payment !== "object") {
    return { ok: false, code: "no_payment", message: "Payment not found." };
  }
  if (!payment.order_id || !allowedOrderIds.has(payment.order_id)) {
    return { ok: false, code: "order_mismatch", message: "Payment does not belong to this registration." };
  }
  if (Number(payment.amount) !== amountPaise) {
    return { ok: false, code: "amount_mismatch", message: "Payment amount is incorrect." };
  }
  if (String(payment.currency || "").toUpperCase() !== "INR") {
    return { ok: false, code: "currency_mismatch", message: "Payment currency is incorrect." };
  }
  if (payment.status !== "captured") {
    const retryable = payment.status === "authorized" || payment.status === "created";
    return {
      ok: false,
      code: `status_${payment.status || "unknown"}`,
      retryable,
      message: retryable
        ? "Payment is not captured yet. If money was deducted it will be confirmed automatically."
        : "Payment was not successful.",
    };
  }
  return { ok: true };
}

/**
 * Atomically flips the registration fee to "paid". Only the first caller wins
 * (verify endpoint and webhook can race); later callers get applied:false.
 */
async function applyRegistrationPaid(stockistId, orderId, paymentId) {
  const now = new Date();
  const doc = await Stockist.findOneAndUpdate(
    // A refunded or disputed payment can never mark the fee paid again.
    { _id: stockistId, registrationFeeStatus: "unpaid", withheldPaymentIds: { $ne: paymentId } },
    {
      $set: {
        registrationFeeStatus: "paid",
        registrationPaidAt: now,
        registrationPaymentId: paymentId,
        registrationOrderId: orderId,
        // Maintenance starts "next month".
        maintenanceNextDueDate: firstMaintenanceDue(now),
      },
    },
    { returnDocument: "after" },
  );
  if (doc) {
    logEvent(stockistId, "Stockist", "stockist_registration_paid", { orderId, paymentId });
    await adjustments.syncAccess(paymentId);
  }
  return { applied: !!doc, doc };
}

// Looks for a valid captured payment among those Razorpay holds for an order.
async function findCapturedPaymentForOrder(orderId, amountPaise) {
  const r = await providerCall(() => getRazorpay().orders.fetchPayments(orderId));
  if (!r.ok) return r;
  const items = (r.value && r.value.items) || [];
  const allowed = new Set([orderId]);
  const good = items.find((p) => checkRegistrationPayment(p, allowed, amountPaise).ok);
  return { ok: true, payment: good || null, confirming: items.some((p) => p.order_id === orderId && p.status === "authorized") };
}

// ------------------------------------------ one-time payment of an overdue month

const settledOverdue = (s) => (s.overdueOrders || []).filter((o) => o.paymentId);
const overdueOrder = (s, orderId) => (s.overdueOrders || []).find((o) => o.orderId === orderId);

// True when a one-time payment already covers the day a recurring charge was made.
const coveredByOverduePayment = (s, atMs) =>
  settledOverdue(s).some((o) => !(s.withheldPaymentIds || []).includes(o.paymentId) && atMs >= o.dueBefore && atMs < o.paidThrough);

// Money that arrived when no month was owed goes back, at most once.
async function refundNotDue(stockistId, orderId, payment) {
  let rec;
  try {
    rec = await StockistRefund.create({
      paymentId: payment.id, stockistId, amount: payment.amount, currency: payment.currency,
      status: "pending", reason: "overdue_payment_not_due",
    });
    logEvent(stockistId, "Stockist", "stockist_overdue_not_due", { paymentId: payment.id, orderId });
  } catch (e) {
    if (!(e && e.code === 11000)) throw e;
    rec = await StockistRefund.findOne({ paymentId: payment.id });
  }
  if (rec && rec.status === "pending") await attemptRefund(rec); // claim makes duplicates a no-op
}

/**
 * Settles an overdue month with a payment already VERIFIED against Razorpay. The
 * order entry and the due date change in one conditional update, so the browser,
 * the webhook and any replay can race: exactly one of them applies it.
 * Returns "paid", "already", "not_due" (refunded) or "refused".
 */
async function applyOverduePayment(stockistId, orderId, payment) {
  const paidAt = new Date((Number(payment.created_at) || 0) * 1000 || Date.now());
  for (let attempt = 0; attempt < 20; attempt++) {
    const s = await Stockist.findById(stockistId);
    const entry = s && overdueOrder(s, orderId);
    if (!entry || (s.withheldPaymentIds || []).includes(payment.id)) return "refused";
    if (entry.paymentId === payment.id) return "already";
    const dueBefore = effectiveDueDate(maintenanceDueDate(s));
    if (entry.paymentId || dueBefore > paidAt) {
      await refundNotDue(s._id, orderId, payment);
      return "not_due";
    }
    const { paidThrough, waivedPeriods } = settleOverdue(dueBefore, paidAt);
    const waivedPaise = waivedPeriods.length * NEW_MAINTENANCE_FEE_PAISE;
    const done = await Stockist.updateOne(
      {
        _id: s._id,
        maintenanceNextDueDate: s.maintenanceNextDueDate || null,
        overdueOrders: { $elemMatch: { orderId, paymentId: null } },
        withheldPaymentIds: { $ne: payment.id },
      },
      {
        $set: {
          maintenanceNextDueDate: paidThrough,
          "overdueOrders.$[o].paymentId": payment.id,
          "overdueOrders.$[o].paidAt": paidAt,
          "overdueOrders.$[o].dueBefore": dueBefore,
          "overdueOrders.$[o].paidThrough": paidThrough,
          "overdueOrders.$[o].waivedPeriods": waivedPeriods,
          "overdueOrders.$[o].waivedPaise": waivedPaise,
        },
      },
      { arrayFilters: [{ "o.orderId": orderId }] },
    );
    if (done.modifiedCount === 1) {
      logEvent(s._id, "Stockist", "stockist_overdue_paid", { orderId, paymentId: payment.id, dueBefore, paidThrough });
      if (waivedPeriods.length) {
        logEvent(s._id, "Stockist", "stockist_overdue_waived", {
          orderId, paymentId: payment.id, periods: waivedPeriods, amountPaise: waivedPaise, actor: "system", reason: "single_overdue_payment_policy",
        });
      }
      await adjustments.syncAccess(payment.id); // a refund or dispute may have arrived first
      return "paid";
    }
  }
  throw new Error("account is busy"); // the webhook is retried by Razorpay
}

// Why a one-time payment must not be taken now: Razorpay may still collect the
// same month through the current subscription. Null when it cannot.
async function overduePaymentBlocker(cur) {
  const refuse = (message, extra) => ({ status: 409, json: { success: false, message, ...extra } });
  if (!cur.maintenanceSubscriptionId) return null;
  const f = await providerCall(() => getRazorpay().subscriptions.fetch(cur.maintenanceSubscriptionId));
  if (!f.ok) {
    if (!f.unavailable) return null; // Razorpay does not know it
    return { status: 502, json: { success: false, retryable: true, message: "Could not reach the payment provider. Please try again in a moment." } };
  }
  const sub = f.value || {};
  if (["created", "halted", "cancelled", "completed", "expired"].includes(sub.status)) return null;
  if (sub.status === "pending") {
    return refuse("Your latest auto-pay charge is still being retried. Please check again later.", { pending: true, retryable: true });
  }
  if (sub.status === "paused") return refuse("Your auto-pay is paused. Please contact support to resume it.", { paused: true });
  // Authorised, never charged, and first charging on a later date: not this month.
  const startsLater = !(Number(sub.paid_count) > 0) && nextChargeSeconds(sub) * 1000 > Date.now();
  if (startsLater && (sub.status === "authenticated" || sub.status === "active")) return null;
  return refuse("Auto-pay is already enabled and your maintenance is charged automatically. Access resumes shortly after it succeeds. If it does not, please contact support.", { autopayActive: true });
}

// Runs while the subscription claim is held, so one stockist never gets two orders.
async function prepareOverdueOrder(cur) {
  const nothingDue = async (extra) => {
    const fresh = (await Stockist.findById(cur._id)) || cur;
    return { status: 200, json: { success: true, paymentRequired: false, message: "No maintenance payment is overdue.", ...extra, data: billingSummary(fresh) } };
  };
  const unavailable = { status: 502, json: { success: false, retryable: true, message: "Could not reach the payment provider. Please try again in a moment." } };
  const owed = overdueMaintenance(cur);
  if (!owed) return nothingDue();

  const withheld = new Set(cur.withheldPaymentIds || []);
  for (const o of settledOverdue(cur)) {
    if (withheld.has(o.paymentId) && (await adjustments.isDisputed(o.paymentId))) {
      return { status: 403, json: { success: false, message: "Your last maintenance payment is under dispute. Please contact support." } };
    }
  }

  // Reuse the order that is still open; if it was paid meanwhile, settle it.
  const open = (cur.overdueOrders || []).filter((o) => !o.paymentId).pop();
  let orderId = null;
  if (open) {
    const existing = await providerCall(() => getRazorpay().orders.fetch(open.orderId));
    if (!existing.ok && existing.unavailable) return unavailable;
    const o = existing.ok ? existing.value : null;
    if (o && o.id === open.orderId && Number(o.amount) === owed.amountPaise && o.currency === "INR") {
      const found = await findCapturedPaymentForOrder(o.id, owed.amountPaise);
      if (!found.ok) return unavailable;
      if (found.payment) {
        const result = await applyOverduePayment(cur._id, o.id, found.payment);
        if (result === "paid" || result === "already") return nothingDue({ alreadyPaid: true, message: "Overdue maintenance already received." });
      } else if (found.confirming) {
        return { status: 409, json: { success: false, retryable: true, message: "Your payment is being confirmed. Please check again in a few minutes before paying again." } };
      } else if (o.status === "created" || o.status === "attempted") orderId = o.id;
    }
  }

  const blocker = await overduePaymentBlocker(cur);
  if (blocker) return blocker;

  if (!orderId) {
    const created = await providerCall(() =>
      getRazorpay().orders.create({
        amount: owed.amountPaise,
        currency: "INR",
        receipt: `so_${String(cur._id).slice(-8)}_${Date.now().toString().slice(-8)}`,
        notes: { kind: "stockist_overdue_maintenance", stockistId: String(cur._id) },
      }),
    );
    if (!created.ok) return unavailable;
    orderId = created.value.id;
    const saved = await Stockist.updateOne(
      { _id: cur._id },
      { $push: { overdueOrders: { $each: [{ orderId, amountPaise: owed.amountPaise, createdAt: new Date() }] } } },
    );
    if (!saved.matchedCount) return { status: 404, json: { success: false, message: "Stockist not found" } };
    logEvent(cur._id, "Stockist", "payment_initiated", { orderId, amount: owed.amountPaise, kind: "overdue_maintenance", dueDate: owed.dueDate });
  }
  return {
    status: 200,
    json: {
      success: true,
      paymentRequired: true,
      orderId,
      amount: owed.amountPaise,
      currency: "INR",
      dueDate: owed.dueDate,
      paidThrough: owed.paidThrough,
      waivedPeriods: owed.waivedPeriods,
      // Disclosed before paying: what auto-pay will charge, and from when.
      recurringAmount: monthlyFeePaise(cur),
      nextRecurringDate: owed.paidThrough,
      keyId: process.env.RAZORPAY_KEY_ID,
      name: cur.name,
      email: cur.email,
      phone: cur.phone,
    },
  };
}

// --------------------------------------------- subscription / invoice checks

const TERMINAL_SUBSCRIPTION = new Set(["cancelled", "completed", "expired"]);

/**
 * Proves that a payment is a charge of THIS subscription:
 *   payment.invoice_id -> invoice (fetched from Razorpay)
 *   invoice.payment_id must be that payment
 *   invoice must belong to the subscription: asked of Razorpay itself via
 *   invoices.all({ subscription_id, payment_id }) (the documented filter), and
 *   additionally rejected if the invoice entity carries a different
 *   subscription_id.
 * Never guesses: any missing link => { ok:false }. Provider trouble =>
 * { unavailable:true } so callers can retry instead of rejecting.
 */
async function verifyInvoiceRelationship(payment, subscriptionId) {
  if (!payment || !payment.invoice_id) return { ok: false, reason: "payment_has_no_invoice" };
  if (!subscriptionId) return { ok: false, reason: "no_subscription" };

  const invRes = await providerCall(() => getRazorpay().invoices.fetch(payment.invoice_id));
  if (!invRes.ok) return invRes.unavailable ? { unavailable: true } : { ok: false, reason: "invoice_not_found" };
  const invoice = invRes.value || {};
  if (invoice.id !== payment.invoice_id) return { ok: false, reason: "invoice_id_mismatch" };
  if (invoice.payment_id !== payment.id) return { ok: false, reason: "payment_not_on_invoice" };
  if (invoice.subscription_id && invoice.subscription_id !== subscriptionId) {
    return { ok: false, reason: "invoice_other_subscription" };
  }

  const relRes = await providerCall(() =>
    getRazorpay().invoices.all({ subscription_id: subscriptionId, payment_id: payment.id, count: 10 }),
  );
  if (!relRes.ok) return relRes.unavailable ? { unavailable: true } : { ok: false, reason: "invoice_lookup_failed" };
  const items = (relRes.value && relRes.value.items) || [];
  if (!items.some((i) => i && i.id === invoice.id)) return { ok: false, reason: "invoice_not_in_subscription" };
  return { ok: true, invoice };
}

/**
 * Full verification that a maintenance charge really happened: payment fetched
 * from Razorpay (captured, correct amount/currency), mapped to a paid invoice
 * of the stockist's CURRENT subscription.
 */
async function verifyMaintenanceCharge(subscriptionId, paymentId, feePaise) {
  const payRes = await providerCall(() => getRazorpay().payments.fetch(paymentId));
  if (!payRes.ok) return payRes.unavailable ? { unavailable: true } : { ok: false, reason: "payment_not_found" };
  const payment = payRes.value || {};
  if (payment.id !== paymentId) return { ok: false, reason: "payment_id_mismatch" };
  if (payment.status !== "captured") return { ok: false, reason: `payment_${payment.status || "unknown"}` };
  if (Number(payment.amount) !== feePaise) return { ok: false, reason: "amount_mismatch" };
  if (String(payment.currency || "").toUpperCase() !== "INR") return { ok: false, reason: "currency_mismatch" };

  const rel = await verifyInvoiceRelationship(payment, subscriptionId);
  if (!rel.ok) return rel;
  const invoice = rel.invoice;
  if (invoice.status !== "paid") return { ok: false, reason: `invoice_${invoice.status || "unknown"}` };
  const invoiceAmount = invoice.amount_paid !== undefined && invoice.amount_paid !== null ? invoice.amount_paid : invoice.amount;
  if (Number(invoiceAmount) !== feePaise) return { ok: false, reason: "invoice_amount_mismatch" };
  if (invoice.currency && String(invoice.currency).toUpperCase() !== "INR") return { ok: false, reason: "invoice_currency_mismatch" };
  return { ok: true, payment, invoice };
}

// Cancels a subscription (immediately) and trusts only the re-fetched state.
async function cancelAndConfirm(subscriptionId) {
  const c = await providerCall(() => getRazorpay().subscriptions.cancel(subscriptionId, false));
  if (!c.ok && c.unavailable) return { unavailable: true };
  const f = await providerCall(() => getRazorpay().subscriptions.fetch(subscriptionId));
  if (!f.ok) return f.unavailable ? { unavailable: true } : { ok: false };
  const status = f.value && f.value.status;
  return { ok: TERMINAL_SUBSCRIPTION.has(status), status };
}

const BLOCKED_RETRYABLE = {
  status: 409,
  json: {
    success: false,
    retryable: true,
    message: "We could not safely replace your previous auto-pay yet. Please try again shortly or contact support.",
  },
};

/**
 * Decides what to do with the stockist's stored subscription, by its ACTUAL
 * Razorpay status:
 *   created        -> reuse for checkout
 *   authenticated  -> already authorized (billing starts at its start date)
 *   active         -> already authorized
 *   paused         -> merchant's decision is preserved: NO cancel, NO replacement;
 *                     surfaced as paused, recovery is an explicit admin resume
 *   pending        -> Razorpay is still retrying a failed charge: PRESERVED (no cancel,
 *                     no replacement). Each retry of setup re-checks the real status, so
 *                     it recovers by itself (-> active) or becomes halted (below)
 *   halted         -> genuinely unrecoverable (Razorpay stopped retrying): cancel it,
 *                     confirm it is really cancelled, only then allow a replacement
 *   cancelled/completed/expired -> already terminal: replacement allowed
 *   anything else / mismatch -> do nothing risky (blocked, retryable)
 */
async function resolveExistingSubscription(cur, planId) {
  const ex = await providerCall(() => getRazorpay().subscriptions.fetch(cur.maintenanceSubscriptionId));
  if (!ex.ok) return ex.unavailable ? { action: "unavailable" } : { action: "replace" }; // id unknown to Razorpay
  const sub = ex.value || {};
  if (sub.id !== cur.maintenanceSubscriptionId) return { action: "blocked" };
  if (sub.notes && sub.notes.stockistId && String(sub.notes.stockistId) !== String(cur._id)) return { action: "blocked" };

  switch (sub.status) {
    case "created":
      return sub.plan_id === planId ? { action: "reuse", sub } : { action: "replace" }; // never authorized: nothing to charge
    case "authenticated":
    case "active":
      return sub.plan_id === planId ? { action: "authorized", sub } : { action: "blocked" };
    case "paused":
      // The merchant paused this on purpose: never cancel/replace it automatically.
      return { action: "paused", sub };
    case "pending":
      return { action: "pending", sub };
    case "halted": {
      const done = await cancelAndConfirm(sub.id);
      if (done.unavailable) return { action: "unavailable" };
      return done.ok ? { action: "replace" } : { action: "blocked" };
    }
    case "cancelled":
    case "completed":
    case "expired":
      return { action: "replace" };
    default:
      return { action: "blocked" };
  }
}


// ------------------------------------------------ safe subscription replacement
//
// Razorpay does NOT let a subscription authorised via UPI/eMandate be updated
// (its start date cannot be moved), and a subscription in the "created" state
// cannot be updated either. The only way to move the first charge is a NEW
// subscription, which the stockist must authorise. Rules enforced here:
//   1. the OLD subscription stays current (and billable) until the NEW one is
//      fetched from Razorpay and verified: authorised, right plan, right owner,
//      first charge exactly on the required date;
//   2. only then is MongoDB switched (one atomic, conditional update), and
//   3. only after that is the old subscription cancelled (and re-fetched to
//      confirm). A failed replacement never touches the old subscription;
//   4. at most one replacement is pending per stockist (atomic claim + lock).

const REPLACEABLE_STATES = new Set(["created", "authenticated", "active"]);
const DEAD_REPLACEMENT_STATES = new Set(["cancelled", "completed", "expired", "halted"]);
const REPLACEMENT_LOG_SLICE = -50;
const START_TOLERANCE_MS = 60 * 1000;

const logEntry = (action, oldId, newId, note, by) => ({
  at: new Date(),
  action,
  oldSubscriptionId: oldId || null,
  newSubscriptionId: newId || null,
  note: note || null,
  by: by || null,
});
const pushLog = (entry) => ({ maintenanceReplacementLog: { $each: [entry], $slice: REPLACEMENT_LOG_SLICE } });

// When a subscription will next charge, in Unix seconds (charge_at, else start_at).
const nextChargeSeconds = (sub) => Number(sub && (sub.charge_at || sub.start_at)) || null;

// True when this subscription would charge before the billing start. Subscriptions that already billed are not ours to judge.
function subscriptionChargesBeforeStart(sub) {
  if ((Number(sub && sub.paid_count) || 0) > 0) return false;
  const t = nextChargeSeconds(sub);
  const startMs = getBillingStart().getTime();
  // No charge date at all means it charges as soon as it is authorised: too early while before the start.
  return t ? t * 1000 < startMs : Date.now() < startMs;
}

// Atomic per-stockist claim shared by every subscription-creating entry point.
async function withSubscriptionLock(stockistId, fn) {
  const now = Date.now();
  const cur = await Stockist.findOneAndUpdate(
    {
      _id: stockistId,
      $or: [
        { maintenanceSubscriptionLockedAt: null },
        { maintenanceSubscriptionLockedAt: { $lt: new Date(now - SUBSCRIPTION_LOCK_MS) } },
      ],
    },
    { $set: { maintenanceSubscriptionLockedAt: new Date(now) } },
    { returnDocument: "after" },
  );
  if (!cur) return { locked: false };
  try {
    return { locked: true, value: await fn(cur) };
  } finally {
    try {
      await Stockist.updateOne({ _id: cur._id }, { $set: { maintenanceSubscriptionLockedAt: null } });
    } catch (e) {
      console.error("[stockist-payment] failed to release subscription lock:", e.message);
    }
  }
}

// The replacement could not be completed. The OLD subscription is not touched.
async function markReplacementFailed(stockistId, newSubId, reason, by) {
  const done = await Stockist.updateOne(
    { _id: stockistId, "maintenanceReplacement.status": "pending", "maintenanceReplacement.subscriptionId": newSubId },
    {
      $set: {
        "maintenanceReplacement.status": "failed",
        "maintenanceReplacement.failureReason": String(reason).slice(0, 200),
        "maintenanceReplacement.finishedAt": new Date(),
      },
      $push: pushLog(logEntry("replacement_failed", null, newSubId, reason, by)),
    },
  );
  if (done && done.modifiedCount) logEvent(stockistId, "Stockist", "stockist_replacement_failed", { subscriptionId: newSubId, reason });
}

/**
 * Cancels the replaced (old) subscription - only ever called once the new one
 * is already the current, verified subscription. Safe to repeat.
 */
async function finishCancellingOld(stockistId, { by } = {}) {
  const s = await Stockist.findById(stockistId);
  const rep = (s && s.maintenanceReplacement) || {};
  if (!s || rep.status !== "cancelling_old" || !rep.previousSubscriptionId) return { oldCancelled: rep.status === "completed" };
  const oldId = rep.previousSubscriptionId;
  if (oldId === s.maintenanceSubscriptionId) return { oldCancelled: false }; // never cancel the current one

  let gone = false;
  const pre = await providerCall(() => getRazorpay().subscriptions.fetch(oldId));
  if (!pre.ok && pre.unavailable) return { oldCancelled: false, unavailable: true };
  if (!pre.ok) gone = true; // Razorpay does not know it: nothing left to charge
  if (!gone) {
    const c = await cancelAndConfirm(oldId);
    if (c.unavailable || !c.ok) {
      await Stockist.updateOne({ _id: s._id }, { $push: pushLog(logEntry("old_cancel_pending", oldId, rep.subscriptionId, "cancel not confirmed; will be retried", by)) });
      return { oldCancelled: false };
    }
  }
  const done = await Stockist.updateOne(
    { _id: s._id, "maintenanceReplacement.status": "cancelling_old" },
    {
      $set: { "maintenanceReplacement.status": "completed", "maintenanceReplacement.finishedAt": new Date() },
      $push: pushLog(logEntry("old_cancelled", oldId, rep.subscriptionId, gone ? "old subscription not found at Razorpay" : null, by)),
    },
  );
  if (done && done.modifiedCount) logEvent(s._id, "Stockist", "stockist_replacement_completed", { oldSubscriptionId: oldId, subscriptionId: rep.subscriptionId });
  return { oldCancelled: true };
}

/**
 * Verifies the pending replacement against Razorpay and, only if it is correct,
 * makes it the stockist's single current subscription and then cancels the old one.
 * Idempotent: duplicate webhooks / retries / concurrent callers produce one swap.
 * Returns { ok, already?, oldCancelled?, retryable?, unavailable?, reason? }.
 */
async function finalizeReplacement(stockistId, newSubId, { by, via } = {}) {
  const s = await Stockist.findById(stockistId);
  if (!s) return { ok: false, reason: "stockist_not_found" };
  const planId = planIdFor(s);
  const rep = s.maintenanceReplacement || {};

  if (s.maintenanceSubscriptionId === newSubId) {
    // Already swapped (duplicate delivery / retry): just make sure the old one is gone.
    if (rep.status === "cancelling_old") {
      const r = await finishCancellingOld(s._id, { by });
      return { ok: true, already: true, oldCancelled: r.oldCancelled };
    }
    return { ok: true, already: true, oldCancelled: rep.status === "completed" };
  }
  if (rep.status !== "pending" || rep.subscriptionId !== newSubId || !rep.previousSubscriptionId) {
    return { ok: false, reason: "no_pending_replacement" };
  }

  const f = await providerCall(() => getRazorpay().subscriptions.fetch(newSubId));
  if (!f.ok) {
    if (f.unavailable) return { unavailable: true };
    await markReplacementFailed(s._id, newSubId, "replacement_not_found", by);
    return { ok: false, reason: "replacement_not_found" };
  }
  const sub = f.value || {};
  const fail = async (reason, cancelNew) => {
    await markReplacementFailed(s._id, newSubId, reason, by);
    if (cancelNew) await cancelAndConfirm(newSubId).catch(() => null); // our own unusable one; never the old one
    return { ok: false, reason };
  };

  const ownedByUs =
    sub.id === newSubId &&
    sub.notes && String(sub.notes.stockistId) === String(s._id) &&
    (!planId || sub.plan_id === planId);
  if (!ownedByUs) return fail("replacement_mismatch", false);
  if (sub.status === "created") return { ok: false, retryable: true, reason: "not_authorized_yet" };
  if (DEAD_REPLACEMENT_STATES.has(sub.status)) return fail(`replacement_${sub.status}`, false);
  if (sub.status !== "authenticated" && sub.status !== "active") return { ok: false, retryable: true, reason: `replacement_${sub.status}` };

  // The whole point: its first charge must be exactly when billing is due.
  const startMs = (Number(sub.start_at) || 0) * 1000;
  const expectedMs = (isNewPolicy(s) ? autopayStartDate(s) : effectiveDueDate(s.maintenanceNextDueDate)).getTime();
  if (!startMs || startMs < getBillingStart().getTime() || Math.abs(startMs - expectedMs) > START_TOLERANCE_MS) {
    return fail("replacement_wrong_start", true);
  }

  const oldId = rep.previousSubscriptionId;
  const swapped = await Stockist.findOneAndUpdate(
    {
      _id: s._id,
      maintenanceSubscriptionId: oldId,
      "maintenanceReplacement.status": "pending",
      "maintenanceReplacement.subscriptionId": newSubId,
    },
    {
      $set: { maintenanceSubscriptionId: newSubId, maintenanceAutopay: "authorized", "maintenanceReplacement.status": "cancelling_old" },
      $max: { maintenanceNextDueDate: getBillingStart() },
      $addToSet: { maintenanceSubscriptionIds: { $each: [oldId, newSubId] } },
      $push: pushLog(logEntry("replacement_swapped", oldId, newSubId, via || null, by)),
    },
    { returnDocument: "after" },
  );
  if (!swapped) {
    // Lost a race (or state moved on). Whoever won did the work; report what is true now.
    const now = await Stockist.findById(s._id);
    if (now && now.maintenanceSubscriptionId === newSubId) return { ok: true, already: true };
    return { ok: false, reason: "lost_race", retryable: true };
  }
  logEvent(s._id, "Stockist", "stockist_replacement_swapped", { oldSubscriptionId: oldId, subscriptionId: newSubId, via });

  const fin = await finishCancellingOld(s._id, { by });
  return { ok: true, swapped: true, oldCancelled: fin.oldCancelled };
}

/**
 * Decides whether the stockist's current subscription must be replaced and, if
 * so, starts (or resumes) the replacement. The caller MUST hold the subscription
 * lock. Returns { action }:
 *   not_needed   - nothing to replace; carry on with the normal flow
 *   checkout     - { sub, reused } the stockist must authorise this new subscription
 *   authorized   - replacement already completed
 *   unavailable  - Razorpay unreachable (retry)
 *   blocked      - cannot proceed safely right now (retry / support)
 *   refused      - { reason } no start date is possible now (see autopaySchedule)
 */
async function replacementFlow(cur, planId, { by } = {}) {
  let rep = cur.maintenanceReplacement || {};

  if (rep.status === "cancelling_old") {
    await finishCancellingOld(cur._id, { by });
    return { action: "authorized" };
  }

  if (rep.status === "pending" && rep.subscriptionId) {
    const ex = await providerCall(() => getRazorpay().subscriptions.fetch(rep.subscriptionId));
    if (!ex.ok && ex.unavailable) return { action: "unavailable" };
    const sub = ex.ok ? ex.value || {} : null;
    if (!sub || sub.id !== rep.subscriptionId || DEAD_REPLACEMENT_STATES.has(sub.status)) {
      await markReplacementFailed(cur._id, rep.subscriptionId, sub ? `replacement_${sub.status}` : "replacement_not_found", by);
      cur = (await Stockist.findById(cur._id)) || cur; // then create a fresh replacement below
      rep = cur.maintenanceReplacement || {};
    } else if (sub.status === "created" && !startsOnSchedule(cur, sub)) {
      const { refused } = autopaySchedule(cur);
      if (refused) return { action: "refused", reason: refused };
      await markReplacementFailed(cur._id, rep.subscriptionId, "replacement_wrong_start", by); // its date has passed
      cur = (await Stockist.findById(cur._id)) || cur;
      rep = cur.maintenanceReplacement || {};
    } else if (sub.status === "created") {
      return { action: "checkout", sub, reused: true }; // same one: never a second pending replacement
    } else if (sub.status === "authenticated" || sub.status === "active") {
      const f = await finalizeReplacement(cur._id, rep.subscriptionId, { by, via: "start" });
      if (f.unavailable) return { action: "unavailable" };
      return f.ok ? { action: "authorized" } : { action: "blocked" };
    } else {
      return { action: "blocked" };
    }
  }

  if (!cur.maintenanceSubscriptionId) return { action: "not_needed" };
  const exCur = await providerCall(() => getRazorpay().subscriptions.fetch(cur.maintenanceSubscriptionId));
  if (!exCur.ok) return exCur.unavailable ? { action: "unavailable" } : { action: "not_needed" }; // unknown id: normal flow replaces it
  const old = exCur.value || {};
  if (old.id !== cur.maintenanceSubscriptionId) return { action: "blocked" };
  if (old.notes && old.notes.stockistId && String(old.notes.stockistId) !== String(cur._id)) return { action: "blocked" };
  // paused / pending / halted / terminal states keep their existing handling.
  const tooEarly = subscriptionChargesBeforeStart(old) || newPolicyChargesEarly(cur, old);
  if (!REPLACEABLE_STATES.has(old.status) || !tooEarly) return { action: "not_needed" };

  const { startAt, refused } = autopaySchedule(cur);
  if (refused) return { action: "refused", reason: refused };
  const body = {
    plan_id: planId,
    total_count: Number(process.env.STOCKIST_SUBSCRIPTION_TOTAL_COUNT || 120),
    customer_notify: 1,
    ...(startAt ? { start_at: startAt } : {}),
    notes: { kind: "stockist_maintenance", stockistId: String(cur._id), replaces: old.id },
  };
  const made = await createSubscription(body);
  if (!made.ok) return { action: "unavailable" };
  const created = made.value;

  // Record it as PENDING; the old subscription stays current.
  const recorded = await Stockist.findOneAndUpdate(
    { _id: cur._id, maintenanceSubscriptionId: old.id, "maintenanceReplacement.status": { $ne: "pending" } },
    {
      $set: {
        maintenanceReplacement: {
          status: "pending",
          subscriptionId: created.id,
          previousSubscriptionId: old.id,
          startedAt: new Date(),
          finishedAt: null,
          failureReason: null,
          requestedBy: by || null,
        },
      },
      $addToSet: { maintenanceSubscriptionIds: { $each: [created.id] } },
      $push: pushLog(logEntry("replacement_created", old.id, created.id, startAt ? `start_at=${startAt}` : "start_at=immediate", by)),
    },
    { returnDocument: "after" },
  );
  if (!recorded) {
    await cancelAndConfirm(created.id).catch(() => null); // our own brand-new, unauthorised subscription
    return { action: "blocked" };
  }
  logEvent(cur._id, "Stockist", "stockist_replacement_started", { oldSubscriptionId: old.id, subscriptionId: created.id, startsAt: startAt ? new Date(startAt * 1000) : "immediately" });
  return { action: "checkout", sub: { ...created, start_at: created.start_at || startAt }, reused: false };
}

// Entry point for admins and scripts: starts a replacement under the stockist lock.
async function startReplacement(stockistId, { by } = {}) {
  const s = await Stockist.findById(stockistId);
  if (!s) return { action: "blocked", reason: "stockist_not_found" };
  const planId = planIdFor(s);
  if (!planId) return { action: "blocked", reason: "plan_not_configured" };
  if (!s.maintenanceRequired || s.registrationFeeStatus !== "paid") return { action: "not_needed", reason: "not_billed" };
  if (isNewPolicy(s) && (await checkNewPlan(planId)) !== "ok") return { action: "blocked", reason: "plan_not_usable" };
  const r = await withSubscriptionLock(stockistId, (cur) => replacementFlow(cur, planId, { by }));
  if (!r.locked) return { action: "blocked", reason: "in_progress", retryable: true };
  return r.value.action === "refused" ? { action: "blocked", reason: r.value.reason } : r.value;
}

/** Completes any replacement stuck in "cancelling_old" (e.g. Razorpay was down). */
async function finishPendingReplacements({ limit = 100 } = {}) {
  const out = { checked: 0, completed: 0 };
  const rows = await Stockist.find({ "maintenanceReplacement.status": "cancelling_old" }).limit(limit);
  for (const r of rows) {
    out.checked++;
    const x = await finishCancellingOld(r._id, { by: "sweep" });
    if (x.oldCancelled) out.completed++;
  }
  return out;
}

// ------------------------------------------------------------- endpoints

// GET /api/stockist-payment/status
exports.getStatus = async (req, res) => {
  try {
    let s = await loadStockist(req, res);
    if (!s) return;
    if (paymentsEnabled()) s = (await settleCredit(s, getRazorpay)).stockist;
    return res.json({ success: true, data: billingSummary(s) });
  } catch (err) {
    console.error("[stockist-payment] status error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to load billing status" });
  }
};

// GET /api/stockist/me/billing   (normal stockist login)
exports.getMyBilling = async (req, res) => {
  try {
    if (!req.user || req.user.role !== "stockist") {
      return res.status(403).json({ success: false, message: "Stockist access required." });
    }
    let s = await Stockist.findById(req.user._id);
    if (!s) return res.status(404).json({ success: false, message: "Stockist not found" });
    if (paymentsEnabled()) s = (await settleCredit(s, getRazorpay)).stockist;
    const data = billingSummary(s);
    const canSetUpAutopay =
      data.billingEnabled && data.maintenanceRequired && s.registrationFeeStatus === "paid" &&
      s.status === "approved" && data.maintenanceAutopay !== "authorized";
    return res.json({
      success: true,
      data,
      // Payment-only token so the stockist can set up auto-pay before it is due.
      paymentToken: canSetUpAutopay ? issueStockistPaymentToken(s) : null,
    });
  } catch (err) {
    console.error("[stockist-payment] my billing error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to load billing status" });
  }
};

// POST /api/stockist-payment/registration/order  (previous policy only)
exports.createRegistrationOrder = async (req, res) => {
  try {
    const s = await loadStockist(req, res);
    if (!s || refuseNewCharge(s, res)) return;
    if (s.registrationFeeStatus === "paid") {
      return res.status(400).json({ success: false, message: "Registration fee already paid" });
    }

    const reply = (orderId) =>
      res.json({
        success: true,
        orderId,
        amount: REGISTRATION_FEE_PAISE,
        currency: "INR",
        keyId: process.env.RAZORPAY_KEY_ID,
        name: s.name,
        email: s.email,
        phone: s.phone,
      });

    // Reuse the previous order if it is still open: retries must not pile up
    // orders. If it was already paid (verify never ran), settle it instead.
    if (s.registrationOrderId) {
      const existing = await providerCall(() => getRazorpay().orders.fetch(s.registrationOrderId));
      if (!existing.ok && existing.unavailable) return UNAVAILABLE(res);
      const o = existing.ok ? existing.value : null;
      if (o && o.amount === REGISTRATION_FEE_PAISE && o.currency === "INR") {
        if (o.status === "created" || o.status === "attempted") return reply(o.id);
        if (o.status === "paid") {
          const found = await findCapturedPaymentForOrder(o.id);
          if (!found.ok) return UNAVAILABLE(res);
          const withheld = Boolean(found.payment) && (s.withheldPaymentIds || []).includes(found.payment.id);
          // Open dispute: wait for the outcome. Lost: fall through to a new order.
          if (withheld && !(await adjustments.isLost(found.payment.id))) {
            return res.status(403).json({
              success: false,
              message: "Your registration payment is under dispute. Please contact support.",
            });
          }
          if (found.payment && !withheld) {
            await applyRegistrationPaid(s._id, o.id, found.payment.id);
            return res.json({ success: true, alreadyPaid: true, message: "Registration fee already received." });
          }
        }
      }
    }

    const receipt = `sr_${String(s._id).slice(-8)}_${Date.now().toString().slice(-8)}`;
    const created = await providerCall(() =>
      getRazorpay().orders.create({
        amount: REGISTRATION_FEE_PAISE,
        currency: "INR",
        receipt,
        notes: { kind: "stockist_registration", stockistId: String(s._id) },
      }),
    );
    if (!created.ok) return UNAVAILABLE(res);
    const order = created.value;

    await Stockist.updateOne(
      { _id: s._id },
      { $set: { registrationOrderId: order.id }, $addToSet: { registrationOrderIds: order.id } },
    );
    logEvent(s._id, "Stockist", "payment_initiated", { orderId: order.id, amount: REGISTRATION_FEE_PAISE, kind: "registration" });
    return reply(order.id);
  } catch (err) {
    console.error("[stockist-payment] registration order error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to create payment order" });
  }
};

// POST /api/stockist-payment/registration/verify
exports.verifyRegistration = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body || {};
    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Missing payment fields" });
    }
    const s = await loadStockist(req, res);
    if (!s) return;

    // 1) Signature (proves the browser callback came from Razorpay checkout)
    const expected = hmac(process.env.RAZORPAY_KEY_SECRET, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (!safeEqualHex(expected, razorpay_signature)) {
      logEvent(s._id, "Stockist", "payment_failed", { reason: "signature_mismatch", orderId: razorpay_order_id });
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    // Idempotent: repeating verification after success is a harmless no-op.
    if (s.registrationFeeStatus === "paid") {
      return res.json({ success: true, alreadyPaid: true, message: "Registration fee already received.", data: billingSummary(s) });
    }

    // 2) The order must be one we created for THIS stockist.
    const orders = knownOrderIds(s);
    if (!orders.has(razorpay_order_id)) {
      return res.status(400).json({ success: false, message: "Order does not match this account" });
    }

    // 3) Ask Razorpay what actually happened to the payment.
    const fetched = await providerCall(() => getRazorpay().payments.fetch(razorpay_payment_id));
    if (!fetched.ok) {
      if (fetched.unavailable) return UNAVAILABLE(res);
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }
    const payment = fetched.value;
    const check =
      payment && payment.id === razorpay_payment_id && payment.order_id === razorpay_order_id
        ? checkRegistrationPayment(payment, new Set([razorpay_order_id]))
        : { ok: false, code: "order_mismatch", message: "Payment does not belong to this registration." };

    if (!check.ok) {
      logEvent(s._id, "Stockist", "payment_failed", { reason: check.code, orderId: razorpay_order_id, paymentId: razorpay_payment_id });
      return res.status(check.retryable ? 409 : 400).json({
        success: false,
        retryable: !!check.retryable,
        message: check.message,
      });
    }

    // 4) Atomic transition; losing a race to the webhook is still success.
    await applyRegistrationPaid(s._id, razorpay_order_id, razorpay_payment_id);
    const fresh = await Stockist.findById(s._id);
    return res.json({
      success: true,
      message: "Registration fee received. Your account is pending admin approval.",
      data: billingSummary(fresh || s),
    });
  } catch (err) {
    console.error("[stockist-payment] registration verify error:", err.message);
    return res.status(500).json({ success: false, message: "Payment verification error" });
  }
};

// GET /api/stockist-payment/overdue/status
exports.getOverdueStatus = async (req, res) => {
  try {
    let s = await loadStockist(req, res);
    if (!s) return;
    if (paymentsEnabled()) s = (await settleCredit(s, getRazorpay)).stockist;
    const { overdue, nextRecurringDate, maintenanceNextDueDate, maintenanceAutopay, inGrace, blocked } = billingSummary(s);
    const withheld = new Set(s.withheldPaymentIds || []);
    return res.json({
      success: true,
      data: {
        overdue, nextRecurringDate, maintenanceNextDueDate, maintenanceAutopay, inGrace, blocked,
        payments: settledOverdue(s).map((o) => ({
          orderId: o.orderId,
          paymentId: o.paymentId,
          amount: o.amountPaise / 100,
          paidAt: o.paidAt,
          dueDate: o.dueBefore,
          paidThrough: o.paidThrough,
          waivedPeriods: o.waivedPeriods || [], // void unless status is "paid"
          waivedAmount: (o.waivedPaise || 0) / 100,
          status: withheld.has(o.paymentId) ? "refunded_or_disputed" : "paid",
        })),
      },
    });
  } catch (err) {
    console.error("[stockist-payment] overdue status error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to load payment status" });
  }
};

// POST /api/stockist-payment/overdue/order  (new policy only)
exports.createOverdueOrder = async (req, res) => {
  try {
    const s = await loadStockist(req, res);
    if (!s || refuseNewCharge(s, res)) return;
    // Record any credit first: it may cover the month.
    if (paymentsEnabled() && (await settleCredit(s, getRazorpay)).unavailable) return UNAVAILABLE(res);
    const r = await withSubscriptionLock(s._id, prepareOverdueOrder);
    if (!r.locked) {
      return res.status(409).json({ success: false, retryable: true, message: "A payment is already being prepared. Please wait a moment and try again." });
    }
    return res.status(r.value.status).json(r.value.json);
  } catch (err) {
    console.error("[stockist-payment] overdue order error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to create payment order" });
  }
};

// POST /api/stockist-payment/overdue/verify
exports.verifyOverduePayment = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body || {};
    if (![razorpay_payment_id, razorpay_order_id, razorpay_signature].every((v) => v && typeof v === "string")) {
      return res.status(400).json({ success: false, message: "Missing payment fields" });
    }
    const s = await loadStockist(req, res);
    if (!s) return;
    const fail = (status, reason, message, extra) => {
      logEvent(s._id, "Stockist", "payment_failed", { reason, orderId: razorpay_order_id, paymentId: razorpay_payment_id, kind: "overdue_maintenance" });
      return res.status(status).json({ success: false, message, ...extra });
    };

    // 1) Signature: the browser callback really came from Razorpay checkout.
    const expected = hmac(process.env.RAZORPAY_KEY_SECRET, `${razorpay_order_id}|${razorpay_payment_id}`);
    if (!safeEqualHex(expected, razorpay_signature)) return fail(400, "signature_mismatch", "Payment verification failed");

    // 2) The order must be one we created for THIS stockist's overdue month.
    const entry = overdueOrder(s, razorpay_order_id);
    if (!entry) return fail(400, "order_mismatch", "Order does not match this account");

    // 3) Ask Razorpay what actually happened to the payment.
    const fetched = await providerCall(() => getRazorpay().payments.fetch(razorpay_payment_id));
    if (!fetched.ok) return fetched.unavailable ? UNAVAILABLE(res) : res.status(400).json({ success: false, message: "Payment verification failed" });
    const payment = fetched.value;
    const check = payment && payment.id === razorpay_payment_id
      ? checkRegistrationPayment(payment, new Set([razorpay_order_id]), entry.amountPaise)
      : { code: "payment_id_mismatch", message: "Payment verification failed" };
    if (!check.ok) return fail(check.retryable ? 409 : 400, check.code, check.message, { retryable: !!check.retryable });

    // 4) One atomic settlement; losing the race to the webhook is still success.
    const result = await applyOverduePayment(s._id, razorpay_order_id, payment);
    if (result === "refused") return fail(409, "payment_withheld", "This payment was refunded or is under dispute. Please contact support.");
    const data = billingSummary((await Stockist.findById(s._id)) || s);
    if (result === "not_due") {
      return res.json({ success: true, refunding: true, message: "Your maintenance was already paid, so this extra payment is being refunded.", data });
    }
    return res.json({ success: true, alreadyPaid: result === "already", message: "Overdue maintenance received.", data });
  } catch (err) {
    console.error("[stockist-payment] overdue verify error:", err.message);
    return res.status(500).json({ success: false, message: "Payment verification error" });
  }
};

// POST /api/stockist-payment/autopay/subscription
// Creates (or reuses) the stockist's single Razorpay monthly subscription.
exports.createAutopaySubscription = async (req, res) => {
  let lockedId = null;
  let outcome = null;
  try {
    let s = await loadStockist(req, res);
    if (!s || refuseNewCharge(s, res)) return;
    if (!s.maintenanceRequired) {
      return res.status(400).json({ success: false, message: "Maintenance billing does not apply to this account" });
    }
    if (s.registrationFeeStatus !== "paid") {
      return res.status(400).json({ success: false, message: "Pay the registration fee first" });
    }

    // Record any credit first: it decides the price and the first charge date.
    const settled = await settleCredit(s, getRazorpay);
    if (settled.unavailable) return UNAVAILABLE(res);
    s = settled.stockist;
    const planId = planIdFor(s);
    if (!planId) {
      console.error("[stockist-payment] the Razorpay plan for this stockist is not configured");
      return res.status(503).json({ success: false, message: "Auto-pay is not available right now" });
    }
    if (isNewPolicy(s)) {
      const plan = await checkNewPlan(planId);
      if (plan === "unavailable") return UNAVAILABLE(res);
      if (plan !== "ok") return res.status(503).json({ success: false, message: "Auto-pay is not available right now" });
    }

    // Claim the right to create a subscription. Concurrent/rapid requests for
    // the same stockist cannot both pass this atomic claim.
    const now = Date.now();
    const cur = await Stockist.findOneAndUpdate(
      {
        _id: s._id,
        $or: [
          { maintenanceSubscriptionLockedAt: null },
          { maintenanceSubscriptionLockedAt: { $lt: new Date(now - SUBSCRIPTION_LOCK_MS) } },
        ],
      },
      { $set: { maintenanceSubscriptionLockedAt: new Date(now) } },
      { returnDocument: "after" },
    );
    if (!cur) {
      return res.status(409).json({
        success: false,
        retryable: true,
        message: "Auto-pay setup is already in progress. Please wait a moment and try again.",
      });
    }
    lockedId = cur._id;

    // The response is computed while the claim is held but only SENT after the
    // claim is released, so a client retrying immediately never hits a stale lock.
    const checkoutReply = (sub, reused) => {
      const startAt = sub.start_at ? new Date(sub.start_at * 1000) : null;
      return {
        status: 200,
        json: {
          success: true,
          reused,
          subscriptionId: sub.id,
          keyId: process.env.RAZORPAY_KEY_ID,
          amount: monthlyFeePaise(cur),
          startsAt: startAt,
          name: cur.name,
          email: cur.email,
          phone: cur.phone,
        },
      };
    };
    const unavailable = {
      status: 502,
      json: { success: false, retryable: true, message: "Could not reach the payment provider. Please try again in a moment." },
    };

    outcome = await (async () => {
      // Decide from the subscription's real Razorpay state (see
      // resolveExistingSubscription). The stored billing due date is never
      // touched here, so replacing a subscription cannot skip or repeat a month.
      //
      // First: a subscription that would charge BEFORE the billing start (or a
      // replacement already in progress) goes through the safe replacement flow.
      const rf = await replacementFlow(cur, planId, { by: "stockist" });
      if (rf.action === "unavailable") return unavailable;
      if (rf.action === "blocked") return BLOCKED_RETRYABLE;
      if (rf.action === "refused") return SCHEDULE_REFUSED[rf.reason];
      if (rf.action === "checkout") return checkoutReply(rf.sub, rf.reused);
      if (rf.action === "authorized") {
        return { status: 200, json: { success: true, alreadyAuthorized: true, message: "Auto-pay is already enabled." } };
      }

      if (cur.maintenanceSubscriptionId) {
        const r = await resolveExistingSubscription(cur, planId);
        if (r.action === "unavailable") return unavailable;
        if (r.action === "blocked") return BLOCKED_RETRYABLE;
        if (r.action === "pending") {
          await Stockist.updateOne({ _id: cur._id }, { $set: { maintenanceAutopay: "pending" } });
          return {
            status: 409,
            json: {
              success: false,
              pending: true,
              retryable: true,
              accountStatus: "autopay_pending",
              message: "Your latest auto-pay charge is still being retried. No new auto-pay is created while it is pending; please check again later.",
            },
          };
        }
        if (r.action === "paused") {
          await Stockist.updateOne({ _id: cur._id }, { $set: { maintenanceAutopay: "paused" } });
          return {
            status: 409,
            json: {
              success: false,
              paused: true,
              accountStatus: "autopay_paused",
              message: "Your auto-pay is paused. Please contact support to resume it; a new auto-pay cannot be created while it is paused.",
            },
          };
        }
        if (r.action === "authorized") {
          await Stockist.updateOne({ _id: cur._id }, { $set: { maintenanceAutopay: "authorized" } });
          return { status: 200, json: { success: true, alreadyAuthorized: true, subscriptionId: r.sub.id, message: "Auto-pay is already enabled." } };
        }
        if (r.action === "reuse" && startsOnSchedule(cur, r.sub)) return checkoutReply(r.sub, true);
        // "replace", or never authorised and dated wrongly: fall through
      }

      const body = {
        plan_id: planId,
        total_count: Number(process.env.STOCKIST_SUBSCRIPTION_TOTAL_COUNT || 120),
        customer_notify: 1,
        notes: { kind: "stockist_maintenance", stockistId: String(cur._id) },
      };
      // The first charge is on the due date, never earlier than the billing
      // start (a stored date before it counts as the billing start). Once that
      // date has passed, a new-policy stockist pays the overdue month by itself
      // first; only the previous policy charges it through the subscription.
      const { startAt, refused } = autopaySchedule(cur);
      if (refused) return SCHEDULE_REFUSED[refused];
      if (startAt) body.start_at = startAt;

      const made = await createSubscription(body);
      if (!made.ok) return unavailable;
      const created = made.value;

      await Stockist.updateOne(
        { _id: cur._id },
        {
          $set: { maintenanceSubscriptionId: created.id, maintenanceAutopay: "none" },
          $addToSet: { maintenanceSubscriptionIds: { $each: [...(cur.maintenanceSubscriptionId ? [cur.maintenanceSubscriptionId] : []), created.id] } },
        },
      );
      logEvent(cur._id, "Stockist", "payment_initiated", {
        subscriptionId: created.id,
        kind: "maintenance_autopay",
        startsAt: body.start_at ? new Date(body.start_at * 1000) : "immediately",
      });
      return checkoutReply({ ...created, start_at: created.start_at || body.start_at }, false);
    })();
  } catch (err) {
    console.error("[stockist-payment] create subscription error:", err.message);
    outcome = { status: 500, json: { success: false, message: "Failed to set up auto-pay" } };
  } finally {
    if (lockedId) {
      try {
        await Stockist.updateOne({ _id: lockedId }, { $set: { maintenanceSubscriptionLockedAt: null } });
      } catch (e) {
        console.error("[stockist-payment] failed to release subscription lock:", e.message);
      }
    }
  }
  if (outcome) return res.status(outcome.status).json(outcome.json);
};

// POST /api/stockist-payment/autopay/verify
exports.verifyAutopay = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_subscription_id, razorpay_signature } = req.body || {};
    if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Missing payment fields" });
    }
    const s = await loadStockist(req, res);
    if (!s) return;

    // 1) Signature: HMAC(payment_id|subscription_id)
    const expected = hmac(process.env.RAZORPAY_KEY_SECRET, `${razorpay_payment_id}|${razorpay_subscription_id}`);
    if (!safeEqualHex(expected, razorpay_signature)) {
      logEvent(s._id, "Stockist", "payment_failed", { reason: "signature_mismatch", subscriptionId: razorpay_subscription_id });
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }

    // 1b) The authorised subscription is this stockist's PENDING replacement:
    // verify it against Razorpay and, only if correct, swap and cancel the old one.
    const pendingRep = s.maintenanceReplacement || {};
    if (
      pendingRep.subscriptionId === razorpay_subscription_id &&
      s.maintenanceSubscriptionId !== razorpay_subscription_id &&
      (pendingRep.status === "pending" || pendingRep.status === "cancelling_old")
    ) {
      const f = await finalizeReplacement(s._id, razorpay_subscription_id, { by: "stockist", via: "verify" });
      if (f.unavailable) return UNAVAILABLE(res);
      if (!f.ok) {
        const code = f.retryable ? 409 : 400;
        return res.status(code).json({ success: false, retryable: !!f.retryable, message: f.retryable ? "Auto-pay authorization is not complete yet." : "Auto-pay could not be authorized." });
      }
      const fresh = await Stockist.findById(s._id);
      return res.json({ success: true, message: "Auto-pay enabled", data: billingSummary(fresh || s) });
    }

    // 2) It must be THIS stockist's subscription.
    if (!s.maintenanceSubscriptionId || s.maintenanceSubscriptionId !== razorpay_subscription_id) {
      return res.status(400).json({ success: false, message: "Subscription does not match this account" });
    }

    // 3) Ask Razorpay for the real subscription state.
    const subRes = await providerCall(() => getRazorpay().subscriptions.fetch(razorpay_subscription_id));
    if (!subRes.ok) {
      if (subRes.unavailable) return UNAVAILABLE(res);
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }
    const sub = subRes.value || {};
    const planId = planIdFor(s);
    const ownedByUs =
      sub.id === razorpay_subscription_id &&
      sub.notes && String(sub.notes.stockistId) === String(s._id) &&
      (planId ? sub.plan_id === planId : !isNewPolicy(s));
    if (!ownedByUs) {
      logEvent(s._id, "Stockist", "payment_failed", { reason: "subscription_mismatch", subscriptionId: razorpay_subscription_id });
      return res.status(400).json({ success: false, message: "Subscription does not match this account" });
    }

    // A successful mandate authorization leaves the subscription "authenticated"
    // (billing starts later) or "active" (first charge already captured). A
    // "created" subscription means checkout was not completed; never treat an
    // HMAC alone as proof.
    if (sub.status === "created") {
      return res.status(409).json({ success: false, retryable: true, message: "Auto-pay authorization is not complete yet." });
    }
    if (sub.status !== "authenticated" && sub.status !== "active") {
      logEvent(s._id, "Stockist", "payment_failed", { reason: `subscription_${sub.status}`, subscriptionId: sub.id });
      return res.status(400).json({ success: false, message: "Auto-pay could not be authorized." });
    }

    // 4) The payment must exist and must not have failed. Its status varies
    // (captured / authorized / refunded for the small authentication charge),
    // so "captured" is not required for an authentication-only subscription.
    const payRes = await providerCall(() => getRazorpay().payments.fetch(razorpay_payment_id));
    if (!payRes.ok) {
      if (payRes.unavailable) return UNAVAILABLE(res);
      return res.status(400).json({ success: false, message: "Payment verification failed" });
    }
    const pay = payRes.value || {};
    if (pay.id !== razorpay_payment_id || pay.status === "failed" || pay.status === "created") {
      logEvent(s._id, "Stockist", "payment_failed", { reason: `payment_${pay.status || "unknown"}`, subscriptionId: sub.id });
      return res.status(400).json({ success: false, message: "Auto-pay could not be authorized." });
    }

    // 5) AUTHORIZATION is not PAYMENT. "authenticated" means the mandate is
    // authorized; "active" only means the subscription is running. Neither
    // proves a maintenance charge was received, so this endpoint records
    // authorization ONLY: it never extends the due date and never records a
    // maintenance payment (only a verified subscription.charged webhook does).
    // If the payment does reference an invoice, that invoice must belong to
    // this subscription; a contradicting or unprovable link is rejected.
    if (pay.invoice_id) {
      const rel = await verifyInvoiceRelationship(pay, s.maintenanceSubscriptionId);
      if (rel.unavailable) return UNAVAILABLE(res);
      if (!rel.ok) {
        logEvent(s._id, "Stockist", "payment_failed", { reason: rel.reason, subscriptionId: sub.id, paymentId: pay.id });
        return res.status(400).json({ success: false, message: "Auto-pay could not be confirmed." });
      }
    }

    await Stockist.updateOne({ _id: s._id }, { $set: { maintenanceAutopay: "authorized" } });
    if (s.maintenanceAutopay !== "authorized") {
      logEvent(s._id, "Stockist", "stockist_autopay_authorized", { subscriptionId: sub.id });
    }
    const fresh = await Stockist.findById(s._id);
    return res.json({ success: true, message: "Auto-pay enabled", data: billingSummary(fresh || s) });
  } catch (err) {
    console.error("[stockist-payment] autopay verify error:", err.message);
    return res.status(500).json({ success: false, message: "Payment verification error" });
  }
};

// ------------------------------------------- stale charges and refunds

const REFUND_STUCK_AFTER_MS = 10 * 60 * 1000;
const mapRefundStatus = (st) => (st === "processed" ? "processed" : st === "failed" ? "failed" : "pending");
const safeError = (err) => String((err && err.error && err.error.description) || (err && err.message) || "unknown error").slice(0, 300);

/**
 * Asks Razorpay to refund a recorded stale charge, at most once.
 *  1. atomic claim (status "pending" AND requestedAt null) - concurrent or
 *     duplicate callers lose the claim and do nothing;
 *  2. Razorpay is asked whether a refund already exists for the payment, and a
 *     live one is ADOPTED instead of creating another;
 *  3. only then is the refund created, and its real status is tracked.
 * Never called for a payment that was not verified as captured.
 */
async function attemptRefund(rec) {
  const claimed = await StockistRefund.findOneAndUpdate(
    { _id: rec._id, status: "pending", requestedAt: null },
    { $set: { requestedAt: new Date(), attempts: (rec.attempts || 0) + 1 } },
    { returnDocument: "after" },
  );
  if (!claimed) return { skipped: true };

  const existing = await providerCall(() => getRazorpay().payments.fetchMultipleRefund(rec.paymentId, { count: 100 }));
  if (!existing.ok) {
    await StockistRefund.updateOne({ _id: rec._id }, { $set: { requestedAt: null, lastError: "could not check existing refunds" } });
    if (existing.unavailable) throw new Error("Razorpay refund lookup failed"); // retried by Razorpay / admin
    return { skipped: true };
  }
  const live = ((existing.value && existing.value.items) || []).find((r) => r && r.status !== "failed");
  if (live) {
    await StockistRefund.updateOne(
      { _id: rec._id },
      { $set: { status: mapRefundStatus(live.status), razorpayRefundId: live.id, razorpayRefundStatus: live.status } },
    );
    return { adopted: true, refundId: live.id };
  }

  const made = await providerCall(() =>
    getRazorpay().payments.refund(rec.paymentId, {
      amount: rec.amount,
      speed: "normal",
      receipt: `stl_${rec.paymentId}`.slice(0, 40),
      notes: { reason: rec.reason || "stale_subscription_charge", stockistId: String(rec.stockistId), subscriptionId: String(rec.subscriptionId || "") },
    }),
  );
  if (made.ok) {
    const r = made.value || {};
    const status = mapRefundStatus(r.status);
    await StockistRefund.updateOne(
      { _id: rec._id },
      { $set: { status, razorpayRefundId: r.id, razorpayRefundStatus: r.status, lastError: null } },
    );
    logEvent(rec.stockistId, "Stockist", status === "failed" ? "stockist_refund_failed" : status === "processed" ? "stockist_refund_processed" : "stockist_refund_requested", { paymentId: rec.paymentId, refundId: r.id });
    return { refundId: r.id, status };
  }
  if (made.notFound) {
    // Razorpay rejected the request outright: a definite failure.
    await StockistRefund.updateOne({ _id: rec._id }, { $set: { status: "failed", lastError: "refund rejected by Razorpay" } });
    logEvent(rec.stockistId, "Stockist", "stockist_refund_failed", { paymentId: rec.paymentId, reason: "rejected" });
    return { failed: true };
  }
  // Outcome unknown (network): stay "pending" with requestedAt set. An admin
  // retry first checks Razorpay's refund list, so this can never double-refund.
  await StockistRefund.updateOne({ _id: rec._id }, { $set: { lastError: "refund outcome unknown; verify before retrying" } });
  return { unknown: true };
}

/**
 * A charge arrived for a REPLACED subscription. It never touches billing.
 * It is recorded (unique per payment) and refunded only if Razorpay confirms
 * it is a captured charge of that old subscription.
 */
async function reconcileStaleCharge(stockist, staleSub, paymentId) {
  // A payment already credited while its subscription was current must never
  // be refunded just because the event was redelivered after a replacement.
  if ((stockist.maintenancePaymentIds || []).includes(paymentId)) return;

  const v = await verifyMaintenanceCharge(staleSub.id, paymentId, monthlyFeePaise(stockist));
  if (v.unavailable) throw new Error("Razorpay lookup failed"); // 5xx => Razorpay retries the webhook

  const base = {
    paymentId,
    stockistId: stockist._id,
    subscriptionId: staleSub.id,
    currentSubscriptionId: stockist.maintenanceSubscriptionId,
  };

  let rec;
  if (!v.ok) {
    // Uncaptured / failed / unverifiable: record for human review, NEVER refund.
    try {
      await StockistRefund.create({ ...base, status: "not_eligible", reason: v.reason });
      logEvent(stockist._id, "Stockist", "stockist_refund_not_eligible", { paymentId, reason: v.reason });
    } catch (e) {
      if (!(e && e.code === 11000)) throw e; // already recorded
    }
    return;
  }

  const doc = { ...base, invoiceId: v.invoice.id, amount: v.payment.amount, currency: v.payment.currency, status: "pending" };
  try {
    rec = await StockistRefund.create(doc);
  } catch (e) {
    if (!(e && e.code === 11000)) throw e;
    rec = await StockistRefund.findOne({ paymentId });
    // Earlier delivery found it unverifiable; it is verified now: promote it.
    if (rec && rec.status === "not_eligible") {
      rec = await StockistRefund.findOneAndUpdate(
        { paymentId, status: "not_eligible" },
        { $set: { ...doc, reason: null, requestedAt: null } },
        { returnDocument: "after" },
      );
    }
  }
  if (rec && rec.status === "pending") await attemptRefund(rec); // claim makes duplicates a no-op
}

/**
 * refund.* webhooks keep our tracking row in step with Razorpay. Signature
 * verification already happened in the shared webhook (paymentController).
 * Handled: refund.created, refund.processed, refund.failed,
 * refund.speed_changed (acknowledged; no state change). Every update is
 * conditional, so redeliveries and out-of-order events are harmless.
 */
async function handleRefundEvent(event) {
  const refund = event?.payload?.refund?.entity;
  if (!refund || !refund.id) return NOT_HANDLED;
  const rec = await StockistRefund.findOne({
    $or: [{ razorpayRefundId: refund.id }, ...(refund.payment_id ? [{ paymentId: refund.payment_id }] : [])],
  });
  if (!rec) return NOT_HANDLED; // someone else's refund

  const listed = await providerCall(() => getRazorpay().payments.fetchMultipleRefund(rec.paymentId));
  if (!listed.ok && listed.unavailable) throw new Error("Razorpay lookup failed");
  const live = listed.ok && ((listed.value && listed.value.items) || []).find((r) => r.id === refund.id);
  if (!live) return ACK; // nothing Razorpay can confirm; the sweep reconciles the row

  const type = event.event;
  const status = mapRefundStatus(live.status);

  if (status === "processed") {
    const done = await StockistRefund.findOneAndUpdate(
      { _id: rec._id, status: { $ne: "processed" } },
      { $set: { status: "processed", razorpayRefundId: refund.id, razorpayRefundStatus: live.status, lastError: null } },
      { returnDocument: "after" },
    );
    if (done) logEvent(rec.stockistId, "Stockist", "stockist_refund_processed", { paymentId: rec.paymentId, refundId: refund.id });
  } else if (status === "failed") {
    const done = await StockistRefund.findOneAndUpdate(
      { _id: rec._id, status: { $nin: ["processed", "failed"] } },
      {
        $set: {
          status: "failed",
          razorpayRefundId: refund.id,
          razorpayRefundStatus: live.status,
          lastError: "Razorpay reported this refund as failed. Common causes: insufficient settlement balance or a bank rejection. See the Razorpay dashboard, then retry manually.",
        },
      },
      { returnDocument: "after" },
    );
    if (done) logEvent(rec.stockistId, "Stockist", "stockist_refund_failed", { paymentId: rec.paymentId, refundId: refund.id });
  } else if (type === "refund.created") {
    // Record the id if we do not have it yet; never regress a final state.
    await StockistRefund.updateOne(
      { _id: rec._id, status: "pending", razorpayRefundId: null },
      { $set: { razorpayRefundId: refund.id, razorpayRefundStatus: live.status } },
    );
  }
  // refund.speed_changed and anything else: acknowledged, nothing to change.
  return ACK;
}

// ------------------------------------------------------- reconciliation sweep

// Unknown-outcome refunds are only auto-retried after this long, so a request
// still in flight at Razorpay is not mistaken for a missing refund. (Manual
// admin retry uses the shorter REFUND_STUCK_AFTER_MS.)
const REFUND_AUTO_RETRY_AFTER_MS = 60 * 60 * 1000;
const REFUND_STATUS_REFRESH_AFTER_MS = 15 * 60 * 1000;

/**
 * Reconciles refund rows with Razorpay. Safe to run at any time, from any
 * number of processes, as often as wanted: every step is an atomic claim and
 * asks Razorpay's refund list BEFORE it would create anything.
 *   A. "pending" with an unknown outcome (no refund id, old claim): re-check
 *      Razorpay; adopt the refund if it exists, otherwise request it once.
 *   B. "pending" with a refund id (webhook may have been missed): refresh the
 *      status from Razorpay.
 * "failed" rows are NEVER retried automatically (usually a settlement-balance
 * or bank problem that needs a person); retry them from the admin endpoint.
 * "not_eligible" rows are never refunded.
 */
exports.sweepRefunds = async ({ now = new Date(), limit = 50 } = {}) => {
  const out = { checked: 0, adopted: 0, requested: 0, refreshed: 0, skipped: 0, errors: 0 };
  const pending = await StockistRefund.find({ status: "pending" }).limit(limit);
  const retryCut = new Date(now.getTime() - REFUND_AUTO_RETRY_AFTER_MS);
  const refreshCut = new Date(now.getTime() - REFUND_STATUS_REFRESH_AFTER_MS);

  for (const rec of pending) {
    out.checked++;
    try {
      const claimedAt = rec.requestedAt ? new Date(rec.requestedAt) : null;
      if (!rec.razorpayRefundId) {
        if (!claimedAt || claimedAt > retryCut) { out.skipped++; continue; } // unclaimed or too recent
        const reopened = await StockistRefund.findOneAndUpdate(
          { _id: rec._id, status: "pending", requestedAt: { $lt: retryCut }, razorpayRefundId: null },
          { $set: { requestedAt: null } },
          { returnDocument: "after" },
        );
        if (!reopened) { out.skipped++; continue; } // someone else got it
        const r = await attemptRefund(reopened); // lists Razorpay refunds before creating
        if (r.adopted) out.adopted++;
        else if (r.refundId) out.requested++;
        else out.skipped++;
      } else if (claimedAt && claimedAt <= refreshCut) {
        const list = await providerCall(() => getRazorpay().payments.fetchMultipleRefund(rec.paymentId, { count: 100 }));
        if (!list.ok) { out.errors++; continue; }
        const found = ((list.value && list.value.items) || []).find((x) => x && x.id === rec.razorpayRefundId);
        if (!found) { out.skipped++; continue; }
        const status = mapRefundStatus(found.status);
        if (status !== "pending") {
          await StockistRefund.findOneAndUpdate(
            { _id: rec._id, status: "pending" },
            { $set: { status, razorpayRefundStatus: found.status, ...(status === "failed" ? { lastError: "Razorpay reported this refund as failed. See the Razorpay dashboard, then retry manually." } : {}) } },
          );
          out.refreshed++;
        } else out.skipped++;
      } else out.skipped++;
    } catch (e) {
      out.errors++;
      console.warn("[stockist-payment] refund sweep item failed:", rec.paymentId, safeError(e));
    }
  }
  return out;
};

// ------------------------------------------------------- admin recovery paths

// POST /api/stockist-payment/admin/:stockistId/autopay/resume   (admin only)
// A paused subscription is a merchant decision, so it is only resumed by an
// explicit admin action - never by the stockist or by a replacement.
exports.adminResumeAutopay = async (req, res) => {
  try {
    const s = await Stockist.findById(req.params.stockistId);
    if (!s) return res.status(404).json({ success: false, message: "Stockist not found" });
    if (!s.maintenanceSubscriptionId) {
      return res.status(400).json({ success: false, message: "This stockist has no auto-pay subscription" });
    }
    const cur = await providerCall(() => getRazorpay().subscriptions.fetch(s.maintenanceSubscriptionId));
    if (!cur.ok) return cur.unavailable ? UNAVAILABLE(res) : res.status(404).json({ success: false, message: "Subscription not found at Razorpay" });
    const before = cur.value || {};
    if (before.status !== "paused") {
      // Idempotent: nothing to resume.
      return res.json({ success: true, noop: true, status: before.status, message: "Subscription is not paused." });
    }
    const done = await providerCall(() => getRazorpay().subscriptions.resume(s.maintenanceSubscriptionId, { resume_at: "now" }));
    if (!done.ok) return done.unavailable ? UNAVAILABLE(res) : res.status(409).json({ success: false, message: "Razorpay could not resume this subscription." });
    const after = await providerCall(() => getRazorpay().subscriptions.fetch(s.maintenanceSubscriptionId));
    const status = after.ok && after.value && after.value.status;
    if (status !== "active" && status !== "authenticated") {
      return res.status(409).json({ success: false, status, message: "Subscription is not active after resume; check Razorpay." });
    }
    await Stockist.updateOne({ _id: s._id }, { $set: { maintenanceAutopay: "authorized" } });
    logEvent(s._id, "Stockist", "stockist_autopay_resumed", { subscriptionId: s.maintenanceSubscriptionId, by: String(req.user && req.user._id) });
    return res.json({ success: true, status });
  } catch (err) {
    console.error("[stockist-payment] admin resume error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to resume auto-pay" });
  }
};

// Maps a real Razorpay subscription status to our authorization state.
const AUTOPAY_STATE = {
  created: "none",
  authenticated: "authorized",
  active: "authorized",
  pending: "pending",
  paused: "paused",
  halted: "halted",
  cancelled: "cancelled",
  completed: "cancelled",
  expired: "cancelled",
};

// POST /api/stockist-payment/admin/:stockistId/autopay/sync   (admin only)
// Read-only recovery aid: re-reads the real Razorpay status and aligns our
// stored authorization state (e.g. after a missed webhook). It never cancels,
// replaces, charges, or changes the maintenance due date.
exports.adminSyncAutopay = async (req, res) => {
  try {
    const s = await Stockist.findById(req.params.stockistId);
    if (!s) return res.status(404).json({ success: false, message: "Stockist not found" });
    if (!s.maintenanceSubscriptionId) return res.json({ success: true, noop: true, message: "No auto-pay subscription." });
    const cur = await providerCall(() => getRazorpay().subscriptions.fetch(s.maintenanceSubscriptionId));
    if (!cur.ok) return cur.unavailable ? UNAVAILABLE(res) : res.status(404).json({ success: false, message: "Subscription not found at Razorpay" });
    const status = cur.value && cur.value.status;
    const state = AUTOPAY_STATE[status];
    if (!state) return res.json({ success: true, noop: true, status, message: "Unrecognised status; nothing changed." });
    if (s.maintenanceAutopay !== state) await Stockist.updateOne({ _id: s._id }, { $set: { maintenanceAutopay: state } });
    return res.json({ success: true, status, maintenanceAutopay: state });
  } catch (err) {
    console.error("[stockist-payment] admin sync error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to sync auto-pay" });
  }
};

// POST /api/stockist-payment/admin/:stockistId/autopay/replace   (admin only)
// Starts the safe replacement of a subscription that would charge before the
// billing start. Creates ONE new subscription (or returns the pending one); the
// old subscription is untouched until the stockist authorises the new one.
exports.adminStartReplacement = async (req, res) => {
  try {
    const r = await startReplacement(req.params.stockistId, { by: String((req.user && req.user._id) || "admin") });
    if (r.action === "unavailable") return UNAVAILABLE(res);
    if (r.action === "blocked") return res.status(409).json({ success: false, retryable: !!r.retryable, reason: r.reason || "blocked" });
    if (r.action === "checkout") {
      return res.json({
        success: true,
        action: "authorization_required",
        reused: !!r.reused,
        subscriptionId: r.sub.id,
        status: r.sub.status,
        authorizationUrl: r.sub.short_url || null,
        startsAt: r.sub.start_at ? new Date(r.sub.start_at * 1000) : null,
      });
    }
    return res.json({ success: true, action: r.action });
  } catch (err) {
    console.error("[stockist-payment] admin replacement error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to start replacement" });
  }
};

// POST /api/stockist-payment/admin/:stockistId/autopay/replacement/finalize   (admin only)
// Re-checks Razorpay for the pending replacement (e.g. after a missed webhook).
exports.adminFinalizeReplacement = async (req, res) => {
  try {
    const s = await Stockist.findById(req.params.stockistId);
    if (!s) return res.status(404).json({ success: false, message: "Stockist not found" });
    const rep = s.maintenanceReplacement || {};
    if (!rep.subscriptionId) return res.status(409).json({ success: false, message: "No replacement for this stockist" });
    const f = await finalizeReplacement(s._id, rep.subscriptionId, { by: String((req.user && req.user._id) || "admin"), via: "admin" });
    if (f.unavailable) return UNAVAILABLE(res);
    return res.status(f.ok ? 200 : 409).json({ success: !!f.ok, ...f });
  } catch (err) {
    console.error("[stockist-payment] admin finalize error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to finalize replacement" });
  }
};

const refundView = (r) => ({
  paymentId: r.paymentId,
  stockistId: r.stockistId,
  subscriptionId: r.subscriptionId,
  currentSubscriptionId: r.currentSubscriptionId,
  invoiceId: r.invoiceId,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  reason: r.reason || null, // why a payment is not_eligible
  failureReason: r.lastError || null, // why a refund failed / outcome unknown
  refundId: r.razorpayRefundId || null,
  razorpayRefundStatus: r.razorpayRefundStatus || null,
  attempts: r.attempts || 0,
  requestedAt: r.requestedAt || null,
  createdAt: r.createdAt || null,
});

// GET /api/stockist-payment/admin/refunds?status=failed   (admin only)
exports.adminListRefunds = async (req, res) => {
  try {
    const allowed = ["pending", "processed", "failed", "not_eligible"];
    const filter = allowed.includes(req.query && req.query.status) ? { status: req.query.status } : {};
    const rows = await StockistRefund.find(filter).sort({ createdAt: -1 }).limit(200);
    return res.json({ success: true, count: rows.length, data: rows.map(refundView) });
  } catch (err) {
    console.error("[stockist-payment] admin refund list error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to list refunds" });
  }
};

// GET /api/stockist-payment/admin/refunds/:paymentId   (admin only)
exports.adminGetRefund = async (req, res) => {
  try {
    const rec = await StockistRefund.findOne({ paymentId: req.params.paymentId });
    if (!rec) return res.status(404).json({ success: false, message: "No refund record for this payment" });
    return res.json({ success: true, data: refundView(rec) });
  } catch (err) {
    console.error("[stockist-payment] admin refund get error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to load refund" });
  }
};

// POST /api/stockist-payment/admin/refunds/sweep   (admin only)
exports.adminSweepRefunds = async (req, res) => {
  try {
    return res.json({ success: true, ...(await exports.sweepRefunds()) });
  } catch (err) {
    console.error("[stockist-payment] admin sweep error:", err.message);
    return res.status(500).json({ success: false, message: "Refund sweep failed" });
  }
};

// POST /api/stockist-payment/admin/refunds/:paymentId/retry   (admin only)
// Retries a FAILED refund, or one stuck "pending" with an unknown outcome.
// attemptRefund asks Razorpay for existing refunds first, so it cannot duplicate.
exports.adminRetryRefund = async (req, res) => {
  try {
    const rec = await StockistRefund.findOne({ paymentId: req.params.paymentId });
    if (!rec) return res.status(404).json({ success: false, message: "No refund record for this payment" });
    if (rec.status === "not_eligible") {
      return res.status(409).json({ success: false, message: "This payment could not be verified as a captured stale charge; review it manually." });
    }
    if (rec.status === "processed") return res.json({ success: true, noop: true, status: "processed" });

    const cutoff = new Date(Date.now() - REFUND_STUCK_AFTER_MS);
    const reopened = await StockistRefund.findOneAndUpdate(
      {
        _id: rec._id,
        $or: [{ status: "failed" }, { status: "pending", requestedAt: { $lt: cutoff } }],
      },
      { $set: { status: "pending", requestedAt: null } },
      { returnDocument: "after" },
    );
    if (!reopened) return res.status(409).json({ success: false, status: rec.status, message: "A refund request is already in progress." });

    const out = await attemptRefund(reopened);
    const fresh = await StockistRefund.findOne({ paymentId: req.params.paymentId });
    return res.json({ success: true, status: fresh && fresh.status, result: Object.keys(out)[0] });
  } catch (err) {
    console.error("[stockist-payment] admin refund retry error:", err.message);
    return res.status(500).json({ success: false, message: "Failed to retry refund" });
  }
};

// ---------------------------------------------------------------- webhook

const reject = (message, status = 422) => ({ handled: true, ok: false, status, message });

async function handleRegistrationEvent(event) {
  const type = event.event;
  const payment = event?.payload?.payment?.entity;
  const orderEntity = event?.payload?.order?.entity;
  const orderId = payment?.order_id || orderEntity?.id;
  if (!orderId) return NOT_HANDLED;

  const s = await Stockist.findOne({
    $or: [{ registrationOrderIds: orderId }, { registrationOrderId: orderId }],
  });
  if (!s) return NOT_HANDLED; // someone else's order (user/purchaser flow)

  // Only capture-type events can mark the fee paid; others are just logged.
  if (type !== "payment.captured" && type !== "order.paid") return ACK;
  if (s.registrationFeeStatus === "paid") return ACK; // retry / duplicate delivery

  if (orderEntity && Number(orderEntity.amount) !== REGISTRATION_FEE_PAISE) {
    return reject("Order amount does not match the registration fee.");
  }
  const allowed = knownOrderIds(s);

  // The body only says which payment to look at: its order, amount, currency and
  // status are read from Razorpay.
  let pay;
  if (payment && payment.id) {
    const fetched = await providerCall(() => getRazorpay().payments.fetch(payment.id));
    if (!fetched.ok) {
      if (fetched.unavailable) throw new Error("Razorpay lookup failed");
      return reject("Payment could not be verified with Razorpay.");
    }
    pay = fetched.value;
    if (!pay || pay.id !== payment.id || pay.order_id !== orderId) {
      return reject("Payment does not belong to this order.");
    }
  } else {
    const found = await findCapturedPaymentForOrder(orderId);
    if (!found.ok) throw new Error("Razorpay lookup failed"); // non-2xx => Razorpay retries
    pay = found.payment;
    if (!pay) return reject("No valid captured payment found for this order.");
  }

  const check = checkRegistrationPayment(pay, allowed);
  if (!check.ok) {
    logEvent(s._id, "Stockist", "payment_failed", { reason: check.code, orderId, paymentId: pay.id, via: "webhook" });
    return reject(check.message);
  }

  await applyRegistrationPaid(s._id, orderId, pay.id);
  return ACK;
}

// Settles a one-time overdue payment even if the checkout page was closed.
async function handleOverdueEvent(event) {
  const payment = event?.payload?.payment?.entity;
  const orderEntity = event?.payload?.order?.entity;
  const orderId = payment?.order_id || orderEntity?.id;
  if (!orderId) return NOT_HANDLED;
  const s = await Stockist.findOne({ "overdueOrders.orderId": String(orderId) });
  const entry = s && overdueOrder(s, String(orderId));
  if (!entry) return NOT_HANDLED;
  if (event.event !== "payment.captured" && event.event !== "order.paid") return ACK;

  // The body only says which payment to look at; everything is read from Razorpay.
  let pay;
  if (payment && payment.id) {
    const fetched = await providerCall(() => getRazorpay().payments.fetch(payment.id));
    if (!fetched.ok && fetched.unavailable) throw new Error("Razorpay lookup failed"); // 5xx => Razorpay retries
    pay = fetched.ok ? fetched.value : null;
    if (!pay || pay.id !== payment.id) return reject("Payment could not be verified with Razorpay.");
  } else {
    const found = await findCapturedPaymentForOrder(entry.orderId, entry.amountPaise);
    if (!found.ok) throw new Error("Razorpay lookup failed");
    pay = found.payment;
    if (!pay) return reject("No valid captured payment found for this order.");
  }
  if (entry.paymentId === pay.id) return ACK; // replay, possibly after a refund
  const check = checkRegistrationPayment(pay, new Set([entry.orderId]), entry.amountPaise);
  if (!check.ok) {
    logEvent(s._id, "Stockist", "payment_failed", { reason: check.code, orderId, paymentId: pay.id, kind: "overdue_maintenance", via: "webhook" });
    return reject(check.message);
  }
  await applyOverduePayment(s._id, entry.orderId, pay);
  return ACK;
}

// What Razorpay says about one of this stockist's subscriptions right now, or
// null if it cannot vouch for it. A webhook is only a prompt to look.
async function liveSubscription(stockist, subscriptionId) {
  const r = await providerCall(() => getRazorpay().subscriptions.fetch(subscriptionId));
  if (!r.ok) {
    if (r.unavailable) throw new Error("Razorpay lookup failed"); // 5xx => Razorpay retries
    return null;
  }
  const live = r.value;
  if (!live || live.id !== subscriptionId) return null;
  if (live.notes && live.notes.stockistId && String(live.notes.stockistId) !== String(stockist._id)) return null;
  return live;
}
const unverifiedSubscription = () => reject("Subscription could not be verified with Razorpay.");

// Events that only report a change of state.
const STATE_EVENTS = new Set(
  ["authenticated", "activated", "paused", "resumed", "pending", "halted", "cancelled", "completed", "expired"].map(
    (name) => `subscription.${name}`,
  ),
);

async function handleSubscriptionEvent(event) {
  const type = event.event;
  const sub = event?.payload?.subscription?.entity;
  if (!sub?.id) return NOT_HANDLED;

  let s = await Stockist.findOne({
    $or: [{ maintenanceSubscriptionId: sub.id }, { maintenanceSubscriptionIds: sub.id }],
  });
  if (!s) {
    console.warn("[stockist-payment] webhook for unknown subscription:", sub.id);
    return ACK; // not ours: acknowledge so Razorpay stops retrying
  }

  // Events of this stockist's PENDING replacement (never the current subscription yet).
  // They can only complete or fail the replacement; they cannot touch billing state
  // until the replacement has been verified and swapped in.
  const rep0 = s.maintenanceReplacement || {};
  if (rep0.subscriptionId === sub.id && s.maintenanceSubscriptionId !== sub.id && rep0.status === "pending") {
    if (type === "subscription.authenticated" || type === "subscription.activated" || type === "subscription.charged") {
      const f = await finalizeReplacement(s._id, sub.id, { by: "webhook", via: type });
      if (f.unavailable) throw new Error("Razorpay lookup failed"); // 5xx => Razorpay retries
      if (f.ok && type !== "subscription.charged") return ACK;
      if (f.ok) s = (await Stockist.findById(s._id)) || s; // now current: process the charge below
      // not finalised + charged => falls to the stale-charge path (verified, refunded if captured)
    } else if (type === "subscription.cancelled" || type === "subscription.completed" || type === "subscription.halted" || type === "subscription.expired") {
      const live = await liveSubscription(s, sub.id);
      if (!live) return unverifiedSubscription();
      if (DEAD_REPLACEMENT_STATES.has(live.status)) {
        await markReplacementFailed(s._id, sub.id, `replacement_${live.status}`, "webhook");
      }
      return ACK;
    } else {
      return ACK;
    }
  }

  // An event from a subscription that was REPLACED must never touch billing.
  // Acknowledge it (no endless retries) but audit it as ignored, and make it
  // obvious in the result that nothing was processed.
  if (s.maintenanceSubscriptionId !== sub.id) {
    const paymentId = event?.payload?.payment?.entity?.id;
    logEvent(s._id, "Stockist", "stockist_stale_subscription_event", {
      subscriptionId: sub.id,
      currentSubscriptionId: s.maintenanceSubscriptionId,
      event: type,
      paymentId,
      note: type === "subscription.charged" ? "Payment captured on a replaced subscription: review/refund manually." : undefined,
    });
    if (type === "subscription.charged" && paymentId) await reconcileStaleCharge(s, sub, paymentId);
    return { handled: true, ok: true, stale: true };
  }

  if (STATE_EVENTS.has(type)) {
    const live = await liveSubscription(s, sub.id);
    if (!live) return unverifiedSubscription();
    const actual = AUTOPAY_STATE[live.status];
    if (!actual) return ACK;
    await Stockist.updateOne({ _id: s._id, maintenanceSubscriptionId: sub.id }, { $set: { maintenanceAutopay: actual } });
    if (type === "subscription.paused" && actual === "paused") {
      logEvent(s._id, "Stockist", "stockist_autopay_paused", { subscriptionId: sub.id });
    } else if (type === "subscription.resumed" && actual === "authorized") {
      logEvent(s._id, "Stockist", "stockist_autopay_resumed", { subscriptionId: sub.id, via: "webhook" });
    } else if ((type === "subscription.pending" || type === "subscription.halted") && (actual === "pending" || actual === "halted")) {
      logEvent(s._id, "Stockist", "stockist_maintenance_failed", { subscriptionId: sub.id, event: type });
    }
    return ACK;
  }

  switch (type) {
    case "subscription.charged": {
      const claimed = event?.payload?.payment?.entity;
      if (!claimed || !claimed.id) return reject("Charge event has no payment.");

      // Never trust the payload alone: re-verify against Razorpay (payment ->
      // invoice -> this stockist's current subscription).
      const verified = await verifyMaintenanceCharge(s.maintenanceSubscriptionId, claimed.id, monthlyFeePaise(s));
      if (verified.unavailable) throw new Error("Razorpay lookup failed"); // 5xx => Razorpay retries
      if (!verified.ok) {
        logEvent(s._id, "Stockist", "payment_failed", { reason: verified.reason, paymentId: claimed.id, subscriptionId: sub.id, via: "webhook" });
        return reject(`Charge could not be verified (${verified.reason}).`);
      }
      const pay = verified.payment;

      // Nothing is due before the billing start. A charge captured earlier (e.g. an
      // old subscription that was dated too early) never counts as maintenance paid:
      // it is audited and the verified capture goes through the stale-charge refund path.
      const chargedAtMs = (Number(pay.created_at) || 0) * 1000 || Date.now();
      // For a new-policy stockist that includes the free and the credited months.
      const earliestMs = (firstPaymentDate(s) || getBillingStart()).getTime();
      // Nor is a month that a one-time payment already covers collected twice.
      if (chargedAtMs < earliestMs || coveredByOverduePayment(s, chargedAtMs)) {
        logEvent(s._id, "Stockist", "stockist_early_charge", { paymentId: pay.id, subscriptionId: sub.id, chargedAt: new Date(chargedAtMs) });
        await reconcileStaleCharge(s, sub, pay.id);
        return { handled: true, ok: true, early: true };
      }

      // End of the period this charge paid for, as Razorpay reports it: the
      // invoice's own period, else the subscription's current period unless a
      // later charge is already failing.
      let periodEnd = Number(verified.invoice.billing_end) || 0;
      if (!periodEnd) {
        const live = await liveSubscription(s, sub.id);
        if (live && live.status !== "pending" && live.status !== "halted") periodEnd = Number(live.current_end) || 0;
      }
      const paidThrough = periodEnd ? parseDate(periodEnd * 1000) : null;
      if (!paidThrough) return reject("Charge event has no valid billing period.");

      // Atomic + idempotent: applied only if this payment id was not seen,
      // and $max means the due date can only move forward, never twice.
      const now = new Date();
      const previousDue = s.maintenanceNextDueDate ? new Date(s.maintenanceNextDueDate).getTime() : null;
      const grantedMs = previousDue
        ? Math.max(0, paidThrough.getTime() - previousDue)
        : paidThrough.getTime() - (pay.created_at ? pay.created_at * 1000 : now.getTime());
      const doc = await Stockist.findOneAndUpdate(
        { _id: s._id, maintenanceSubscriptionId: sub.id, maintenancePaymentIds: { $ne: pay.id } },
        {
          $push: {
            maintenancePaymentIds: { $each: [pay.id], $slice: -24 },
            maintenanceCharges: { $each: [{ paymentId: pay.id, grantedMs }], $slice: -24 },
          },
          $max: { maintenanceNextDueDate: paidThrough },
          $set: { maintenanceAutopay: "authorized", lastMaintenancePaymentId: pay.id, lastMaintenancePaidAt: now },
        },
        { returnDocument: "after" },
      );
      if (doc) logEvent(s._id, "Stockist", "stockist_maintenance_charged", { paymentId: pay.id, invoiceId: verified.invoice.id, paidThrough });
      await adjustments.syncAccess(pay.id); // a dispute may have arrived first
      return ACK;
    }

    default:
      return ACK;
  }
}

/**
 * Called by the shared Razorpay webhook (paymentController.webhook) AFTER its
 * signature check. Returns:
 *   { handled:false }                         -> not a stockist event
 *   { handled:true, ok:true }                 -> processed (or safe duplicate)
 *   { handled:true, ok:false, status, message } -> validation failed: the
 *       caller must NOT acknowledge with 2xx.
 * Unexpected errors are thrown so the caller answers 5xx and Razorpay retries.
 */
exports.startReplacement = startReplacement;
exports.finalizeReplacement = finalizeReplacement;
exports.finishPendingReplacements = finishPendingReplacements;
exports.subscriptionChargesBeforeStart = subscriptionChargesBeforeStart;

exports.handleWebhookEvent = async (event) => {
  const type = event && event.event;
  if (!type) return NOT_HANDLED;
  if (type.startsWith("payment.") || type.startsWith("order.")) {
    const registration = await handleRegistrationEvent(event);
    return registration.handled ? registration : handleOverdueEvent(event);
  }
  if (type.startsWith("subscription.")) return handleSubscriptionEvent(event);
  if (type.startsWith("refund.")) return handleRefundEvent(event);
  return NOT_HANDLED;
};
