# Security findings and fixes

1 January 2027. No secret values appear in this document.

## Previously exposed secrets

### S-01 Critical, OPEN: credentials now in use are in Git history

The values in the local `.env` were compared with every commit. Only yes or no was printed.

| Credential | Current value is in history |
| --- | --- |
| Database password (`MONGO_URI`) | **Yes** |
| `JWT_SECRET` | **Yes** |
| `JWT_REFRESH_SECRET` | **Yes** |
| `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | **Yes** |
| `RAZORPAY_WEBHOOK_SECRET` | **Yes** |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | No |
| `EMAIL_PASS` | No |

Commits that touch environment files: `67f860b 1b7ce75 3f52f22 276eaf3 916c1d3 679927d ebc0ab3 612cf8a`. Older, different values of other keys may be there too.

**Impact.** With `JWT_SECRET`, someone who knows an administrator's id can create a valid administrator token. With the database password, they can read or change everything, if the network allows the connection. With the webhook secret, they can send webhooks that pass the signature check; these cannot invent payments, because every payment is read again from Razorpay.

**Required:** change all six, in the order given in the runbook. Rewriting history does not undo the exposure, and was not done. The server's own values were not seen; if they differ from the local `.env`, check those as well.

Also in the repository: `nodes.json` and `txt.json` name the database hosts (no password), and the Postman files `purchaser.json`, `stockists.json` and `testing/` target the live API. Consider removing them.

## Fixed

| ID | Severity | Finding | Evidence | Fix | Test |
| --- | --- | --- | --- | --- | --- |
| S-02 | High | `npm run security:test` starts `server.js`, which replaced the script's local database address with the one in `.env`. It would have created accounts, one of them an administrator, in the real database | `server.js` used `override: true` | `NO_ENV_FILE=1` skips env files; the script sets it and refuses to run without support for it | Script run; `operations.test.js` |
| S-03 | High | The application could not start | `app.js` used an undeclared constant | Declaration restored. It allows two localhost origins, only with `ALLOW_LOCAL_ORIGINS=1` | `phase4.test.js` |
| S-04 | High | A crash after confirming a payment but before granting access left the customer paid without access, and later webhooks reported success | `settlePayment` | Claims carry a state. An unfinished one is completed by the next webhook or verify call, never twice. Cases that cannot be decided raise an alert | `paymentGrantRecovery.test.js` |
| S-05 | High | Known vulnerabilities in `mongodb`, `mongoose` and `zod` | `npm audit` | Upgraded (see below) | Full suite |
| S-06 | Medium | No credit event was ever stored: the three event names were not accepted by the database model | 13 refused writes in the baseline run | Names added, with actor, stockist, amount, reason and reference | `stockistFreePolicy`, `operations` |
| S-07 | Medium | Lost audit events only produced a console line | `utils/eventLog.js` | Retry, then an alert containing the event | `operations.test.js` |
| S-08 | Medium | Approving or declining a stockist left no record of the administrator | `stockistController.js` | Recorded in `AdminAudit` | `operations.test.js` |
| S-09 | Medium | Deleting a stockist account erased its payment history, contrary to the privacy policy | `accountDeletion.js` | Payment events and a billing summary are kept, without contact details | `operations.test.js` |
| S-10 | Medium | New identity-document addresses had 32 random bits | `config/cloudinary.js` | 128 bits. Existing files are unchanged | Code review |
| S-11 | Medium | Razorpay calls had no time limit | SDK source | 30 s; a timeout is treated as "outcome unknown" | `operations.test.js` |
| S-12 | Medium | A route file that failed to load was replaced by a 501 answer, hiding a broken deployment | `app.js` | Startup fails | Startup test |
| S-13 | Low | `/auth/staff-status/:id` refused nearly every real id | `[a-fd]` instead of `[a-f\d]` | Corrected | `operations.test.js` |
| S-14 | Low | Token checks did not fix the algorithm | `tokenService.js` | HS256 only | `operations.test.js` |
| S-15 | Low | Failed logins, denied requests, rate limits and forged webhooks were not logged usefully | Code review | Structured events without credentials or email addresses | `operations`, `paymentGrantRecovery` |
| S-16 | Low | `db_debug.txt` (names and record ids, no credentials) was tracked | `git ls-files` | Untracked; the local file is kept | `secretHygiene.test.js` |
| S-17 | Info | Version strings were exposed by `/test-version`, the stockist list and `X-Powered-By` | `app.js` | Removed | `operations.test.js` |

### Dependency upgrades

Only new major versions fix these advisories, so the change was checked before it was adopted:

- The code uses none of the removed features (callback middleware, update pipelines, numeric ids).
- 260,000 generated inputs were validated with the old and new zod. The one difference: an infinite medicine price is now refused.
- Validation messages for missing fields and bad email addresses are kept. The message for an invalid choice is worded differently.
- **Node.js 20.19 or later is now required.**

## Reviewed, no defect found

Order ownership, amount and currency checks; signature checks on the original bytes; duplicate webhooks; refund and dispute handling; stockist auto-pay locks and replacement; session rotation and revocation; login lockout; password reset; object ownership in demands, urgent requests, ads, announcements, purchasing cards and medicines; query injection; upload type checks; bulk import. This is a code review with tests, not a penetration test.

## Open items

| ID | Severity | Item | Needed |
| --- | --- | --- | --- |
| S-01 | Critical | Exposed credentials | Owner: change them |
| O-15, O-16 | Medium | Identity documents are on public Cloudinary addresses; the website may use an unsigned upload preset | Owner decision: private delivery, then disable the preset |
| R-01 | Medium | Deleting an account leaves its identity images in Cloudinary | Owner decision: deleting stored files was outside this work |
| O-06 | Low | Company, medicine and stockist lists are public, including business phone numbers | Product decision; the website reads them before sign-in |
| R-02 | Low | The purchasing-card event stream carries the access token in its address | Keep it out of proxy logs (runbook); a short-lived ticket needs app changes |
| R-03 | Low | Medical owners cannot list or approve their own staff: the checks look for an older role name | Product decision |
| R-04 | Low | `Staff` email has no unique index, so two simultaneous signups can both succeed | Needs a duplicate check on real data first |
| O-04, O-07, O-08, O-09, O-18 | Low | From earlier audits, unchanged | See `MEDITRAP_COMPLETE_SECURITY_STATUS.md` |
| R-05 | Info | Unused code remains: OCR, `routes/verify.js`, `routes/debug.js`, Redis and email worker | Remove later; none is reachable |
| R-06 | Info | Request limits are kept in memory: one process only | Needs a shared store before adding processes |
| R-07 | Info | Security events are kept with no automatic 12-month deletion, although the privacy policy states one | Owner decision: it deletes records |
