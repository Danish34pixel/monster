// BE-07: revoked accounts and dead sessions lose access immediately.
process.env.REFRESH_REUSE_GRACE_SECONDS = "0"; // strict unless a test says otherwise

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const db = require("./helpers/mongoHarness");
const User = require("../models/User");
const Stockist = require("../models/Stockist");
const Purchaser = require("../models/Purchaser");
const Staff = require("../models/Staff");
const AuthSession = require("../models/AuthSession");
const { issueAccessToken, issueRefreshToken } = require("../utils/tokenService");

let admin;

before(async () => {
  await db.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/stockist", require("../routes/stockist")],
    ["/api/admin", require("../routes/admin")],
    ["/api/user", require("../routes/user")],
    ["/api/staff", require("../routes/staff")],
  ]);
  const account = await db.makeOwner({ role: "admin" });
  admin = (await db.login(account, "medicalOwner")).accessToken;
});
after(() => db.stop());

const me = (token) => db.call("GET", "/api/auth/me", { token });
const refresh = (refreshToken) => db.call("POST", "/api/auth/refresh", { body: { refreshToken } });

async function ownerSession(extra) {
  const account = await db.makeOwner(extra);
  return { account, ...(await db.login(account, "medicalOwner")) };
}

async function assertDead(session) {
  assert.equal((await me(session.accessToken)).status, 401, "access token still works");
  assert.equal((await refresh(session.refreshToken)).status, 401, "refresh still works");
}

test("an active account authenticates and can refresh", async () => {
  const s = await ownerSession();
  assert.equal((await me(s.accessToken)).status, 200);
  const next = await refresh(s.refreshToken);
  assert.equal(next.status, 200);
  assert.deepEqual(Object.keys(next.body).sort(), ["accessToken", "refreshToken", "success"]);
  assert.equal((await me(next.body.accessToken)).status, 200);
  assert.equal((await refresh(next.body.refreshToken)).status, 200);
});

for (const [label, change] of [
  ["declined", { declined: true }],
  ["rejected", { accountStatus: "rejected" }],
  ["suspended", { accountStatus: "suspended" }],
  ["revoked", { accountStatus: "revoked" }],
  ["blocked", { accountStatus: "blocked" }],
]) {
  test(`a ${label} account loses its existing tokens at once`, async () => {
    const s = await ownerSession();
    await User.collection.updateOne({ _id: s.account._id }, { $set: change });
    await assertDead(s);
  });
}

test("a declined or rejected owner cannot sign in again", async () => {
  for (const change of [{ declined: true }, { accountStatus: "rejected" }]) {
    const account = await db.makeOwner(change);
    const res = await db.call("POST", "/api/auth/login", {
      body: { email: account.email, password: db.PASSWORD, role: "medicalOwner" },
    });
    assert.equal(res.status, 403);
    assert.ok(!res.body.accessToken && !res.body.refreshToken);
  }
});

test("pending-payment accounts keep their session so they can pay", async () => {
  const account = await db.makeOwner({ accountStatus: "pending_payment" });
  const res = await db.call("POST", "/api/auth/login", {
    body: { email: account.email, password: db.PASSWORD, role: "medicalOwner" },
  });
  assert.equal(res.status, 403);
  assert.ok(res.body.accessToken && res.body.refreshToken);
  assert.equal((await me(res.body.accessToken)).status, 200);
});

test("admin rejection ends sessions; re-verifying does not revive the old ones", async () => {
  const s = await ownerSession();
  const id = String(s.account._id);
  const rejected = await db.call("POST", `/api/admin/reject-user/${id}`, { token: admin, body: {} });
  assert.equal(rejected.status, 200);
  await assertDead(s);

  const verified = await db.call("POST", `/api/admin/verify-user/${id}`, { token: admin, body: {} });
  assert.equal(verified.status, 200);
  await assertDead(s);
  const again = await db.login(s.account, "medicalOwner");
  assert.equal((await me(again.accessToken)).status, 200);
});

test("declining a stockist ends sessions", async () => {
  const account = await db.makeStockist();
  const s = await db.login(account, "stockist");
  assert.equal((await me(s.accessToken)).status, 200);
  const res = await db.call("PATCH", `/api/stockist/${account._id}/decline`, { token: admin, body: {} });
  assert.equal(res.status, 200);
  await assertDead(s);
  // Even if the status is put back, the old tokens stay dead.
  await Stockist.updateOne({ _id: account._id }, { status: "approved", declined: false, approved: true });
  await assertDead(s);
});

test("purchaser and staff sessions follow the same rule", async () => {
  const purchaser = await db.makePurchaser();
  const p = await db.login(purchaser, "purchaser");
  assert.equal((await me(p.accessToken)).status, 200);
  await Purchaser.collection.updateOne({ _id: purchaser._id }, { $set: { accountStatus: "rejected" } });
  await assertDead(p);

  const staff = await db.insert(Staff, {
    fullName: "Test Staff",
    email: "staff@example.com",
    password: require("bcryptjs").hashSync(db.PASSWORD, 4),
    approved: true,
    approvalStatus: "approved",
  });
  const st = await db.login(staff, "staff");
  assert.equal((await me(st.accessToken)).status, 200);
  await Staff.collection.updateOne({ _id: staff._id }, { $set: { approvalStatus: "declined" } });
  await assertDead(st);
});

test("logout ends only that session", async () => {
  const account = await db.makeOwner();
  const phone = await db.login(account, "medicalOwner");
  const laptop = await db.login(account, "medicalOwner");
  const out = await db.call("POST", "/api/auth/logout", { token: phone.accessToken });
  assert.equal(out.status, 200);
  await assertDead(phone);
  assert.equal((await me(laptop.accessToken)).status, 200);
  assert.equal((await refresh(laptop.refreshToken)).status, 200);
});

test("a password reset ends every earlier session", async () => {
  const account = await db.makeOwner();
  const one = await db.login(account, "medicalOwner");
  const two = await db.login(account, "medicalOwner");
  const doc = await User.findById(account._id);
  const resetToken = doc.generatePasswordResetToken();
  await doc.save({ validateModifiedOnly: true });

  const res = await db.call("POST", `/api/auth/reset-password/${resetToken}`, {
    body: { password: "Brand-New-Pass-7", confirmPassword: "Brand-New-Pass-7" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await assertDead(one);
  await assertDead(two);
});

test("a rotated refresh token cannot be replayed, and replay ends the session", async () => {
  const s = await ownerSession();
  const next = (await refresh(s.refreshToken)).body;
  assert.equal((await refresh(s.refreshToken)).status, 401);
  assert.equal((await refresh(next.refreshToken)).status, 401);
  assert.equal((await me(next.accessToken)).status, 401);
});

test("parallel use of one refresh token never creates two live chains", async () => {
  const s = await ownerSession();
  const results = await Promise.all(Array.from({ length: 8 }, () => refresh(s.refreshToken)));
  assert.equal(results.filter((r) => r.status === 200).length, 1);
});

test("within the grace period a repeated refresh returns the same chain", async () => {
  process.env.REFRESH_REUSE_GRACE_SECONDS = "10";
  try {
    const s = await ownerSession();
    const results = await Promise.all(Array.from({ length: 5 }, () => refresh(s.refreshToken)));
    assert.ok(results.every((r) => r.status === 200));
    const jtis = new Set(results.map((r) => jwt.decode(r.body.refreshToken).jti));
    assert.equal(jtis.size, 1);
    assert.equal((await refresh(results[4].body.refreshToken)).status, 200);
  } finally {
    process.env.REFRESH_REUSE_GRACE_SECONDS = "0";
  }
});

test("tokens issued before this change keep working, once per refresh token", async () => {
  const account = await db.makeOwner();
  await User.collection.updateOne({ _id: account._id }, { $unset: { tokenVersion: "" } });
  const payload = { userId: String(account._id), email: account.email, role: "medical_owner" };
  const access = issueAccessToken(payload);
  const legacy = issueRefreshToken(payload);

  assert.equal((await me(access)).status, 200);
  const next = await refresh(legacy);
  assert.equal(next.status, 200);
  assert.ok(jwt.decode(next.body.accessToken).sid);
  assert.equal((await refresh(legacy)).status, 401);
  assert.equal((await refresh(next.body.refreshToken)).status, 401);
});

test("logging out with a pre-change token ends all of that account's sessions", async () => {
  const account = await db.makeOwner();
  const payload = { userId: String(account._id), email: account.email, role: "medical_owner" };
  const access = issueAccessToken(payload);
  assert.equal((await db.call("POST", "/api/auth/logout", { token: access })).status, 200);
  assert.equal((await me(access)).status, 401);
  assert.equal((await refresh(issueRefreshToken(payload))).status, 401);
});

test("a token naming a missing session is refused", async () => {
  const s = await ownerSession();
  await AuthSession.deleteMany({ accountId: String(s.account._id) });
  await assertDead(s);
});
