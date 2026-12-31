// BE-03: medicine creation, and the company route that also links stockists.
const { IDS, query, stubAccounts, serve } = require("./helpers/securityHarness");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const Medicine = require("../models/Medicine");
const Company = require("../models/Company");
const Stockist = require("../models/Stockist");

const NAMES = { [IDS.stockist]: "Alpha Stockist", [IDS.otherStockist]: "Beta Stockist" };
let api;
let writes;

before(async () => {
  stubAccounts();
  Stockist.find = (filter) => {
    const ids = filter._id?.$in || filter.$or?.[0]?._id?.$in || [];
    return query(ids.map((id) => ({ _id: id, name: NAMES[id] })));
  };
  Medicine.create = async (payload) => {
    writes.push({ op: "medicine", stockists: payload.stockists });
    return { _id: IDS.medicine, ...payload };
  };
  Medicine.findByIdAndUpdate = async (id, fields) => ({ _id: id, stockists: [], ...fields });
  Stockist.findByIdAndUpdate = async (id) => writes.push({ op: "link", id: String(id) });
  Stockist.updateMany = async (filter) => {
    writes.push({ op: "linkMany", ids: filter._id.$in });
    return {};
  };
  Company.create = async (payload) => ({ _id: "507f1f77bcf86cd799439301", ...payload });
  Company.findById = () => query(null);
  api = await serve([
    ["/api/medicine", require("../routes/medicine")],
    ["/api/company", require("../routes/company")],
  ]);
});
after(() => api.server.close());
beforeEach(() => {
  writes = [];
});

const quick = (as, body) => api.call("POST", "/api/medicine/quick", { as, body: { name: "Testol", ...body } });
const company = (as, body) => api.call("POST", "/api/company", { as, body: { name: "Test Pharma", ...body } });
const linked = () => writes.filter((w) => w.op === "link").map((w) => w.id);

test("anonymous medicine creation is rejected", async () => {
  assert.equal((await quick(undefined, { stockists: [IDS.stockist] })).status, 401);
  assert.deepEqual(writes, []);
});

test("unauthorized roles and declined stockists are rejected", async () => {
  for (const as of ["owner", "purchaser", "staff"]) {
    assert.equal((await quick(as, {})).status, 403, as);
  }
  // A declined account no longer has a usable session at all.
  assert.equal((await quick("declined", {})).status, 401);
  assert.deepEqual(writes, []);
});

test("a stockist cannot write to another stockist by any reference shape", async () => {
  const forged = [
    { stockists: [IDS.otherStockist] },
    { stockistIds: [IDS.otherStockist] },
    { stockists: [IDS.stockist, IDS.otherStockist] },
    { stockists: ["Beta Stockist"] },
    { stockists: [{ _id: IDS.otherStockist }] },
    { stockists: [{ _id: IDS.stockist, name: "Beta Stockist" }] },
    { stockists: [{ id: IDS.stockist, value: IDS.otherStockist }] },
    { stockists: [IDS.stockist], stockistIds: [{ value: IDS.otherStockist }] },
  ];
  for (const body of forged) {
    assert.equal((await quick("stockist", body)).status, 403, JSON.stringify(body));
  }
  assert.deepEqual(writes, []);
});

test("a stockist can add to their own inventory, with or without naming it", async () => {
  for (const body of [{}, { stockists: [IDS.stockist] }, { stockists: ["alpha stockist"] }]) {
    writes = [];
    const res = await quick("stockist", body);
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.data.stockists, [IDS.stockist]);
    assert.deepEqual(linked(), [IDS.stockist]);
  }
});

test("admin can link several stockists", async () => {
  const res = await quick("admin", { stockists: [IDS.stockist, IDS.otherStockist] });
  assert.equal(res.status, 201);
  assert.deepEqual(linked(), [IDS.stockist, IDS.otherStockist]);
});

test("a failed create does not return internal error text", async () => {
  const original = Medicine.create;
  Medicine.create = async () => {
    throw new Error("internal collection detail");
  };
  const res = await quick("admin", {});
  Medicine.create = original;
  assert.equal(res.status, 500);
  assert.doesNotMatch(JSON.stringify(res.body), /internal collection/);
});

test("company creation cannot modify other stockists", async () => {
  assert.equal((await company("purchaser", { stockists: [IDS.stockist] })).status, 403);
  assert.equal((await company("stockist", { stockists: [IDS.otherStockist] })).status, 403);
  assert.equal((await company("stockist", { stockists: ["Beta Stockist"] })).status, 403);
  assert.deepEqual(writes, []);

  assert.equal((await company("purchaser", {})).status, 201);
  assert.deepEqual(writes, []);
  assert.equal((await company("stockist", {})).status, 201);
  assert.deepEqual(writes, [{ op: "linkMany", ids: [IDS.stockist] }]);
  writes = [];
  assert.equal((await company("admin", { stockists: [IDS.otherStockist] })).status, 201);
  assert.deepEqual(writes, [{ op: "linkMany", ids: [IDS.otherStockist] }]);
});
