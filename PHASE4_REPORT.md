# Meditrap Phase 4 — Report

Date: 2026-12-30. Backend only. All changes are local: not committed, pushed or deployed. **Keep this out of the public repository until the fixes are live.**

## Fixes

| ID | Change |
|---|---|
| O-05 | A password reset (all three reset paths) ends that stockist's earlier payment tokens |
| O-10 | Outside `NODE_ENV=development`, no localhost, loopback or `10.0.2.2` origin is allowed by CORS, even if configured |
| O-11 | A signup, profile, staff, purchaser or advert upload that ends in an error deletes its own temporary files |
| O-12 | Advert uploads must have content matching the extension (JPG, PNG, WebP, MP4, MOV) |
| O-14 | Every `x-forwarded-proto` value must be exactly `https` |

## Files changed

`app.js`, `middleware/upload.js`, `routes/ads.js`, `routes/stockistPayment.js`, `utils/stockistPaymentToken.js`, `models/Stockist.js`, `controllers/passwordController.js`, `controllers/resetPasswordPageController.js`; new `tests/phase4.test.js` and this report.

One schema addition: optional `Stockist.paymentTokenVersion`, with no default. It is written only when a stockist resets their password. Existing records need no change.

## Tests

| Run | Result |
|---|---|
| New tests against unchanged code | Failures seen for O-10, O-11, O-12 and O-14 (only the end of that output was kept) |
| First run with fixes | 368 passed, 1 failed: the new test had not enabled stockist payments. Test setup corrected |
| Three final `npm test` runs | 369 passed, 0 failed, 0 skipped, each time |
| `npm run preflight` (synthetic values) | Passed |
| `git diff --check` | Clean |

No earlier test was edited.

## Data preservation

| Statement | Evidence |
|---|---|
| No production database connection | Only `npm test`, which ignores `.env` and refuses non-local MongoDB, and preflight, which does not connect, ran application code |
| No existing record modified, deleted or overwritten | Follows from the above; no script or server was run |
| No migration | None added or run |
| Isolated synthetic data | Throwaway in-memory MongoDB; Cloudinary and mail replaced in the new tests |
| `.env`, `uploads/`, `public/` unchanged | 52 files: same content hashes, sizes and modification times as before Phase 4 |

The run against unchanged code left one synthetic 70-byte PNG, written by the new test, in `uploads/`. It was deleted; no other file was.

## Behaviour changes to check on staging

- A browser app on localhost can no longer call a non-development server.
- A proxy chain that sends `x-forwarded-proto: https,http` now gets 426.
- A stockist who resets their password during checkout must log in again. A captured payment should still be recorded by the webhook (from code reading; not tested).
- O-12 checks file signatures, not whether the whole file decodes.

## Remaining findings

- **Accepted uploads stay on disk.** On medical-owner signup and profile update, staff signup and purchaser signup, `cleanupUploads` never runs, so identity and licence copies remain in `uploads/` (audit BE-10). `/uploads` does not serve them. O-11 covered rejected uploads only.
- Open from Phase 3: O-04, O-06, O-07, O-08, O-09, O-13, O-15, O-16, O-17, O-18, O-19.
- Dependency advisories: not re-checked. Phase 3 recorded 4 (3 critical, 1 high).

## Staging deployment blockers

- Phase 1 secret rotation is still unchecked. Staging must not use the exposed secrets.
- Staging needs its own database, Cloudinary account and Razorpay test keys, not production's.
- Set `NODE_ENV=production`, an https `FRONTEND_URL`/`FRONTEND_URLS`, and confirm the proxy sends `x-forwarded-proto: https`.
- Enable the refund and dispute webhook events in Razorpay test mode; refunds and disputes have never been run end to end.
- Release the Phase 2 web and mobile changes together with this backend.

Before production, from the Phase 3 checklist: remove `DEBUG_TOKEN`/`DEBUG_API`, check that no record points at a local `/uploads` identity file, and check existing accounts with `scripts/diagnoseAccountStatus.js` (needs your approval; read-only database user).
