// Oversized lists are refused before their elements are validated.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { medicineCreateSchema, companyCreateSchema } = require("../validation/schemas");

const id = "507f1f77bcf86cd799439003";

test("normal and absent lists still validate", () => {
  const ok = medicineCreateSchema.safeParse({ name: "Testol", stockists: [id, { _id: id }] });
  assert.equal(ok.success, true);
  assert.deepEqual(ok.data.stockists, [id, { _id: id }]);
  assert.equal(medicineCreateSchema.safeParse({ name: "Testol" }).success, true);
  assert.equal(companyCreateSchema.safeParse({ name: "Pharma", stockists: Array(1000).fill(id) }).success, true);
  assert.equal(medicineCreateSchema.safeParse({ name: "Testol", stockists: id }).success, false);
});

test("a huge list of bad items produces one issue, not one per item", () => {
  for (const [schema, field] of [
    [medicineCreateSchema, "stockists"],
    [medicineCreateSchema, "stockistIds"],
    [companyCreateSchema, "stockists"],
    [companyCreateSchema, "stockistNames"],
  ]) {
    const res = schema.safeParse({ name: "Testol", [field]: Array(200000).fill(0) });
    assert.equal(res.success, false);
    assert.equal(res.error.issues.length, 1, field);
  }
});
