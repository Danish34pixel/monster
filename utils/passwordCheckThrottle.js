// Per-account lockout for stockist password verification. State lives on the
// account, so it holds across IP addresses, processes and restarts. Every
// change is a single-document atomic update.
const Stockist = require("../models/Stockist");

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const maxAttempts = () =>
  Math.floor(positive(process.env.STOCKIST_PASSWORD_MAX_ATTEMPTS, 5));
const lockMs = () =>
  positive(process.env.STOCKIST_PASSWORD_LOCK_MINUTES, 15) * 60 * 1000;

const startLock = (id) =>
  Stockist.updateOne(
    { _id: id, passwordCheckLockUntil: null },
    { $set: { passwordCheckLockUntil: new Date(Date.now() + lockMs()) } },
  );

// Claims one attempt BEFORE the password is compared, so parallel requests
// cannot all slip under the limit. Returns false when the account is locked.
async function reserveAttempt(id) {
  await Stockist.updateOne(
    { _id: id, passwordCheckLockUntil: { $lte: new Date() } },
    { $set: { passwordCheckFailures: 0, passwordCheckLockUntil: null } },
  );

  const claimed = await Stockist.findOneAndUpdate(
    {
      _id: id,
      passwordCheckLockUntil: null,
      // `not $gte` also matches accounts that have no counter yet.
      passwordCheckFailures: { $not: { $gte: maxAttempts() } },
    },
    { $inc: { passwordCheckFailures: 1 } },
    { returnDocument: "after", projection: { passwordCheckFailures: 1 } },
  );

  if (!claimed) {
    // Also repairs a counter left at the limit without a lock time.
    await startLock(id);
    return false;
  }
  if (claimed.passwordCheckFailures >= maxAttempts()) await startLock(id);
  return true;
}

async function clearAttempts(id) {
  await Stockist.updateOne(
    { _id: id },
    { $set: { passwordCheckFailures: 0, passwordCheckLockUntil: null } },
  );
}

module.exports = { reserveAttempt, clearAttempts };
