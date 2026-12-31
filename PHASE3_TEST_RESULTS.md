# Meditrap Phase 3 — Test Results

Tests use a throwaway MongoDB on 127.0.0.1, a fake Razorpay and a stubbed mailer. They do not load `.env`.

## Final code

| Check | Result |
|---|---|
| `npm test`, three consecutive runs | 355 passed, 0 failed, 0 skipped, each run |
| `npm test` with non-local connections blocked | 355 passed; nothing logged |
| Client modules end to end (web and mobile script) | All checks passed (run before the last backend fix) |
| `npm audit` / `--omit=dev` | 4 (3 critical, 1 high) / 3 (2 critical, 1 high) |
| `npm run preflight` (dummy values) | Passed |
| `git diff --check` | Exit 0 (line-ending warnings only); no trailing whitespace in new files |
| `.env`, `.env.example` checksums | Unchanged |
| Secret scan | 2 flagged lines, both deliberate fixtures in `tests/sensitiveLogging.test.js`; `.env.example` holds no current secret |

## Failures seen during this patch

The first three-run attempt (353 tests) had 2 or 3 failures per run:

- A logging test still read `server.js` after the code moved to `app.js`. Test updated.
- The upload test counted temporary files written by another test file running in parallel. Test narrowed to its own files.
- Two rate-limit tests timed out (about 104 s) in one run. They have not recurred in the eight full runs since; machine load is the likely cause but was not confirmed.

## Phase 3 tests (66; baseline after Phase 2 was 289)

| File | Count | Covers |
|---|---|---|
| `phase3Access.test.js` | 18 | P3-05 to P3-11 |
| `phase3Payments.test.js` | 8 | P3-12 to P3-14 and normal payment flows |
| `phase3Refunds.test.js` | 22 | Refunds, disputes, signatures, retries, concurrency, stockist billing, event log |
| `phase3Uploads.test.js` | 7 | Stockist image uploads |
| `phase3Infrastructure.test.js` | 10 | Body limit, `NODE_ENV`, HTTPS, debug routes, `/uploads` |
| `phase3ExistingData.test.js` | 1 | Saving existing records adds and loses nothing |

Concurrency covered: many events for one payment, refunds of different payments together, a refund during a new purchase, and dispute opened and won at once.

## Failing before the fix, passing after

- P3-06 to P3-14. For P3-05 the pre-fix behaviour rests on code reading (the function was not yet exported).
- Uploads: 6 of 7 tests failed before the change.
- Server level: 5 of 10 tests failed against a **reconstruction** of the pre-fix app, covering body limit, `NODE_ENV`/HTTPS/CORS, debug in production, debug listing contents and `/uploads`. The original `server.js` could not be run safely.
- Lost registration dispute and missing event-log types: each reproduced by a failing test first.

## What "server level" means here

The tests load the real `app.js`, the same Express configuration `server.js` serves, with isolated settings. `server.js` startup itself (exit on a bad environment, database connection, listening) was **not executed**; its ordering is checked by reading the source, and the validation function and preflight script are tested directly.

## Changed pre-existing tests

- `purchasingCardApproval.test.js`: revokes a stockist by logout instead of declining them.
- `subscriptionPayment.test.js`, `razorpayPaymentSecurity.test.js`, `helpers/billingHarness.js`: stub the new adjustment service, since they run without a database.
- `helpers/paymentFakes.js`: the fake Razorpay can now fetch an order.
- `sensitiveLogging.test.js`: reads `app.js`.
- `phase3Infrastructure.test.js`: rewritten to use the real app.

## Not tested

Razorpay sandbox (refunds, disputes and payments), browser or device runs, the production proxy, Cloudinary itself, and load testing.
