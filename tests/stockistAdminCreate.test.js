// Run: node --test tests/
// POST /api/stockist/ (admin-only create):
//   - only an authenticated admin may call it (401 anonymous, 403 everyone else)
//   - admin-created stockists get the onboarding fee waived server-side and
//     keep monthly maintenance (first due date one month out)
//   - client-supplied billing fields cannot change that
// POST /api/stockist/register is re-checked so self-registration still pays.
// No database or network is used: models are stubbed in memory.
process.env.STOCKIST_PAYMENTS_ENABLED = "true"; // fee rules as with payments on
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const Stockist = require("../models/Stockist");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Staff = require("../models/Staff");
const { issueAccessToken } = require("../utils/tokenService");
const { getBillingState, maintenanceDate } = require("../config/stockistBilling");

const IDS = {
  admin: "507f1f77bcf86cd799439001",
  owner: "507f1f77bcf86cd799439002",
  stockist: "507f1f77bcf86cd799439003",
  purchaser: "507f1f77bcf86cd799439004",
  staff: "507f1f77bcf86cd799439005",
};
let created;
let server;
let root;

const selectable = (obj) => ({ select: async () => ({ toObject: () => obj }) });

before(async () => {
  const noMatch = () => ({ lean: async () => null });
  Stockist.findOne = noMatch;
  User.findOne = noMatch;
  Stockist.create = async (payload) => {
    created = payload;
    return { _id: "507f1f77bcf86cd7994390aa", ...payload, toObject() { return { _id: this._id, ...payload }; } };
  };
  User.findById = (id) =>
    String(id) === IDS.admin ? selectable({ _id: id, role: "admin" })
    : String(id) === IDS.owner ? selectable({ _id: id, role: "medical_owner" })
    : { select: async () => null };
  Stockist.findById = (id) =>
    String(id) === IDS.stockist ? selectable({ _id: id, registrationFeeStatus: "paid", maintenanceRequired: false }) : { select: async () => null };
  Purchaser.findById = (id) =>
    String(id) === IDS.purchaser ? selectable({ _id: id }) : { select: async () => null };
  Staff.findById = (id) =>
    String(id) === IDS.staff ? selectable({ _id: id }) : { select: async () => null };

  const app = express();
  app.use(express.json());
  app.use("/api/stockist", require("../routes/stockist"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  root = `http://127.0.0.1:${server.address().port}/api/stockist`;
});

after(() => server && server.close());

const token = (role) => issueAccessToken({ userId: IDS[role], email: `${role}@example.com`, role });
const body = (extra = {}) => ({
  name: "Test Distributors",
  phone: "9876543210",
  email: "stockist@example.com",
  password: "S3cret-pass!",
  ...extra,
});

async function post(path, extra, tok) {
  created = undefined;
  const res = await fetch(`${root}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: JSON.stringify(body(extra)),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test("admin can create a stockist; fee waived, maintenance kept, approved", async () => {
  const { status, json } = await post("/", {}, token("admin"));
  assert.equal(status, 201);
  assert.equal(json.success, true);
  assert.equal(created.status, "approved");
  assert.equal(created.approved, true);
  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.registrationFeeWaived, true);
  assert.ok(created.registrationPaidAt instanceof Date);
  assert.equal(created.maintenanceRequired, true);
  assert.equal(created.maintenanceNextDueDate.getTime(), maintenanceDate(created.registrationPaidAt).getTime(), "first due = after 4 free months");
  assert.equal(created.billingPolicy, "free4_50");
  const state = getBillingState(created);
  assert.equal(state.registrationDue, false);
  assert.equal(state.blocked, false);
  const late = getBillingState(created, new Date(created.maintenanceNextDueDate.getTime() + 8 * 86400000));
  assert.equal(late.blocked, true, "overdue maintenance still blocks after grace");
});

test("non-admin authenticated users get 403 and nothing is created", async () => {
  for (const role of ["owner", "stockist", "purchaser", "staff"]) {
    const { status } = await post("/", {}, token(role));
    assert.equal(status, 403, `${role} must be forbidden`);
    assert.equal(created, undefined, `${role} must not create a stockist`);
  }
});

test("unauthenticated request gets 401", async () => {
  const { status } = await post("/", {});
  assert.equal(status, 401);
  assert.equal(created, undefined);
  const bad = await post("/", {}, "not-a-real-token");
  assert.equal(bad.status, 401);
});

test("client-supplied billing fields cannot change admin-create billing", async () => {
  const forged = {
    registrationFeeWaived: false,
    registrationFeeStatus: "unpaid",
    maintenanceRequired: false,
    maintenanceNextDueDate: "2000-01-01",
    status: "pending",
  };
  const { status } = await post("/", forged, token("admin"));
  assert.equal(status, 201);
  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.registrationFeeWaived, true);
  assert.equal(created.maintenanceRequired, true);
  assert.ok(created.maintenanceNextDueDate > new Date(Date.now() + 27 * 86400000));
  assert.equal(created.status, "approved");
});

test("/register self-registration is free: no checkout, four free months", async () => {
  const { status, json } = await post("/register", {});
  assert.equal(status, 201);
  assert.equal(json.paymentRequired, false);
  assert.equal(json.paymentToken, undefined);
  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.registrationFeeWaived, true);
  assert.equal(created.billingPolicy, "free4_50");
  assert.equal(created.status, "pending");
  assert.equal(getBillingState(created).registrationDue, false);
});

test("/register by admin waives the fee but keeps monthly maintenance", async () => {
  const { json } = await post("/register", {}, token("admin"));
  assert.equal(json.paymentRequired, false);
  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.registrationFeeWaived, true);
  assert.equal(created.maintenanceRequired, true);
  assert.ok(created.maintenanceNextDueDate > new Date(Date.now() + 27 * 86400000));
});

test("/register ignores forged billing fields from the client", async () => {
  const forged = {
    registrationFeeStatus: "unpaid", maintenanceRequired: false, createdByAdmin: true, billingPolicy: "old",
    registrationPaidAt: "2000-01-01", maintenanceNextDueDate: "2099-01-01", registrationPaymentId: "pay_forged",
    maintenanceCredit: { grantedPaise: 999999, balancePaise: 999999 },
  };
  await post("/register", forged);
  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.maintenanceRequired, true);
  assert.equal(created.billingPolicy, "free4_50");
  assert.equal(created.registrationPaymentId, undefined);
  assert.equal(created.maintenanceCredit, undefined);
  assert.ok(Math.abs(created.registrationPaidAt - Date.now()) < 60000);
  assert.equal(created.maintenanceNextDueDate.getTime(), maintenanceDate(created.registrationPaidAt).getTime());
});
