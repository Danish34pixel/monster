#!/usr/bin/env node
// READ-ONLY. Lists billed stockists with a Razorpay maintenance subscription whose
// first charge (start_at) is earlier than STOCKIST_BILLING_START. Changes nothing.
// Usage: node scripts/listStockistAutopayBeforeStart.js [--razorpay]
//   --razorpay also fetches each subscription from Razorpay to show its real start_at/status.
require("dotenv").config();
const mongoose = require("mongoose");
const Stockist = require("../models/Stockist");
const { BILLING_START } = require("../config/stockistBilling");

(async () => {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
  if (!uri) { console.error("MongoDB connection string not set."); process.exit(1); }
  await mongoose.connect(uri);

  const list = await Stockist.find({
    maintenanceRequired: true,
    maintenanceSubscriptionId: { $exists: true, $nin: [null, ""] },
    maintenanceAutopay: { $ne: "cancelled" },
  }).select("name email maintenanceSubscriptionId maintenanceAutopay maintenanceNextDueDate").lean();

  let rz = null;
  if (process.argv.includes("--razorpay")) {
    const Razorpay = require("razorpay");
    rz = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
  }

  const rows = [];
  for (const s of list) {
    let startAt = null, status = null;
    if (rz) {
      try {
        const sub = await rz.subscriptions.fetch(s.maintenanceSubscriptionId);
        startAt = sub.start_at ? new Date(sub.start_at * 1000) : null;
        status = sub.status;
        if (["cancelled", "completed", "expired"].includes(status)) continue;
      } catch (e) { status = "fetch_failed: " + (e && e.error ? e.error.description : e.message); }
    }
    const first = startAt || (s.maintenanceNextDueDate ? new Date(s.maintenanceNextDueDate) : null);
    if (!first || first < BILLING_START) {
      rows.push({
        id: String(s._id), name: s.name, email: s.email,
        sub: s.maintenanceSubscriptionId, autopay: s.maintenanceAutopay,
        firstCharge: first ? first.toISOString() : "unknown", razorpayStatus: status,
      });
    }
  }
  console.log(`Billing start: ${BILLING_START.toISOString()}`);
  console.log(`${rows.length} stockist(s) whose autopay may charge before billing start:`);
  console.table(rows);
  await mongoose.disconnect();
})().catch((e) => { console.error(e && e.message); process.exit(1); });
