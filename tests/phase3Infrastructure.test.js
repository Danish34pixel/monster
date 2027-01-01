// Phase 3: server configuration, exercised through the real application.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./helpers/mongoHarness");
const { startApp } = require("./helpers/appHarness");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

test.before(() => h.start([]));
test.after(h.stop);

async function withApp(env, run) {
  const app = await startApp(env);
  try {
    await run(app);
  } finally {
    app.close();
  }
}
const json = (value) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

// ── A. Body limit ────────────────────────────────────────────────────────

test("oversized JSON and form bodies are refused; ordinary ones are read", async () => {
  await withApp({ NODE_ENV: "production" }, async (app) => {
    const big = "x".repeat(2 * 1024 * 1024);
    assert.equal((await app.request("/api/auth/login", json({ email: big }))).status, 413);
    const form = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `email=${big}`,
    });
    assert.equal(form.status, 413);
    const account = await h.makeOwner();
    const ok = await app.request("/api/auth/login", json({
      email: account.email, password: h.PASSWORD, role: "medicalOwner",
    }));
    assert.equal(ok.status, 200);
    // A list at the largest size the schemas accept still fits.
    const list = await app.request("/api/company", json({
      name: "Large List", stockistNames: Array(1000).fill("A reasonably long stockist name here"),
    }));
    assert.notEqual(list.status, 413);
  });
});

// ── B. NODE_ENV ──────────────────────────────────────────────────────────

test("without NODE_ENV=development the server applies production rules", async () => {
  for (const env of [{ NODE_ENV: "production" }, {}, { NODE_ENV: "prod" }, { NODE_ENV: "Development" }]) {
    await withApp(env, async (app) => {
      const label = JSON.stringify(env);
      const plain = await app.request("/health", { https: false });
      assert.equal(plain.status, 426, label);
      const foreign = await app.request("/health", { headers: { Origin: "https://evil.example" } });
      assert.equal(foreign.headers.get("access-control-allow-origin"), null, label);
      const ours = await app.request("/health", { headers: { Origin: "https://app.example.test" } });
      assert.equal(ours.headers.get("access-control-allow-origin"), "https://app.example.test", label);
      assert.ok(ours.headers.get("strict-transport-security"), label);
    });
  }
});

test("development mode has to be asked for", async () => {
  await withApp({ NODE_ENV: "development" }, async (app) => {
    const res = await app.request("/health", { https: false, headers: { Origin: "http://192.168.1.5:8081" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "http://192.168.1.5:8081");
  });
});

test("required production settings are validated", () => {
  const { checkEnvironment } = require("../config/environment");
  const good = {
    NODE_ENV: "production", MONGO_URI: "mongodb://127.0.0.1/x", JWT_SECRET: "a".repeat(40),
    JWT_REFRESH_SECRET: "b".repeat(40), FRONTEND_URL: "https://meditrap.example", BACKEND_URL: "https://api.meditrap.example",
    RAZORPAY_WEBHOOK_SECRET: "s", RAZORPAY_KEY_ID: "k", RAZORPAY_KEY_SECRET: "k", CLOUDINARY_CLOUD_NAME: "c", CLOUDINARY_API_KEY: "c",
    CLOUDINARY_API_SECRET: "c", SMTP_USER: "m", SMTP_PASS: "m",
  };
  assert.deepEqual(checkEnvironment(good), { errors: [], deployProblems: [] });
  assert.equal(checkEnvironment({ ...good, MONGO_URI: "" }).errors.length, 1);
  assert.equal(checkEnvironment({ ...good, JWT_SECRET: "short" }).errors.length, 1);
  for (const [change, problem] of [
    [{ NODE_ENV: undefined }, /NODE_ENV is not set/],
    [{ NODE_ENV: "prod" }, /not a recognised value/],
    [{ FRONTEND_URL: "" }, /FRONTEND_URL/],
    [{ FRONTEND_URL: "http://meditrap.example" }, /https/],
    [{ RAZORPAY_WEBHOOK_SECRET: "" }, /WEBHOOK/],
    [{ DEBUG_API: "1" }, /DEBUG/],
    [{ RAZORPAY_KEY_SECRET: "" }, /RAZORPAY_KEY_SECRET/],
    [{ CLOUDINARY_API_SECRET: "" }, /CLOUDINARY/],
    [{ CLOUDINARY_DISABLED: "1" }, /CLOUDINARY/],
    [{ SMTP_PASS: "" }, /SMTP_PASS/],
    [{ USE_ETHEREAL: "true" }, /USE_ETHEREAL/],
    [{ ALLOW_LOCAL_ORIGINS: "1" }, /ALLOW_LOCAL_ORIGINS/],
    [{ ENFORCE_HTTPS: "0" }, /ENFORCE_HTTPS/],
    [{ JWT_REFRESH_SECRET: "a".repeat(40) }, /must be different/],
  ]) {
    assert.match(checkEnvironment({ ...good, ...change }).deployProblems.join("\n"), problem);
  }
});

test("preflight fails on a bad production environment", () => {
  const { spawnSync } = require("node:child_process");
  const base = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_ENV_FILE: "1", // never the real .env
    NODE_ENV: "production", MONGO_URI: "mongodb://127.0.0.1:1/x", JWT_SECRET: "a".repeat(40),
    JWT_REFRESH_SECRET: "b".repeat(40), FRONTEND_URL: "https://meditrap.example", BACKEND_URL: "https://api.meditrap.example",
    RAZORPAY_WEBHOOK_SECRET: "s", RAZORPAY_KEY_ID: "k", RAZORPAY_KEY_SECRET: "k", CLOUDINARY_CLOUD_NAME: "c", CLOUDINARY_API_KEY: "c",
    CLOUDINARY_API_SECRET: "c", SMTP_USER: "m", SMTP_PASS: "m",
  };
  const run = (env) => spawnSync(process.execPath, ["scripts/preflight.js"], { cwd: root, env }).status;
  assert.equal(run(base), 0);
  assert.equal(run({ ...base, NODE_ENV: "development" }), 1);
  assert.equal(run({ ...base, FRONTEND_URL: "" }), 1);
});

test("server and preflight load the same env file: config.env, else .env, replacing stale values", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "meditrap-env-"));
  const load = (env = {}) => {
    const script = `const r = require("./config/loadEnv").loadEnv({ dirs: [process.argv[1]] });
      console.log(JSON.stringify([r.path && require("path").basename(r.path), process.env.SAMPLE || null, r.existing.length]));`;
    const out = spawnSync(process.execPath, ["-e", script, dir], {
      cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    });
    return JSON.parse(out.stdout.trim());
  };
  try {
    assert.deepEqual(load(), [null, null, 0]);
    fs.writeFileSync(path.join(dir, ".env"), "SAMPLE=from-dotenv\n");
    assert.deepEqual(load(), [".env", "from-dotenv", 1]);
    assert.deepEqual(load({ SAMPLE: "stale" }), [".env", "from-dotenv", 1]);
    assert.deepEqual(load({ SAMPLE: "kept", NO_ENV_FILE: "1" }), [null, "kept", 0]);
    fs.writeFileSync(path.join(dir, "config.env"), "SAMPLE=from-config\n");
    assert.deepEqual(load(), ["config.env", "from-config", 2]);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
  for (const file of ["server.js", "scripts/preflight.js"]) assert.match(read(file), /= loadEnv\(\);/, file);
});

test("server.js validates the environment before loading the application", () => {
  const source = read("server.js");
  assert.ok(source.indexOf("checkEnvironment()") < source.indexOf('require("./app")'));
  assert.doesNotMatch(source, /app\.use\(|express\.json/, "configuration belongs in app.js, where it is tested");
});

// ── C. Debug routes ──────────────────────────────────────────────────────

const DEBUG = { DEBUG_TOKEN: "debug-token-for-tests", DEBUG_API: "1" };
const debugCall = (app) =>
  app.request("/api/debug/users", { headers: { "x-debug-token": DEBUG.DEBUG_TOKEN } });

test("debug routes do not exist in production, whatever else is set", async () => {
  for (const env of [{ NODE_ENV: "production" }, {}]) {
    await withApp({ ...env, ...DEBUG }, async (app) => {
      assert.equal((await debugCall(app)).status, 404, JSON.stringify(env));
    });
  }
});

test("the development debug listing returns no hashes, secrets or personal details", async () => {
  await h.makeOwner({ resetPasswordToken: "reset-hash-value" });
  await withApp({ NODE_ENV: "development", ...DEBUG }, async (app) => {
    assert.equal((await app.request("/api/debug/users", { headers: { "x-debug-token": "wrong" } })).status, 403);
    const res = await debugCall(app);
    assert.equal(res.status, 200);
    assert.ok(res.body.sample.length > 0);
    assert.doesNotMatch(JSON.stringify(res.body), /\$2[aby]\$|reset-hash-value|@example\.com|LIC-/);
  });
});

// ── D. Private uploads ───────────────────────────────────────────────────

test("/uploads serves no private document, and ordinary media still loads", async () => {
  const dir = path.join(root, "uploads");
  fs.mkdirSync(path.join(dir, "imports"), { recursive: true });
  const stamp = `p3test-${process.pid}`;
  const open = `image-${stamp}.png`;
  const hidden = [
    `aadharCard-${stamp}.png`, `aadharImage-${stamp}.pdf`, `drugLicenseImage-${stamp}.png`,
    `licenseImage-${stamp}.png`, `personalPhoto-${stamp}.png`, `profileImage-${stamp}.png`,
    `photo-${stamp}.png`, `document-${stamp}.pdf`, `imports/import-${stamp}.csv`,
  ];
  const files = [open, ...hidden];
  for (const f of files) fs.writeFileSync(path.join(dir, f), "private-test-data");
  try {
    await withApp({ NODE_ENV: "production" }, async (app) => {
      assert.equal((await app.request(`/uploads/${open}`)).status, 200);
      const tricks = [
        `AADHARCARD-${stamp}.png`, `%61adharCard-${stamp}.png`, `imports%2Fimport-${stamp}.csv`,
        `x%2F..%2Fimports%2Fimport-${stamp}.csv`, `imports%5Cimport-${stamp}.csv`,
      ];
      for (const f of [...hidden, ...tricks]) {
        const res = await app.request(`/uploads/${f}`);
        assert.equal(res.status, 404, f);
        assert.doesNotMatch(JSON.stringify(res.body), /private-test-data/, f);
      }
    });
  } finally {
    for (const f of files) fs.rmSync(path.join(dir, f), { force: true });
  }
});

test("a stockist image is reachable only through the API, by those allowed", async () => {
  const mine = await h.makeStockist({ licenseImageUrl: "https://cdn.example.test/licence.png" });
  const owner = await h.makeOwner();
  await withApp({ NODE_ENV: "production" }, async (app) => {
    const as = async (account, role) => {
      const login = await app.request("/api/auth/login", json({ email: account.email, password: h.PASSWORD, role }));
      return app.request(`/api/stockist/${mine._id}`, {
        headers: { Authorization: `Bearer ${login.body.accessToken}` },
      });
    };
    assert.equal((await as(mine, "stockist")).body.data.licenseImageUrl, mine.licenseImageUrl);
    assert.equal((await as(owner, "medicalOwner")).body.data.licenseImageUrl, undefined);
    assert.equal((await app.request(`/api/stockist/${mine._id}`)).status, 401);
  });
});
