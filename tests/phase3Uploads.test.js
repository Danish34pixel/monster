// Phase 3: stockist image uploads. Cloudinary is replaced; files are real.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./helpers/mongoHarness");

const uploaded = [];
const cloudPath = require.resolve("../config/cloudinary");
require.cache[cloudPath] = {
  id: cloudPath, filename: cloudPath, loaded: true,
  exports: {
    uploadToCloudinary: async (file, folder) => {
      uploaded.push({ folder, name: path.basename(file.path), mimetype: file.mimetype });
      return { url: `https://cdn.example.test/${uploaded.length}`, public_id: `p${uploaded.length}` };
    },
    deleteFromCloudinary: async () => true,
  },
};

const DIR = path.join(__dirname, "..", "uploads");
// Only this route's temporary files: other test files run in parallel and
// write their own fixtures into the same directory.
const TEMP = /^(profileImage|drugLicenseImage|licenseImage)-\d+-\d+\./;
const onDisk = () => new Set(fs.readdirSync(DIR).filter((f) => TEMP.test(f)));
let server;
let base;

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0"), Buffer.alloc(32)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([36, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200)]);

test.before(async () => {
  await h.start([["/api/auth", require("../routes/auth")]]);
  // Mounted on its own app: multipart bodies need no JSON parser.
  const express = require("express");
  const app = express();
  app.use("/api/stockist", require("../routes/stockist"));
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/stockist`;
});
test.after(async () => {
  server.closeAllConnections();
  server.close();
  await h.stop();
});

async function post(route, files, { token, fields = {} } = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const [field, data, name, type] of files) form.append(field, new Blob([data], { type }), name);
  const before = onDisk();
  const res = await fetch(base + route, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  // Cleanup runs when the response finishes.
  await new Promise((r) => setTimeout(r, 150));
  const left = [...onDisk()].filter((f) => !before.has(f));
  return { status: res.status, body, left };
}

let n = 0;
const fields = () => ({ name: `Upload Stockist ${++n}`, phone: `90000${String(n).padStart(5, "0")}` });
const register = (files) => post("/register", files, { fields: fields() });
const stockistToken = async () => (await h.login(await h.makeStockist(), "stockist")).accessToken;

test("JPEG, PNG and WebP are accepted and no temporary file remains", async () => {
  for (const [data, name, type] of [[JPEG, "a.jpg", "image/jpeg"], [JPEG, "a.JPEG", "image/jpeg"], [PNG, "a.png", "image/png"], [WEBP, "a.webp", "image/webp"]]) {
    const res = await register([["profileImage", data, name, type], ["drugLicenseImage", data, name, type]]);
    assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.left, [], name);
  }
});

test("anything else is refused and removed, on every upload route", async () => {
  const token = await stockistToken();
  const bad = [
    [PDF, "a.pdf", "application/pdf"],
    [SVG, "a.svg", "image/svg+xml"],
    [SVG, "a.png", "image/png"],
    [EXE, "a.exe", "application/octet-stream"],
    [EXE, "a.jpg", "image/jpeg"],
    [Buffer.from("<html></html>"), "a.webp", "image/webp"],
    [PNG, "a.jpg", "image/jpeg"], // content does not match the name
  ];
  const routes = [["/register", "profileImage"], ["/upload-profile", "profileImage"], ["/upload-license", "licenseImage"]];
  const count = uploaded.length;
  for (const [route, field] of routes) {
    for (const [data, name, type] of bad) {
      const res = await post(route, [[field, data, name, type]], { token, fields: route === "/register" ? fields() : {} });
      assert.equal(res.status, 400, `${route} ${name} ${type}: ${res.status}`);
      assert.deepEqual(res.left, [], `${route} ${name}`);
    }
  }
  assert.equal(uploaded.length, count);
});

test("one bad file rejects the request and removes the good one too", async () => {
  const res = await register([["profileImage", PNG, "a.png", "image/png"], ["drugLicenseImage", EXE, "b.png", "image/png"]]);
  assert.equal(res.status, 400);
  assert.deepEqual(res.left, []);
});

test("images over 5 MB are refused", async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
  const res = await register([["profileImage", big, "a.png", "image/png"]]);
  assert.equal(res.status, 400);
  assert.match(res.body.message, /5MB/);
  assert.deepEqual(res.left, []);
  const under = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024 - PNG.length)]);
  assert.equal((await register([["profileImage", under, "a.png", "image/png"]])).status, 201);
});

test("the stored name is generated by the server", async () => {
  const count = uploaded.length;
  const res = await register([["profileImage", PNG, "../../..\\evil name.PNG", "image/png"]]);
  assert.equal(res.status, 201);
  assert.match(uploaded[count].name, /^profileImage-\d+-\d+\.png$/);
});

test("only stockists and admins can use the standalone upload routes", async () => {
  const file = [["profileImage", PNG, "a.png", "image/png"]];
  assert.equal((await post("/upload-profile", file)).status, 401);
  const owner = await h.makeOwner();
  const { accessToken } = await h.login(owner, "medicalOwner");
  const res = await post("/upload-profile", file, { token: accessToken });
  assert.equal(res.status, 403);
  assert.deepEqual(res.left, []);
  assert.equal((await post("/upload-profile", file, { token: await stockistToken() })).status, 200);
});

test("standalone uploads are rate limited per account", async () => {
  const token = await stockistToken();
  let status;
  for (let i = 0; i < 21; i++) {
    status = (await post("/upload-profile", [["profileImage", PNG, "a.png", "image/png"]], { token })).status;
  }
  assert.equal(status, 429);
});

// BE-10: the medical-owner signup stores its licence in cloud storage, so the
// temporary copy goes once the request is answered. Older files are not touched.
test("an accepted medical-owner signup leaves no temporary licence file", async () => {
  const earlier = path.join(DIR, `drugLicenseImage-1-${process.pid}.png`);
  fs.writeFileSync(earlier, "earlier upload");
  try {
    const form = new FormData();
    const owner = {
      medicalName: "Synthetic Medical", ownerName: "Owner", address: "1 Test Street", contactNo: "9999999999",
      email: `upload-${process.pid}@example.com`, drugLicenseNo: `UP-${process.pid}`, password: "Upload-Pass-123",
    };
    for (const [k, v] of Object.entries(owner)) form.append(k, v);
    form.append("drugLicenseImage", new Blob([PNG], { type: "image/png" }), "licence.png");
    const before = onDisk();
    const res = await fetch(new URL("/api/auth/signup", (await h.stream("/api/auth/me")).url), { method: "POST", body: form });
    assert.equal(res.status, 201, await res.clone().text());
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([...onDisk()].filter((f) => !before.has(f)), []);
    assert.equal(fs.readFileSync(earlier, "utf8"), "earlier upload");
  } finally {
    fs.rmSync(earlier, { force: true });
  }
});
