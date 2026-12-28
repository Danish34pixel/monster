// Converts ONE specific medical_owner account into the Google Play reviewer
// demo account. Account-scoped: the update filter pins _id + email + role, so
// no other user can be touched. Does NOT touch Razorpay ids, paymentStatus,
// paidAt, planAmount, subscriptionPlan/Start/End, or the Payment collection.
//
// Usage (from monster/):
//   DEMO_PASSWORD='...' node scripts/setupPlayReviewerAccount.js           # dry run, writes nothing
//   DEMO_PASSWORD='...' node scripts/setupPlayReviewerAccount.js --apply   # writes (after approval)
//
// The password is read from the DEMO_PASSWORD env var only; it is never
// printed, and the hash is never printed.

const mongoose = require("mongoose");
const bcrypt = require("bcryptjs"); // same package + cost (12) as routes/auth.js
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const User = require("../models/User");

const TARGET_ID = "6b27c47c8212344841faa0f5";
const TARGET_EMAIL = "au@gmail.com";
const TARGET_ROLE = "medical_owner";
const TRIAL_END = new Date("2099-12-31T23:59:59.000Z");
const APPLY = process.argv.includes("--apply");

const SAFE_FIELDS =
  "email role isVerified approved declined approvedAt accountStatus paymentStatus " +
  "paymentRequired isTrialActive trialStartDate trialEndDate subscriptionPlan " +
  "subscriptionStartDate subscriptionEndDate paidAt";

async function run() {
  const password = process.env.DEMO_PASSWORD;
  if (!password || password.length < 12) {
    throw new Error("Set DEMO_PASSWORD (min 12 chars) in the environment.");
  }
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
  if (!uri) throw new Error("MONGO_URI not set in .env");

  await mongoose.connect(uri);
  const filter = { _id: TARGET_ID, email: TARGET_EMAIL, role: TARGET_ROLE };

  const before = await User.findOne(filter).select(SAFE_FIELDS).lean();
  if (!before) throw new Error("Target account not found with that _id + email + role. Aborting.");
  console.log("BEFORE:", JSON.stringify(before, null, 2));

  const now = new Date();
  const update = {
    isVerified: true,
    approved: true,
    declined: false,
    accountStatus: "active",
    // Demo access via a far-future *trial* window: keeps subscriptionEndDate
    // empty so nothing pretends a real paid subscription exists.
    trialStartDate: before.trialStartDate || now,
    trialEndDate: TRIAL_END,
    isTrialActive: true,
    paymentRequired: false,
    approvedAt: before.approvedAt || now,
    password: await bcrypt.hash(password, 12),
  };

  const { password: _omit, ...printable } = update;
  console.log("WILL SET:", JSON.stringify(printable, null, 2), "\n  password: <bcrypt cost 12, not shown>");

  if (!APPLY) {
    console.log("\nDRY RUN - nothing written. Re-run with --apply after approval.");
    return;
  }

  const result = await User.updateOne(filter, { $set: update });
  console.log(`matched=${result.matchedCount} modified=${result.modifiedCount}`);

  const after = await User.findOne(filter).select(SAFE_FIELDS + " +password").lean();
  const pwOk = await bcrypt.compare(password, String(after.password));
  delete after.password;
  console.log("AFTER:", JSON.stringify(after, null, 2));
  console.log("password verifies:", pwOk);
}

run()
  .catch((e) => { console.error("FAILED:", e.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
