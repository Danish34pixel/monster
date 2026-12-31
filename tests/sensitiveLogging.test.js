// BE-05: passwords, reset tokens and JWTs must not reach the logs.
const { query, doc, serve } = require("./helpers/securityHarness");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");

// Fake mailer, installed before anything loads the real one: nothing is sent.
const sent = [];
let mailError = null;
require.cache[require.resolve("../utils/mailer")] = {
  id: "mailer-fake",
  loaded: true,
  exports: {
    sendMail: async (message) => {
      sent.push(message);
      if (mailError) throw mailError;
      return {};
    },
  },
};

const User = require("../models/User");
const EventLog = require("../models/EventLog");
const { redact, describeError } = require("../utils/safeLog");
const { authenticate } = require("../middleware/auth");

const PASSWORD = "Sup3r-Secret-Passw0rd";
const RESET_TOKEN = "ab12".repeat(16);
const METHODS = ["log", "info", "warn", "error", "debug"];
let output = "";
const originals = {};
let api;

const capture = () => {
  output = "";
  for (const m of METHODS) {
    originals[m] = console[m];
    console[m] = (...args) => {
      output += util.format(...args) + "\n";
    };
  }
};
const release = () => METHODS.forEach((m) => (console[m] = originals[m]));

const signupBody = {
  medicalName: "Test Medical",
  ownerName: "Test Owner",
  address: "1 Test Street",
  email: "person@example.test",
  contactNo: "0000000000",
  drugLicenseNo: "DL-TEST-1",
  password: PASSWORD,
  drugLicenseImage: "https://example.test/licence.png",
};

before(async () => {
  EventLog.create = async () => ({});
  require("../models/AuthSession").create = async () => ({});
  api = await serve([["/api/auth", require("../routes/auth")]]);
});
after(() => api.server.close());

test("signup logs neither the password nor the email, on success or failure", async () => {
  User.findOne = () => query(null);
  User.create = async (data) => doc({ _id: "507f1f77bcf86cd799439401", ...data });
  capture();
  const ok = await api.call("POST", "/api/auth/signup", { body: signupBody });
  User.create = async () => {
    throw new Error(`write failed for password=${PASSWORD} email ${signupBody.email}`);
  };
  const failed = await api.call("POST", "/api/auth/signup", { body: signupBody });
  release();

  assert.equal(ok.status, 201);
  assert.equal(failed.status, 500);
  assert.ok(!output.includes(PASSWORD), "password was logged");
  assert.ok(!output.includes(signupBody.email), "email was logged");
  assert.ok(!JSON.stringify(failed.body).includes(PASSWORD), "password was returned");
});

test("forgot password emails the link but never logs it", async () => {
  let account = {
    email: signupBody.email,
    generatePasswordResetToken: () => RESET_TOKEN,
    save: async () => {},
  };
  User.findOne = async () => account;
  process.env.BACKEND_URL = "https://api.meditrap.example";

  capture();
  const ok = await api.call("POST", "/api/auth/forgot-password", { body: { email: signupBody.email } });
  mailError = Object.assign(new Error(`rejected /reset-password/${RESET_TOKEN}`), {
    response: `550 ${signupBody.email} unknown`,
  });
  const failed = await api.call("POST", "/api/auth/forgot-password", { body: { email: signupBody.email } });
  release();
  mailError = null;

  assert.equal(ok.status, 200);
  assert.equal(failed.status, 200);
  assert.ok(sent[0].text.includes(RESET_TOKEN), "the email must still carry the link");
  assert.ok(!output.includes(RESET_TOKEN), "reset token was logged");
  assert.ok(!output.includes(signupBody.email), "email was logged");
});

test("a rejected token is not logged, even in part", async () => {
  const token = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ4In0.badsignaturevalue";
  const res = { status: () => res, json: () => res };
  capture();
  await authenticate({ headers: { authorization: `Bearer ${token}` }, method: "GET", path: "/x" }, res, () => {});
  release();
  assert.match(output, /VERIFY FAIL/);
  assert.ok(!output.includes(token.slice(0, 20)));
});

test("redaction covers reset paths, tokens, URIs and error objects", () => {
  assert.equal(redact(`/reset-password/${RESET_TOKEN}`), "/reset-password/[redacted]");
  assert.equal(redact("/api/auth/reset-password/short-token"), "/api/auth/reset-password/[redacted]");
  assert.doesNotMatch(redact("mongodb+srv://someone:hunter2@cluster.example.test/db"), /hunter2/);
  assert.doesNotMatch(redact('E11000 dup key: { contactNo: "0000000000" }'), /0000000000/);
  assert.equal(redact("/api/medicine/scoped"), "/api/medicine/scoped");

  // body-parser attaches the raw request body to its errors.
  const parseError = Object.assign(new SyntaxError("Unexpected token"), {
    body: `{"password":"${PASSWORD}",`,
    status: 400,
  });
  assert.ok(!JSON.stringify(describeError(parseError)).includes(PASSWORD));
});

test("application code has no statements that log secrets", () => {
  const root = path.join(__dirname, "..");
  const files = ["server.js", "app.js"];
  for (const dir of ["routes", "controllers", "middleware", "utils", "services", "workers", "config"]) {
    for (const f of fs.readdirSync(path.join(root, dir))) {
      if (f.endsWith(".js")) files.push(`${dir}/${f}`);
    }
  }
  const forbidden = [
    /console\.\w+\([^;]*\breq\.body\b/,
    /console\.\w+\([^;]*,\s*resetUrl\b/,
    /token\.slice\(/,
    /body:\s*req\.body/,
    /(appendFileSync|writeFileSync)\(\s*["'](db_debug|errlog)/,
  ];
  for (const file of files) {
    // Unmounted debug route is not part of the running application.
    const source = fs.readFileSync(path.join(root, file), "utf8");
    for (const pattern of forbidden) {
      assert.doesNotMatch(source, pattern, file);
    }
  }
  assert.match(fs.readFileSync(path.join(root, "app.js"), "utf8"), /redact\(req\.path\)/);
});
