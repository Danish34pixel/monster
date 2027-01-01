// Server-side session state behind the stateless JWTs.
//
// - every login gets a session id (`sid`) carried by both tokens
// - refresh tokens are single-use (`jti`); presenting an old one ends the session
// - `tokenVersion` on the account ends every session of that account at once
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const AuthSession = require("../models/AuthSession");
const {
  issueAccessToken,
  issueRefreshToken,
  buildTokenPayload,
} = require("../utils/tokenService");

// Tokens issued before this feature carry neither `sid` nor `jti`.
const LEGACY_JTI = "legacy";

// The web app can send the same refresh token from parallel requests or tabs.
// For this long after a rotation, the immediately previous token is answered
// with the current one instead of being treated as theft. 0 disables it.
function graceMs() {
  const seconds = Number(process.env.REFRESH_REUSE_GRACE_SECONDS || 10);
  return (Number.isFinite(seconds) && seconds >= 0 ? seconds : 10) * 1000;
}

function signTokens(account, role, sid, jti) {
  const payload = { ...buildTokenPayload(account, role), sid };
  const refreshToken = issueRefreshToken({ ...payload, jti });
  return {
    accessToken: issueAccessToken(payload),
    refreshToken,
    expiresAt: new Date(jwt.decode(refreshToken).exp * 1000),
  };
}

const publicTokens = ({ accessToken, refreshToken }) => ({ accessToken, refreshToken });

// Call after a successful authentication.
async function issueSession(account, role) {
  const sid = crypto.randomUUID();
  const jti = crypto.randomUUID();
  const tokens = signTokens(account, role, sid, jti);
  await AuthSession.create({
    _id: sid,
    accountId: String(account._id),
    jti,
    expiresAt: tokens.expiresAt,
  });
  return publicTokens(tokens);
}

async function isSessionActive(sid, accountId) {
  const session = await AuthSession.findById(String(sid)).lean();
  return Boolean(
    session && !session.revokedAt && session.accountId === String(accountId),
  );
}

async function revokeSession(sid) {
  await AuthSession.updateOne({ _id: String(sid) }, { $set: { revokedAt: new Date() } });
}

// Exchanges a verified refresh token for a new pair, or returns null.
async function rotateSession(account, role, decoded, rawToken) {
  const accountId = String(account._id);
  const sid =
    decoded.sid || `legacy-${crypto.createHash("sha256").update(rawToken).digest("hex")}`;
  const presented = decoded.jti || LEGACY_JTI;

  if (!decoded.sid) {
    // A pre-existing refresh token is adopted once; its hash names the session.
    try {
      await AuthSession.updateOne(
        { _id: sid },
        {
          $setOnInsert: {
            accountId,
            jti: LEGACY_JTI,
            expiresAt: new Date(decoded.exp * 1000),
          },
        },
        { upsert: true },
      );
    } catch (err) {
      if (err.code !== 11000) throw err; // lost an identical concurrent insert
    }
  }

  const nextJti = crypto.randomUUID();
  const tokens = signTokens(account, role, sid, nextJti);
  // Atomic compare-and-swap: only one caller can spend a given refresh token.
  const rotated = await AuthSession.findOneAndUpdate(
    { _id: sid, accountId, jti: presented, revokedAt: null },
    {
      $set: {
        jti: nextJti,
        previousJti: presented,
        rotatedAt: new Date(),
        expiresAt: tokens.expiresAt,
      },
    },
    { returnDocument: "after" },
  );
  if (rotated) return publicTokens(tokens);

  const current = await AuthSession.findById(sid).lean();
  if (!current || current.revokedAt || current.accountId !== accountId) return null;

  if (
    current.previousJti === presented &&
    Date.now() - new Date(current.rotatedAt).getTime() < graceMs()
  ) {
    return publicTokens(signTokens(account, role, sid, current.jti));
  }

  await revokeSession(sid); // an already-rotated token came back
  return null;
}

// Invalidates every token of a loaded account document. Caller saves it.
function bumpTokenVersion(doc) {
  if (typeof doc.$inc === "function") doc.$inc("tokenVersion", 1);
  else doc.tokenVersion = (doc.tokenVersion || 0) + 1;
}

const tokenVersionMatches = (decoded, account) =>
  Number(decoded.tv || 0) === Number(account.tokenVersion || 0);

module.exports = {
  issueSession,
  rotateSession,
  isSessionActive,
  revokeSession,
  bumpTokenVersion,
  tokenVersionMatches,
};
