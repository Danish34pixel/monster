# Phase 2 Test Results

Run locally on Windows 11, Node 24. No production system, real account or real data was used. No mail was sent.

## Full suite (`npm test`)

| | Tests | Pass | Fail |
|---|---|---|---|
| Before Phase 2 (Phase 1 state) | 223 | 223 | 0 |
| After Phase 2 | 265 | 265 | 0 |
| After the remaining-gaps follow-up | 289 | 289 | 0 |

The final suite ran three times: 289 / 289 each time.

`npm test` now preloads `tests/helpers/isolate.js`: `.env` is not read and only a local MongoDB can be opened. A run with all non-local network connections blocked passed with zero attempted. **Earlier runs did load `.env` into the test process** (they connected only to stubs or the local test database).

## New tests (42)

| File | Tests | Covers |
|---|---|---|
| `stockistPasswordVerify.test.js` | 8 | Anonymous and cross-account refusal, identical errors, counting, reset, lockout across IPs, expiry, 25 concurrent guesses |
| `stockistPasswordRateLimit.test.js` | 1 | Limiter follows the account across IPs |
| `sessionRevocation.test.js` | 19 | Every denied status, revocation of live tokens, refresh, rotation and replay, parallel refresh, logout, password reset, pre-change tokens |
| `purchasingCardApproval.test.js` | 14 | Roles, unlisted and forged callers, duplicates, concurrency, email links, request ownership, live stream |

These run against a real, throwaway MongoDB on 127.0.0.1 (`mongodb-memory-server-core`, added as a development dependency), so the atomic updates are exercised for real. The first run downloads a MongoDB binary of about 600 MB.

## Added by the follow-up
| File | Tests | Covers |
|---|---|---|
| `loginLockout.test.js` | 8 | Multiple IPs, concurrency, expiry, reset, unknown accounts, timing, both login endpoints |
| `logout.test.js` | 4 | Expired access token, refresh only, nothing usable, pre-change tokens |
| `accountStatusConsistency.test.js` | 6 | Active, declined, rejected, re-approved, read-only diagnostic |
| `listLimits.test.js` | 2 | Oversized list rejection |
| `purchasingCardApproval.test.js` | +4 | Scanner GET and HEAD, unauthorised POST, replay, duplicates (the old GET-approval tests were replaced) |

## Client checks
- The real web modules and the real mobile logout module ran against the real backend with grace 0: single refresh for parallel requests and tabs, logout revocation, offline logout, logout during refresh. This used a temporary script, not a test in either client repository.
- `vite build` succeeds. ESLint on changed files shows no new errors; `config/api.js` and `authFlow.js` had 6 each before and still do.

## Changes to Phase 1 tests
- `medicineAuthorization.test.js`: a declined stockist now gets 401 (session refused) instead of 403. The write is still blocked.
- `sensitiveLogging.test.js`: added a stub for the new session collection.

## Other checks
| Check | Result |
|---|---|
| `git diff --check` | Clean in all three repositories |
| `npm run preflight` | Passes with dummy values (it reads only environment variables) |
| `.env` files | Checksums unchanged in all three projects |
| `server.js` | Syntax check only; never started |
| `node --check` on changed files | Passed |
| Lint / build | None configured |
| Secret scan | Two matches, both invented fixtures in `sensitiveLogging.test.js` |
| `npm audit` | 4 (3 critical, 1 high), was 41 |
| `npm audit --omit=dev` | 3 (2 critical, 1 high), was 39 |

## Not tested
- `server.js` was not started, because it would use the real `.env`. App-level middleware order was reviewed, not run.
- The web pages were not opened in a browser and the mobile app was not run on a device or emulator.
- Real SMTP delivery with Nodemailer 11.
- Multi-instance deployment and load.
- The new tests were not run against the old code to show them failing there.
