// Test harness for stockist billing: in-memory Stockist "database" with the
// atomic operations the controller relies on, plus a fake Razorpay SDK.
// No MongoDB and no network are used.
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);
process.env.PAYMENT_RATE_LIMIT_MAX = "1000000";
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_key_secret_for_tests";
process.env.RAZORPAY_WEBHOOK_SECRET = "dummy_webhook_secret_for_tests";
process.env.RAZORPAY_STOCKIST_PLAN_ID = "plan_test";
process.env.STOCKIST_PAYMENTS_ENABLED = "true";
// Existing billing tests use "now"-relative dates; billing start is in the past for them.
// Tests of the real 1 April 2027 rule set STOCKIST_BILLING_START explicitly.
process.env.STOCKIST_BILLING_START = process.env.STOCKIST_BILLING_START || "2000-01-01T00:00:00+05:30";

const crypto = require("node:crypto");
const express = require("express");

// ---------------------------------------------------------- fake Razorpay
const rz = {
  payments: {},
  orders: {},
  subs: {},
  invoices: {},
  invoiceSub: {},
  cancelBehaviour: "cancel", // "cancel" | "noop" | "error"
  refunds: {},
  refundBehaviour: "processed", // "processed" | "pending" | "failed" | "reject" | "unavailable"
  refundListUnavailable: false,
  resumeBehaviour: "resume", // "resume" | "error"
  counts: { ordersCreate: 0, subsCreate: 0, paymentsFetch: 0, subsFetch: 0, subsCancel: 0, invoiceAll: 0, refundCreate: 0, refundList: 0, subsResume: 0 },
  unavailable: false,
  subCreateDelayMs: 0,
  reset() {
    this.payments = {};
    this.orders = {};
    this.subs = {};
    this.invoices = {};
    this.invoiceSub = {};
    this.cancelBehaviour = "cancel";
    this.refunds = {};
    this.refundBehaviour = "processed";
    this.refundListUnavailable = false;
    this.resumeBehaviour = "resume";
    this.counts = { ordersCreate: 0, subsCreate: 0, paymentsFetch: 0, subsFetch: 0, subsCancel: 0, invoiceAll: 0, refundCreate: 0, refundList: 0, subsResume: 0 };
    this.unavailable = false;
    this.subCreateDelayMs = 0;
  },
};
const notFound = () => Object.assign(new Error("not found"), { statusCode: 400, error: { description: "The id provided does not exist" } });
const down = () => Object.assign(new Error("ECONNRESET"), {});
let seq = 0;

class FakeRazorpay {
  constructor() {
    this.payments = {
      fetch: async (id) => {
        rz.counts.paymentsFetch++;
        if (rz.unavailable) throw down();
        if (!rz.payments[id]) throw notFound();
        return { ...rz.payments[id] };
      },
      refund: async (id, params = {}) => {
        if (rz.refundBehaviour === "unavailable") throw down();
        if (rz.refundBehaviour === "reject") throw Object.assign(new Error("bad request"), { statusCode: 400, error: { description: "refund not allowed" } });
        rz.counts.refundCreate++;
        const r = { id: `rfnd_${++seq}`, payment_id: id, amount: params.amount, status: rz.refundBehaviour, receipt: params.receipt, notes: params.notes };
        (rz.refunds[id] = rz.refunds[id] || []).push(r);
        return { ...r };
      },
      fetchMultipleRefund: async (id) => {
        rz.counts.refundList++;
        if (rz.unavailable || rz.refundListUnavailable) throw down();
        return { entity: "collection", items: (rz.refunds[id] || []).map((r) => ({ ...r })) };
      },
    };
    this.orders = {
      create: async (opts) => {
        if (rz.unavailable) throw down();
        rz.counts.ordersCreate++;
        const o = { id: `order_${++seq}`, amount: opts.amount, currency: opts.currency, status: "created", notes: opts.notes };
        rz.orders[o.id] = o;
        return { ...o };
      },
      fetch: async (id) => {
        if (rz.unavailable) throw down();
        if (!rz.orders[id]) throw notFound();
        return { ...rz.orders[id] };
      },
      fetchPayments: async (id) => {
        if (rz.unavailable) throw down();
        return { items: Object.values(rz.payments).filter((p) => p.order_id === id).map((p) => ({ ...p })) };
      },
    };
    this.invoices = {
      fetch: async (id) => {
        if (rz.unavailable) throw down();
        if (!rz.invoices[id]) throw notFound();
        return { ...rz.invoices[id] };
      },
      // Honours the documented subscription_id / payment_id filters.
      all: async (params = {}) => {
        rz.counts.invoiceAll++;
        if (rz.unavailable) throw down();
        const items = Object.values(rz.invoices).filter(
          (i) =>
            (!params.subscription_id || rz.invoiceSub[i.id] === params.subscription_id) &&
            (!params.payment_id || i.payment_id === params.payment_id),
        );
        return { entity: "collection", count: items.length, items: items.map((i) => ({ ...i })) };
      },
    };
    this.subscriptions = {
      create: async (body) => {
        if (rz.unavailable) throw down();
        if (rz.subCreateDelayMs) await new Promise((r) => setTimeout(r, rz.subCreateDelayMs));
        rz.counts.subsCreate++;
        const sub = { id: `sub_${++seq}`, plan_id: body.plan_id, status: "created", notes: body.notes, start_at: body.start_at, charge_at: body.start_at, paid_count: 0, short_url: `https://rzp.io/i/${seq}` };
        rz.subs[sub.id] = sub;
        return { ...sub };
      },
      resume: async (id) => {
        rz.counts.subsResume++;
        if (rz.unavailable) throw down();
        if (!rz.subs[id]) throw notFound();
        if (rz.resumeBehaviour === "error") throw Object.assign(new Error("bad request"), { statusCode: 400, error: { description: "cannot resume" } });
        rz.subs[id].status = "active";
        return { ...rz.subs[id] };
      },
      cancel: async (id, atCycleEnd) => {
        rz.counts.subsCancel++;
        if (rz.unavailable) throw down();
        if (!rz.subs[id]) throw notFound();
        if (rz.cancelBehaviour === "error") throw Object.assign(new Error("bad request"), { statusCode: 400, error: { description: "cannot be cancelled" } });
        if (rz.cancelBehaviour === "cancel") rz.subs[id].status = "cancelled";
        return { ...rz.subs[id] };
      },
      fetch: async (id) => {
        rz.counts.subsFetch++;
        if (rz.unavailable) throw down();
        if (!rz.subs[id]) throw notFound();
        return { ...rz.subs[id] };
      },
    };
  }
}
// Must happen before the controller is loaded.
require("razorpay"); // populate the cache entry, then swap in the fake
require.cache[require.resolve("razorpay")].exports = FakeRazorpay;

// Refunds and disputes are covered against a real database, not these fakes.
const adjustmentsPath = require.resolve("../../services/paymentAdjustmentService");
require.cache[adjustmentsPath] = {
  id: adjustmentsPath,
  filename: adjustmentsPath,
  loaded: true,
  exports: { isAdjustmentEvent: () => false, syncAccess: async () => {} },
};

// --------------------------------------------------- in-memory Stockist DB
const store = new Map();
const refundStore = new Map();
const ADMIN_ID = "507f1f77bcf86cd799439001";
const events = [];
const tick = () => new Promise((r) => setImmediate(r));
const clone = (d) => {
  const c = { ...d };
  for (const k of Object.keys(c)) if (Array.isArray(c[k])) c[k] = [...c[k]];
  return c;
};
const time = (v) => (v instanceof Date ? v.getTime() : v);

const getPath = (doc, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);
const setPath = (doc, path, v) => {
  const parts = path.split(".");
  let o = doc;
  for (const k of parts.slice(0, -1)) o = o[k] = o[k] && typeof o[k] === "object" ? o[k] : {};
  o[parts[parts.length - 1]] = v;
};
function matchOne(doc, key, cond) {
  const val = getPath(doc, key);
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
    if ("$ne" in cond) return Array.isArray(val) ? !val.includes(cond.$ne) : val !== cond.$ne;
    if ("$nin" in cond) return !cond.$nin.includes(val);
    if ("$lt" in cond) return val != null && time(val) < time(cond.$lt);
    throw new Error("fake db: unsupported operator in " + JSON.stringify(cond));
  }
  if (Array.isArray(val)) return val.includes(cond);
  if (cond === null) return val == null;
  return time(val) === time(cond);
}
function matches(doc, filter) {
  return Object.entries(filter).every(([k, c]) => (k === "$or" ? c.some((f) => matches(doc, f)) : matchOne(doc, k, c)));
}
function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries(update.$set || {})) setPath(doc, k, v);
  for (const [k, v] of Object.entries(update.$addToSet || {})) {
    doc[k] = doc[k] || [];
    const vals = v && typeof v === "object" && "$each" in v ? v.$each : [v];
    for (const x of vals) if (!doc[k].includes(x)) doc[k].push(x);
  }
  for (const [k, v] of Object.entries(update.$push || {})) {
    doc[k] = doc[k] || [];
    doc[k].push(...v.$each);
    if (v.$slice && v.$slice < 0) doc[k] = doc[k].slice(v.$slice);
  }
  for (const [k, v] of Object.entries(update.$max || {})) {
    if (getPath(doc, k) == null || time(v) > time(getPath(doc, k))) setPath(doc, k, v);
  }
}

function installFakeDb() {
  const Stockist = require("../../models/Stockist");
  const EventLog = require("../../models/EventLog");
  EventLog.create = async (e) => {
    events.push(e);
  };
  Stockist.findById = async (id) => {
    await tick();
    const d = store.get(String(id));
    return d ? clone(d) : null;
  };
  Stockist.findOne = async (filter) => {
    await tick();
    for (const d of store.values()) if (matches(d, filter)) return clone(d);
    return null;
  };
  Stockist.find = (filter = {}) => {
    const q = { limit() { return q; }, then(res, rej) { return tick().then(() => [...store.values()].filter((d) => matches(d, filter)).map(clone)).then(res, rej); } };
    return q;
  };
  // Single synchronous section after one await == atomic, like MongoDB.
  Stockist.findOneAndUpdate = async (filter, update, opts = {}) => {
    await tick();
    for (const d of store.values()) {
      if (matches(d, filter)) {
        const before = clone(d);
        applyUpdate(d, update);
        return opts.returnDocument === "after" ? clone(d) : before;
      }
    }
    return null;
  };
  Stockist.updateOne = async (filter, update) => {
    await tick();
    for (const d of store.values()) {
      if (matches(d, filter)) {
        applyUpdate(d, update);
        return { matchedCount: 1, modifiedCount: 1 };
      }
    }
    return { matchedCount: 0, modifiedCount: 0 };
  };
  const User = require("../../models/User");
  const Purchaser = require("../../models/Purchaser");
  User.findOne = async () => null;
  Purchaser.findOne = async () => null;
  require("../../models/Payment").findOne = async () => null;
  // Admin login token -> admin account (used by the admin-only routes).
  User.findById = (id) => ({
    select: async () => (String(id) === ADMIN_ID ? { toObject: () => ({ _id: id, role: "admin" }) } : null),
  });

  // StockistRefund: same atomic semantics + the UNIQUE paymentId index.
  const StockistRefund = require("../../models/StockistRefund");
  let refSeq = 0;
  StockistRefund.create = async (doc) => {
    await tick();
    for (const d of refundStore.values()) {
      if (d.paymentId === doc.paymentId) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    }
    const rec = { _id: `ref_${++refSeq}`, requestedAt: null, attempts: 0, createdAt: new Date(), ...doc };
    refundStore.set(rec._id, rec);
    return clone(rec);
  };
  // Query-builder stand-in: find(filter).sort().limit() resolves to an array.
  StockistRefund.find = (filter = {}) => {
    let lim = Infinity;
    const q = {
      sort() { return q; },
      limit(n) { lim = n; return q; },
      then(resolve, reject) {
        return tick().then(() => [...refundStore.values()].filter((d) => matches(d, filter)).slice(0, lim).map(clone)).then(resolve, reject);
      },
    };
    return q;
  };
  StockistRefund.findOne = async (filter) => {
    await tick();
    for (const d of refundStore.values()) if (matches(d, filter)) return clone(d);
    return null;
  };
  StockistRefund.findOneAndUpdate = async (filter, update, opts = {}) => {
    await tick();
    for (const d of refundStore.values()) {
      if (matches(d, filter)) {
        const before = clone(d);
        applyUpdate(d, update);
        return opts.returnDocument === "after" ? clone(d) : before;
      }
    }
    return null;
  };
  StockistRefund.updateOne = async (filter, update) => {
    await tick();
    for (const d of refundStore.values()) {
      if (matches(d, filter)) {
        applyUpdate(d, update);
        return { matchedCount: 1, modifiedCount: 1 };
      }
    }
    return { matchedCount: 0, modifiedCount: 0 };
  };
}

let idSeq = 0;
function seedStockist(overrides = {}) {
  const _id = `507f1f77bcf86cd7994${String(10000 + ++idSeq)}`;
  const doc = {
    _id,
    name: "Test Distributors",
    email: `s${idSeq}@example.com`,
    phone: "9876543210",
    status: "pending",
    createdAt: new Date(),
    maintenanceRequired: true,
    registrationFeeStatus: "unpaid",
    registrationFeeWaived: false,
    registrationOrderIds: [],
    maintenanceNextDueDate: null,
    maintenanceAutopay: "none",
    maintenanceSubscriptionLockedAt: null,
    maintenancePaymentIds: [],
    ...overrides,
  };
  store.set(_id, doc);
  return doc;
}
const getDoc = (id) => clone(store.get(String(id)));
const eventsOf = (type) => events.filter((e) => e.eventType === type);
const getRefund = (paymentId) => {
  for (const d of refundStore.values()) if (d.paymentId === paymentId) return clone(d);
  return null;
};
const allRefunds = () => [...refundStore.values()].map(clone);
function resetDb() {
  store.clear();
  refundStore.clear();
  events.length = 0;
}

// ------------------------------------------------------------------ app
function buildApp() {
  const { captureWebhookRawBody } = require("../../utils/webhookRawBody");
  const app = express();
  app.use(express.json({ limit: "200mb", verify: captureWebhookRawBody }));
  app.use("/api/stockist-payment", require("../../routes/stockistPayment"));
  app.use("/api/payment", require("../../routes/payment"));
  return app;
}
function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

// -------------------------------------------------------------- helpers
const sign = (data, secret = process.env.RAZORPAY_KEY_SECRET) =>
  crypto.createHmac("sha256", secret).update(data).digest("hex");
const webhookSign = (raw) => sign(raw, process.env.RAZORPAY_WEBHOOK_SECRET);
const adminToken = () => require("../../utils/tokenService").issueAccessToken({ userId: ADMIN_ID, email: "admin@example.com", role: "admin" });
const payToken = (id) => require("../../utils/stockistPaymentToken").issueStockistPaymentToken({ _id: id });

function api(base) {
  const call = async (method, path, token, body) => {
    const res = await fetch(base + "/api/stockist-payment" + path, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const webhook = async (event) => {
    const raw = JSON.stringify(event);
    const res = await fetch(base + "/api/payment/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": webhookSign(raw) },
      body: raw,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const admin = async (method, path, body) => {
    const res = await fetch(base + "/api/stockist-payment" + path, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken()}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return { call, webhook, admin };
}

const FEE = 10000;

// Models one subscription charge in fake Razorpay: payment -> invoice -> subscription.
// opts lets a test break exactly one link.
function seedCharge(subId, paymentId, opts = {}) {
  const invId = opts.invoiceId || `inv_${paymentId}`;
  rz.payments[paymentId] = {
    id: paymentId, status: "captured", amount: FEE, currency: "INR",
    ...(opts.noInvoice ? {} : { invoice_id: opts.paymentInvoiceId || invId }),
    ...(opts.payment || {}),
  };
  rz.invoices[invId] = {
    id: invId, payment_id: opts.invoicePaymentId || paymentId, status: "paid", amount_paid: FEE, amount: FEE, currency: "INR",
    ...(opts.invoiceEntitySub ? { subscription_id: opts.invoiceEntitySub } : {}),
    ...(opts.invoice || {}),
  };
  rz.invoiceSub[invId] = opts.belongsTo || subId; // which subscription Razorpay truly bills it to
  return { paymentId, invoiceId: invId };
}
const capturedPayment = (id, orderId, extra = {}) => ({ id, order_id: orderId, amount: FEE, currency: "INR", status: "captured", ...extra });

module.exports = {
  rz, installFakeDb, getRefund, allRefunds, adminToken, seedStockist, getDoc, eventsOf, resetDb, buildApp, listen, api, sign, payToken, capturedPayment, FEE, seedCharge,
};
