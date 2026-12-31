// BE-02 (listing demands) and BE-04 (creating demands).
process.env.DEMAND_RATE_LIMIT_MAX = "25";
const { IDS, query, stubAccounts, serve } = require("./helpers/securityHarness");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const Demand = require("../models/Demand");
const SupplierDemand = require("../models/SupplierDemand");
const Medicine = require("../models/Medicine");
const Stockist = require("../models/Stockist");

let api;
let seen;

before(async () => {
  stubAccounts();
  Medicine.find = (filter = {}) => {
    const rows = [{ _id: IDS.medicine, name: "Paracetamol" }];
    const ids = filter._id && filter._id.$in;
    return query(ids ? rows.filter((r) => ids.includes(r._id)) : rows);
  };
  Stockist.find = () =>
    query([{ _id: IDS.stockist, name: "Alpha Stockist", phone: "0000000000", medicines: ["Paracetamol"] }]);
  Demand.create = async (payload) => {
    seen.created = payload;
    return { _id: "507f1f77bcf86cd799439201", ...payload };
  };
  Demand.prototype.save = async function () {
    seen.saved = this.toObject();
    return this;
  };
  Demand.find = (filter) => {
    seen.demandFilter = filter;
    return query([]);
  };
  Demand.findById = () => query({ purchaserId: IDS.owner, purchaserName: "Owner Medical" });
  SupplierDemand.insertMany = async (rows) => rows.map((r, i) => ({ _id: `sd${i}`, ...r }));
  SupplierDemand.find = (filter) => {
    seen.supplierFilter = filter;
    return query([]);
  };
  api = await serve([["/api/demand", require("../routes/demand")]]);
});
after(() => api.server.close());
beforeEach(() => {
  seen = {};
});

const create = (as, body) => api.call("POST", "/api/demand/create", { as, body });
const items = [{ name: "Paracetamol", qty: 2 }];

// ---- BE-02
test("anonymous demand listing is rejected", async () => {
  for (const path of ["/api/demand", `/api/demand?ownerId=${IDS.owner}`, `/api/demand?stockistId=${IDS.stockist}`]) {
    assert.equal((await api.call("GET", path)).status, 401, path);
  }
  assert.deepEqual(seen, {});
});

test("accounts cannot read other accounts' demands through query ids", async () => {
  const attempts = [
    ["owner", `ownerId=${IDS.otherOwner}`],
    ["owner", `purchaserId=${IDS.otherOwner}`],
    ["owner", `ownerId=${IDS.owner}&purchaserId=${IDS.otherOwner}`],
    ["owner", `stockistId=${IDS.stockist}`],
    ["purchaser", `ownerId=${IDS.owner}`],
    ["stockist", `stockistId=${IDS.otherStockist}`],
    ["stockist", `ownerId=${IDS.owner}`],
    ["staff", ""],
  ];
  for (const [as, qs] of attempts) {
    assert.equal((await api.call("GET", `/api/demand?${qs}`, { as })).status, 403, `${as} ${qs}`);
  }
  assert.equal((await api.call("GET", "/api/demand?ownerId=a&ownerId=b", { as: "owner" })).status, 400);
  assert.deepEqual(seen, {});
});

test("owner and purchaser see only their own, with or without their id", async () => {
  for (const [as, qs] of [["owner", ""], ["owner", `ownerId=${IDS.owner}`], ["purchaser", ""]]) {
    seen = {};
    assert.equal((await api.call("GET", `/api/demand?${qs}`, { as })).status, 200);
    assert.deepEqual(seen.demandFilter, { purchaserId: IDS[as] });
  }
});

test("stockist sees only demands sent to them", async () => {
  for (const qs of ["", `stockistId=${IDS.stockist}`]) {
    seen = {};
    assert.equal((await api.call("GET", `/api/demand?${qs}`, { as: "stockist" })).status, 200);
    assert.deepEqual(seen.supplierFilter, { stockistId: IDS.stockist, status: { $ne: "pending" } });
  }
});

test("admin may list everything or filter by any id", async () => {
  assert.equal((await api.call("GET", "/api/demand", { as: "admin" })).status, 200);
  assert.deepEqual(seen.demandFilter, {});
  await api.call("GET", `/api/demand?ownerId=${IDS.otherOwner}`, { as: "admin" });
  assert.deepEqual(seen.demandFilter, { purchaserId: IDS.otherOwner });
  await api.call("GET", `/api/demand?stockistId=${IDS.otherStockist}`, { as: "admin" });
  assert.equal(seen.supplierFilter.stockistId, IDS.otherStockist);
});

// ---- BE-04
test("anonymous demand creation is rejected on both endpoints", async () => {
  assert.equal((await create(undefined, { items })).status, 401);
  assert.equal((await api.call("POST", "/api/demand", { body: { lines: items } })).status, 401);
  assert.deepEqual(seen, {});
});

test("stockists and staff cannot create demands", async () => {
  for (const as of ["stockist", "staff"]) {
    assert.equal((await create(as, { items })).status, 403);
    assert.equal((await api.call("POST", "/api/demand", { as, body: { lines: items } })).status, 403);
  }
  assert.deepEqual(seen, {});
});

test("valid demand: identity and assignment come from the server", async () => {
  // Same shape the mobile app sends (its own id plus a display name).
  const res = await create("owner", { items, purchaserId: IDS.owner, purchaserName: "Spoofed Name" });
  assert.equal(res.status, 201);
  assert.equal(seen.created.purchaserId, IDS.owner);
  assert.equal(seen.created.purchaserName, "Owner Medical");
  assert.deepEqual(seen.created.lines[0].assignedStockistIds, [IDS.stockist]);
  // Fields the apps read are unchanged; stockist records carry no contact details.
  assert.equal(res.body.data.inventory[0].stockists[0].id, IDS.stockist);
  assert.equal(res.body.data.supplierDemands[0].stockistId, IDS.stockist);
});

test("purchaser accounts can create their own demand", async () => {
  assert.equal((await create("purchaser", { items })).status, 201);
  assert.equal(seen.created.purchaserId, IDS.purchaser);
});

test("another account's identity is refused", async () => {
  for (const path of ["/api/demand/create", "/api/demand"]) {
    const res = await api.call("POST", path, {
      as: "owner",
      body: { items, lines: items, purchaserId: IDS.otherOwner },
    });
    assert.equal(res.status, 403, path);
  }
  assert.deepEqual(seen, {});
});

test("client-supplied stockist assignment has no effect or is refused", async () => {
  const forged = [{ name: "Paracetamol", qty: 1, assignedStockistIds: [IDS.otherStockist] }];
  assert.equal((await create("owner", { items: forged })).status, 201);
  assert.deepEqual(seen.created.lines[0].assignedStockistIds, [IDS.stockist]);

  seen = {};
  const legacy = await api.call("POST", "/api/demand", { as: "owner", body: { extendedLines: forged } });
  assert.equal(legacy.status, 400);
  assert.equal(seen.saved, undefined);
});

test("legacy endpoint records under the authenticated account", async () => {
  const res = await api.call("POST", "/api/demand", { as: "owner", body: { lines: items } });
  assert.equal(res.status, 200);
  assert.equal(seen.saved.purchaserId, IDS.owner);
  assert.deepEqual(seen.saved.lines[0].assignedStockistIds, []);
});

test("invalid quantities, items and medicine ids are rejected", async () => {
  const bad = [
    [{ name: "Paracetamol", qty: 0 }],
    [{ name: "Paracetamol", qty: -3 }],
    [{ name: "Paracetamol", qty: 1.5 }],
    [{ name: "Paracetamol", qty: "abc" }],
    [{ name: "Paracetamol", qty: 10000 }],
    [{ name: "Paracetamol", medicineId: "not-an-id" }],
    [{ name: "Paracetamol", medicineId: "507f1f77bcf86cd799439999" }],
    [{ name: "x".repeat(201) }],
    [{ name: { $ne: null } }],
    Array.from({ length: 101 }, (_, i) => ({ name: `item ${i}` })),
    [],
  ];
  for (const badItems of bad) {
    assert.equal((await create("admin", { items: badItems })).status, 400, JSON.stringify(badItems).slice(0, 80));
  }
  assert.equal(seen.created, undefined);
});

test("demand creation is rate limited per account", async () => {
  const statuses = [];
  for (let i = 0; i < 26; i++) statuses.push((await create("flooder", { items })).status);
  assert.equal(statuses[24], 201);
  assert.equal(statuses[25], 429);
  assert.equal((await create("purchaser", { items })).status, 201);
});
