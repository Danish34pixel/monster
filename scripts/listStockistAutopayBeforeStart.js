#!/usr/bin/env node
// READ-ONLY audit. Never writes to MongoDB and never modifies Razorpay.
//
// Lists every billed stockist (maintenanceRequired + registration paid), compares the
// MongoDB due date with the real Razorpay subscription (status / start_at / charge_at /
// paid_count) and says what each one needs. Doubles as the replacement report.
//
//   node scripts/listStockistAutopayBeforeStart.js                       # database only
//   node scripts/listStockistAutopayBeforeStart.js --razorpay            # + live Razorpay READS
//   node scripts/listStockistAutopayBeforeStart.js --razorpay --csv report.csv --json report.json
require("dotenv").config();
const fs = require("fs");
const mongoose = require("mongoose");
const { connect, loadRows, getBillingStart } = require("./lib/billingAudit");

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};

(async () => {
  await connect();
  const rows = await loadRows({ razorpay: process.argv.includes("--razorpay") });
  console.log(`Billing start: ${getBillingStart().toISOString()}  |  eligible stockists: ${rows.length}`);
  const counts = rows.reduce((m, r) => ((m[r.action] = (m[r.action] || 0) + 1), m), {});
  console.log("By action:", JSON.stringify(counts));
  console.table(rows.map((r) => ({ id: r.stockistId, name: r.name, action: r.action, db_due: r.dbDueDate, sub: r.subscriptionId, rz_status: r.rzStatus, rz_charge_at: r.rzChargeAt, paid: r.rzPaidCount, replacement: r.replacementStatus })));

  const json = arg("--json");
  if (json) fs.writeFileSync(json, JSON.stringify(rows, null, 2));
  const csv = arg("--csv");
  if (csv) {
    const cols = Object.keys(rows[0] || { stockistId: 1 });
    const esc = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
    fs.writeFileSync(csv, [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n"));
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e && e.message);
  process.exit(1);
});
