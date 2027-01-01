// A throwaway MongoDB on 127.0.0.1 for tests that depend on atomic updates.
// Fake secrets, fake accounts, no mail, no network services.
// Set before anything loads dotenv, which never overrides existing values.
process.env.JWT_SECRET = "t".repeat(40);
process.env.JWT_REFRESH_SECRET = "r".repeat(40);
process.env.JWT_ACCESS_EXPIRES_IN = "15m";
process.env.JWT_REFRESH_EXPIRES_IN = "7d";
process.env.AUTH_RATE_LIMIT_MAX = "1000";
process.env.REFRESH_RATE_LIMIT_MAX = "1000";
process.env.FRONTEND_URL = "https://app.example.test";

// Replace the mailer before any route can load it: nothing is ever sent.
const sentMail = [];
const mailerPath = require.resolve("../../utils/mailer");
require.cache[mailerPath] = {
  id: mailerPath,
  filename: mailerPath,
  loaded: true,
  exports: { sendMail: async (message) => sentMail.push(message) },
};

const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { MongoMemoryServer } = require("mongodb-memory-server-core");

const PASSWORD = "Correct-Horse-9";
let mongo;
let server;
let root;

async function start(mounts) {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri("meditrap_test"));
  const app = express();
  app.set("trust proxy", 1); // as in server.js, so tests can vary the client IP
  app.use(express.json());
  for (const [path, router] of mounts) app.use(path, router);
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  root = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  server?.closeAllConnections();
  server?.close();
  // Audit events are written in the background; let them finish first.
  await require("../../utils/eventLog").flushEvents();
  await mongoose.disconnect();
  await mongo?.stop();
}

async function call(method, path, { token, body, ip } = {}) {
  const res = await fetch(root + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(ip ? { "X-Forwarded-For": ip } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

// Raw response, for server-sent event streams.
const stream = (path, headers) =>
  fetch(root + path, { headers, signal: AbortSignal.timeout(10000) });

let counter = 0;
const unique = () => `${process.pid}-${(counter += 1)}`;
const hash = () => bcrypt.hash(PASSWORD, 4);

// Inserted through the driver so each test states exactly the fields it needs.
async function insert(Model, data) {
  const _id = new mongoose.Types.ObjectId();
  await Model.collection.insertOne({ _id, ...data });
  return Model.findById(_id).lean();
}

const makeStockist = async (extra = {}) =>
  insert(require("../../models/Stockist"), {
    name: "Test Stockist",
    email: `stockist-${unique()}@example.com`,
    password: await hash(),
    status: "approved",
    approved: true,
    registrationFeeStatus: "paid",
    ...extra,
  });

const makeOwner = async (extra = {}) =>
  insert(require("../../models/User"), {
    medicalName: "Test Medical",
    ownerName: "Test Owner",
    address: "1 Test Street",
    contactNo: "9999999999",
    drugLicenseImage: "https://example.test/licence.png",
    email: `owner-${unique()}@example.com`,
    drugLicenseNo: `LIC-${unique()}`,
    password: await hash(),
    role: "medical_owner",
    accountStatus: "active",
    subscriptionEndDate: new Date(Date.now() + 864e5),
    ...extra,
  });

const makePurchaser = async (extra = {}) =>
  insert(require("../../models/Purchaser"), {
    fullName: "Test Purchaser",
    email: `purchaser-${unique()}@example.com`,
    password: await hash(),
    photo: "https://example.test/photo.png",
    aadharImage: "https://example.test/id.png",
    accountStatus: "active",
    subscriptionEndDate: new Date(Date.now() + 864e5),
    ...extra,
  });

async function login(account, role) {
  const res = await call("POST", "/api/auth/login", {
    body: { email: account.email, password: PASSWORD, role },
  });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.body.message}`);
  return res.body;
}

module.exports = {
  PASSWORD,
  sentMail,
  start,
  stop,
  call,
  stream,
  insert,
  makeStockist,
  makeOwner,
  makePurchaser,
  login,
};
