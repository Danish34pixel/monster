// Compares the indexes the code declares with those in the database.
//   npm run db:indexes              reads only; exit code 2 if any is missing.
//                                   Counts duplicates that would block a unique one
//   npm run db:indexes -- --create  creates the missing ones
// It never drops an index and never changes a document. Creating a unique index
// fails, changing nothing, if the collection already holds duplicates.
require("../config/loadEnv").loadEnv(); // the same database as the server
const mongoose = require("mongoose");
const { describeError } = require("../utils/safeLog");
const { loadModels, missingIndexes, duplicateCount } = require("../utils/databaseIndexes");

async function main() {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
  if (!uri) throw new Error("MONGO_URI is not set");
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  await mongoose.connect(uri);
  console.log(`Database: ${mongoose.connection.name}`);
  const models = loadModels();
  let missing = await missingIndexes(models);
  for (const i of missing) {
    const duplicates = i.unique ? await duplicateCount(mongoose.model(i.model), i.keys) : 0;
    const note = !i.unique ? "" : duplicates ? ` unique, BLOCKED by ${duplicates} duplicated value(s)` : " unique, no duplicates";
    console.log(`missing: ${i.model} ${JSON.stringify(i.keys)}${note}`);
  }
  if (missing.length && process.argv.includes("--create")) {
    for (const name of new Set(missing.map((i) => i.model))) {
      try {
        await mongoose.model(name).createIndexes();
        console.log(`created: ${name}`);
      } catch (err) {
        console.error(`failed: ${name}`, describeError(err).message);
      }
    }
    missing = await missingIndexes(models);
  }
  console.log(missing.length ? `${missing.length} index(es) missing` : "All declared indexes exist.");
  return missing.length ? 2 : 0;
}

main()
  .catch((err) => {
    console.error(describeError(err).message);
    return 1;
  })
  .then(async (code) => {
    await mongoose.disconnect();
    process.exit(code);
  });
