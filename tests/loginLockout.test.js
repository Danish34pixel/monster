// Account-level lockout on password login.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const db = require("./helpers/mongoHarness");
const LoginThrottle = require("../models/LoginThrottle");
const { loginKey } = require("../utils/loginThrottle");

before(() =>
  db.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/purchaser", require("../routes/purchaser")],
  ]),
);
after(() => db.stop());

let ip = 0;
const login = (email, password, role = "medicalOwner") =>
  db.call("POST", "/api/auth/login", {
    ip: `10.1.${Math.floor(ip / 250)}.${(ip += 1) % 250}`, // a new address every time
    body: { email, password, role },
  });
const record = (bucket, email) => LoginThrottle.findById(loginKey(bucket, email)).lean();

test("five failures lock the account across IP addresses", async () => {
  const { email } = await db.makeOwner();
  for (let i = 0; i < 5; i += 1) assert.equal((await login(email, "wrong-password")).status, 401);
  assert.equal((await login(email, db.PASSWORD)).status, 429);
  assert.equal((await login(email.toUpperCase(), db.PASSWORD)).status, 429);
  const row = await record("user", email);
  assert.ok(row.lockUntil - Date.now() > 14 * 60 * 1000);
  assert.ok(!JSON.stringify(row).includes(email), "email stored in the clear");
});

test("unknown accounts get exactly the same answers", async () => {
  const { email } = await db.makeOwner();
  const run = async (address) => {
    const seen = [];
    for (let i = 0; i < 7; i += 1) {
      const res = await login(address, "wrong-password");
      seen.push([res.status, res.body]);
    }
    return seen;
  };
  assert.deepEqual(await run(email), await run("nobody-here@example.com"));
});

test("unknown and known accounts take comparable time", async () => {
  const { email } = await db.makeOwner({ password: require("bcryptjs").hashSync(db.PASSWORD, 12) });
  const time = async (address) => {
    await LoginThrottle.deleteMany({});
    const start = process.hrtime.bigint();
    await login(address, "wrong-password");
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  await time("warm-up@example.com");
  const median = async (address) => {
    const runs = [];
    for (let i = 0; i < 5; i += 1) runs.push(await time(address));
    return runs.sort((a, b) => a - b)[2];
  };
  const known = await median(email);
  const unknown = await median("nobody@example.com");
  assert.ok(unknown > known * 0.5 && unknown < known * 2, `known ${known}ms, unknown ${unknown}ms`);
});

test("success resets the counter", async () => {
  const { email } = await db.makeOwner();
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < 4; i += 1) assert.equal((await login(email, "wrong-password")).status, 401);
    assert.equal((await login(email, db.PASSWORD)).status, 200);
    assert.equal(await record("user", email), null);
  }
});

test("the lock expires", async () => {
  const { email } = await db.makeOwner();
  for (let i = 0; i < 5; i += 1) await login(email, "wrong-password");
  await LoginThrottle.updateOne(
    { _id: loginKey("user", email) },
    { $set: { lockUntil: new Date(Date.now() - 1000) } },
  );
  assert.equal((await login(email, "wrong-password")).status, 401);
  assert.equal((await record("user", email)).failures, 1);
  assert.equal((await login(email, db.PASSWORD)).status, 200);
});

test("concurrent guesses cannot exceed five", async () => {
  for (const email of [(await db.makeOwner()).email, "ghost@example.com"]) {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => login(email, `bad-guess-${i}`)),
    );
    assert.equal(results.filter((r) => r.status === 401).length, 5);
    assert.equal(results.filter((r) => r.status === 429).length, 25);
  }
});

test("account types are counted separately", async () => {
  const { email } = await db.makeOwner();
  await db.makeStockist({ email });
  for (let i = 0; i < 5; i += 1) await login(email, "wrong-password", "stockist");
  assert.equal((await login(email, db.PASSWORD, "stockist")).status, 429);
  assert.equal((await login(email, db.PASSWORD, "medicalOwner")).status, 200);
});

test("the purchaser login endpoint shares the same lockout", async () => {
  const { email } = await db.makePurchaser();
  const direct = (password) =>
    db.call("POST", "/api/purchaser/login", { body: { email, password } });
  for (let i = 0; i < 3; i += 1) assert.equal((await login(email, "wrong-password", "purchaser")).status, 401);
  for (let i = 0; i < 2; i += 1) assert.equal((await direct("wrong-password")).status, 401);
  assert.equal((await direct(db.PASSWORD)).status, 429);
  assert.equal((await login(email, db.PASSWORD, "purchaser")).status, 429);
});
