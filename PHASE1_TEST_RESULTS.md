# Phase 1 Test Results

**Date:** 2026-12-30 · Node 24.13.1, Windows. Fake accounts and fake secrets; database models stubbed in memory. No real database, email, payment or production request.

## Test suite (`npm test`)

| Run | Tests | Passed | Failed |
|---|---|---|---|
| Before changes | 195 | 195 | 0 |
| After changes | 223 | 223 | 0 |

## New regression tests (28)

| File | Tests | Covers |
|---|---|---|
| `tests/demandAuthorization.test.js` | 14 | BE-02: anonymous and cross-account reads refused; owner, purchaser, stockist and admin access. BE-04: anonymous and wrong-role creation refused; identity and assignment forging; quantity and medicine id validation; rate limit |
| `tests/medicineAuthorization.test.js` | 7 | BE-03: anonymous and wrong-role refused; every stockist-reference shape for another stockist refused; own inventory and admin work; generic errors; company linking |
| `tests/sensitiveLogging.test.js` | 5 | BE-05: captured console output during signup, forgot-password and a rejected token; redaction helper; source checks |
| `tests/secretHygiene.test.js` | 2 | BE-01: no credential patterns in tracked or new files; secret files ignored |

Shared setup: `tests/helpers/securityHarness.js`.

## Other checks

| Check | Result |
|---|---|
| `git diff --check` | Clean (Git notes `.gitignore` line endings will be normalized) |
| Syntax check of changed source files | Pass |
| Lint / build | Not available: the project has no lint config or build script |
| Current `.env` secrets in tracked or new files | None found |
| Credential patterns in tracked or new files | Only the invented values in `tests/sensitiveLogging.test.js` |
| Payment, billing and webhook files changed | None |

## `npm audit --omit=dev`
39 vulnerable packages: 3 critical, 34 high, 2 moderate. Direct dependencies affected: `mongodb` and `mongoose` (critical); `jimp`, `multer`, `nodemailer`, `zod` (high); `express-rate-limit` (moderate). Nothing was upgraded and no dependency was added. Whether these are reachable was not checked.

## Not tested
- The server was not started: it loads the local `.env`, which points at real services.
- No behaviour against a real MongoDB (queries are stubbed).
- Web and mobile apps were not run; compatibility comes from reading their code.
- Email worker, mailer transport and Cloudinary logging changes have no runtime test.
- `npm run security:test` (production readiness script) was not run.
- Nothing was checked on the production server.
