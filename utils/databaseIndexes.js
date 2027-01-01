// Index policy. In production the server never builds indexes on its own: a
// build on a large collection slows the database at the moment of a deploy, and
// a failed one goes unnoticed. `npm run db:indexes` compares and, when asked,
// creates them.
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const logger = require("./logger");

// Uniqueness that payments and accounts rely on.
const CRITICAL = ["Payment", "WebhookEvent", "StockistRefund", "PaymentAdjustment", "User", "Stockist", "Purchaser"];

function loadModels() {
  const dir = path.join(__dirname, "..", "models");
  for (const file of fs.readdirSync(dir)) if (file.endsWith(".js")) require(path.join(dir, file));
  return Object.values(mongoose.models);
}

function applyIndexPolicy(env = process.env) {
  const auto = env.NODE_ENV === "development" || env.NODE_ENV === "test" || env.DB_AUTO_INDEX === "1";
  mongoose.set("autoIndex", auto);
  mongoose.set("autoCreate", auto);
  return auto;
}

// Declared indexes that the database does not have. Reads only.
async function missingIndexes(models = loadModels()) {
  const missing = [];
  for (const model of models) {
    const { toCreate } = await model.diffIndexes();
    for (const keys of toCreate) {
      const declared = model.schema.indexes().find(([k]) => JSON.stringify(k) === JSON.stringify(keys));
      missing.push({ model: model.modelName, keys, unique: Boolean(declared && declared[1] && declared[1].unique) });
    }
  }
  return missing;
}

// How many values occur more than once for a unique index that is missing. Reads
// only, and returns a count, never the values (they can be e-mail addresses).
async function duplicateCount(model, keys) {
  const declared = model.schema.indexes().find(([k]) => JSON.stringify(k) === JSON.stringify(keys));
  const fields = Object.keys(keys);
  // A sparse index leaves out documents that have none of its fields.
  const match = declared && declared[1] && declared[1].sparse ? { $or: fields.map((f) => ({ [f]: { $exists: true } })) } : {};
  const [row] = await model.collection
    .aggregate(
      [
        { $match: match },
        { $group: { _id: Object.fromEntries(fields.map((f, i) => [`k${i}`, { $ifNull: [`$${f}`, null] }])), n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
        { $count: "duplicates" },
      ],
      { allowDiskUse: true },
    )
    .toArray();
  return row ? row.duplicates : 0;
}

// Startup check: reads only, never stops the server.
async function reportMissingIndexes() {
  try {
    const missing = (await missingIndexes()).filter((i) => i.unique && CRITICAL.includes(i.model));
    if (missing.length) {
      logger.alert("database.unique_index_missing", { missing: missing.map((i) => `${i.model} ${JSON.stringify(i.keys)}`) });
    }
    return missing;
  } catch (error) {
    logger.warn("database.index_check_failed", { error });
    return null;
  }
}

module.exports = { loadModels, applyIndexPolicy, missingIndexes, duplicateCount, reportMissingIndexes };
