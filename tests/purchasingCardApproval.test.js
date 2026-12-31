// BE-08: only listed stockists may approve a purchasing-card request.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const db = require("./helpers/mongoHarness");
const User = require("../models/User");
const Purchaser = require("../models/Purchaser");
const Stockist = require("../models/Stockist");
const PurchaseCardRequest = require("../models/PurchaseCardRequest");

const BASE = "/api/purchasing-card";

before(() =>
  db.start([
    ["/api/auth", require("../routes/auth")],
    [BASE, require("../routes/purchasingCard")],
  ]),
);
after(() => db.stop());

async function stockist() {
  const account = await db.makeStockist();
  const { accessToken } = await db.login(account, "stockist");
  return { ...account, id: String(account._id), token: accessToken };
}
async function owner() {
  const account = await db.makeOwner();
  const { accessToken } = await db.login(account, "medicalOwner");
  return { ...account, id: String(account._id), token: accessToken };
}

// A request by a purchaser for themself, listing `count` stockists.
async function scenario(count = 3) {
  const account = await db.makePurchaser({ approved: false, verified: false });
  const { accessToken } = await db.login(account, "purchaser");
  const stockists = [];
  for (let i = 0; i < count; i += 1) stockists.push(await stockist());
  const res = await db.call("POST", `${BASE}/request`, {
    token: accessToken,
    body: { stockistIds: stockists.map((s) => s.id), purchaserId: String(account._id) },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { purchaser: account, token: accessToken, stockists, id: res.body.requestId };
}

const approve = (requestId, token, body) =>
  db.call("POST", `${BASE}/approve/${requestId}`, { token, body });
const load = (id) => PurchaseCardRequest.findById(id).lean();
const purchaserState = (id) => Purchaser.findById(id).lean();

test("anonymous and non-stockist callers cannot approve", async () => {
  const s = await scenario();
  const user = await owner();
  assert.equal((await approve(s.id)).status, 401);
  assert.equal((await approve(s.id, user.token)).status, 403);
  assert.equal((await approve(s.id, s.token)).status, 403);
  assert.equal((await load(s.id)).approvals.length, 0);
});

test("an account sharing a stockist's email gains nothing", async () => {
  const s = await scenario();
  const lookalike = await db.makeOwner({ email: s.stockists[0].email });
  const { accessToken } = await db.login(lookalike, "medicalOwner");
  assert.equal((await approve(s.id, accessToken)).status, 403);
  assert.equal((await db.call("GET", `${BASE}/requests`, { token: accessToken })).status, 403);
});

test("an unlisted stockist cannot approve, even by naming a listed one", async () => {
  const s = await scenario();
  const outsider = await stockist();
  const res = await approve(s.id, outsider.token, {
    stockistId: s.stockists[0].id,
    purchaserId: String(s.purchaser._id),
  });
  assert.equal(res.status, 404);
  assert.equal((await load(s.id)).approvals.length, 0);
});

test("forged body identities are ignored; the token decides", async () => {
  const s = await scenario();
  const other = await db.makePurchaser({ approved: false, verified: false });
  for (const [i, who] of s.stockists.entries()) {
    const res = await approve(s.id, who.token, {
      stockistId: s.stockists[(i + 1) % 3].id,
      purchaserId: String(other._id),
    });
    assert.equal(res.status, 200);
  }
  const saved = await load(s.id);
  assert.deepEqual(
    saved.approvals.map((a) => String(a.stockist)),
    s.stockists.map((x) => x.id),
  );
  assert.equal((await purchaserState(s.purchaser._id)).approved, true);
  assert.equal((await purchaserState(other._id)).approved, false);
});

test("three listed stockists approve; the card is granted only on the third", async () => {
  const s = await scenario();
  for (const who of s.stockists.slice(0, 2)) {
    assert.equal((await approve(s.id, who.token, {})).body.message, "Approval recorded");
  }
  assert.equal((await load(s.id)).status, "pending");
  assert.equal((await purchaserState(s.purchaser._id)).approved, false);

  const last = await approve(s.id, s.stockists[2].token, {});
  assert.equal(last.body.approvals, 3);
  assert.equal((await load(s.id)).status, "approved");
  const purchaser = await purchaserState(s.purchaser._id);
  assert.deepEqual([purchaser.approved, purchaser.verified], [true, true]);
});

test("one stockist cannot count twice, in sequence or in parallel", async () => {
  const s = await scenario();
  const results = await Promise.all(
    Array.from({ length: 10 }, () => approve(s.id, s.stockists[0].token, {})),
  );
  assert.ok(results.every((r) => r.status === 200));
  assert.equal((await load(s.id)).approvals.length, 1);
  assert.equal((await load(s.id)).status, "pending");
});

test("concurrent approvals end in one consistent result", async () => {
  const s = await scenario(5);
  const results = await Promise.all(s.stockists.map((w) => approve(s.id, w.token, {})));
  assert.equal(
    results.filter((r) => r.body.message === "Request approved and purchaser granted").length,
    1,
  );
  assert.ok(results.every((r) => r.status === 200 || r.status === 400));
  const saved = await load(s.id);
  assert.equal(saved.status, "approved");
  assert.equal(new Set(saved.approvals.map((a) => String(a.stockist))).size, saved.approvals.length);
});

test("settled requests and bad ids are refused", async () => {
  const s = await scenario(4);
  for (const who of s.stockists.slice(0, 3)) await approve(s.id, who.token, {});
  assert.equal((await approve(s.id, s.stockists[3].token, {})).status, 400);

  const cancelled = await scenario();
  await PurchaseCardRequest.updateOne({ _id: cancelled.id }, { status: "cancelled" });
  assert.equal((await approve(cancelled.id, cancelled.stockists[0].token, {})).status, 400);

  const token = s.stockists[0].token;
  assert.equal((await approve("not-an-id", token, {})).status, 400);
  assert.equal((await approve("507f1f77bcf86cd799439999", token, {})).status, 404);
});

const scan = (token) => db.call("GET", `${BASE}/approve-web?token=${token}`);
const confirm = (who, token) =>
  db.call("POST", `${BASE}/approve-email`, { token: who?.token, body: { token } });
const preview = (who, token) =>
  db.call("POST", `${BASE}/approve-email/preview`, { token: who?.token, body: { token } });
const emailTokens = async (id) => (await load(id)).approvalTokens.map((t) => t.token);

test("a declined stockist cannot approve in the app or from the email", async () => {
  const s = await scenario();
  const [first] = s.stockists;
  const [link] = await emailTokens(s.id);
  await Stockist.updateOne({ _id: first.id }, { status: "declined", declined: true });
  assert.equal((await approve(s.id, first.token, {})).status, 401);
  assert.equal((await confirm(first, link)).status, 401);
  assert.equal((await load(s.id)).approvals.length, 0);
});

test("scanners and link previews following the link change nothing", async () => {
  const s = await scenario();
  const links = await emailTokens(s.id);
  const before = await load(s.id);
  for (const link of links) {
    for (let i = 0; i < 3; i += 1) {
      const res = await scan(link);
      assert.equal(res.status, 200);
      assert.match(res.body, /Nothing has been approved yet/);
      assert.match(res.body, new RegExp(`/approve\\?token=${link}`));
    }
    await db.call("HEAD", `${BASE}/approve-web?token=${link}`);
    assert.equal((await db.call("GET", `${BASE}/approve-email?token=${link}`)).status, 404);
  }
  assert.deepEqual(await load(s.id), before);
  assert.equal((await scan("<script>")).status, 400);
  assert.equal((await db.call("GET", `${BASE}/approve-web?token[$ne]=x`)).status, 400);
});

test("confirming needs the invited stockist, signed in", async () => {
  const s = await scenario();
  const [link] = await emailTokens(s.id);
  const outsider = await stockist();
  const user = await owner();

  assert.equal((await confirm(undefined, link)).status, 401);
  assert.equal((await confirm(user, link)).status, 403);
  assert.equal((await confirm(outsider, link)).status, 404);
  assert.equal((await confirm(s.stockists[1], link)).status, 404); // listed, but not their link
  assert.equal((await preview(outsider, link)).status, 404);
  assert.equal((await confirm(s.stockists[0], { $ne: null })).status, 404);
  assert.equal((await load(s.id)).approvals.length, 0);
});

test("a stockist removed from the list cannot use their link", async () => {
  const s = await scenario(4);
  const [link] = await emailTokens(s.id);
  await PurchaseCardRequest.updateOne({ _id: s.id }, { $pull: { stockists: s.stockists[0].id } });
  assert.equal((await confirm(s.stockists[0], link)).status, 404);
});

test("a preview is read only; confirming works once and resists replay", async () => {
  const s = await scenario();
  const [link] = await emailTokens(s.id);
  const [first] = s.stockists;

  const seen = await preview(first, link);
  assert.equal(seen.status, 200);
  assert.equal(seen.body.data.requesterEmail, s.purchaser.email);
  assert.equal((await load(s.id)).approvals.length, 0);

  const parallel = await Promise.all([1, 2, 3, 4].map(() => confirm(first, link)));
  assert.equal(parallel.filter((r) => r.status === 200 && r.body.message === "Approval recorded").length, 1);
  assert.equal((await confirm(first, link)).status, 400);
  assert.equal((await load(s.id)).approvals.length, 1);
  assert.equal((await preview(first, link)).body.data.linkUsed, true);
});

test("app and email approvals never count one stockist twice", async () => {
  const s = await scenario();
  const links = await emailTokens(s.id);
  await approve(s.id, s.stockists[0].token, {});
  assert.equal((await confirm(s.stockists[0], links[0])).body.message, "Already approved");
  assert.equal((await load(s.id)).approvals.length, 1);

  await confirm(s.stockists[1], links[1]);
  assert.equal((await load(s.id)).status, "pending");
  const last = await confirm(s.stockists[2], links[2]);
  assert.equal(last.body.message, "Request approved and purchaser granted");
  assert.equal((await load(s.id)).status, "approved");
  assert.equal((await approve(s.id, s.stockists[0].token, {})).status, 400);
});

test("a requester cannot point a request at someone else's purchaser", async () => {
  const stockists = [await stockist(), await stockist(), await stockist()];
  const ids = stockists.map((s) => s.id);
  const victim = await db.makePurchaser({ approved: false, verified: false });
  const attacker = await db.makePurchaser();
  const attackerToken = (await db.login(attacker, "purchaser")).accessToken;
  const user = await owner();
  const request = (token, purchaserId) =>
    db.call("POST", `${BASE}/request`, {
      token,
      body: {
        stockistIds: ids,
        purchaserId,
        requester: { fullName: "Forged Name", email: "forged@example.com" },
      },
    });

  assert.equal((await request(attackerToken, String(victim._id))).status, 403);
  assert.equal((await request(user.token, String(victim._id))).status, 403);
  assert.equal((await request(stockists[0].token, String(victim._id))).status, 403);
  assert.equal((await request(user.token, "junk")).status, 400);
  assert.equal((await request(undefined, String(victim._id))).status, 401);

  // An owner may still request for a purchaser they created; names come from the DB.
  await Purchaser.updateOne({ _id: victim._id }, { createdBy: user._id });
  const ok = await request(user.token, String(victim._id));
  assert.equal(ok.status, 200);
  const stored = await load(ok.body.requestId);
  assert.equal(stored.requesterDisplay.email, victim.email);
  assert.equal(stored.requesterDisplay.name, victim.fullName);
});

test("listing shows a stockist only the requests that name them", async () => {
  const s = await scenario();
  const outsider = await stockist();
  const list = (token) => db.call("GET", `${BASE}/requests`, { token });
  assert.ok((await list(s.stockists[0].token)).body.data.some((r) => r._id === s.id));
  assert.equal((await list(outsider.token)).body.data.length, 0);
});

test("a purchaser request never marks a user record as holding the card", async () => {
  const s = await scenario();
  for (const who of s.stockists) await approve(s.id, who.token, {});
  // The requester here is a purchaser, so no User record is touched.
  assert.equal(await User.countDocuments({ hasPurchasingCard: true }), 0);
});

test("the live stream refuses dead sessions and closes when one is revoked", async () => {
  const [live, gone] = [await stockist(), await stockist()];
  const origin = "https://app.example.com";
  global.__ALLOWED_ORIGINS__ = [origin];
  const open = (token) => db.stream(`${BASE}/stream?token=${token}`, { Origin: origin });

  await db.call("POST", "/api/auth/logout", { token: gone.token });
  assert.equal((await open(gone.token)).status, 401);

  const stream = await open(live.token);
  assert.equal(stream.status, 200);
  // Signed out: still an approved stockist that can be named in a request, but
  // the stream opened with the old session must receive nothing.
  await db.call("POST", "/api/auth/logout", { token: live.token });

  const requester = await db.makePurchaser();
  const { accessToken } = await db.login(requester, "purchaser");
  const others = [(await stockist()).id, (await stockist()).id];
  await db.call("POST", `${BASE}/request`, {
    token: accessToken,
    body: { stockistIds: [live.id, ...others] },
  });

  const received = await stream.text(); // resolves only because the server closes it
  assert.ok(!received.includes("newRequest"), "a revoked stockist received a request");
});
