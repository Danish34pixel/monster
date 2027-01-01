// Run before a deploy, with the production environment loaded:
//   node --env-file=.env scripts/preflight.js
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
