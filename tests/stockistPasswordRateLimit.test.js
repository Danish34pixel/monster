// BE-06: the dedicated limiter is keyed by account, not by IP address.
process.env.STOCKIST_PASSWORD_RATE_LIMIT_MAX = "2";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const db = require("./helpers/mongoHarness");

before(() =>
  db.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/stockist", require("../routes/stockist")],
  ]),
);
after(() => db.stop());

test("the limiter follows the account across IP addresses", async () => {
  const signedIn = async () => {
    const stockist = await db.makeStockist();
    const { accessToken } = await db.login(stockist, "stockist");
    return { token: accessToken, id: String(stockist._id) };
  };
  const a = await signedIn();
  const b = await signedIn();
  const verify = (s, ip) =>
    db.call("POST", "/api/stockist/verify-password", {
      token: s.token,
      ip,
      body: { id: s.id, password: db.PASSWORD },
    });

  assert.equal((await verify(a, "10.0.0.1")).status, 200);
  assert.equal((await verify(a, "10.0.0.2")).status, 200);
  assert.equal((await verify(a, "10.0.0.3")).status, 429);
  assert.equal((await verify(b, "10.0.0.3")).status, 200);
});
