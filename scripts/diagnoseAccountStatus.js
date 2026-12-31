// READ-ONLY report of accounts whose status fields disagree. It only runs
// `find` queries through the MongoDB driver (no models, so no index builds) and
// prints account ids, never names or emails.
//
// It does not read .env. Give it a connection string yourself, preferably for a
// database user with the read-only role:
//   DIAGNOSTIC_MONGO_URI="..." node scripts/diagnoseAccountStatus.js
const { MongoClient } = require("mongodb");

const FIELDS = { accountStatus: 1, declined: 1, approved: 1, paymentStatus: 1, status: 1, approvalStatus: 1 };

async function latestAdminAction(db, id) {
  const [event] = await db
    .collection("eventlogs")
    .find({ userId: id, eventType: { $in: ["admin_verified", "admin_rejected"] } })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray();
  const [audit] = await db
    .collection("adminaudits")
    .find({ targetUser: id, action: { $in: ["approve", "decline"] } })
    .sort({ createdAt: -1 })
    .limit(1)
    .toArray();
  const actions = [
    event && { what: event.eventType, at: event.createdAt },
    audit && { what: `user_${audit.action}`, at: audit.createdAt },
  ].filter(Boolean);
  actions.sort((a, b) => b.at - a.at);
  return actions[0]?.what || "none recorded";
}

const CHECKS = [
  {
    name: "Locked out although approved (declined: true, active, approved: true)",
    collections: ["users", "purchasers"],
    filter: { declined: true, accountStatus: { $in: ["active", null] }, approved: true },
  },
  {
    name: "Declined, but accountStatus still active (intent is declined)",
    collections: ["users", "purchasers"],
    filter: { declined: true, accountStatus: { $in: ["active", null] }, approved: { $ne: true } },
  },
  {
    name: "Re-approved, but still rejected",
    collections: ["users", "purchasers"],
    filter: { accountStatus: "rejected", approved: true, declined: { $ne: true } },
  },
  {
    name: "Stockist approved and declined at once",
    collections: ["stockists"],
    filter: {
      $or: [
        { status: "approved", declined: true },
        { approved: true, status: { $exists: true, $ne: "approved" } },
      ],
    },
  },
  {
    name: "Staff approval fields disagree",
    collections: ["staffs"],
    filter: {
      $or: [
        { approvalStatus: "approved", approved: false },
        { approvalStatus: { $in: ["pending", "declined"] }, approved: true },
      ],
    },
  },
];

async function diagnose(db) {
  const report = [];
  for (const check of CHECKS) {
    for (const collection of check.collections) {
      const docs = await db.collection(collection).find(check.filter, { projection: FIELDS }).toArray();
      for (const doc of docs) {
        const { _id, ...fields } = doc;
        report.push({
          check: check.name,
          collection,
          id: String(_id),
          ...fields,
          lastAdminAction: await latestAdminAction(db, _id),
        });
      }
    }
  }

  // Purchasing cards granted with approvals from stockists that were not listed.
  const approved = await db
    .collection("purchasecardrequests")
    .find({ status: "approved" }, { projection: { stockists: 1, approvals: 1 } })
    .toArray();
  for (const request of approved) {
    const listed = new Set((request.stockists || []).map(String));
    const unlisted = (request.approvals || []).filter((a) => !listed.has(String(a.stockist))).length;
    if (unlisted) {
      report.push({
        check: "Card approved with unlisted stockist approvals",
        collection: "purchasecardrequests",
        id: String(request._id),
        unlistedApprovals: unlisted,
      });
    }
  }
  return report;
}

module.exports = { diagnose };

if (require.main === module) {
  const uri = process.env.DIAGNOSTIC_MONGO_URI;
  if (!uri) {
    console.error("Set DIAGNOSTIC_MONGO_URI (a read-only database user is recommended).");
    process.exit(1);
  }
  const client = new MongoClient(uri, { readPreference: "secondaryPreferred" });
  client
    .connect()
    .then(() => diagnose(client.db()))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      console.log(`${report.length} finding(s).`);
    })
    .catch((err) => {
      console.error("Diagnostic failed:", err.name);
      process.exitCode = 1;
    })
    .finally(() => client.close());
}
