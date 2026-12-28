// Creates ONE new demo Purchaser for Google Play review. Insert-only: aborts
// if the email already exists, never updates or deletes anything, never touches
// Razorpay/payment data or other users.
//
// Usage (from monster/):
//   DEMO_PURCHASER_PASSWORD='...' node scripts/createPlayReviewerPurchaser.js           # dry run
//   DEMO_PURCHASER_PASSWORD='...' node scripts/createPlayReviewerPurchaser.js --apply   # inserts (after approval)
//
// Optional env: DEMO_PURCHASER_EMAIL, DEMO_PURCHASER_AADHAR_URL, DEMO_PURCHASER_PHOTO_URL.
// Password / hash are never printed.

const mongoose = require("mongoose");
const bcrypt = require("bcryptjs"); // same package + cost (12) as the app
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const Purchaser = require("../models/Purchaser");
const User = require("../models/User");

const APPLY = process.argv.includes("--apply");
const EMAIL = (process.env.DEMO_PURCHASER_EMAIL || "demo.purchaser@meditrap.app").toLowerCase().trim();
const DEMO_OWNER_ID = "6b27c47c8212344841faa0f5"; // demo medical_owner (au@gmail.com)
const PLACEHOLDER = "https://placehold.co/600x400?text=Demo";

async function run() {
  const password = process.env.DEMO_PURCHASER_PASSWORD;
  if (!password || password.length < 12) {
    throw new Error("Set DEMO_PURCHASER_PASSWORD (min 12 chars) in the environment.");
  }
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URI;
  if (!uri) throw new Error("MONGO_URI not set in .env");
  await mongoose.connect(uri);

  if (await Purchaser.exists({ email: EMAIL })) {
    throw new Error(`Purchaser ${EMAIL} already exists. Aborting (insert-only script).`);
  }
  const owner = await User.exists({ _id: DEMO_OWNER_ID, role: "medical_owner" });

  const now = new Date();
  const doc = {
    fullName: "Demo Purchaser",
    address: "Demo Address, Demo City",
    contactNo: "9999999999",
    email: EMAIL,
    aadharImage: process.env.DEMO_PURCHASER_AADHAR_URL || PLACEHOLDER, // placeholder, not a real ID
    photo: process.env.DEMO_PURCHASER_PHOTO_URL || PLACEHOLDER,
    approved: true,
    verified: true,
    verifiedAt: now,
    accountStatus: "active",
    paymentStatus: "paid", // schema default; no payment/Razorpay record is created
    paymentRequired: false,
    // Far-future trial window: passes login + requireActiveAccount, and is
    // skipped by expireTrials.js / backfillTrialFields.js. No fake subscription.
    trialStartDate: now,
    trialEndDate: new Date("2099-12-31T23:59:59.000Z"),
    isTrialActive: true,
    ...(owner ? { createdBy: DEMO_OWNER_ID } : {}),
  };
  console.log("WILL INSERT:", JSON.stringify(doc, null, 2), "\n  password: <bcrypt cost 12, not shown>");
  console.log(owner ? "createdBy linked to demo medical owner." : "Demo owner not found; createdBy omitted.");

  if (!APPLY) {
    console.log("\nDRY RUN - nothing written. Re-run with --apply after approval.");
    return;
  }

  const created = await Purchaser.create({ ...doc, password: await bcrypt.hash(password, 12) });
  const check = await Purchaser.findById(created._id).select("+password");
  console.log("Inserted _id:", String(created._id));
  console.log("password verifies:", await bcrypt.compare(password, check.password));
}

run()
  .catch((e) => { console.error("FAILED:", e.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
