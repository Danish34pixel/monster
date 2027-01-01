# Test failure repair report

1 January 2027.

| | Run | Passed | Failed | Skipped | Cancelled | Time |
| --- | --- | --- | --- | --- | --- | --- |
| Before | 412 | 380 | 32 | 0 | 0 (one file hung and had to be stopped) | 623 s |
| After | 435 | 435 | 0 | 0 | 0 | 34 s |

The earlier 412 includes two entries for whole files that failed to load. All 410 original tests still exist, under the same names, and 25 were added. None was deleted, skipped or renamed.

## Causes and repairs

| Failure | Count | Cause | Repair |
| --- | --- | --- | --- |
| `LOCAL_TEST_ORIGINS is not defined` | 29 | `8cfbc53` used the constant in `app.js` without its declaration, so the application could not load in production either | Declaration restored from the saved patch |
| `Cannot read properties of undefined (reading 'close')` | 2 | Cleanup assumed that setup had succeeded | Cleanup tolerates a failed setup, so a run always ends |
| `db_debug.txt is not ignored` | 1 | The file is in `.gitignore` but had been committed again | `git rm --cached`; the local file remains |

## Warnings

| Warning | Result |
| --- | --- |
| Credit events refused by `EventLog` (13) | Real defect, fixed: see S-06 |
| `Client must be connected before running operations` | Background audit writes outlived the test database. The harness now waits for them, and so does server shutdown |
| `Cloudinary not configured` (16) | Expected: tests must not upload. Production preflight now fails on it |
| `EPERM` in ads temporary-file cleanup | Windows only; the test itself passes |

## Changes to existing tests

- Three configuration fixtures gained the settings production now requires, plus cases for each new rule.
- The fake database in `billingHarness.js` reads `returnDocument`, the option that replaced `new`. Before this, one refund test failed for that reason alone.
- `prod_readiness_e2e.ps1` predated pay-before-access. It now checks that an unpaid account is refused, activates its own synthetic account in the local database, and tests a route that requires sign-in. The company list it used before is public.

## New tests

- `paymentGrantRecovery.test.js` (8): crash before and after the grant, simultaneous recovery, failed bookkeeping, undecidable cases, older records, forged webhooks.
- `operations.test.js` (16): audit trail, logging, token algorithm, readiness, shutdown, index policy, Razorpay timeout, real server startup.
- `stockistFreePolicy.test.js` (+1): credit audit content.

## Commands

    npm test
    node --require ./tests/helpers/isolate.js --test tests/<file>.test.js
    npm run security:test     # Windows; needs a throwaway MongoDB on 127.0.0.1:27017
    npm audit --omit=dev

Not covered: real Razorpay, Cloudinary and mail (BLOCKED, no test accounts), load, and the web and mobile apps.
