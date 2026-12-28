#!/usr/bin/env node
// Moves maintenanceNextDueDate to STOCKIST_BILLING_START for billed stockists whose due
// date is earlier (or missing). DRY RUN by default: nothing is written without --apply.
// It only touches MongoDB; it never calls Razorpay (see startStockistReplacements.js for that).
//   node scripts/shiftStockistDueDates.js            # dry run: lists who would change
//   node scripts/shiftStockistDueDates.js --apply    # writes
require("dotenv").config();
const mongoose = require("mongoose");
const Stockist = require("../models/Stockist");
const { connect, eligibleFilter, getBillingStart } = require("./lib/billingAudit");

(async () => {
  await connect();
  const start = getBillingStart();
  const filter = { ...eligibleFilter(), $or: [{ maintenanceNextDueDate: { $lt: start } }, { maintenanceNextDueDate: null }] };
  const rows = await Stockist.find(filter).select("name email maintenanceNextDueDate").lean();
  console.log(`${rows.length} stockist(s) have a due date before ${start.toISOString()} (or none):`);
  console.table(rows.map((r) => ({ id: String(r._id), name: r.name, from: r.maintenanceNextDueDate ? new Date(r.maintenanceNextDueDate).toISOString() : null, to: start.toISOString() })));
  if (process.argv.includes("--apply")) {
    const res = await Stockist.updateMany(filter, { $set: { maintenanceNextDueDate: start } });
    console.log(`APPLIED: updated ${res.modifiedCount} stockist(s).`);
  } else {
    console.log("DRY RUN: nothing written. Re-run with --apply to write.");
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e && e.message);
  process.exit(1);
});
