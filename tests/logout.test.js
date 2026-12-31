// Logout revokes the server session, with an access token, a refresh token or both.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const db = require("./helpers/mongoHarness");
const { issueRefreshToken } = require("../utils/tokenService");

before(() => db.start([["/api/auth", require("../routes/auth")]]));
after(() => db.stop());

const session = async () => {
  const account = await db.makeOwner();
  return { account, ...(await db.login(account, "medicalOwner")) };
};
const logout = (options) => db.call("POST", "/api/auth/logout", options);
const refresh = (refreshToken) => db.call("POST", "/api/auth/refresh", { body: { refreshToken } });
const me = (token) => db.call("GET", "/api/auth/me", { token });
const expired = (s) =>
  jwt.sign(
    { ...jwt.decode(s.accessToken), iat: 1, exp: 2 },
    process.env.JWT_SECRET,
  );

test("an expired access token plus the refresh token still revokes the session", async () => {
  const s = await session();
  const res = await logout({ token: expired(s), body: { refreshToken: s.refreshToken } });
  assert.equal(res.status, 200);
  assert.equal((await me(s.accessToken)).status, 401);
  assert.equal((await refresh(s.refreshToken)).status, 401);
});

test("the refresh token alone is enough, and repeating it is harmless", async () => {
  const s = await session();
  assert.equal((await logout({ body: { refreshToken: s.refreshToken } })).status, 200);
  assert.equal((await logout({ body: { refreshToken: s.refreshToken } })).status, 200);
  assert.equal((await me(s.accessToken)).status, 401);
});

test("nothing usable means 401, and other sessions are untouched", async () => {
  const s = await session();
  const other = await db.login(s.account, "medicalOwner");
  assert.equal((await logout({})).status, 401);
  assert.equal((await logout({ token: "junk", body: { refreshToken: "junk" } })).status, 401);
  assert.equal((await logout({ token: expired(s) })).status, 401);
  await logout({ token: s.accessToken });
  assert.equal((await me(other.accessToken)).status, 200);
});

test("a pre-change refresh token ends every session of the account", async () => {
  const s = await session();
  const legacy = issueRefreshToken({
    userId: String(s.account._id),
    email: s.account.email,
    role: "medical_owner",
  });
  assert.equal((await logout({ body: { refreshToken: legacy } })).status, 200);
  assert.equal((await me(s.accessToken)).status, 401);
  assert.equal((await logout({ body: { refreshToken: legacy } })).status, 401);
});
