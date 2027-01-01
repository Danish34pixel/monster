// Runs the stockist billing flow against Razorpay TEST mode, isolated from
// everything real. Procedure: docs/OVERDUE_MAINTENANCE_PAYMENT.md.
//   npm run razorpay:test -- check    checks the settings; contacts nothing
//   npm run razorpay:test -- plan     creates a Rs.50 monthly plan in test mode
//   npm run razorpay:test -- probe    checks plan, order and start_at handling
//   npm run razorpay:test -- server   local server, temporary database, test stockists
//
// Settings come only from .env.razorpay-test (ignored by Git). The normal .env is
// never read, live keys are refused, and the database is always a temporary one on
// this computer, whatever the file says.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");

const ROOT = path.join(__dirname, "..");
const FILE = path.join(ROOT, ".env.razorpay-test");
const ALLOWED = ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", "RAZORPAY_STOCKIST_NEW_PLAN_ID", "PORT"];

function readSettings(text, command) {
  const given = dotenv.parse(text);
  const problems = Object.keys(given).filter((k) => !ALLOWED.includes(k)).map((k) => `${k} does not belong in this file`);
  if (!/^rzp_test_/.test(given.RAZORPAY_KEY_ID || "")) problems.push("RAZORPAY_KEY_ID must be a test key (rzp_test_...)");
  const needed = ["RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET", ...(command === "plan" ? [] : ["RAZORPAY_STOCKIST_NEW_PLAN_ID"])];
  for (const key of needed) if (!given[key]) problems.push(`${key} is not set`);
  return { settings: given, problems };
}

// The complete environment of the test server: nothing else is inherited.
function serverEnvironment(settings, mongoUri) {
  const system = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  return {
    ...system,
    PORT: "5056",
    ...settings,
    NO_ENV_FILE: "1",
    NODE_ENV: "production", // same rules as the real server
    ENFORCE_HTTPS: "0", // it is reached over http on this computer
    HOST: "127.0.0.1",
    MONGO_URI: mongoUri,
    DB_AUTO_INDEX: "1",
    CLOUDINARY_DISABLED: "1",
    JWT_SECRET: crypto.randomBytes(32).toString("hex"),
    JWT_REFRESH_SECRET: crypto.randomBytes(32).toString("hex"),
    STOCKIST_PAYMENTS_ENABLED: "true",
    STOCKIST_BILLING_START: "2020-01-01T00:00:00+05:30",
  };
}

async function probe(razorpay, settings, log) {
  const { autopayStartDate } = require("../config/stockistBilling");
  const plan = await razorpay.plans.fetch(settings.RAZORPAY_STOCKIST_NEW_PLAN_ID);
  const planOk = plan.period === "monthly" && Number(plan.interval) === 1 && Number(plan.item.amount) === 5000 && plan.item.currency === "INR";
  log(`${planOk ? "ok  " : "FAIL"} plan is Rs.50, monthly, INR`);
  const order = await razorpay.orders.create({ amount: 5000, currency: "INR", receipt: `probe_${Date.now()}` });
  const seen = await razorpay.orders.fetch(order.id);
  log(`${seen.amount === 5000 && seen.status === "created" ? "ok  " : "FAIL"} order of Rs.50 can be created and read`);
  // Tomorrow onwards, so the result never depends on the minute it is run.
  const startAt = autopayStartDate({ maintenanceNextDueDate: new Date(Date.now() + 86400000) }).getTime() / 1000;
  const sub = await razorpay.subscriptions.create({ plan_id: plan.id, total_count: 12, customer_notify: 0, start_at: startAt });
  const startOk = Number(sub.start_at) === startAt;
  log(`${startOk ? "ok  " : "FAIL"} start_at on the 1st at 00:00 IST is kept`);
  let cancelled = false;
  try {
    cancelled = (await razorpay.subscriptions.cancel(sub.id, false)).status === "cancelled";
  } catch (err) {
    log(`     ${(err && err.error && err.error.description) || err.message}`);
  }
  log(`${cancelled ? "ok  " : "NOTE"} a never-authorised subscription ${cancelled ? "can" : "could not"} be cancelled (${sub.id})`);
  return planOk && startOk;
}

async function runServer(settings) {
  const { spawn } = require("child_process");
  const { MongoMemoryServer } = require("mongodb-memory-server-core");
  const mongoose = require("mongoose");
  const mongo = await MongoMemoryServer.create();
  const env = serverEnvironment(settings, mongo.getUri("meditrap_razorpay_test"));
  Object.assign(process.env, { JWT_SECRET: env.JWT_SECRET, JWT_REFRESH_SECRET: env.JWT_REFRESH_SECRET });
  await mongoose.connect(env.MONGO_URI);
  const Stockist = require("../models/Stockist");
  const { issueStockistPaymentToken } = require("../utils/stockistPaymentToken");
  const { nextFirstOfMonthIST, addCalendarMonthsIST } = require("../config/stockistBilling");

  const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: "inherit" });
  const stop = async () => {
    child.kill();
    await mongoose.disconnect().catch(() => {});
    await mongo.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  child.on("exit", stop);

  const next = nextFirstOfMonthIST(new Date(Date.now() + 1));
  for (const [name, monthsFromNext] of [["one month overdue", -1], ["three months overdue", -3], ["not due yet", 0]]) {
    const due = addCalendarMonthsIST(next, monthsFromNext);
    const s = await Stockist.create({
      name: `Test: ${name}`, email: `${name.replace(/ /g, "-")}@example.com`, phone: "9999999999",
      password: crypto.randomBytes(16).toString("hex"), status: "approved", approved: true,
      registrationFeeStatus: "paid", registrationFeeWaived: true, billingPolicy: "free4_50",
      registrationPaidAt: addCalendarMonthsIST(due, -4), maintenanceRequired: true, maintenanceNextDueDate: due,
    });
    console.log(`\n${name} (${s._id})\n  http://localhost:${env.PORT}/api/stockist-payment/checkout#t=${encodeURIComponent(issueStockistPaymentToken(s))}`);
  }
  console.log(`\nWebhook path: /api/payment/webhook on port ${env.PORT}. Press Ctrl+C to stop; the database is then deleted.\n`);
}

async function main(command) {
  if (!["check", "plan", "probe", "server"].includes(command)) throw new Error("Use: check, plan, probe or server");
  if (!fs.existsSync(FILE)) throw new Error("No .env.razorpay-test file. See docs/OVERDUE_MAINTENANCE_PAYMENT.md");
  const { settings, problems } = readSettings(fs.readFileSync(FILE, "utf8"), command);
  if (problems.length) throw new Error(problems.join("\n"));
  if (command === "check") return console.log("Settings are complete and use test mode.");
  if (command === "server") return runServer(settings);
  const Razorpay = require("razorpay");
  const razorpay = new Razorpay({ key_id: settings.RAZORPAY_KEY_ID, key_secret: settings.RAZORPAY_KEY_SECRET });
  if (command === "plan") {
    const plan = await razorpay.plans.create({ period: "monthly", interval: 1, item: { name: "Meditrap stockist maintenance (test)", amount: 5000, currency: "INR" } });
    return console.log(`Put this in .env.razorpay-test: RAZORPAY_STOCKIST_NEW_PLAN_ID=${plan.id}`);
  }
  if (!(await probe(razorpay, settings, console.log))) process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv[2]).catch((err) => {
    console.error((err && err.error && err.error.description) || err.message);
    process.exit(1);
  });
}

module.exports = { readSettings, serverEnvironment };
