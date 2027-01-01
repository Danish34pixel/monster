// Refunds and disputes. Policy:
//   full refund                 -> remove the access that payment bought
//   partial refund              -> record it; access unchanged
//   dispute opened              -> suspend that payment's access
//   dispute won by us           -> restore, after re-checking the payment
//   dispute lost (customer won) -> remove
//   refund reversed             -> restore, after re-checking the payment
// Amounts and refund state are always read from Razorpay, never from the
// browser or the event body. The signed event only says which payment to check
// and what state a dispute is in.
const { createRazorpay } = require("../config/razorpay");
const PaymentAdjustment = require("../models/PaymentAdjustment");
const Payment = require("../models/Payment");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Stockist = require("../models/Stockist");
const { getPlan } = require("../config/subscriptionPlans");
const { addCalendarMonthsIST, IST_OFFSET_MS } = require("../config/stockistBilling");
const { logEvent } = require("../utils/eventLog");

const DAY = 86400000;
const MAX_ATTEMPTS = 20;
const HANDLED = /^(refund\.(created|processed|failed)|payment\.dispute\.[a-z_]+)$/;
// Later states never give way to earlier ones, whatever order events arrive in.
const RANK = { open: 0, closed: 1, won: 2, lost: 3 };

let client;
const razorpay = () =>
  (client ||= createRazorpay());

const isAdjustmentEvent = (type) => HANDLED.test(String(type || ""));

// `entity` is the dispute as Razorpay returns it, never the webhook's copy.
function disputeState(entity) {
  return ["lost", "won", "closed"].includes(entity.status) ? entity.status : "open";
}

// Should this payment's access be withheld right now?
function isWithheld(adj) {
  if (!["captured", "refunded"].includes(adj.providerStatus)) return false;
  if (adj.amount > 0 && adj.amountRefunded >= adj.amount) return true;
  // A "retrieval" is a request for information: no money is contested yet.
  return (adj.disputes || []).some(
    (d) => d.status === "lost" || (d.status === "open" && d.phase !== "retrieval"),
  );
}

// The customer won the chargeback: that money is gone, so paying again is fine.
async function isLost(paymentId) {
  const adj = await PaymentAdjustment.findOne({ paymentId }).lean();
  return Boolean(adj?.disputes?.some((d) => d.status === "lost"));
}

// Still being decided: the money may yet stay with us, so do not charge again.
async function isDisputed(paymentId) {
  const adj = await PaymentAdjustment.findOne({ paymentId }).lean();
  return Boolean(adj && isWithheld(adj) && adj.amountRefunded < adj.amount && !adj.disputes.some((d) => d.status === "lost"));
}

async function record({ paymentId, event, eventId, dispute }) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let adj = await PaymentAdjustment.findOne({ paymentId }).lean();
    if (!adj) {
      try {
        adj = (await PaymentAdjustment.create({ paymentId })).toObject();
      } catch (e) {
        if (e && e.code === 11000) continue;
        throw e;
      }
    }
    // Fetched after reading the row: if another event writes in between, the
    // revision check below fails and this is read again.
    const payment = await razorpay().payments.fetch(paymentId);
    if (!payment || payment.id !== paymentId) throw new Error("payment lookup mismatch");

    const disputes = [...(adj.disputes || [])];
    if (dispute) {
      const at = disputes.findIndex((d) => d.disputeId === dispute.disputeId);
      if (at < 0) disputes.push(dispute);
      else if (RANK[dispute.status] >= RANK[disputes[at].status]) disputes[at] = dispute;
    }
    const amount = Number(payment.amount) || 0;
    const amountRefunded = Number(payment.amount_refunded) || 0;
    const written = await PaymentAdjustment.updateOne(
      { _id: adj._id, revision: adj.revision },
      {
        $set: {
          orderId: payment.order_id,
          providerStatus: payment.status,
          currency: payment.currency,
          amount,
          amountRefunded,
          amountRetained: Math.max(0, amount - amountRefunded),
          disputes,
        },
        $inc: { revision: 1 },
        $push: {
          history: {
            $each: [{ at: new Date(), event, eventId, amountRefunded, disputeId: dispute?.disputeId, disputeStatus: dispute?.status }],
            $slice: -100,
          },
        },
      },
    );
    if (written.modifiedCount === 1) return;
  }
  throw new Error("payment adjustment is busy"); // Razorpay retries
}

// End of the chain formed by these plan purchases, in the order granted.
function chainEnd(records, baseline) {
  let end = baseline;
  for (const r of records) {
    const from = Math.max(end || 0, r.subscriptionStartDate.getTime());
    end = from + getPlan(r.planKey).durationInDays * DAY;
  }
  return end;
}

async function syncCustomer(rec, withheld) {
  const Model = rec.userModel === "Purchaser" ? Purchaser : User;
  const account = await Model.findById(rec.userId).lean();
  if (!account) return true;
  const removed = new Set((account.withheldPaymentIds || []).map(String));
  if (removed.has(String(rec._id)) === withheld) return true;

  const records = (
    await Payment.find({ userId: rec.userId, userModel: rec.userModel, activated: true })
      .sort({ subscriptionStartDate: 1, _id: 1 })
  ).filter((r) => r.subscriptionStartDate && r.subscriptionEndDate && getPlan(r.planKey));
  const own = records.find((r) => String(r._id) === String(rec._id));
  if (!own) return true; // nothing was granted yet

  // Entitlement that existed before the first purchase on record.
  const first = records[0];
  const base = first.subscriptionEndDate.getTime() - getPlan(first.planKey).durationInDays * DAY;
  const baseline = base > first.subscriptionStartDate.getTime() ? base : null;

  // Only the difference this one payment makes is applied, so other purchases
  // and manual extensions are left alone.
  const counted = records.filter((r) => r === own || !removed.has(String(r._id)));
  const bought = chainEnd(counted, baseline) - (chainEnd(counted.filter((r) => r !== own), baseline) ?? own.subscriptionStartDate.getTime());
  const current = account.subscriptionEndDate ? account.subscriptionEndDate.getTime() : chainEnd(counted, baseline);
  const end = new Date(withheld ? current - bought : current + bought);

  const set = { subscriptionEndDate: end };
  if (withheld && end <= new Date() && account.accountStatus === "active") {
    Object.assign(set, { accountStatus: "pending_payment", paymentStatus: "unpaid", paymentRequired: true });
  } else if (!withheld && end > new Date() && account.accountStatus === "pending_payment" && account.declined !== true) {
    Object.assign(set, { accountStatus: "active", paymentStatus: "paid", paymentRequired: false });
  }

  const result = await Model.updateOne(
    {
      _id: account._id,
      subscriptionEndDate: account.subscriptionEndDate || null,
      accountStatus: account.accountStatus || null,
      withheldPaymentIds: withheld ? { $ne: rec._id } : rec._id,
    },
    { $set: set, [withheld ? "$addToSet" : "$pull"]: { withheldPaymentIds: rec._id } },
  );
  if (result.modifiedCount === 1) {
    logEvent(account._id, rec.userModel, withheld ? "payment_access_withheld" : "payment_access_restored", {
      paymentId: rec.razorpayPaymentId,
      subscriptionEndDate: end,
    });
  }
  return false; // check again
}

// Calendar month in IST, where maintenance due dates sit on the 1st.
function monthBefore(date) {
  const ist = new Date(date.getTime() + 19800000);
  ist.setUTCMonth(ist.getUTCMonth() - 1);
  return new Date(ist.getTime() - 19800000);
}

const monthIndexIST = (date) => {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return ist.getUTCFullYear() * 12 + ist.getUTCMonth();
};

// Where a one-time overdue payment leaves the due date once it is taken back or
// returned. Whole calendar months, so due dates stay on the 1st. Restoring never
// undoes what was paid in the meantime.
function overdueDueDate(entry, due, withheld) {
  if (!withheld) return entry.withheldDue > due ? entry.withheldDue : due;
  if (due <= entry.paidThrough) return entry.dueBefore;
  return addCalendarMonthsIST(due, monthIndexIST(entry.dueBefore) - monthIndexIST(entry.paidThrough));
}

async function syncStockist(paymentId, withheld) {
  const s = await Stockist.findOne({
    $or: [
      { registrationPaymentId: paymentId },
      { maintenancePaymentIds: paymentId },
      { "maintenanceCharges.paymentId": paymentId },
      { "overdueOrders.paymentId": paymentId },
      { withheldPaymentIds: paymentId },
    ],
  }).lean();
  if (!s) return true;
  if ((s.withheldPaymentIds || []).includes(paymentId) === withheld) return true;

  const filter = { _id: s._id, withheldPaymentIds: withheld ? { $ne: paymentId } : paymentId };
  const update = { $set: {}, [withheld ? "$addToSet" : "$pull"]: { withheldPaymentIds: paymentId } };
  const charge = (s.maintenanceCharges || []).find((c) => c.paymentId === paymentId);
  const overdue = (s.overdueOrders || []).find((o) => o.paymentId === paymentId);
  const options = {};
  const isMaintenance = Boolean(charge) || (s.maintenancePaymentIds || []).includes(paymentId);

  if (s.registrationPaymentId === paymentId) {
    filter.registrationPaymentId = paymentId;
    update.$set.registrationFeeStatus = withheld ? "unpaid" : "paid";
    if (withheld) update.$inc = { tokenVersion: 1 }; // sign out open sessions
  } else if (overdue && s.maintenanceNextDueDate) {
    const due = s.maintenanceNextDueDate;
    filter.maintenanceNextDueDate = due;
    update.$set.maintenanceNextDueDate = overdueDueDate(overdue, due, withheld);
    if (withheld) {
      update.$set["overdueOrders.$[o].withheldDue"] = due;
      options.arrayFilters = [{ "o.paymentId": paymentId }];
    }
  } else if (isMaintenance && s.maintenanceNextDueDate) {
    const due = s.maintenanceNextDueDate;
    // Charges credited before this ledger existed count as one month.
    const grantedMs = charge ? charge.grantedMs : due.getTime() - monthBefore(due).getTime();
    filter.maintenanceNextDueDate = due;
    update.$set.maintenanceNextDueDate = new Date(due.getTime() + (withheld ? -grantedMs : grantedMs));
    if (!charge) update.$push = { maintenanceCharges: { paymentId, grantedMs } };
  }
  if (!Object.keys(update.$set).length) delete update.$set;

  const result = await Stockist.updateOne(filter, update, options);
  if (result.modifiedCount === 1) {
    logEvent(s._id, "Stockist", withheld ? "payment_access_withheld" : "payment_access_restored", { paymentId });
  }
  return false;
}

// Makes the account agree with the latest recorded state of one payment. Safe
// to call any number of times, concurrently.
async function syncAccess(paymentId) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const adj = await PaymentAdjustment.findOne({ paymentId }).lean();
    if (!adj) return;
    const withheld = isWithheld(adj);
    const rec = await Payment.findOne({ razorpayPaymentId: paymentId });
    const done = rec ? await syncCustomer(rec, withheld) : await syncStockist(paymentId, withheld);
    if (done) return;
  }
  throw new Error("account is busy");
}

// Called by the webhook after its signature check.
async function handleAdjustmentEvent(event, eventId) {
  const claimedId = event.payload?.dispute?.entity?.id;
  let dispute = null;
  if (claimedId) {
    dispute = await razorpay().disputes.fetch(claimedId);
    if (!dispute || dispute.id !== claimedId) throw new Error("dispute lookup mismatch");
  }
  const paymentId =
    dispute?.payment_id || event.payload?.refund?.entity?.payment_id || event.payload?.payment?.entity?.id;
  if (!paymentId) return { paymentId: null };

  await record({
    paymentId,
    event: event.event,
    eventId,
    dispute: dispute?.id
      ? {
          disputeId: dispute.id,
          status: disputeState(dispute),
          phase: dispute.phase,
          amount: dispute.amount,
          updatedAt: new Date(),
        }
      : null,
  });
  await syncAccess(paymentId);
  const adj = await PaymentAdjustment.findOne({ paymentId }).lean();
  return { paymentId, orderId: adj.orderId, withheld: isWithheld(adj) };
}

module.exports = { isAdjustmentEvent, handleAdjustmentEvent, syncAccess, isWithheld, isLost, isDisputed };
