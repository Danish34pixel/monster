// The Razorpay test-mode runner must never touch live keys or a real database.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readSettings, serverEnvironment } = require("../scripts/razorpayTestMode");

const good = "RAZORPAY_KEY_ID=rzp_test_x\nRAZORPAY_KEY_SECRET=s\nRAZORPAY_WEBHOOK_SECRET=w\nRAZORPAY_STOCKIST_NEW_PLAN_ID=plan_x\n";

test("live keys, databases and incomplete settings are refused", () => {
  assert.deepEqual(readSettings(good, "server").problems, []);
  assert.match(readSettings(good.replace("rzp_test_", "rzp_live_"), "check").problems.join(), /must be a test key/);
  assert.match(readSettings("", "check").problems.join(), /must be a test key/);
  for (const extra of ["MONGO_URI=mongodb://db.example/x", "NODE_ENV=production", "SMTP_USER=x"]) {
    assert.match(readSettings(`${good}${extra}\n`, "check").problems.join(), /does not belong/, extra);
  }
  const noPlan = good.replace(/RAZORPAY_STOCKIST_NEW_PLAN_ID.*/, "");
  assert.equal(readSettings(noPlan, "probe").problems.length, 1);
  assert.equal(readSettings(noPlan, "plan").problems.length, 0);
});

test("the test server inherits nothing and always gets the temporary database", () => {
  process.env.SMTP_USER = "from-shell";
  process.env.MONGO_URI = "mongodb://db.example/real";
  try {
    const env = serverEnvironment(readSettings(good, "server").settings, "mongodb://127.0.0.1:1/t");
    assert.equal(env.MONGO_URI, "mongodb://127.0.0.1:1/t");
    assert.equal(env.NO_ENV_FILE, "1");
    assert.equal(env.HOST, "127.0.0.1");
    assert.equal(env.SMTP_USER, undefined);
  } finally {
    delete process.env.SMTP_USER;
    delete process.env.MONGO_URI;
  }
});
