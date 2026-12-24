// Moves maintenanceNextDueDate to STOCKIST_BILLING_START for billed stockists due earlier.
// Dry run by default; pass --apply to write. Usage: node scripts/shiftStockistDueDates.js [--apply]
require("dotenv").config();
const mongoose = require("mongoose");
const Stockist = require("../models/Stockist");
const { BILLING_START } = require("../config/stockistBilling");

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const filter = {
    maintenanceRequired: true,
    registrationFeeStatus: "paid",
    $or: [{ maintenanceNextDueDate: { $lt: BILLING_START } }, { maintenanceNextDueDate: null }],
  };
  const n = await Stockist.countDocuments(filter);
  console.log(`${n} stockist(s) due before ${BILLING_START.toISOString()}`);
  if (process.argv.includes("--apply")) {
    const r = await Stockist.updateMany(filter, { $set: { maintenanceNextDueDate: BILLING_START } });
    console.log(`updated ${r.modifiedCount}`);
  } else console.log("dry run; use --apply");
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(2); });
