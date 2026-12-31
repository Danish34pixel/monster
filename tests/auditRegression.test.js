// Regressions for the December 2026 audit. No database and no network.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startApp } = require("./helpers/appHarness");
const Company = require("../models/Company");
const Medicine = require("../models/Medicine");
const { isValidPlanKey, getPlan } = require("../config/subscriptionPlans");
const { staffCreateSchema, signupSchema } = require("../validation/schemas");

let api;
const seen = [];
const chain = (filter) => {
  const q = {
    select: () => q, sort: () => q, populate: () => q,
    skip: (n) => (seen.push({ filter, skip: n }), q),
    limit: (n) => ((seen[seen.length - 1].limit = n), q),
    lean: async () => [],
  };
  return q;
};

before(async () => {
  for (const Model of [Company, Medicine]) {
    Model.countDocuments = async () => 0;
    Model.find = chain;
  }
  api = await startApp({ NODE_ENV: "test" });
});
after(() => api.close());

const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body });

test("only real plan names are plans", () => {
  for (const key of ["toString", "__proto__", "constructor", "hasOwnProperty", "free", ["monthly"]]) {
    assert.equal(isValidPlanKey(key), false, String(key));
    assert.equal(getPlan(key), null, String(key));
  }
  assert.equal(getPlan("monthly").amount, 30000);
});

test("API and reset responses are never stored", async () => {
  for (const url of ["/api/payment/plans", "/api/auth/me", "/reset-password/abc"]) {
    assert.equal((await api.request(url)).headers.get("cache-control"), "no-store", url);
  }
});

test("an unreadable body is a 400 that says nothing about the server", async () => {
  const res = await api.request("/api/auth/login", json("{not json"));
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { success: false, message: "Invalid request" });
});

test("stockist registration refuses a password that login would refuse", async () => {
  const res = await api.request("/api/stockist/register", json(JSON.stringify({ name: "Short", phone: "9000000000", password: "1234567" })));
  assert.equal(res.status, 400);
  assert.match(res.body.message, /8 to 128/);
});

test("staff passwords follow the login rule, and licence links are web addresses", () => {
  const staff = { fullName: "Staff One", contact: "9000000000" };
  assert.equal(staffCreateSchema.safeParse({ ...staff, password: "1234567" }).success, false);
  assert.equal(staffCreateSchema.safeParse({ ...staff, password: "12345678" }).success, true);
  assert.equal(staffCreateSchema.safeParse({ ...staff, password: "" }).success, true);

  const owner = { medicalName: "Med", ownerName: "Own", address: "1 Road Street", email: "a@b.in", contactNo: "9000000000", drugLicenseNo: "DL-1", password: "12345678" };
  for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"]) {
    assert.equal(signupSchema.safeParse({ ...owner, drugLicenseImage: url }).success, false, url);
  }
  assert.equal(signupSchema.safeParse({ ...owner, drugLicenseImage: "https://example.com/a.png" }).success, true);
});

test("stockist filtering keeps page and limit inside bounds", async () => {
  const id = "507f1f77bcf86cd799439011";
  for (const url of ["/api/medicine", "/api/company"]) {
    seen.length = 0;
    assert.equal((await api.request(`${url}?stockist=${id}&page=-5&limit=999999`)).status, 200, url);
    assert.equal(seen[0].skip, 0);
    assert.equal(seen[0].limit, 1000);
    assert.equal(String(seen[0].filter.stockists), id);
    assert.equal((await api.request(`${url}?stockist=nope`)).status, 400, url);
  }
});

test("login and profile answers carry no identity documents", async () => {
  const src = require("node:fs").readFileSync(require.resolve("../routes/auth.js"), "utf8");
  const body = src.match(/function sanitizeUser\(userDoc, role\) \{[\s\S]*?\n\}/)[0];
  const sanitizeUser = new Function(`${body}; return sanitizeUser;`)();
  const out = sanitizeUser({ fullName: "A", photo: "p", password: "x", aadharNo: "1", aadharImage: "u", aadharCard: "u", aadharPublicId: "i", imagePublicId: "i" }, "purchaser");
  assert.deepEqual(Object.keys(out).sort(), ["fullName", "photo", "role"]);
});
