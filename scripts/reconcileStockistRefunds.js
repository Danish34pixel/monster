#!/usr/bin/env node
// Reconciles stockist stale-charge refunds with Razorpay (see
// controllers/stockistPaymentController.js -> sweepRefunds). Safe to run any
// time and from several processes: every step is an atomic claim and asks
// Razorpay's refund list before creating anything.
//
// There is no scheduler in this deployment, so run it from the OS:
//   */15 * * * *  cd /root/monster && /usr/bin/node scripts/reconcileStockistRefunds.js >> /var/log/monster-refund-sweep.log 2>&1
// or trigger it from an admin session: POST /api/stockist-payment/admin/refunds/sweep
require("dotenv").config();
const mongoose = require("mongoose");

(async () => {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
  if (!uri) {
    console.error("MongoDB connection string not set (MONGO_URI / MONGODB_URI / DB_URI).");
    process.exit(1);
  }
  await mongoose.connect(uri);
  const { sweepRefunds } = require("../controllers/stockistPaymentController");
  const summary = await sweepRefunds();
  console.log("[refund-sweep]", new Date().toISOString(), JSON.stringify(summary));
  await mongoose.disconnect();
  process.exit(summary.errors > 0 ? 2 : 0);
})().catch((e) => {
  console.error("[refund-sweep] failed:", e && e.message);
  process.exit(1);
});
