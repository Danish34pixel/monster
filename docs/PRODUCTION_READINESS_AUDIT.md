# Production readiness audit: Meditrap backend

1 January 2027. Base commit `8cfbc53` plus the uncommitted changes described here.

## Verdict: NOT PRODUCTION READY

The code passes every check that can be run locally. Two things outside the code still block release:

1. **Live credentials are in Git history** (S-01, critical). Until they are changed, anyone with a copy of the repository may be able to open the database or sign in as an administrator.
2. **Refunds, disputes and auto-pay have never been exercised against Razorpay**, not even in test mode.

When both are done, and the server checks in `PRODUCTION_DEPLOYMENT_RUNBOOK.md` pass, the backend can be reclassified.

## Scope

- **Read:** `app.js`, `server.js`, all routes, controllers, models, middleware, services, utilities, validation and configuration, the payment and maintenance scripts, tests and helpers, earlier audit reports, and the Git history (for credentials).
- **Not accessed:** the server, its `.env`, the production database, Cloudinary, Razorpay, and the mail account. Nothing was deployed, committed or pushed.

## Results

| Check | Before | After |
| --- | --- | --- |
| `npm test` | 412 run, 380 passed, 32 failed; one file hung (10 min) | 435 run, 435 passed, 0 skipped or cancelled (34 s) |
| Application starts | No: `LOCAL_TEST_ORIGINS is not defined` | Yes, tested by starting the real `server.js` |
| `npm audit --omit=dev` | 2 critical, 1 high | 0 |
| `npm audit` (with dev) | 3 critical, 1 high | 0 |
| `npm run security:test` | Would have used the production database (S-02) | Passes against a throwaway local database |
| `git diff --check` | | Clean |
| `npm run preflight` with the local `.env` | | **Fails**, correctly: 4 settings are for local use (below) |
| Lint, type-check, build | No such scripts exist | Same |

The local `.env` fails preflight on: a web origin without https, no public https reset address, `ALLOW_LOCAL_ORIGINS=1`, and `ENFORCE_HTTPS=0`. Do not copy this file to the server.

**Warning about the local `.env`:** it holds live Razorpay keys and a remote database address. Running `npm start` on this computer acts on real customers.

## What changed, by area

| Area | Change |
| --- | --- |
| Startup | Missing CORS constant restored. A route file that cannot load now stops startup instead of answering 501 |
| Payments | A crash between "payment confirmed" and "access granted" is now recovered, once. Razorpay calls time out after 30 s |
| Audit trail | Credit events are stored (they were all being refused). Failed audit writes retry, then raise an alert carrying the event |
| Admin actions | Approving or declining a stockist now records who did it |
| Account deletion | Payment events and a billing summary are kept, as the privacy policy states |
| Authentication | Tokens accepted only with the algorithm they are signed with. Staff approval-status lookup works again |
| Operations | `/ready`, request ids, structured logs, security events, database monitoring, graceful shutdown |
| Database | No index builds at startup in production; `npm run db:indexes` checks and, if asked, creates them |
| Configuration | Preflight also checks Razorpay keys, Cloudinary, mail, local-only switches and the Node.js version |
| Dependencies | mongoose 9, MongoDB driver 7, zod 4, compatible patch updates; unused `xss-clean` removed |

Details: `SECURITY_FINDINGS_AND_FIXES.md` and `TEST_FAILURE_REPAIR_REPORT.md`.

## Business rules

Registration is free, then four calendar months free, then Rs.50 a month. Existing Rs.100 subscribers keep their plan. The audit itself changed no business rule.

**Changed afterwards, on 1 January 2027, at the owner's request:** a new stockist's first payment is now on the next 1st of a month on or after the four free months are complete, instead of on the same day of the month as the registration (registered 10 January: 1 June, not 10 May). Prices and the Rs.100 policy are unchanged. `npm test` after this change: 454 run, 454 passed, 0 skipped. Details: `NEW_STOCKIST_FIRST_PAYMENT_DATE_FIX.md`. The overall result of this audit does not change: **not production ready**.

## Data preservation

| Requirement | Status |
| --- | --- |
| No production record read, changed or deleted | Confirmed: no connection was made |
| Tests use only a temporary local database and synthetic data | Confirmed: enforced by `tests/helpers/isolate.js` |
| Production `.env` not loaded by tests | Confirmed. It was parsed locally only to check settings and search Git history, with no values printed |
| No startup hook or job rewrites records | Confirmed |
| No migration needed | Confirmed: new fields are optional and existing records stay valid |
| Uploaded files unchanged | Confirmed |
| Production indexes complete | **Unverified**: run `npm run db:indexes` on the server (reads only) |

## External checks: BLOCKED

| Check | Why |
| --- | --- |
| Razorpay checkout, auto-pay, refund and dispute in test mode | Needs test keys and dashboard access |
| Razorpay webhook address and enabled events | Needs dashboard access |
| The Rs.50 plan in Razorpay | Needs dashboard access |
| Cloudinary upload and access settings | Needs account access |
| Email delivery | No mail was sent |
| Proxy headers, TLS, firewall, PM2, Node.js version, disk, backups | Needs server access |
| Load testing | Not performed |

## Remaining risks

See "Open items" in `SECURITY_FINDINGS_AND_FIXES.md`.
