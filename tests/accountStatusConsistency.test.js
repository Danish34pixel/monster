// Active, declined, rejected and re-approved accounts.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const db = require("./helpers/mongoHarness");
const User = require("../models/User");

let admin;
before(async () => {
  await db.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/admin", require("../routes/admin")],
    ["/api/user", require("../routes/user")],
  ]);
  const account = await db.makeOwner({ role: "admin" });
  admin = (await db.login(account, "medicalOwner")).accessToken;
});
after(() => db.stop());

const attempt = (account) =>
  db.call("POST", "/api/auth/login", {
    body: { email: account.email, password: db.PASSWORD, role: "medicalOwner" },
  });
const state = async (account) => {
  const u = await User.findById(account._id).lean();
  return [u.accountStatus, Boolean(u.declined), u.approved];
};
const act = async (method, path) => {
  const res = await db.call(method, path, { token: admin, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const decline = (a) => act("PATCH", `/api/user/${a._id}/decline`);
const approve = (a) => act("PATCH", `/api/user/${a._id}/approve`);
const reject = (a) => act("POST", `/api/admin/reject-user/${a._id}`);
const verify = (a) => act("POST", `/api/admin/verify-user/${a._id}`);

test("an active account signs in", async () => {
  const a = await db.makeOwner({ approved: true });
  assert.equal((await attempt(a)).status, 200);
});

test("declining leaves consistent fields; approving restores them", async () => {
  const a = await db.makeOwner({ approved: true, paymentStatus: "paid" });
  await decline(a);
  assert.deepEqual(await state(a), ["rejected", true, false]);
  assert.equal((await attempt(a)).status, 403);
  await decline(a); // twice must not forget the earlier status
  await approve(a);
  assert.deepEqual(await state(a), ["active", false, true]);
  assert.equal((await attempt(a)).status, 200);
});

test("admin rejection followed by either approval route recovers the account", async () => {
  for (const recover of [verify, approve]) {
    const a = await db.makeOwner({ paymentStatus: "paid", accountStatus: "pending_admin_verification" });
    await reject(a);
    assert.deepEqual((await state(a)).slice(0, 2), ["rejected", true]);
    await recover(a);
    assert.deepEqual(await state(a), ["active", false, true]);
    assert.equal((await attempt(a)).status, 200);
  }
});

test("re-approval does not skip payment", async () => {
  const unpaid = await db.makeOwner({ paymentStatus: "unpaid", accountStatus: "pending_payment" });
  await decline(unpaid);
  await approve(unpaid);
  assert.deepEqual((await state(unpaid)).slice(0, 2), ["pending_payment", false]);

  const legacy = await db.makeOwner({ paymentStatus: "unpaid", accountStatus: "rejected", declined: true });
  await approve(legacy);
  assert.deepEqual((await state(legacy)).slice(0, 2), ["pending_payment", false]);
});

test("an unpaid trial account keeps its trial after decline and re-approval", async () => {
  const a = await db.makeOwner({ paymentStatus: "unpaid", accountStatus: "active" });
  await decline(a);
  await approve(a);
  assert.equal((await state(a))[0], "active");
});

test("the diagnostic finds inconsistent records and changes nothing", async () => {
  const mongoose = require("mongoose");
  const { diagnose } = require("../scripts/diagnoseAccountStatus");
  await User.deleteMany({ role: { $ne: "admin" } });
  const stale = await db.makeOwner({ declined: true, approved: true });
  const declined = await db.makeOwner({ declined: true, approved: false });
  const stuck = await db.makeOwner({ accountStatus: "rejected", approved: true });
  await db.makeOwner({ approved: true });

  const snapshot = () => User.find().sort({ _id: 1 }).lean();
  const before = await snapshot();
  const report = await diagnose(mongoose.connection.db);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(
    report.map((r) => r.id).sort(),
    [stale, declined, stuck].map((a) => String(a._id)).sort(),
  );
  assert.ok(!JSON.stringify(report).includes("@"), "report contains an email");
});
