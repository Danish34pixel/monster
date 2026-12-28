// Run: node --test tests/
// Verifies the Rs.100 onboarding fee rules on POST /api/stockist/register:
//   - self-registered stockist  -> fee unpaid, payment token issued
//   - admin-created stockist    -> fee waived, no payment token, maintenance kept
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
const { verifyStockistPaymentToken } = require("../utils/stockistPaymentToken");
const { getBillingState } = require("../config/stockistBilling");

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

test("self-registered stockist must pay the onboarding fee", async () => {
  const { status, json } = await register();
  assert.equal(status, 201);
  assert.equal(json.paymentRequired, true);
  assert.ok(json.paymentToken, "payment token issued");
  assert.equal(verifyStockistPaymentToken(json.paymentToken).userId, "507f1f77bcf86cd7994390aa");

  assert.equal(created.registrationFeeStatus, "unpaid");
  assert.equal(created.maintenanceRequired, true);
  assert.equal(created.registrationFeeWaived, undefined);
  assert.equal(created.status, "pending");
  assert.equal(getBillingState(created).registrationDue, true);
});

test("admin-created stockist is exempt from the onboarding fee", async () => {
  const adminToken = issueAccessToken({ userId: ADMIN_ID, email: "admin@example.com", role: "admin" });
  const { status, json } = await register({}, adminToken);
  assert.equal(status, 201);
  assert.equal(json.paymentRequired, false);
  assert.equal(json.paymentToken, undefined, "no payment token for admin-created accounts");

  assert.equal(created.registrationFeeStatus, "paid");
  assert.equal(created.registrationFeeWaived, true);
  // Maintenance billing is preserved: due one month out, then grace + block.
  assert.equal(created.maintenanceRequired, true);
  assert.ok(created.maintenanceNextDueDate > new Date(Date.now() + 27 * 86400000));
  const state = getBillingState(created);
  assert.equal(state.registrationDue, false);
  assert.equal(state.blocked, false);
  const lateState = getBillingState(created, new Date(created.maintenanceNextDueDate.getTime() + 8 * 86400000));
  assert.equal(lateState.blocked, true, "overdue maintenance still blocks after grace");
});

test("client-supplied flags cannot grant the exemption", async () => {
  const forged = { registrationFeeWaived: true, registrationFeeStatus: "paid", createdByAdmin: true, role: "admin", isAdmin: true, maintenanceRequired: false };
  const { json } = await register(forged);
  assert.equal(json.paymentRequired, true);
  assert.equal(created.registrationFeeStatus, "unpaid");
  assert.equal(created.registrationFeeWaived, undefined);
  assert.equal(created.maintenanceRequired, true);
});

test("a non-admin token does not grant the exemption", async () => {
  const userToken = issueAccessToken({ userId: USER_ID, email: "u@example.com", role: "medical_owner" });
  const { json } = await register({}, userToken);
  assert.equal(json.paymentRequired, true);
  assert.equal(created.registrationFeeStatus, "unpaid");
});

test("invalid / forged tokens are treated as self-registration", async () => {
  const bad = await register({}, "not-a-real-token");
  assert.equal(bad.json.paymentRequired, true);
  assert.equal(created.registrationFeeStatus, "unpaid");

  // Well-formed token signed with the wrong secret, claiming admin
  const jwt = require("jsonwebtoken");
  const forgedToken = jwt.sign({ userId: ADMIN_ID, role: "admin" }, "x".repeat(40));
  const forged = await register({}, forgedToken);
  assert.equal(forged.json.paymentRequired, true);
  assert.equal(created.registrationFeeStatus, "unpaid");
});

test("payments switched off: self-registration is free and never blocked", async () => {
  process.env.STOCKIST_PAYMENTS_ENABLED = "false";
  try {
    const { status, json } = await register();
    assert.equal(status, 201);
    assert.equal(json.paymentRequired, false);
    assert.equal(json.paymentToken, undefined);
    assert.equal(created.registrationFeeStatus, "paid");
    assert.equal(created.registrationFeeWaived, true);
    assert.equal(created.status, "pending", "admin approval is still needed");
    // Includes accounts that signed up earlier and never paid.
    const unpaid = { maintenanceRequired: true, registrationFeeStatus: "unpaid" };
    assert.equal(getBillingState(unpaid).registrationDue, false);
    assert.equal(getBillingState(unpaid).blocked, false);
  } finally {
    process.env.STOCKIST_PAYMENTS_ENABLED = "true";
  }
});
