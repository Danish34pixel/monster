// Account-level lockout for password login, on top of the per-IP limiter.
// State is in MongoDB, so it holds across IP addresses, instances and
// restarts. It behaves the same whether or not the account exists.
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const LoginThrottle = require("../models/LoginThrottle");

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
// A counter with no attempts for this long is forgotten.
const IDLE_MS = 24 * 60 * 60 * 1000;
const BCRYPT_COST = 12; // the cost used for stored passwords

// Compared against when there is no account, so both cases take as long.
let dummyHash;
const getDummyHash = () =>
  (dummyHash ||= bcrypt.hash(crypto.randomBytes(32).toString("hex"), BCRYPT_COST));
getDummyHash();

// `bucket` is the account collection: the same email may exist in several.
const loginKey = (bucket, email) =>
  crypto
    .createHmac("sha256", String(process.env.JWT_SECRET || "login-throttle"))
    .update(`${bucket}:${String(email).trim().toLowerCase()}`)
    .digest("hex");

const startLock = (key) =>
  LoginThrottle.updateOne(
    { _id: key, lockUntil: null },
    { $set: { lockUntil: new Date(Date.now() + LOCK_MS) } },
  );

// Claims an attempt BEFORE the password is compared, so parallel requests
// cannot all pass the check. Returns false while the identifier is locked.
async function reserveLoginAttempt(key) {
  const now = new Date();
  try {
    await LoginThrottle.updateOne(
      { _id: key },
      { $setOnInsert: { failures: 0, lockUntil: null, expiresAt: new Date(+now + IDLE_MS) } },
      { upsert: true },
    );
  } catch (err) {
    if (err.code !== 11000) throw err; // another request inserted it first
  }
  await LoginThrottle.updateOne(
    { _id: key, lockUntil: { $lte: now } },
    { $set: { failures: 0, lockUntil: null } },
  );

  const claimed = await LoginThrottle.findOneAndUpdate(
    { _id: key, lockUntil: null, failures: { $lt: MAX_FAILURES } },
    { $inc: { failures: 1 }, $set: { expiresAt: new Date(+now + IDLE_MS) } },
    { returnDocument: "after" },
  );
  if (!claimed) {
    await startLock(key);
    return false;
  }
  if (claimed.failures >= MAX_FAILURES) await startLock(key);
  return true;
}

const clearLoginAttempts = (key) => LoginThrottle.deleteOne({ _id: key });

// Runs a real bcrypt comparison even when there is no stored hash.
async function passwordMatches(password, storedHash) {
  const match = await bcrypt.compare(String(password), String(storedHash || (await getDummyHash())));
  return Boolean(storedHash) && match;
}

const LOCKED_RESPONSE = {
  success: false,
  message: "Too many failed attempts. Please try again later.",
};

module.exports = {
  loginKey,
  reserveLoginAttempt,
  clearLoginAttempts,
  passwordMatches,
  LOCKED_RESPONSE,
  MAX_FAILURES,
};
