// In-memory stand-ins for the Payment model and the Razorpay SDK used by the
// retailer / purchaser subscription tests. No MongoDB, no network.
let seq = 0;

function makePaymentModel({ uniquePaymentId = false } = {}) {
  const rows = [];
  const match = (row, q) =>
    Object.entries(q).every(([k, v]) =>
      v && typeof v === "object" && "$ne" in v ? row[k] !== v.$ne : row[k] === v,
    );
  const model = {
    rows,
    async create(d) {
      if (rows.some((r) => r.razorpayOrderId === d.razorpayOrderId)) throw Object.assign(new Error("dup"), { code: 11000 });
      const r = { _id: `rec-${++seq}`, status: "pending", activated: false, currency: "INR", ...d };
      rows.push(r);
      return r;
    },
    async findOne(q) { return rows.find((r) => match(r, q)) || null; },
    async updateOne(q, u) {
      const r = rows.find((x) => match(x, q));
      if (r && u.$set) Object.assign(r, u.$set);
      return { modifiedCount: r ? 1 : 0 };
    },
    async findOneAndUpdate(q, u) {
      const r = rows.find((x) => match(x, q));
      if (!r) return null;
      const pid = u.$set && u.$set.razorpayPaymentId;
      if (uniquePaymentId && pid && rows.some((x) => x !== r && x.razorpayPaymentId === pid)) throw Object.assign(new Error("dup"), { code: 11000 });
      Object.assign(r, u.$set);
      return r;
    },
  };
  return model;
}

// Fake Razorpay "server side": payments registered here are what
// payments.fetch returns.
const rz = {
  payments: {},
  orders: {},
  disputes: {},
  fetchCalls: 0,
  unavailable: false,
  reset() { this.payments = {}; this.orders = {}; this.disputes = {}; this.fetchCalls = 0; this.unavailable = false; },
  // Register what Razorpay would report for a payment.
  set(id, over) { this.payments[id] = { id, entity: "payment", currency: "INR", status: "captured", method: "upi", ...over }; },
};

class FakeRazorpay {
  constructor() {
    let n = 0;
    this.orders = {
      create: async (o) => ({ id: `order_${++n}_${++seq}`, ...o }),
      fetch: async (id) => {
        if (!rz.orders[id]) throw Object.assign(new Error("not found"), { error: { description: "The id provided does not exist" } });
        return { ...rz.orders[id] };
      },
      fetchPayments: async (orderId) => ({ items: Object.values(rz.payments).filter((p) => p.order_id === orderId) }),
    };
    this.disputes = {
      fetch: async (id) => {
        if (rz.unavailable) throw new Error("ECONNRESET");
        if (!rz.disputes[id]) throw Object.assign(new Error("not found"), { error: { description: "The id provided does not exist" } });
        return { ...rz.disputes[id] };
      },
    };
    this.payments = {
      fetch: async (id) => {
        rz.fetchCalls++;
        if (rz.unavailable) throw new Error("ECONNRESET");
        if (!rz.payments[id]) throw Object.assign(new Error("not found"), { error: { description: "The id provided does not exist" } });
        return { ...rz.payments[id] };
      },
    };
  }
}

module.exports = { makePaymentModel, rz, FakeRazorpay };
