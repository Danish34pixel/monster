// Run: node --test tests/
// Verifies the registration rules on POST /api/stockist/register: every new
// stockist registers free, whoever creates the account, and request fields
// cannot change that or the billing dates.
// No database or network is used: models are stubbed in memory.
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);
// These are the rules with payments switched on; the free mode is tested last.
process.env.STOCKIST_PAYMENTS_ENABLED = "true";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const Stockist = require("../models/Stockist");
const User = require("../models/User");
const { issueAccessToken } = require("../utils/tokenService");
const { getBillingState, maintenanceDate } = require("../config/stockistBilling");

const ADMIN_ID = "507f1f77bcf86cd799439001";
const USER_ID = "507f1f77bcf86cd799439002";
let created; // last payload passed to Stockist.create
let server;
let base;

before(async () => {
  // In-memory stand-ins for the database layer.
  const noMatch = () => ({ lean: async () => null });
  Stockist.findOne = noMatch;
  User.findOne = noMatch;
  Stockist.create = async (payload) => {
    created = payload;
    return { _id: "507f1f77bcf86cd7994390aa", ...payload, toObject() { return { _id: this._id, ...payload }; } };
  };
  // Token -> account lookup used by optionalAuthenticate.
  User.findById = (id) => ({
    select: async () => {
      if (String(id) === ADMIN_ID) return { toObject: () => ({ _id: id, role: "admin" }) };
      if (String(id) === USER_ID) return { toObject: () => ({ _id: id, role: "medical_owner" }) };
      return null;
    },
  });

  const app = express();
  app.use(express.json());
  app.use("/api/stockist", require("../routes/stockist"));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/stockist/register`;
});

after(() => server && server.close());

const body = (extra = {}) => ({
  name: "Test Distributors",
  phone: "9876543210",
  email: "stockist@example.com",
  password: "S3cret-pass!",
  ...extra,
});

async function register(extraBody, token) {
  created = undefined;
  const res = await fetch(base, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body(extraBody)),
  });
  return { status: res.status, json: await res.json() };
}

function assertFree(status, json) {
  assert.equal(status, 201);
  assert.equal(json.paymentRequired, false);
  assert.equal(json.paymentToken, undefined, "no checkout for a new stockist");
  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.registrationFeeWaived, true);
  assert.equal(created.billingPolicy, "free4_50");
  assert.equal(created.maintenanceRequired, true);
  assert.equal(created.maintenanceNextDueDate.getTime(), maintenanceDate(created.registrationPaidAt).getTime());
  assert.equal(getBillingState(created).registrationDue, false);
  assert.equal(getBillingState(created).blocked, false);
}

test("self-registered stockist pays no registration fee and awaits approval", async () => {
  const { status, json } = await register();
  assertFree(status, json);
  assert.equal(created.status, "pending");
});

test("admin-created stockist pays no registration fee", async () => {
  const adminToken = issueAccessToken({ userId: ADMIN_ID, email: "admin@example.com", role: "admin" });
  const { status, json } = await register({}, adminToken);
  assertFree(status, json);
  const lateState = getBillingState(created, new Date(created.maintenanceNextDueDate.getTime() + 8 * 86400000));
  assert.equal(lateState.blocked, true, "overdue maintenance still blocks after grace");
});

test("client-supplied flags cannot change fees or dates", async () => {
  const forged = { registrationFeeWaived: false, registrationFeeStatus: "unpaid", maintenanceRequired: false, maintenanceNextDueDate: "2099-01-01", billingPolicy: "none", role: "admin" };
  const { status, json } = await register(forged, "not-a-real-token");
  assertFree(status, json);
  assert.equal(created.status, "pending");
});

test("payments switched off: registration is still free and nobody is blocked", async () => {
  process.env.STOCKIST_PAYMENTS_ENABLED = "false";
  try {
    const { status, json } = await register();
    assert.equal(status, 201);
    assert.equal(json.paymentRequired, false);
    assert.equal(created.registrationFeeStatus, "paid");
    // Includes accounts that signed up earlier and never paid.
    const unpaid = { maintenanceRequired: true, registrationFeeStatus: "unpaid" };
    assert.equal(getBillingState(unpaid).registrationDue, false);
    assert.equal(getBillingState(unpaid).blocked, false);
  } finally {
    process.env.STOCKIST_PAYMENTS_ENABLED = "true";
  }
});
