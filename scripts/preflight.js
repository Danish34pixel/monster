// Run before a deploy, with the production environment loaded.
const { checkEnvironment } = require("../config/environment");

const { errors, deployProblems } = checkEnvironment();
const problems = [...errors, ...deployProblems];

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
