// Operations: audit trail, logging, health, shutdown, index policy and startup.
// Real application and throwaway MongoDB; nothing external.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { EventEmitter, once } = require("node:events");
const { spawn } = require("node:child_process");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const h = require("./helpers/mongoHarness");
const { startApp } = require("./helpers/appHarness");
const { captureLogs } = require("./helpers/captureLogs");

const EventLog = require("../models/EventLog");
const AdminAudit = require("../models/AdminAudit");
const Stockist = require("../models/Stockist");
const Staff = require("../models/Staff");
const { logEvent, flushEvents } = require("../utils/eventLog");
const lifecycle = require("../utils/lifecycle");
const indexes = require("../utils/databaseIndexes");

const root = path.join(__dirname, "..");
let app;
test.before(async () => {
  await h.start([]);
  app = await startApp({ NODE_ENV: "production" });
});
test.after(async () => {
  app?.close();
  await h.stop();
});

const post = (url, body, token) =>
  app.request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
const login = async (account, role) => (await post("/api/auth/login", { email: account.email, password: h.PASSWORD, role })).body.accessToken;

// ── Audit trail ──────────────────────────────────────────────────────────

// The arguments of every `name(` call in `source`, split at top-level commas.
function callsOf(name, source) {
  const calls = [];
  for (const { index } of source.matchAll(new RegExp(`\\b${name}\\(`, "g"))) {
    const args = [""];
    let depth = 0;
    for (let i = index + name.length + 1; i < source.length; i++) {
      const c = source[i];
      if (depth === 0 && c === ")") break;
      if ("([{".includes(c)) depth++;
      if (")]}".includes(c)) depth--;
      if (depth === 0 && c === ",") args.push("");
      else args[args.length - 1] += c;
    }
    calls.push(args.map((a) => a.trim()));
  }
  return calls;
}

test("every event the code logs is one the database accepts", () => {
  const allowed = new Set(EventLog.schema.path("eventType").enumValues);
  const found = new Set();
  for (const dir of ["controllers", "routes", "services", "utils", "middleware"]) {
    for (const file of fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith(".js"))) {
      const source = fs.readFileSync(path.join(root, dir, file), "utf8");
      const types = [
        ...callsOf("logEvent", source).map((args) => args[2]),
        ...callsOf("EventLog.create", source).map((args) => args[0].match(/eventType:\s*([^,]+)/)?.[1]),
        ...(source.includes("const audit =") ? callsOf("audit", source).map((args) => args[1]) : []),
      ];
      // Values compared with (status === "failed" ? ... : ...) are not event names.
      for (const type of types) for (const [, value] of String(type).replace(/===\s*["']\w+["']/g, "").matchAll(/["']([a-z_]+)["']/g)) found.add(value);
    }
  }
  assert.ok(found.size >= 30, `only ${found.size} event names were found`);
  assert.deepEqual([...found].filter((type) => !allowed.has(type)), []);
});

test("an event the database refuses raises an alert that still carries the event", async () => {
  const userId = new mongoose.Types.ObjectId();
  const logs = await captureLogs(() => logEvent(userId, "Stockist", "no_such_event", { paymentId: "pay_x", amountPaise: 5000 }));
  assert.equal(logs.result, false);
  const [alert] = logs.named("audit.write_failed");
  assert.equal(alert.alert, true);
  assert.deepEqual(alert.entry.metadata, { paymentId: "pay_x", amountPaise: 5000 });
  assert.equal(alert.entry.userId, String(userId));
});

test("a passing database failure is retried and stored once; flushing waits for it", async () => {
  const userId = new mongoose.Types.ObjectId();
  const original = EventLog.create;
  let calls = 0;
  EventLog.create = async function (entry) {
    calls += 1;
    // Stored, but the answer is lost.
    if (calls === 1) { await original.call(EventLog, entry); throw new Error("connection reset"); }
    return original.call(EventLog, entry);
  };
  try {
    logEvent(userId, "User", "login_success");
    await flushEvents();
  } finally {
    EventLog.create = original;
  }
  assert.equal(calls, 2);
  assert.equal(await EventLog.countDocuments({ userId }), 1);
});

test("approving and declining a stockist records who did it", async () => {
  const admin = await h.makeOwner({ role: "admin" });
  const stockist = await h.makeStockist({ status: "processing", approved: false });
  const token = await login(admin, "medicalOwner");
  for (const [url, action] of [["approve", "approve"], ["decline", "decline"]]) {
    const res = await app.request(`/api/stockist/${stockist._id}/${url}`, { method: "PATCH", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const entry = await AdminAudit.findOne({ targetStockist: stockist._id, action }).lean();
    assert.equal(String(entry.actor), String(admin._id));
  }
});

test("deleting a stockist keeps what they paid and removes the rest", async () => {
  const stockist = await h.makeStockist({ registrationPaymentId: "pay_kept", registrationPaidAt: new Date() });
  await logEvent(stockist._id, "Stockist", "stockist_registration_paid", { paymentId: "pay_kept" });
  await logEvent(stockist._id, "Stockist", "login_success", { role: "stockist" });
  const token = await login(stockist, "stockist");
  await flushEvents();
  const res = await app.request("/api/auth/me", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await Stockist.findById(stockist._id), null);
  const kept = await EventLog.find({ userId: stockist._id }).sort({ eventType: 1 }).lean();
  assert.deepEqual(kept.map((e) => e.eventType), ["stockist_billing_closed", "stockist_registration_paid"]);
  assert.equal(kept[0].metadata.registrationPaymentId, "pay_kept");
  assert.ok(!JSON.stringify(kept).includes(stockist.email), "no contact detail is kept");
});

// ── Logging ──────────────────────────────────────────────────────────────

test("failed logins and denied requests are logged without credentials", async () => {
  const owner = await h.makeOwner();
  const logs = await captureLogs(async () => {
    await post("/api/auth/login", { email: owner.email, password: "Wrong-Password-1", role: "medicalOwner" });
    await app.request("/api/auth/me");
    await app.request("/api/admin/medicine-import/history", { headers: { Authorization: `Bearer ${await login(owner, "medicalOwner")}` } });
    await new Promise((r) => setTimeout(r, 50));
  });
  assert.equal(logs.named("security.login_failed")[0].reason, "invalid_credentials");
  const reasons = logs.named("security.auth_denied").map((e) => e.reason);
  assert.ok(reasons.includes("NO TOKEN") && reasons.includes("ADMIN ONLY"), String(reasons));
  assert.ok(!logs.text.includes(owner.email) && !logs.text.includes("Wrong-Password-1"));
  const [failed] = logs.named("security.login_failed");
  assert.ok(logs.named("http.request").some((e) => e.requestId === failed.requestId && e.status === 401));
});

test("the request id is made by the server and returned", async () => {
  const res = await app.request("/health", { headers: { "X-Request-Id": "forged" } });
  assert.match(res.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
  assert.equal(res.headers.get("x-powered-by"), null);
});

// ── Authentication ───────────────────────────────────────────────────────

test("a token signed with another algorithm is refused", async () => {
  const owner = await h.makeOwner();
  const payload = { userId: String(owner._id), role: "medical_owner", tv: 0 };
  const ask = async (algorithm) =>
    (await app.request("/api/auth/me", { headers: { Authorization: `Bearer ${jwt.sign(payload, process.env.JWT_SECRET, { algorithm })}` } })).status;
  assert.equal(await ask("HS256"), 200);
  assert.equal(await ask("HS512"), 401);
});

test("staff can look up their approval status by any real id", async () => {
  const staff = await h.insert(Staff, { fullName: "Test Staff", approvalStatus: "pending", workForName: "Test Stockist" });
  const res = await app.request(`/api/auth/staff-status/${staff._id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "pending");
  assert.equal((await app.request("/api/auth/staff-status/not-an-id")).status, 400);
});

// ── Health, shutdown, database ───────────────────────────────────────────

test("/ready follows the database, /health does not", async () => {
  assert.equal((await app.request("/ready")).status, 200);
  const offline = { readyState: 1, db: { admin: () => ({ command: () => new Promise(() => {}) }) } };
  const logs = await captureLogs(() => lifecycle.isReady(offline, 20));
  assert.equal(logs.result, false, "a database that does not answer is not ready");
  assert.equal(await lifecycle.isReady({ readyState: 0 }), false);
  assert.equal((await app.request("/health")).status, 200);
});

test("losing the database raises an alert", async () => {
  const connection = new EventEmitter();
  lifecycle.watchDatabase(connection);
  const logs = await captureLogs(() => { connection.emit("disconnected"); connection.emit("reconnected"); });
  assert.equal(logs.named("database.disconnected")[0].alert, true);
  assert.equal(logs.named("database.reconnected").length, 1);
});

test("shutdown finishes the running request, then events, then the database", async () => {
  const order = [];
  const http = require("node:http");
  const server = http.createServer((req, res) => setTimeout(() => { order.push("request"); res.end("ok"); }, 100));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const answer = fetch(`http://127.0.0.1:${server.address().port}/`).then((r) => r.text());
  await once(server, "request");
  let exits = 0;
  const shutdown = lifecycle.createShutdown({
    getServer: () => server,
    flush: async () => order.push("events"),
    closeDatabase: async () => order.push("database"),
    exit: (code) => { exits += 1; order.push(`exit ${code}`); },
  });
  try {
    await captureLogs(() => Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]));
    assert.equal(await answer, "ok");
    assert.deepEqual(order, ["request", "events", "database", "exit 0"]);
    assert.equal(exits, 1);
    assert.equal(await lifecycle.isReady(), false, "not ready while stopping");
  } finally {
    lifecycle.__test.reset();
  }
});

test("shutdown cuts endless connections and always ends", async () => {
  const http = require("node:http");
  const server = http.createServer((req, res) => res.write("stream"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stream = await fetch(`http://127.0.0.1:${server.address().port}/`);
  const codes = [];
  const options = { flush: async () => {}, closeDatabase: async () => {}, exit: (c) => codes.push(c), drainMs: 50, forceMs: 2000 };
  try {
    await captureLogs(() => lifecycle.createShutdown({ ...options, getServer: () => server })("SIGTERM"));
    await stream.text().catch(() => {});
    assert.deepEqual(codes, [0]);
    lifecycle.createShutdown({ ...options, getServer: () => null, flush: () => new Promise(() => {}), forceMs: 30 })("SIGTERM");
    await captureLogs(() => new Promise((r) => setTimeout(r, 80)));
    assert.deepEqual(codes, [0, 1]);
  } finally {
    lifecycle.__test.reset();
  }
});

test("a Razorpay call that gets no answer ends; the SDK has no limit of its own", async () => {
  const silent = net.createServer(() => {}).listen(0, "127.0.0.1");
  await once(silent, "listening");
  process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
  process.env.RAZORPAY_KEY_SECRET = "dummy";
  const { createRazorpay } = require("../config/razorpay");
  assert.equal(createRazorpay().api.rq.defaults.timeout, 30000);
  const client = createRazorpay(100);
  client.api.rq.defaults.baseURL = `http://127.0.0.1:${silent.address().port}`;
  const started = Date.now();
  // No statusCode: the payment code treats it as "outcome unknown".
  await assert.rejects(client.payments.fetch("pay_x"), (err) => !err.statusCode);
  assert.ok(Date.now() - started < 5000);
  silent.close();
});

test("production does not build indexes by itself; missing unique ones are found without changing anything", async () => {
  const saved = [mongoose.get("autoIndex"), mongoose.get("autoCreate")];
  try {
    assert.equal(indexes.applyIndexPolicy({ NODE_ENV: "production" }), false);
    assert.equal(indexes.applyIndexPolicy({}), false);
    assert.equal(indexes.applyIndexPolicy({ NODE_ENV: "production", DB_AUTO_INDEX: "1" }), true);
    assert.equal(indexes.applyIndexPolicy({ NODE_ENV: "development" }), true);
  } finally {
    mongoose.set("autoIndex", saved[0]);
    mongoose.set("autoCreate", saved[1]);
  }
  const Payment = require("../models/Payment");
  await Payment.init();
  await Payment.collection.dropIndex("razorpayPaymentId_1");
  const names = async () => (await Payment.collection.indexes()).map((i) => i.name);
  const before = await names();
  const logs = await captureLogs(() => indexes.reportMissingIndexes());
  assert.match(logs.named("database.unique_index_missing")[0].missing.join(), /Payment \{"razorpayPaymentId":1\}/);
  assert.deepEqual(await names(), before);
  // Duplicates are counted, and creating the index then fails without touching them.
  const key = { razorpayPaymentId: 1 };
  const rows = ["a", "b", "c", "d"].map((x, i) => ({ razorpayOrderId: `idx_${x}`, ...(i < 2 ? { razorpayPaymentId: "pay_same" } : {}) }));
  await Payment.collection.insertMany(rows);
  assert.equal(await indexes.duplicateCount(Payment, key), 1, "missing values are allowed by a sparse index");
  await assert.rejects(Payment.createIndexes(), { code: 11000 });
  assert.equal(await Payment.collection.countDocuments({ razorpayOrderId: /^idx_/ }), 4);
  await Payment.collection.deleteMany({ razorpayOrderId: /^idx_/ });
  assert.equal(await indexes.duplicateCount(Payment, key), 0);
  await Payment.createIndexes();
  assert.equal((await indexes.missingIndexes([Payment])).length, 0);
});

test("the real server starts on a clean environment, answers, and ignores .env when told to", async () => {
  const uri = `${mongoose.connection.client.s.url.replace(/\/meditrap_test.*/, "")}/meditrap_startup`;
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_ENV_FILE: "1", NODE_ENV: "production",
      MONGO_URI: uri, PORT: String(port), HOST: "127.0.0.1", JWT_SECRET: "a".repeat(40), JWT_REFRESH_SECRET: "b".repeat(40),
    },
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  try {
    const headers = { "X-Forwarded-Proto": "https" };
    let res;
    for (let i = 0; i < 100 && !res; i++) {
      await new Promise((r) => setTimeout(r, 200));
      res = await fetch(`http://127.0.0.1:${port}/ready`, { headers }).catch(() => null);
    }
    assert.equal(res?.status, 200, output);
    assert.doesNotMatch(output, /Loaded environment from/);
    assert.match(output, /database\.unique_index_missing/, "a new database has no indexes yet");
    assert.ok(!output.includes("a".repeat(40)));
  } finally {
    child.kill();
    await once(child, "exit");
  }
});
