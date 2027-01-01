// Phase 4 regression tests (O-05, O-10, O-11, O-12, O-14). Throwaway local
// MongoDB, synthetic accounts and files; Cloudinary and mail are replaced.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./helpers/mongoHarness");
const { startApp } = require("./helpers/appHarness");

const uploaded = [];
let cloudFails = false;
const cloudPath = require.resolve("../config/cloudinary");
require.cache[cloudPath] = {
  id: cloudPath, filename: cloudPath, loaded: true,
  exports: {
    uploadToCloudinary: async (file) => {
      if (cloudFails) throw new Error("synthetic storage failure");
      uploaded.push(path.basename(file.path));
      const url = `https://cdn.example.test/${uploaded.length}`;
      return { url, secure_url: url, public_id: `p${uploaded.length}` };
    },
    deleteFromCloudinary: async () => true,
  },
};

const Stockist = require("../models/Stockist");
const User = require("../models/User");
const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");

const DIR = path.join(__dirname, "..", "uploads");
// Temporary names of the fields used here; other test files use other fields.
const TEMP = /^(image|aadharCard|aadharImage|personalPhoto|photo)-\d+-\d+\./;
const onDisk = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => TEMP.test(f)) : []);
const settle = () => new Promise((r) => setTimeout(r, 200));

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0"), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([36, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
const ftyp = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(4), Buffer.from(`${brand}isom`), Buffer.alloc(64)]);
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200)]);
const HTML = Buffer.from("<html><script>alert(1)</script></html>");

let app;
test.before(async () => {
  await h.start([]); // the database; requests go to the real application
  app = await startApp({ NODE_ENV: "production" });
});
test.after(async () => {
  // A failed setup must still stop the database, or the run never ends.
  app?.close();
  await h.stop();
});

const json = (body, token) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});
const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

// ── O-05 ─────────────────────────────────────────────────────────────────

const status = async (token) => (await app.request("/api/stockist-payment/status", bearer(token))).status;
const raw = (Model, id) => Model.collection.findOne({ _id: id });

async function resetTokenFor(Model, id) {
  const doc = await Model.findById(id);
  const token = doc.generatePasswordResetToken();
  await doc.save({ validateModifiedOnly: true });
  return token;
}

const NEW_PASSWORD = "Brand-New-Pass-7";
const RESETS = {
  "reset link API": (account, token) =>
    app.request(`/api/auth/reset-password/${token}`, json({ password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD })),
  "legacy body API": (account, token) =>
    app.request("/api/auth/reset-password", json({ token, email: account.email, newPassword: NEW_PASSWORD })),
  "server-rendered page": (account, token) =>
    app.request(`/reset-password/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }).toString(),
    }),
};

for (const [label, reset] of Object.entries(RESETS)) {
  test(`O-05: ${label} ends earlier payment tokens, and only that stockist's`, async () => {
    const account = await h.makeStockist();
    const other = await h.makeStockist();
    const before = issueStockistPaymentToken(account);
    const theirs = issueStockistPaymentToken(other);
    assert.equal(await status(before), 200);

    const res = await reset(account, await resetTokenFor(Stockist, account._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));

    assert.equal(await status(before), 401);
    assert.equal(await status(theirs), 200);
    assert.equal(await status(issueStockistPaymentToken(await Stockist.findById(account._id))), 200);
    assert.equal((await raw(Stockist, other._id)).paymentTokenVersion, undefined);
  });
}

test("O-05: logging in with the new password issues a working payment token", async () => {
  process.env.STOCKIST_PAYMENTS_ENABLED = "true"; // login issues the token only then
  try {
    const account = await h.makeStockist({ maintenanceRequired: true, registrationFeeStatus: "unpaid" });
    await RESETS["reset link API"](account, await resetTokenFor(Stockist, account._id));
    const res = await app.request("/api/auth/login", json({ email: account.email, password: NEW_PASSWORD, role: "stockist" }));
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(await status(res.body.paymentToken), 200);
  } finally {
    delete process.env.STOCKIST_PAYMENTS_ENABLED;
  }
});

test("O-05: only a reset revokes; using tokens writes nothing; other accounts gain no field", async () => {
  const account = await h.makeStockist();
  const token = issueStockistPaymentToken(account);
  const stored = await raw(Stockist, account._id);
  assert.equal(await status(token), 200);
  assert.deepEqual(await raw(Stockist, account._id), stored);

  // Session sign-outs (logout, refund withholding) behave as before.
  await Stockist.updateOne({ _id: account._id }, { $inc: { tokenVersion: 1 } });
  assert.equal(await status(token), 200);

  // Saving an existing record for another reason adds nothing.
  const doc = await Stockist.findById(account._id);
  doc.name = "Renamed Test Stockist";
  await doc.save({ validateModifiedOnly: true });
  assert.equal("paymentTokenVersion" in (await raw(Stockist, account._id)), false);

  const owner = await h.makeOwner();
  const res = await RESETS["reset link API"](owner, await resetTokenFor(User, owner._id));
  assert.equal(res.status, 200);
  assert.equal("paymentTokenVersion" in (await raw(User, owner._id)), false);

  await Stockist.collection.deleteOne({ _id: account._id });
  assert.equal(await status(token), 401);
});

// ── O-10 ─────────────────────────────────────────────────────────────────

async function withApp(env, run) {
  const other = await startApp(env);
  try {
    await run(other);
  } finally {
    other.close();
  }
}
const allowOrigin = async (target, origin, method = "GET") =>
  (await target.request("/health", { method, headers: { Origin: origin } })).headers.get("access-control-allow-origin");

const LOCAL = [
  "http://localhost:5173", "http://localhost:8081", "http://localhost:19000", "http://localhost:19006",
  "http://10.0.2.2:5000", "http://127.0.0.1:3000", "http://[::1]:3000", "https://localhost",
];
const WEB = ["https://app.example.test", "https://www.example.test", "https://localhost.example.test"];

test("O-10: production refuses local origins, even configured ones, and keeps the web origins", async () => {
  const env = { FRONTEND_URL: "http://localhost:5173", FRONTEND_URLS: [...LOCAL, ...WEB].join(",") };
  for (const mode of [{ NODE_ENV: "production" }, {}]) {
    await withApp({ ...env, ...mode }, async (target) => {
      for (const origin of LOCAL) {
        assert.equal(await allowOrigin(target, origin), null, origin);
        assert.equal(await allowOrigin(target, origin, "OPTIONS"), null, origin);
        assert.equal(global.__ALLOWED_ORIGINS__.includes(origin), false, origin);
      }
      for (const origin of WEB) assert.equal(await allowOrigin(target, origin), origin);
      // Native apps and server calls send no Origin.
      assert.equal((await target.request("/health")).status, 200);
    });
  }
});

test("O-10: with nothing configured, production allows no browser origin", async () => {
  await withApp({ NODE_ENV: "production", FRONTEND_URL: "" }, async (target) => {
    assert.equal(await allowOrigin(target, "http://localhost:5173"), null);
  });
});

test("O-10: ALLOW_LOCAL_ORIGINS=1 allows only the two local dev servers and no debug routes", async () => {
  await withApp({ NODE_ENV: "production", ALLOW_LOCAL_ORIGINS: "1" }, async (target) => {
    const allowed = ["http://localhost:5173", "http://localhost:8081"];
    for (const origin of LOCAL) {
      const expected = allowed.includes(origin) ? origin : null;
      assert.equal(await allowOrigin(target, origin), expected, origin);
      assert.equal(await allowOrigin(target, origin, "OPTIONS"), expected, origin);
    }
    assert.equal((await target.request("/api/debug/users")).status, 404);
  });
});

test("O-10: development still allows local origins", async () => {
  await withApp({ NODE_ENV: "development" }, async (target) => {
    for (const origin of LOCAL) assert.equal(await allowOrigin(target, origin), origin);
  });
});

// ── O-14 ─────────────────────────────────────────────────────────────────

test("O-14: only an https-only X-Forwarded-Proto is accepted", async () => {
  const get = async (value) =>
    (await app.request("/health", { https: false, headers: value === undefined ? {} : { "X-Forwarded-Proto": value } })).status;
  for (const ok of ["https", "HTTPS", " https ", "https, https"]) assert.equal(await get(ok), 200, ok);
  for (const bad of [undefined, "", "http", "https,http", "http,https", "nothttps", "httpsx", "http;https", "https,"]) {
    assert.equal(await get(bad), 426, String(bad));
  }
});

test("O-14: the documented switches still turn enforcement off", async () => {
  for (const env of [{ NODE_ENV: "development" }, { NODE_ENV: "production", ENFORCE_HTTPS: "0" }]) {
    await withApp(env, async (target) => {
      assert.equal((await target.request("/health", { https: false })).status, 200);
    });
  }
});

// ── O-11 ─────────────────────────────────────────────────────────────────

const png = (field) => [field, PNG, "a.png", "image/png"];
async function post(url, files, { token, fields = {} } = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const [field, data, name, type] of files) form.append(field, new Blob([data], { type }), name);
  const before = new Set(onDisk());
  const res = await app.request(url, { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: form });
  await settle(); // deletion is asynchronous
  return { ...res, left: onDisk().filter((f) => !before.has(f)) };
}

let n = 0;
const staffFields = (extra = {}) => ({
  fullName: "Test Staff", contact: "9999999999", address: "1 Test Street",
  email: `staff-${process.pid}-${++n}@example.com`, password: "Staff-Pass-123",
  workForType: "stockist", workForName: "Test Stockist", ...extra,
});
const buyerFields = () => ({
  fullName: "Test Buyer", address: "1 Test Street", contactNo: "9999999999",
  email: `buyer-${process.pid}-${++n}@example.com`, password: "Buyer-Pass-123",
});
const both = () => [png("image"), png("aadharCard")];

async function adminToken() {
  const admin = await h.makeOwner({ role: "admin" });
  return (await h_login(admin, "medicalOwner")).accessToken;
}
async function h_login(account, role) {
  const res = await app.request("/api/auth/login", json({ email: account.email, password: h.PASSWORD, role }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test("O-11: every kind of rejection removes all of that request's files and nothing else", async () => {
  fs.mkdirSync(DIR, { recursive: true });
  const keep = path.join(DIR, `aadharCard-1-${process.pid}.png`);
  fs.writeFileSync(keep, "earlier upload");
  try {
    await h.makeStockist();
    const taken = staffFields();
    const existing = await h.insert(require("../models/Staff"), { fullName: "Old", email: taken.email });
    assert.ok(existing);
    const owner = await h.makeOwner();
    const token = (await h_login(owner, "medicalOwner")).accessToken;

    const cases = [
      ["missing file", 400, () => post("/api/auth/staff-signup", [png("image")], { fields: staffFields() })],
      ["one bad content", 400, () => post("/api/auth/staff-signup", [png("image"), ["aadharCard", EXE, "b.png", "image/png"]], { fields: staffFields() })],
      ["bad extension after a good file", 400, () => post("/api/auth/staff-signup", [png("image"), ["aadharCard", HTML, "b.html", "text/html"]], { fields: staffFields() })],
      ["missing field", 400, () => post("/api/auth/staff-signup", both(), { fields: staffFields({ fullName: "" }) })],
      ["duplicate email", 409, () => post("/api/auth/staff-signup", both(), { fields: taken })],
      ["unknown workplace", 400, () => post("/api/auth/staff-signup", both(), { fields: staffFields({ workForName: "Nobody" }) })],
      ["invalid purchaser payload", 400, () => post("/api/auth/purchaser-signup", [png("aadharImage"), png("personalPhoto")], { fields: { fullName: "x" } })],
      ["staff route, wrong role", 403, () => post("/api/staff", both(), { token, fields: staffFields() })],
    ];
    for (const [label, expected, run] of cases) {
      const res = await run();
      assert.equal(res.status, expected, `${label}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(res.left, [], label);
    }

    cloudFails = true;
    const failed = await post("/api/auth/staff-signup", both(), { fields: staffFields() });
    cloudFails = false;
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.left, []);

    assert.equal(fs.readFileSync(keep, "utf8"), "earlier upload");
  } finally {
    cloudFails = false;
    fs.rmSync(keep, { force: true });
  }
});

test("O-11: accepted signups still work", async () => {
  await h.makeStockist();
  const staff = await post("/api/auth/staff-signup", both(), { fields: staffFields() });
  assert.equal(staff.status, 201, JSON.stringify(staff.body));
  const buyer = await post("/api/auth/purchaser-signup", [png("aadharImage"), png("personalPhoto")], { fields: buyerFields() });
  assert.equal(buyer.status, 201, JSON.stringify(buyer.body));
  // Accepted uploads are removed once answered too (BE-10).
  assert.deepEqual([...staff.left, ...buyer.left], []);
});

// ── O-12 ─────────────────────────────────────────────────────────────────

test("O-12: real images and videos are accepted as adverts", async () => {
  const token = await adminToken();
  const stockist = await h.makeStockist();
  const fields = { title: "T", description: "D", stockists: JSON.stringify([String(stockist._id)]) };
  for (const [data, name, type] of [
    [JPEG, "a.jpg", "image/jpeg"], [JPEG, "a.JPEG", "image/jpeg"], [PNG, "a.png", "image/png"], [WEBP, "a.webp", "image/webp"],
    [ftyp("isom"), "a.mp4", "video/mp4"], [ftyp("mp42"), "a.mp4", "video/mp4"], [ftyp("M4V "), "a.mp4", "video/mp4"],
    [ftyp("qt  "), "a.mov", "video/quicktime"], [ftyp("qt  "), "a.mp4", "video/mp4"],
  ]) {
    const res = await post("/api/ads", [["image", data, name, type]], { token, fields });
    assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.left, [], name);
  }
});

test("O-12: disguised files are refused, never stored and removed", async () => {
  const token = await adminToken();
  const stockist = await h.makeStockist();
  const fields = { title: "T", description: "D", stockists: JSON.stringify([String(stockist._id)]) };
  const count = uploaded.length;
  for (const [data, name, type] of [
    [EXE, "a.jpg", "image/jpeg"], [HTML, "a.png", "image/png"], [HTML, "a.mp4", "video/mp4"],
    [PNG, "a.jpg", "image/jpeg"], [PNG, "a.mp4", "video/mp4"], [ftyp("isom"), "a.jpg", "image/jpeg"],
    [ftyp("heic"), "a.mov", "video/quicktime"], [Buffer.alloc(0), "a.webp", "image/webp"],
  ]) {
    const res = await post("/api/ads", [["image", data, name, type]], { token, fields });
    assert.equal(res.status, 400, `${name}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.message, /Invalid file content/);
    assert.deepEqual(res.left, [], name);
  }
  assert.equal(uploaded.length, count);
});
