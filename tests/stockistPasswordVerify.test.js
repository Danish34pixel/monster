// BE-06: POST /api/stockist/verify-password
process.env.STOCKIST_PASSWORD_MAX_ATTEMPTS = "3";
process.env.STOCKIST_PASSWORD_LOCK_MINUTES = "15";
process.env.STOCKIST_PASSWORD_RATE_LIMIT_MAX = "1000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const db = require("./helpers/mongoHarness");
const Stockist = require("../models/Stockist");

const URL = "/api/stockist/verify-password";

before(() =>
  db.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/stockist", require("../routes/stockist")],
  ]),
);
after(() => db.stop());

async function signedIn(extra) {
  const stockist = await db.makeStockist(extra);
  const { accessToken } = await db.login(stockist, "stockist");
  return { stockist, token: accessToken, id: String(stockist._id) };
}
const attempt = (s, password, options = {}) =>
  db.call("POST", URL, { token: s.token, body: { id: s.id, password }, ...options });
const state = (id) =>
  Stockist.findById(id).select("+passwordCheckFailures +passwordCheckLockUntil").lean();

test("anonymous requests are rejected and change nothing", async () => {
  const s = await signedIn();
  const res = await db.call("POST", URL, { body: { id: s.id, password: "nope" } });
  assert.equal(res.status, 401);
  assert.equal((await state(s.id)).passwordCheckFailures || 0, 0);
});

test("nobody can verify another stockist's password, and ids are not revealed", async () => {
  const victim = await signedIn();
  const attacker = await signedIn();
  const owner = await db.makeOwner();
  const { accessToken } = await db.login(owner, "medicalOwner");

  const missing = "507f1f77bcf86cd799439999";
  const responses = [];
  for (const [token, id] of [
    [attacker.token, victim.id],
    [attacker.token, missing],
    [accessToken, victim.id],
    [accessToken, missing],
  ]) {
    responses.push(await db.call("POST", URL, { token, body: { id, password: db.PASSWORD } }));
  }
  for (const res of responses) {
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, responses[0].body);
  }
  assert.equal((await state(victim.id)).passwordCheckFailures || 0, 0);
});

test("a stockist can verify their own password; the response has no secrets", async () => {
  const s = await signedIn();
  const res = await attempt(s, db.PASSWORD);
  assert.equal(res.status, 200);
  assert.equal(res.body.data._id, s.id);
  assert.ok(!/password|\$2[aby]\$/i.test(JSON.stringify(res.body)));
});

test("wrong passwords count up, success resets the counter", async () => {
  const s = await signedIn();
  for (const expected of [1, 2]) {
    assert.equal((await attempt(s, "wrong")).status, 401);
    assert.equal((await state(s.id)).passwordCheckFailures, expected);
  }
  assert.equal((await attempt(s, db.PASSWORD)).status, 200);
  const after = await state(s.id);
  assert.equal(after.passwordCheckFailures, 0);
  assert.equal(after.passwordCheckLockUntil, null);
});

test("an account without the new fields can still be throttled", async () => {
  const s = await signedIn();
  await Stockist.collection.updateOne(
    { _id: s.stockist._id },
    { $unset: { passwordCheckFailures: "", passwordCheckLockUntil: "" } },
  );
  assert.equal((await attempt(s, "wrong")).status, 401);
  assert.equal((await state(s.id)).passwordCheckFailures, 1);
});

test("repeated failures lock the account, whatever the IP or password", async () => {
  const s = await signedIn();
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await attempt(s, "wrong", { ip: `10.0.0.${i}` })).status, 401);
  }
  const locked = await attempt(s, db.PASSWORD, { ip: "203.0.113.9" });
  assert.equal(locked.status, 429);
  assert.ok((await state(s.id)).passwordCheckLockUntil > new Date());

  // An unauthenticated request cannot lift the lock.
  await db.call("POST", URL, { body: { id: s.id, password: db.PASSWORD } });
  assert.equal((await attempt(s, db.PASSWORD)).status, 429);

  // Neither the stored state nor JSON output carries anything sensitive.
  const json = (await Stockist.findById(s.id).select("+passwordCheckFailures +passwordCheckLockUntil")).toJSON();
  assert.ok(!("passwordCheckFailures" in json) && !("passwordCheckLockUntil" in json));
});

test("the lock expires and then allows a fresh set of attempts", async () => {
  const s = await signedIn();
  for (let i = 0; i < 3; i += 1) await attempt(s, "wrong");
  await Stockist.updateOne({ _id: s.id }, { $set: { passwordCheckLockUntil: new Date(Date.now() - 1000) } });
  assert.equal((await attempt(s, db.PASSWORD)).status, 200);
});

test("concurrent guesses cannot exceed the limit", async () => {
  const s = await signedIn();
  const results = await Promise.all(
    Array.from({ length: 25 }, (_, i) => attempt(s, `guess-${i}`)),
  );
  const compared = results.filter((r) => r.status === 401).length;
  assert.equal(compared, 3);
  assert.equal(results.filter((r) => r.status === 429).length, 22);
  assert.equal((await state(s.id)).passwordCheckFailures, 3);
});
