// Run before a deploy, on the server:  npm run preflight
// Reads the same file as server.js (config.env, else .env) and prints no values.
// NO_ENV_FILE=1 checks only the variables already set.
const { loadEnv } = require("../config/loadEnv");

const envFile = loadEnv();
console.log(envFile.path ? `Checking ${envFile.path}` : "No env file read; checking the variables already set.");
if (envFile.existing.length > 1) console.warn("Ignored, because the server reads only the first file:", envFile.existing.slice(1).join(", "));

const { checkEnvironment } = require("../config/environment");

const { errors, deployProblems } = checkEnvironment();
const problems = [...errors, ...deployProblems];

// Required by mongoose and the MongoDB driver.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 20 || (major === 20 && minor < 19)) problems.push(`Node.js 20.19 or later is required; this is ${process.versions.node}`);

if (process.env.NODE_ENV !== "production") problems.push("NODE_ENV must be 'production' for a deploy");

// The maintenance billing start must parse and be 00:00 IST on a 1st; otherwise fail the deploy.
try {
  const { getBillingStart } = require("../config/stockistBilling");
  console.log(`Stockist billing start: ${getBillingStart().toISOString()}`);
} catch (e) {
  problems.push(e.message);
}

for (const problem of problems) console.error(problem);
if (problems.length) process.exit(1);
console.log("Preflight passed: required production env configuration looks valid.");
