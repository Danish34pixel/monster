// Turns a previously paid Rs.100 registration fee into maintenance credit and
// records its use. Every write is a single conditional update on the stockist
// document, so it is atomic, safe to repeat and safe to run concurrently.
const Stockist = require("../models/Stockist");
const billing = require("../config/stockistBilling");
const { logEvent } = require("../utils/eventLog");

// The ledger on the stockist document is the record of the credit; this is the
// audit trail. Only this service changes credit, so the actor is the system.
// createdAt is the time; reference is the ledger key.
const audit = (stockist, eventType, details) =>
  logEvent(stockist._id, "Stockist", eventType, { actor: "system", stockistId: String(stockist._id), ...details });

// Null when Razorpay confirms this stockist really paid the fee, else why not.
function refusalReason(stockist, payment) {
  const orders = new Set([...(stockist.registrationOrderIds || []), stockist.registrationOrderId].filter(Boolean));
  if (!payment || payment.id !== stockist.registrationPaymentId) return "payment_mismatch";
  if (!orders.has(payment.order_id)) return "order_mismatch";
  if (Number(payment.amount) !== billing.REGISTRATION_FEE_PAISE) return "amount_mismatch";
  if (String(payment.currency || "").toUpperCase() !== "INR") return "currency_mismatch";
  if (payment.status !== "captured") return `payment_${payment.status || "unknown"}`;
  if (Number(payment.amount_refunded) > 0) return "payment_refunded";
  return null;
}

async function grant(stockist, razorpay) {
  const paymentId = stockist.registrationPaymentId;
  let payment = null;
  try {
    payment = await razorpay().payments.fetch(paymentId);
  } catch (err) {
    const code = err && err.statusCode;
    if (!code || code >= 500 || code === 429) return { unavailable: true };
  }
  const unchanged = {
    _id: stockist._id,
    billingPolicy: null,
    maintenanceCredit: null,
    maintenanceSubscriptionId: null,
    registrationPaymentId: paymentId,
  };
  const reason = refusalReason(stockist, payment);
  if (reason) {
    const refused = await Stockist.updateOne(unchanged, { $set: { maintenanceCredit: { paymentId, rejected: true, reason, entries: [] } } });
    if (refused.modifiedCount) {
      audit(stockist, "stockist_credit_refused", { paymentId, reference: paymentId, amountPaise: 0, reason });
    }
    return { refused: reason };
  }
  const amount = billing.REGISTRATION_FEE_PAISE;
  const now = new Date();
  const done = await Stockist.updateOne(
    { ...unchanged, registrationFeeStatus: "paid", withheldPaymentIds: { $ne: paymentId } },
    {
      $set: {
        billingPolicy: billing.NEW_POLICY,
        maintenanceCredit: {
          paymentId,
          grantedPaise: amount,
          balancePaise: amount,
          grantedAt: now,
          entries: [{ key: `grant:${paymentId}`, type: "grant", amountPaise: amount, at: now }],
        },
        // First actual payment: after the free months and the credited months.
        maintenanceNextDueDate: billing.maintenanceDate(stockist.registrationPaidAt, billing.CREDIT_MONTHS),
      },
    },
  );
  if (done.modifiedCount) {
    audit(stockist, "stockist_credit_granted", {
      paymentId,
      reference: `grant:${paymentId}`,
      amountPaise: amount,
      reason: "verified_registration_fee",
    });
  }
  return { granted: Boolean(done.modifiedCount) };
}

// Records the Rs.50 adjustment of each credited month whose date has arrived.
async function applyDueDebits(stockist, now) {
  const credit = stockist.maintenanceCredit;
  if (!credit || !credit.grantedPaise || !billing.paymentsEnabled()) return;
  if ((stockist.withheldPaymentIds || []).includes(credit.paymentId)) return;
  const fee = billing.NEW_MAINTENANCE_FEE_PAISE;
  for (let n = 0; n < Math.floor(credit.grantedPaise / fee); n++) {
    const date = billing.maintenanceDate(stockist.registrationPaidAt, n);
    if (date > now) break;
    const key = `debit:${n}`;
    if ((credit.entries || []).some((e) => e.key === key)) continue;
    const done = await Stockist.updateOne(
      {
        _id: stockist._id,
        "maintenanceCredit.paymentId": credit.paymentId,
        "maintenanceCredit.balancePaise": { $gte: fee },
        "maintenanceCredit.entries.key": { $ne: key },
      },
      {
        $inc: { "maintenanceCredit.balancePaise": -fee },
        $push: { "maintenanceCredit.entries": { $each: [{ key, type: "debit", amountPaise: fee, at: date }] } },
      },
    );
    if (done.modifiedCount) {
      audit(stockist, "stockist_credit_applied", {
        paymentId: credit.paymentId,
        reference: key,
        amountPaise: fee,
        period: date,
        reason: "monthly_maintenance",
      });
    }
  }
}

/**
 * Brings one stockist's credit up to date. `razorpay` returns the SDK client.
 * Returns { stockist, unavailable? }. When Razorpay cannot be reached nothing
 * is written and it is tried again next time.
 */
async function settleCredit(stockist, razorpay, now = new Date()) {
  let current = stockist;
  if (billing.isCreditEligible(current)) {
    const result = await grant(current, razorpay);
    if (result.unavailable) return { stockist: current, unavailable: true };
    current = (await Stockist.findById(current._id)) || current;
  }
  if (current.maintenanceCredit && current.maintenanceCredit.grantedPaise) {
    await applyDueDebits(current, now);
    current = (await Stockist.findById(current._id)) || current;
  }
  return { stockist: current };
}

module.exports = { settleCredit };
