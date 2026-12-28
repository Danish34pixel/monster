#!/usr/bin/env node
// Starts the SAFE subscription replacement for stockists whose Razorpay subscription would
// charge before the billing start. DRY RUN by default (reads only).
//
// With --apply it creates ONE new Razorpay subscription per stockist (dated at the billing
// start) and records it as "pending". The OLD subscription is NOT cancelled here: it is
// cancelled only after the stockist authorises the new one and the server verifies it
// (webhook / autopay verify / admin finalize endpoint).
//
//   node scripts/startStockistReplacements.js                    # dry run
//   node scripts/startStockistReplacements.js --apply            # creates replacement subscriptions
//   node scripts/startStockistReplacements.js --apply --only <stockistId>
//   node scripts/startStockistReplacements.js --finish           # completes "cancelling_old" leftovers
require("dotenv").config();
const mongoose = require("mongoose");
const { connect, loadRows, getBillingStart } = require("./lib/billingAudit");

(async () => {
  await connect();
  const apply = process.argv.includes("--apply");
  const oi = process.argv.indexOf("--only");
  const only = oi >= 0 ? process.argv[oi + 1] : null;
  const c = require("../controllers/stockistPaymentController");

  if (process.argv.includes("--finish")) {
    console.log("finishPendingReplacements:", JSON.stringify(await c.finishPendingReplacements()));
    await mongoose.disconnect();
    return;
  }

  const rows = (await loadRows({ razorpay: true })).filter((r) => r.action === "replace" && (!only || r.stockistId === only));
  console.log(`Billing start ${getBillingStart().toISOString()}; ${rows.length} stockist(s) need a replacement subscription.`);
  console.table(rows.map((r) => ({ id: r.stockistId, name: r.name, old_sub: r.subscriptionId, status: r.rzStatus, old_charge_at: r.rzChargeAt })));
  if (!apply) {
    console.log("DRY RUN: nothing created. Re-run with --apply to create the replacement subscriptions.");
    await mongoose.disconnect();
    return;
  }
  const out = [];
  for (const r of rows) {
    const x = await c.startReplacement(r.stockistId, { by: "script" });
    out.push({ id: r.stockistId, name: r.name, email: r.email, result: x.action, newSubscription: x.sub && x.sub.id, authorizationUrl: x.sub && x.sub.short_url, reason: x.reason || "" });
  }
  console.table(out);
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e && e.message);
  process.exit(1);
});
