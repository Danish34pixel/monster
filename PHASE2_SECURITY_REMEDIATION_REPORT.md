# Phase 2 Security Remediation: BE-06, BE-07, BE-08

Status: implemented and tested locally. **Not committed, not pushed, not deployed.**
This repository is public: do not push this file before the fixes are live.

A follow-up closed further gaps (login lockout, client logout and refresh, email approval, account status, dependencies): see `PHASE2_REMAINING_GAPS_REPORT.md`.

Test results: `PHASE2_TEST_RESULTS.md`. Client impact and rollout: `PHASE2_COMPATIBILITY_REPORT.md`.

| Finding | Severity | Status |
|---|---|---|
| BE-06 Unlimited stockist password guessing | High | Fixed for `POST /api/stockist/verify-password` |
| BE-07 Declined or revoked accounts retain access | High | Fixed |
| BE-08 Unlisted stockist can approve a purchasing-card request | High | Fixed |

---

## BE-06: stockist password guessing (High)

**Vulnerability.** Any signed-in account could test passwords against any stockist id, with no limit on attempts.

**Root cause.** The handler took `id` and `password` from the body, never compared `id` with the caller, and had no rate limit or failure tracking. Different responses also showed whether an id existed.

**Remediation**
- Only the stockist named by the token may check their own password. Everyone else, admins included, gets the same 403 before any database lookup.
- An account-keyed rate limiter (`passwordVerifyLimiter`).
- A lockout stored on the stockist document. Each attempt is claimed atomically **before** the password is compared, so parallel requests cannot exceed the limit.
- Success resets the counter. A lock expires by itself; no unauthenticated request or password reset clears it.
- The lock state is two fields (a counter and a time), hidden from queries and JSON.

**Configuration**

| Variable | Default | Meaning |
|---|---|---|
| `STOCKIST_PASSWORD_MAX_ATTEMPTS` | 5 | Failures before the lock |
| `STOCKIST_PASSWORD_LOCK_MINUTES` | 15 | Lock duration |
| `STOCKIST_PASSWORD_RATE_LIMIT_MAX` | 10 | Requests per account per 15 minutes |

**Files:** `controllers/stockistController.js`, `routes/stockist.js`, `middleware/rateLimiters.js`, `models/Stockist.js`, `utils/passwordCheckThrottle.js` (new).

**Tests:** `tests/stockistPasswordVerify.test.js` (8), `tests/stockistPasswordRateLimit.test.js` (1). All pass.

**Remaining limitations**
- Login endpoints now also have a per-account lockout (added in the follow-up).
- The rate limiter is in memory (per process). The lockout is in the database.
- Someone holding a stockist's valid token can lock that stockist out of this one check. Login is not affected.

---

## BE-07: revoked accounts keep access (High)

**Vulnerability.** Declining, rejecting or resetting the password of an account did not stop its existing access or refresh tokens. Refresh tokens could be reused until expiry, and logout did nothing.

**Root cause.** Tokens were stateless. `authenticate` checked only the signature and that the account existed.

**Remediation**
- One rule (`utils/accountStatus.js`) applied on every protected request, on optional authentication, on refresh, at login and on the live stream. Denied: `declined: true`; `accountStatus` of rejected, suspended, blocked, revoked or declined; a stockist whose `status` is not approved; a staff member who is not approved.
- `pending_payment`, `pending_admin_verification` and `expired` accounts keep their session, as before, so they can pay. Feature routes still block them.
- `tokenVersion` on all four account types. Raised on password reset (all three paths), admin rejection, user decline, stockist decline and staff decline.
- A server-side session per login (`AuthSession`). Refresh tokens are single-use, rotated by an atomic compare-and-swap. Reusing a rotated token ends the session.
- Logout ends that session only.
- Admin re-verification now clears `declined`; old tokens stay invalid.

**Suspended / blocked / revoked.** No current schema or admin action sets these values. They are denied if present, but there is no screen or endpoint to set them.

**Deliberate trade-off (please confirm).** For `REFRESH_REUSE_GRACE_SECONDS` (default 10) after a rotation, the previous refresh token is answered with the current chain instead of ending the session. The web app can send the same token from parallel requests, and strict single use would sign real users out. The cost: a stolen token replayed within that window also works. The web app now serialises refreshes (follow-up), so it can be set to `0` after that build is deployed.

**Logout policy.** Logout accepts the access token, the refresh token, or both. New tokens: only the current session ends. Tokens issued before this change carry no session id, so logging out with one ends **all** sessions of that account.

**Files:** `middleware/auth.js`, `routes/auth.js`, `routes/purchasingCard.js`, `controllers/{purchaser,password,resetPasswordPage,stockist,user,admin,staff}Controller.js`, `models/{User,Stockist,Purchaser,Staff}.js`, `utils/tokenService.js`, and new `models/AuthSession.js`, `services/sessionService.js`, `utils/accountStatus.js`.

**Tests:** `tests/sessionRevocation.test.js` (19), plus the live-stream test in `tests/purchasingCardApproval.test.js`. All pass.

**Remaining limitations**
- Token lifetimes are unchanged. Sessions slide with each refresh and have no absolute maximum age.
- A pre-change access token stays usable until it expires even after its refresh token has been rotated. Status changes and `tokenVersion` increases do stop it.
- Password resets done **before** deployment do not invalidate older tokens.
- A live stream is re-checked when the next event is sent, not at the instant of revocation. No data reaches a revoked stream.
- Changing the database by hand takes effect for status fields immediately; to end sessions for any other reason, increase `tokenVersion`.

---

## BE-08: unlisted stockist approvals (High)

**Vulnerability.** Any stockist could approve any purchasing-card request, so three unrelated stockists could grant a card.

**Root cause.** The handler never checked the request's stockist list. It also identified a "stockist" by email fallback, updated without atomicity, and the email link could count the same stockist a second time.

**Remediation**
- Approve and list require a stockist token. The email fallback is removed; the body is ignored.
- Not listed returns 404. Invalid ids return 400. Non-pending requests return 400.
- One service (`services/purchasingApprovalService.js`) handles both in-app and email approval: an atomic push conditional on pending, listed and not yet approved; then an atomic `pending` to `approved` change, so only one call grants the card. Only distinct listed stockists count.
- Email approval needs the invited, signed-in stockist and an explicit POST; links work once.
- Creating a request: a purchaser may name only their own record; an owner only a purchaser they created; other roles none. Displayed name and email come from the database, not the body.
- The live stream uses the same session checks.

**Files:** `routes/purchasingCard.js`, `services/purchasingApprovalService.js` (new). No payment, Razorpay, subscription or billing code changed.

**Tests:** `tests/purchasingCardApproval.test.js` (14). All pass.

**Remaining limitations**
- Requests have no expiry. No such business rule exists, so none was invented.
- Approval status and the card grant are separate writes (no transaction). A crash between them leaves a request approved without the grant; fix such a record by hand.
- Email approval by GET and the missing `/approve` page were fixed in the follow-up.
- Approvals recorded before this change are not re-validated. Unlisted ones no longer count, but requests already marked approved stay approved. See the check under manual actions.

---

## Migration requirements
`loginthrottles` is a new collection with an expiry index. `users.statusBeforeRejection` is a new optional field.

No schema backfill. Missing `tokenVersion` and lockout fields count as zero. MongoDB creates the `AuthSession` collection and its expiry index on first use (the database user needs index creation rights).

## Manual actions before deployment
1. **Find accounts that will be newly locked out.** Admin re-verification previously left `declined: true`. In `users` and `purchasers`, look for `{ declined: true, accountStatus: "active" }`. Confirm which are legitimate and clear the flag (running "verify user" or "approve" again after deployment also does it). `scripts/diagnoseAccountStatus.js` lists them.
2. **Review past approvals.** Look in `purchasecardrequests` for `status: "approved"` where some `approvals.stockist` is not in `stockists`; those cards may be fraudulent.
3. Keep the refresh grace at 10 until the new web build is live, then set it to 0.
4. Deploy to isolated staging first, together with Phase 1.
5. Phase 1 actions (secret rotation) remain outstanding.
