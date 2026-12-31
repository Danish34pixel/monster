// In-memory stand-ins for the security regression tests. No database, no
// network, fake secrets only.
process.env.JWT_SECRET = "t".repeat(40);
process.env.JWT_REFRESH_SECRET = "r".repeat(40);

const express = require("express");
const User = require("../../models/User");
const Stockist = require("../../models/Stockist");
const Purchaser = require("../../models/Purchaser");
const Staff = require("../../models/Staff");
const { issueAccessToken } = require("../../utils/tokenService");

const IDS = {
  owner: "507f1f77bcf86cd799439001",
  otherOwner: "507f1f77bcf86cd799439002",
  stockist: "507f1f77bcf86cd799439003",
  otherStockist: "507f1f77bcf86cd799439004",
  admin: "507f1f77bcf86cd799439005",
  purchaser: "507f1f77bcf86cd799439006",
  staff: "507f1f77bcf86cd799439007",
  declined: "507f1f77bcf86cd799439008",
  flooder: "507f1f77bcf86cd799439009",
  medicine: "507f1f77bcf86cd799439101",
};

// Mimics a mongoose query: chainable, awaitable.
function query(value) {
  const chain = {
    select: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    populate: () => chain,
    lean: () => chain,
    then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
  };
  return chain;
}

const doc = (data) => (data ? { ...data, toObject: () => ({ ...data }) } : null);

const ACCOUNTS = {
  user: {
    [IDS.owner]: { _id: IDS.owner, role: "medical_owner", medicalName: "Owner Medical", accountStatus: "active" },
    [IDS.otherOwner]: { _id: IDS.otherOwner, role: "medical_owner", medicalName: "Other Medical" },
    [IDS.admin]: { _id: IDS.admin, role: "admin" },
    [IDS.flooder]: { _id: IDS.flooder, role: "medical_owner", medicalName: "Flood Medical" },
  },
  stockist: {
    [IDS.stockist]: { _id: IDS.stockist, name: "Alpha Stockist", status: "approved" },
    [IDS.otherStockist]: { _id: IDS.otherStockist, name: "Beta Stockist", status: "approved" },
    [IDS.declined]: { _id: IDS.declined, name: "Gone Stockist", status: "declined", declined: true },
  },
  purchaser: { [IDS.purchaser]: { _id: IDS.purchaser, fullName: "Test Purchaser" } },
  staff: { [IDS.staff]: { _id: IDS.staff, fullName: "Test Staff" } },
};

function stubAccounts() {
  User.findById = (id) => query(doc(ACCOUNTS.user[String(id)]));
  Stockist.findById = (id) => query(doc(ACCOUNTS.stockist[String(id)]));
  Purchaser.findById = (id) => query(doc(ACCOUNTS.purchaser[String(id)]));
  Staff.findById = (id) => query(doc(ACCOUNTS.staff[String(id)]));
}

const tokenFor = (who) => {
  const role = ACCOUNTS.stockist[IDS[who]]
    ? "stockist"
    : ACCOUNTS.purchaser[IDS[who]]
      ? "purchaser"
      : ACCOUNTS.staff[IDS[who]]
        ? "staff"
        : ACCOUNTS.user[IDS[who]].role;
  return issueAccessToken({ userId: IDS[who], role });
};

async function serve(mounts) {
  const app = express();
  app.use(express.json());
  for (const [path, router] of mounts) app.use(path, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const root = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { as, body } = {}) => {
    const res = await fetch(root + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(as ? { Authorization: `Bearer ${tokenFor(as)}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { server, call };
}

module.exports = { IDS, query, doc, stubAccounts, tokenFor, serve };
