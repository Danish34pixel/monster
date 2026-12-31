// Phase 3: authorization, data exposure and abuse limits.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/mongoHarness");

const Stockist = require("../models/Stockist");
const Staff = require("../models/Staff");
const PurchaseCardRequest = require("../models/PurchaseCardRequest");
const UrgentRequest = require("../models/UrgentRequest");
const UrgentRequestMessage = require("../models/UrgentRequestMessage");
const Demand = require("../models/Demand");
const SupplierDemand = require("../models/SupplierDemand");
const Medicine = require("../models/Medicine");
const Company = require("../models/Company");

test.before(async () => {
  await h.start([
    ["/api/auth", require("../routes/auth")],
    ["/api/stockist", require("../routes/stockist")],
    ["/api/purchasing-card", require("../routes/purchasingCard")],
    ["/api/urgent-request", require("../routes/urgentRequest")],
    ["/api/demand", require("../routes/demand")],
    ["/api/medicine", require("../routes/medicine")],
    ["/api/company", require("../routes/company")],
  ]);
});
test.after(h.stop);

const ownerSession = async (extra) => {
  const account = await h.makeOwner(extra);
  return { account, token: (await h.login(account, "medicalOwner")).accessToken };
};
const stockistSession = async (extra) => {
  const account = await h.makeStockist(extra);
  return { account, token: (await h.login(account, "stockist")).accessToken };
};

// ── Stockist profile (object-level authorization) ────────────────────────

test("another account cannot read a stockist's licence document", async () => {
  const target = await h.makeStockist({ licenseImageUrl: "https://example.test/licence.pdf" });
  const owner = await ownerSession();
  const res = await h.call("GET", `/api/stockist/${target._id}`, { token: owner.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.licenseImageUrl, undefined);
  assert.equal(res.body.data.phone, target.phone);
  assert.equal(res.body.data.name, target.name);
});

test("a stockist still reads their own licence document", async () => {
  const me = await stockistSession({ licenseImageUrl: "https://example.test/own.pdf" });
  const res = await h.call("GET", `/api/stockist/${me.account._id}`, { token: me.token });
  assert.equal(res.body.data.licenseImageUrl, "https://example.test/own.pdf");
});

test("unapproved and declined stockists are hidden from other accounts", async () => {
  const owner = await ownerSession();
  for (const status of ["pending", "declined"]) {
    const target = await h.makeStockist({ status, approved: false });
    const res = await h.call("GET", `/api/stockist/${target._id}`, { token: owner.token });
    assert.equal(res.status, 404, status);
  }
});

test("public medicine search does not publish stockist email addresses", async () => {
  await h.makeStockist({ medicines: ["Zetacillin"] });
  for (const name of ["Zetacillin", "Nothing-matches-this"]) {
    const res = await h.call("GET", `/api/stockist/by-medicine?name=${name}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.data.length > 0);
    assert.ok(res.body.data.every((s) => s.email === undefined), name);
    assert.ok(res.body.data.every((s) => s.name), name);
  }
});

// ── Regex injection in workplace lookup ──────────────────────────────────

async function staffSignup(workForName, type = "stockist") {
  // The workplace is resolved after upload, so the lookup is tested directly.
  const { resolveStaffWorkplaceFromPayload } = require("../routes/auth").__test;
  return resolveStaffWorkplaceFromPayload({ workForType: type, workForName });
}

test("a regex pattern cannot be used to pick a workplace at staff signup", async () => {
  await h.makeStockist({ name: "Regex Target Traders" });
  for (const pattern of [".*", "Regex.*", "(R+)+$", "^"]) {
    await assert.rejects(staffSignup(pattern), /not found/, pattern);
  }
  await ownerSession();
  await assert.rejects(staffSignup(".*", "medical"), /not found/);
});

test("an exact workplace name still resolves, including punctuation", async () => {
  const s = await h.makeStockist({ name: "A.B. Traders (Delhi)" });
  const found = await staffSignup("a.b. traders (delhi)");
  assert.equal(String(found.workForId), String(s._id));
});

test("staff creation does not treat the workplace name as a pattern", async () => {
  await h.makeStockist({ name: "Another Wholesaler" });
  const { resolveWorkplace } = require("../controllers/staffController").__test;
  await assert.rejects(
    resolveWorkplace({ workForType: "stockist", workForName: ".*" }, { role: "admin" }),
    /not found/,
  );
});

// ── Purchasing card requests ─────────────────────────────────────────────

const threeStockists = async (extra) =>
  Promise.all([1, 2, 3].map(() => h.makeStockist(extra)));
const cardRequest = (token, stockists) =>
  h.call("POST", "/api/purchasing-card/request", {
    token,
    body: { stockistIds: stockists.map((s) => String(s._id || s)) },
  });

test("a purchasing card request can only name approved stockists", async () => {
  const owner = await ownerSession();
  const good = await threeStockists();
  const pending = await h.makeStockist({ status: "pending", approved: false });
  const res = await cardRequest(owner.token, [good[0], good[1], pending]);
  assert.equal(res.status, 400);
});

test("a purchasing card request cannot mail an unlimited number of stockists", async () => {
  const owner = await ownerSession();
  const many = [];
  for (let i = 0; i < 51; i++) many.push(await h.makeStockist());
  const before = h.sentMail.length;
  const res = await cardRequest(owner.token, many);
  assert.equal(res.status, 400);
  assert.equal(h.sentMail.length, before);
});

test("repeated ids are collapsed and do not satisfy the three stockist minimum", async () => {
  const owner = await ownerSession();
  const [a, b, c] = await threeStockists();
  assert.equal((await cardRequest(owner.token, [a, a, a])).status, 400);
  const before = h.sentMail.length;
  const ok = await cardRequest(owner.token, [a, b, c, c, c]);
  assert.equal(ok.status, 200);
  assert.equal(h.sentMail.length - before, 3);
  const doc = await PurchaseCardRequest.findById(ok.body.requestId).lean();
  assert.equal(doc.approvalTokens.length, 3);
});

test("account names are escaped in the approval email", async () => {
  const owner = await ownerSession({ medicalName: '<a href="https://evil.example">Click</a>' });
  const before = h.sentMail.length;
  assert.equal((await cardRequest(owner.token, await threeStockists())).status, 200);
  const html = h.sentMail[before].html;
  assert.ok(!html.includes("https://evil.example\">"), html);
  assert.ok(html.includes("&lt;a href="), html);
});

test("a stockist never receives other stockists' approval tokens", async () => {
  const owner = await ownerSession();
  const a = await stockistSession();
  const [b, c] = [await h.makeStockist(), await h.makeStockist()];
  assert.equal((await cardRequest(owner.token, [a.account, b, c])).status, 200);
  const res = await h.call("GET", "/api/purchasing-card/requests", { token: a.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].approvalTokens, undefined);
  assert.equal(res.body.data[0].requester.email, owner.account.email);
});

test("card requests are rate limited per account", async () => {
  const owner = await ownerSession();
  const list = await threeStockists();
  const statuses = [];
  for (let i = 0; i < 6; i++) statuses.push((await cardRequest(owner.token, list)).status);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
});

// ── Unbounded user content ───────────────────────────────────────────────

const urgent = (token, body) => h.call("POST", "/api/urgent-request/create", { token, body });

test("urgent requests have bounded item counts and field lengths", async () => {
  const owner = await ownerSession();
  const item = { name: "Paracetamol", quantity: 2 };
  assert.equal((await urgent(owner.token, { items: Array(101).fill(item) })).status, 400);
  assert.equal((await urgent(owner.token, { items: [{ name: "x".repeat(201) }] })).status, 400);
  assert.equal(
    (await urgent(owner.token, { items: [{ name: "a", description: "d".repeat(501) }] })).status,
    400,
  );
  assert.equal(
    (await urgent(owner.token, { items: [item], urgencyNote: "n".repeat(501) })).status,
    400,
  );
  const ok = await urgent(owner.token, { items: Array(100).fill(item), urgencyNote: "today" });
  assert.equal(ok.status, 201);
});

test("chat messages have a length limit", async () => {
  const owner = await ownerSession();
  const request = await h.insert(UrgentRequest, {
    createdBy: owner.account._id,
    status: "accepted",
    acceptedBy: (await h.makePurchaser())._id,
    items: [{ name: "a", quantity: 1 }],
  });
  const send = (text) =>
    h.call("POST", `/api/urgent-request/${request._id}/messages`, {
      token: owner.token,
      body: { text },
    });
  assert.equal((await send("m".repeat(1001))).status, 400);
  assert.equal((await send("m".repeat(1000))).status, 201);
  assert.equal(await UrgentRequestMessage.countDocuments({ requestId: request._id }), 1);

  const stockist = await stockistSession();
  const demand = await h.insert(Demand, { purchaserId: String(owner.account._id), lines: [] });
  const supplier = await h.insert(SupplierDemand, {
    originalDemandId: demand._id,
    stockistId: stockist.account._id,
    status: "accepted",
    items: [],
  });
  const res = await h.call("POST", `/api/demand/${supplier._id}/messages`, {
    token: stockist.token,
    body: { text: "m".repeat(1001) },
  });
  assert.equal(res.status, 400);
});

test("urgent request creation is rate limited per account", async () => {
  const owner = await ownerSession();
  const body = { items: [{ name: "a" }] };
  let status;
  for (let i = 0; i < 31; i++) status = (await urgent(owner.token, body)).status;
  assert.equal(status, 429);
});

// ── Pagination ───────────────────────────────────────────────────────────

test("negative or huge pagination values are clamped", async () => {
  await Medicine.create([{ name: "Page One" }, { name: "Page Two" }]);
  await Company.create([{ name: "Company One" }, { name: "Company Two" }]);
  for (const path of ["/api/medicine", "/api/company"]) {
    const res = await h.call("GET", `${path}?page=-5&limit=-1`);
    assert.equal(res.status, 200, path);
    assert.equal(res.body.currentPage, 1, path);
    assert.equal(res.body.data.length, 1, path);
    const big = await h.call("GET", `${path}?page=1&limit=100000000`);
    assert.equal(big.status, 200, path);
  }
});

test("the live request stream does not carry approval tokens", async () => {
  const stockist = await stockistSession();
  const owner = await ownerSession();
  global.__ALLOWED_ORIGINS__ = ["https://app.example.test"];
  const res = await h.stream(`/api/purchasing-card/stream?token=${stockist.token}`, {
    Origin: "https://app.example.test",
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  await reader.read(); // ": connected"
  const others = [await h.makeStockist(), await h.makeStockist()];
  assert.equal((await cardRequest(owner.token, [stockist.account, ...others])).status, 200);
  let text = "";
  while (!text.includes("\n\n")) text += Buffer.from((await reader.read()).value).toString();
  await reader.cancel();
  assert.ok(text.includes("newRequest"), text);
  assert.ok(!text.includes("approvalTokens"), text);
});
