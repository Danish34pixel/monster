# Phase 2 Remaining Gaps

Status: implemented and tested locally. **Not committed, not pushed, not deployed.** No production data, database or credential was touched.
The backend repository is public: do not push this file before the fixes are live.

| Task | Result |
|---|---|
| 1. Login brute-force protection | Done |
| 2. Refresh concurrency | Done in the web client; grace 0 works with it |
| 3. Logout integration | Done in web and mobile; needs a new mobile release |
| 4. Email approval | Done |
| 5. Account status consistency | Code fixed; **existing records not yet checked** |
| 6. Dependencies | 41 findings reduced to 4; the 4 are documented below |

## 1. Login lockout
- 5 consecutive failures lock the identifier for 15 minutes. Success clears the counter. The IP limiter is unchanged.
- Applies to `POST /api/auth/login` and `POST /api/purchaser/login`. The second was not in the request but would have bypassed the lockout.
- The identifier is the account type plus the trimmed, lower-cased email, stored only as a keyed hash in a new `loginthrottles` collection, so it works across instances and restarts.
- The attempt is counted atomically before the password is compared.
- Unknown and known emails get the same responses and are both counted. A dummy bcrypt comparison keeps timing comparable.
- Counters idle for 24 hours are removed by a TTL index, so "consecutive" means without a success within that window.
- Requests rejected by input validation (for example a too-short password) are not counted; they never reach a password check.

**Trade-off:** anyone who knows an email address can keep that account locked by failing five times every 15 minutes. A password reset does not lift the lock. This comes with a strict per-account lockout; a CAPTCHA or emailed unlock would soften it.

## 2. Refresh concurrency
The web client (`componenets/config/api.js`) now runs one refresh at a time: a shared promise within a tab and a Web Lock across tabs. A waiting request reuses the new token. A result that arrives after logout is discarded.

Verified with the real web module against the real backend at `REFRESH_REUSE_GRACE_SECONDS=0`: 12 parallel requests and 4 simulated tabs each caused exactly one refresh.

Grace 0 is safe **once the new web build is deployed and old tabs have reloaded**. Two cases remain: if the server rotates but the response is lost, the user is signed out on the next refresh; browsers without the Web Locks API coordinate only within a tab. The default stays 10 and `.env` was not changed.

## 3. Logout
- Backend: `/api/auth/logout` now also accepts `{ refreshToken }`, so a session can be revoked after the access token has expired. It no longer depends on billing or account-state checks.
- Web: `utils/authFlow.js` logout calls it (all web logout buttons use this function).
- Mobile: the three logout buttons (profile, purchaser, stockist dashboard) call it.
- Local tokens are always cleared. If the server cannot be reached, the user is told the server session was not ended. Tokens are not kept for a retry.
- Mobile owner and stockist logins do not store a refresh token. If their access token has already expired, there is nothing left on the device to revoke with.

## 4. Email approval
- The link goes to a new web page, `/approve`, which previously did not exist.
- Opening it changes nothing. A signed-in stockist sees the requester and presses "Approve request".
- New endpoints: `POST /api/purchasing-card/approve-email/preview` (read only) and `POST /api/purchasing-card/approve-email`. The caller must be the stockist the link was issued to and still be listed.
- Links work once; parallel and repeated submissions count once.
- `GET /approve-web` no longer approves. It returns a static page pointing to `/approve`.
- After signing in, the stockist opens the email link again; the login flow was not changed.

## 5. Account status
Flows reviewed: admin verify and reject (`adminController`), user approve and decline (`userController`), stockist approve and decline, staff approve and decline, payment activation, card approval.

Problems found and fixed:
- Decline left `accountStatus: "active"`. It now sets `rejected` and remembers the earlier status.
- Approve left a rejected account locked. It now restores the earlier status (or `active` if paid, otherwise `pending_payment`), so approval does not skip payment.

Noted, not changed: purchasers have no `declined` field, so for them only `accountStatus` counts, and a late successful payment would set a rejected purchaser back to `active`. Payment code was out of scope.

### Read-only diagnostic
`scripts/diagnoseAccountStatus.js` runs only `find` queries, reads no `.env`, and prints ids, not names or emails. It also lists cards approved by unlisted stockists. Run it yourself with a read-only database user:

```
DIAGNOSTIC_MONGO_URI="<read-only connection string>" node scripts/diagnoseAccountStatus.js
```

Quick check in mongosh:

```js
db.users.find({ declined: true, accountStatus: "active" }, { approved: 1, verifiedAt: 1, approvedAt: 1 })
```

`approved: true` usually means an admin re-verified the account and the flag was left behind (locked out after deployment). `approved: false` means an admin declined it.

## 6. Dependencies
| | Total | Critical | High | Moderate |
|---|---|---|---|---|
| Before, all | 41 | 4 | 35 | 2 |
| Before, production | 39 | 3 | 34 | 2 |
| After, all | 4 | 3 | 1 | 0 |
| After, production | 3 | 2 | 1 | 0 |

The two extra "all" findings before were development dependencies, one of them added for the tests.

Changes: `mongoose` 8.18.1 → 8.24.15, `mongodb` 6.19.0 → 6.22.0 (also forced on mongoose through `overrides`), `multer` 2.1.1 → 2.5.0, `express-rate-limit` 8.3.2 → 8.7.6, `jimp` 1.6.1 → 1.7.0, `nodemailer` 8.0.5 → **11.4.1 (major)**, and lockfile updates for `express`, `body-parser`, `qs`, `proxy-addr`, `axios`, `brace-expansion`. `npm audit fix --force` was not used.

Nodemailer 11 needs Node 20 or newer, verifies TLS certificates on remote fetches, and rejects malformed addresses. Real mail delivery was tested only against a local SMTP stub; send one real message in staging. The sender address in the local configuration parses correctly.

### Still open
| Package | Why not fixed | Exposure | Recommendation |
|---|---|---|---|
| `mongodb` (GHSA-qmhq-mh7j-xr7c) | Fix is in driver 7.8, which needs mongoose 9 (major) | Only `mongodb+srv://` connections, and needs DNS control. The local configuration does not use `+srv`; **check the hosted value** | Use a `mongodb://` host list, or plan the mongoose 9 upgrade |
| `mongodb` (GHSA-c5cf-gf4q-92vj) | Same | OIDC authentication only, not used | Same upgrade |
| `mongoose` | Listed only because of the driver | As above | Same upgrade |
| `mongodb-memory-server-core` | Fix is a major version | Tests only, local connections | Upgrade with the above |
| `zod` (GHSA-mrhx-c7xc-m3w5) | Fix is zod 4 (major); jimp also depends on zod 3 | Unbounded arrays. **Mitigated:** all four array fields now reject more than 1000 items before checking them | Migrate to zod 4 separately |

### All findings at the start of this task
| Package | Severity | Kind | Where | Status | Cause |
|---|---|---|---|---|---|
| `@jimp/core` | high | transitive | runtime | Fixed | through @jimp/types, @jimp/utils |
| `@jimp/diff` | high | transitive | runtime | Fixed | through @jimp/plugin-resize, @jimp/types, @jimp/utils |
| `@jimp/js-bmp` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types, @jimp/utils |
| `@jimp/js-gif` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types |
| `@jimp/js-jpeg` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types |
| `@jimp/js-png` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types |
| `@jimp/js-tiff` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types |
| `@jimp/plugin-blit` | high | transitive | runtime | Fixed | through @jimp/types, @jimp/utils, zod |
| `@jimp/plugin-blur` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/utils |
| `@jimp/plugin-circle` | high | transitive | runtime | Fixed | through @jimp/types, zod |
| `@jimp/plugin-color` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types, @jimp/utils, … |
| `@jimp/plugin-contain` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/plugin-blit, @jimp/plugin-resize, … |
| `@jimp/plugin-cover` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/plugin-crop, @jimp/plugin-resize, … |
| `@jimp/plugin-crop` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types, @jimp/utils, … |
| `@jimp/plugin-displace` | high | transitive | runtime | Fixed | through @jimp/types, @jimp/utils, zod |
| `@jimp/plugin-dither` | high | transitive | runtime | Fixed | through @jimp/types |
| `@jimp/plugin-fisheye` | high | transitive | runtime | Fixed | through @jimp/types, @jimp/utils, zod |
| `@jimp/plugin-flip` | high | transitive | runtime | Fixed | through @jimp/types, zod |
| `@jimp/plugin-hash` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/js-bmp, @jimp/js-jpeg, … |
| `@jimp/plugin-mask` | high | transitive | runtime | Fixed | through @jimp/types, zod |
| `@jimp/plugin-print` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/js-jpeg, @jimp/js-png, … |
| `@jimp/plugin-quantize` | high | transitive | runtime | Fixed | through zod |
| `@jimp/plugin-resize` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/types, zod |
| `@jimp/plugin-rotate` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/plugin-crop, @jimp/plugin-resize, … |
| `@jimp/plugin-threshold` | high | transitive | runtime | Fixed | through @jimp/core, @jimp/plugin-color, @jimp/plugin-hash, … |
| `@jimp/types` | high | transitive | runtime | Fixed | through zod |
| `@jimp/utils` | high | transitive | runtime | Fixed | through @jimp/types |
| `axios` | high | transitive | runtime | Fixed | 14 advisory(ies), e.g. Axios: Prototype pollution gadget in fetch adapter can alter outbound requests |
| `body-parser` | high | transitive | runtime | Fixed | 2 advisory(ies), e.g. body-parser vulnerable to denial of service when invalid limit value silently di |
| `brace-expansion` | high | transitive | dev/test only | Fixed | 6 advisory(ies), e.g. brace-expansion: DoS via exponential-time expansion of consecutive non-expanding |
| `express-rate-limit` | moderate | direct | runtime | Fixed | through ip-address |
| `ip-address` | high | transitive | runtime | Fixed | 6 advisory(ies), e.g. ip-address has XSS in Address6 HTML-emitting methods |
| `jimp` | high | direct | runtime | Fixed | through @jimp/core, @jimp/diff, @jimp/js-bmp, … |
| `mongodb` | critical | direct | runtime | **Open** | 3 advisory(ies), e.g. MongoDB Node.js driver SRV validation can redirect database traffic outside the  |
| `mongodb-memory-server-core` | critical | direct | dev/test only | **Open** | through mongodb |
| `mongoose` | critical | direct | runtime | **Open** | 12 advisory(ies), e.g. Mongoose's Improper Sanitization of $nor in sanitizeFilter May Allow NoSQL Injec |
| `multer` | high | direct | runtime | Fixed | 6 advisory(ies), e.g. Multer vulnerable to Denial of Service via deeply nested field names |
| `nodemailer` | high | direct | runtime | Fixed | 18 advisory(ies), e.g. Nodemailer: CRLF injection in Nodemailer List-* header comments allows arbitrary |
| `proxy-addr` | critical | transitive | runtime | Fixed | 1 advisory(ies), e.g. proxy-addr vulnerable to IP spoofing via IPv4-mapped IPv6 trust subnet |
| `qs` | moderate | transitive | runtime | Fixed | 4 advisory(ies), e.g. qs has a remotely triggerable DoS: qs.stringify crashes with TypeError on null/u |
| `zod` | high | direct | runtime | **Open** | 1 advisory(ies), e.g. Zod can exhaust memory while validating oversized constrained collections |

## Other observations (not changed)
- `server.js` accepts very large request bodies, which enlarges any memory-exhaustion risk.
- `controllers/documentVerificationController.js` imports Jimp in the pre-1.0 way, so QR decoding probably never runs. This predates these changes.
