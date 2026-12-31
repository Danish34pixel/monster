# Phase 1 Security Remediation Report

**Date:** 2026-12-30 · **Status:** implemented and tested locally. Not committed, not pushed, not deployed.

> **This repository is public.** Do not push these three reports until the secrets are rotated and the fixes are deployed: they describe weaknesses that are still live in production.

## Summary

| ID | Severity | Status |
|---|---|---|
| BE-01 exposed secrets | CRITICAL | **Partially fixed.** Repository hygiene done; rotation and history cleanup pending (manual). |
| BE-02 anonymous demand listing | HIGH | Fixed in code |
| BE-03 anonymous medicine creation | HIGH | Fixed in code |
| BE-04 demand identity spoofing | HIGH | Fixed in code |
| BE-05 secrets in logs | HIGH | Fixed in code; existing server logs need cleanup |

"Fixed in code" means the regression tests pass against the real routes with stubbed database models. Production still runs the old code.

## BE-01: Exposed secrets (CRITICAL)
- **Root cause:** real values were committed in `.env.example` to a public repository. Removing the file later left them in history.
- **Files:** `.gitignore`, `README.md`; local untracked `.env.example` (its real database string replaced with a placeholder).
- **Done:** ignore rules for environment files, keys, keystores and backups; README examples made obvious placeholders; scan of tracked and new files found no current `.env` secret and no credential pattern; no secret-like file is tracked.
- **Tests:** `tests/secretHygiene.test.js`.
- **Remaining:** **the exposed secrets are still valid until you rotate them.** History is unchanged.
- **Manual:** everything in `PHASE1_SECRET_ROTATION_RUNBOOK.md`.
- **Compatibility:** none from the code change. Rotating JWT secrets signs everyone out.

## BE-02: Anonymous demand listing (HIGH)
- **Root cause:** `GET /api/demand` had no authentication and filtered by ids from the query string.
- **Files:** `routes/demand.js`.
- **Done:** authentication required. Stockists see only demands sent to them; medical owners and purchasers only their own; a different id in the query gets 403; admins keep any filter and unfiltered listing; staff get 403. The list no longer returns `inventorySnapshot` (every matched stockist's phone number). A purchaser's email is no longer used as their display name in new demands. Errors are generic.
- **Unchanged:** a stockist sees the owner's phone only after accepting; an owner sees the stockist's only after acceptance.
- **Tests:** `tests/demandAuthorization.test.js`.
- **Remaining:** demands already stored may include entries created anonymously or under a false identity. Server access logs may show past bulk reads; check them.

## BE-03: Anonymous medicine creation (HIGH)
- **Root cause:** `/api/medicine/quick` used optional authentication and took stockist ids from the body. `POST /api/company` had the same ownership gap.
- **Files:** `routes/medicine.js`, `routes/company.js`, new `middleware/inventoryOwnership.js`, `controllers/medicineController.js`, `controllers/companyController.js`.
- **Done:** `/quick` requires an admin or a stockist who is not declined. A stockist naming anyone else gets 403, and the stockist list is rebuilt from the token. On company creation, stockists may link only themselves and purchasers or users may link nobody (this covers audit finding BE-09). Debug-file writes removed; no raw error text returned.
- **Correction to the audit:** it said `/quick` could also update existing medicines. It only creates them, and adds to stockists' lists.
- **Tests:** `tests/medicineAuthorization.test.js`.
- **Remaining:** review medicines, companies and stockist inventory lists for entries you did not create. A stockist still awaiting approval can add to their own inventory, as before.

## BE-04: Demand identity and assignment spoofing (HIGH)
- **Root cause:** both creation routes accepted anonymous callers and trusted identity (and, on the legacy route, stockist assignment) from the body.
- **Files:** `routes/demand.js`, `middleware/rateLimiters.js`.
- **Done:** authentication required; only medical owners, purchasers and admins may create. Identity comes from the token; a different `purchaserId` gets 403 (ignored for admins); `purchaserName` is ignored. Quantities must be whole numbers from 1 to 9999; medicine ids must exist; at most 100 items. The server assigns stockists; the legacy route refuses client assignments. 30 creations per account per 15 minutes. The response no longer embeds stockist contact records in `supplierDemands`.
- **Tests:** `tests/demandAuthorization.test.js`.
- **Remaining:** `data.inventory` still lists matched stockists' phone numbers because the mobile app displays them; the same numbers are public through `GET /api/stockist`. The rate limit is per server process.

## BE-05: Sensitive data in logs (HIGH)
- **Root cause:** direct logging of request bodies and reset links, and whole error objects (which can carry raw request bodies or stored values).
- **Files:** `routes/auth.js`, `controllers/passwordController.js`, `controllers/resetPasswordPageController.js`, `controllers/staffController.js`, `controllers/stockistController.js`, `middleware/auth.js`, `server.js`, `utils/mailer.js`, `workers/emailWorker.js`, `config/cloudinary.js`, new `utils/safeLog.js`.
- **Done:** removed signup body and reset URL logs and the token prefix log. The request logger now redacts `/reset-password/<token>`, which also recorded live reset tokens (not in the original audit). Error logs keep name, code, redacted message and stack locations. Removed email addresses, password lengths, uploaded file names and document URLs from logs. Email preview links only in development. `errlog.txt` and `db_debug.txt` writes removed and both ignored by git.
- **Tests:** `tests/sensitiveLogging.test.js`.
- **Remaining:** some other routes still log full error objects (demand chat, urgent requests, purchasing card). Scripts in `scripts/` print tokens or passwords on purpose when run by hand. nginx access logs can still record reset-link paths and the `?token=` used by the purchasing-card stream.
- **Manual cleanup:** on the server, restrict access to and then purge old PM2 and nginx logs, `db_debug.txt` and `errlog.txt` (keep a restricted copy first if you need it to investigate misuse). Turn on log rotation with a short retention. Disable nginx logging of `/reset-password/` paths. Consider asking users who signed up recently to change their passwords.

## Compatibility with web and mobile
Current clients send a token on every affected request and need no code change. Verified by reading client code, not by running the apps.

| Change | Who could notice |
|---|---|
| Creating a demand needs login | Web `/demand` page opened while logged out now shows "Could not create demand" |
| Staff cannot create or list demands | Any staff workflow that relied on it (none found) |
| Medicine creation needs an admin or stockist session | Admin web and mobile screens with an expired session get 401 |
| Mismatched `purchaserId` gets 403 | Mobile app whose stored user differs from its token; signing in again fixes it |
| Legacy `POST /api/demand` refuses stockist assignments | Mobile builds from before mid-April 2026 |
| Blocked stockists (overdue) cannot read demands | Only if stockist payments are enabled |
| Smaller responses | No `inventorySnapshot` in lists; `supplierDemands[].stockistId` is an id; no `error` field on signup or medicine 500s |

## Unchanged
No payment, subscription, billing or webhook verification code was modified. `controllers/stockistController.js` changed only in its logging.

## Not in Phase 1 (still open)
Unlimited stockist password checks (BE-06), tokens that cannot be revoked (BE-07), purchasing-card approval by unlisted stockists (BE-08), uploaded ID documents left in the public folder (BE-10), and the other medium and low findings. BE-07 matters here: a declined medical owner's existing token still works.

## Ready for staging?
**Yes.** Test on staging with a separate database and fresh secrets: web and mobile demand create, send, accept and dispatch; admin medicine and company creation; signup and password reset while watching the logs.
