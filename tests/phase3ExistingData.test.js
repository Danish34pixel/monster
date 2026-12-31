// Records saved before Phase 3 (no new fields, some without a version key) must
// load, save and keep their data exactly as they were.
const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/mongoHarness");

const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Stockist = require("../models/Stockist");

test.before(() => h.start([]));
test.after(h.stop);

const raw = (Model, id) => Model.collection.findOne({ _id: id });
const NEW_FIELDS = ["withheldPaymentIds", "maintenanceCharges"];

test("saving an existing record adds no new field and loses nothing", async () => {
  const records = [
    [User, await h.makeOwner()],
    [Purchaser, await h.makePurchaser({ contactNo: "9999999999", address: "1 Test Street" })],
    [Stockist, await h.makeStockist({ licenseImageUrl: "https://example.test/old.pdf", medicines: ["Old"] })],
  ];
  for (const [Model, { _id }] of records) {
    const before = await raw(Model, _id);
    const doc = await Model.findById(_id);
    doc.set(Model === User ? "medicalName" : Model === Purchaser ? "fullName" : "name", "Renamed");
    await doc.save();
    const after = await raw(Model, _id);
    for (const field of NEW_FIELDS) assert.ok(!(field in after), `${Model.modelName}.${field}`);
    for (const key of Object.keys(before)) {
      if (["medicalName", "fullName", "name", "updatedAt"].includes(key)) continue;
      assert.deepEqual(after[key], before[key], `${Model.modelName}.${key}`);
    }
  }
});
