// Run: node --test "tests/**/*.test.js"
// Proves the Razorpay webhook receives the ORIGINAL raw body even though a
// global express.json() parser runs first, and that normal JSON routes work.
// Uses the real routes/payment.js + controller + HMAC check; DB is stubbed.
process.env.JWT_SECRET = process.env.JWT_SECRET || "t".repeat(40);
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || "r".repeat(40);
const WEBHOOK_SECRET = "test_webhook_secret_not_a_real_key";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");

const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Stockist = require("../models/Stockist");
const { captureWebhookRawBody } = require("../utils/webhookRawBody");

const sign = (raw) => crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex");

// Deliberately awkward bytes: odd whitespace + key order. JSON.stringify of the
// parsed object would NOT reproduce this, so only the true raw bytes verify.
const RAW_EVENT =
  '{ "event" :"payment.captured",\n  "payload":{"payment":{"entity":{"id":"pay_1","order_id":"order_unknown","notes":{}}}}  }';

let fixedServer, fixedBase, brokenServer, brokenBase, probed;

function buildApp(withCapture) {
  const app = express();
  // Same configuration as server.js (200mb limit + verify callback).
  app.use(express.json(withCapture ? { limit: "200mb", verify: captureWebhookRawBody } : { limit: "200mb" }));
  app.post("/api/echo", (req, res) => {
    probed = { hasRawBody: req.rawBody !== undefined };
    res.json({ received: req.body });
  });
  app.use("/api/payment", require("../routes/payment"));
  return app;
}
const listen = (app) =>
  new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });

before(async () => {
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  // No database: unknown order -> webhook answers 200 without touching data.
  const none = async () => null;
  User.findOne = none;
  Purchaser.findOne = none;
  Stockist.findOne = none;
  require("../models/Payment").findOne = none; // no Payment record for unrelated orders

  fixedServer = await listen(buildApp(true));
  fixedBase = `http://127.0.0.1:${fixedServer.address().port}`;
  brokenServer = await listen(buildApp(false));
  brokenBase = `http://127.0.0.1:${brokenServer.address().port}`;
});

after(() => {
  fixedServer && fixedServer.close();
  brokenServer && brokenServer.close();
});

const post = (base, path, raw, headers = {}) =>
  fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: raw,
  });

test("webhook with a valid signature over the original raw body is accepted", async () => {
  const res = await post(fixedBase, "/api/payment/webhook", RAW_EVENT, {
    "x-razorpay-signature": sign(RAW_EVENT),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true });
});

test("query string on the webhook URL does not stop raw-body capture", async () => {
  const res = await post(fixedBase, "/api/payment/webhook?source=razorpay", RAW_EVENT, {
    "x-razorpay-signature": sign(RAW_EVENT),
  });
  assert.equal(res.status, 200);
});

test("signature verification is NOT weakened", async () => {
  const wrongSig = await post(fixedBase, "/api/payment/webhook", RAW_EVENT, {
    "x-razorpay-signature": "0".repeat(64),
  });
  assert.equal(wrongSig.status, 400);

  const missingSig = await post(fixedBase, "/api/payment/webhook", RAW_EVENT);
  assert.equal(missingSig.status, 400);

  // Signature of a re-serialised (parsed) body must not verify the original bytes.
  const reserialised = JSON.stringify(JSON.parse(RAW_EVENT));
  assert.notEqual(reserialised, RAW_EVENT);
  const reserialisedSig = await post(fixedBase, "/api/payment/webhook", RAW_EVENT, {
    "x-razorpay-signature": sign(reserialised),
  });
  assert.equal(reserialisedSig.status, 400);

  // Tampered body with the original signature is rejected.
  const tampered = await post(fixedBase, "/api/payment/webhook", RAW_EVENT.replace("pay_1", "pay_2"), {
    "x-razorpay-signature": sign(RAW_EVENT),
  });
  assert.equal(tampered.status, 400);
});

test("negative control: WITHOUT the verify callback the same valid webhook fails", async () => {
  const res = await post(brokenBase, "/api/payment/webhook", RAW_EVENT, {
    "x-razorpay-signature": sign(RAW_EVENT),
  });
  assert.equal(res.status, 400, "global json parser swallows the body, so rawBody is wrong");
});

test("normal JSON routes still parse bodies and get no rawBody", async () => {
  const res = await post(fixedBase, "/api/echo", JSON.stringify({ hello: "world", n: 1 }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { received: { hello: "world", n: 1 } });
  assert.equal(probed.hasRawBody, false);
});

test("captureWebhookRawBody only captures the webhook path, as a copy", () => {
  const buf = Buffer.from('{"a":1}');
  const hook = { originalUrl: "/api/payment/webhook?x=1" };
  captureWebhookRawBody(hook, {}, buf);
  assert.ok(Buffer.isBuffer(hook.rawBody));
  assert.equal(hook.rawBody.toString(), '{"a":1}');
  assert.notEqual(hook.rawBody, buf, "must be a copy, not the same buffer");

  for (const url of ["/api/payment/verify", "/api/payment/webhook-other", "/api/auth/login", "/webhook"]) {
    const other = { originalUrl: url };
    captureWebhookRawBody(other, {}, buf);
    assert.equal(other.rawBody, undefined, url);
  }
});
