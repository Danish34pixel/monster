# New stockist first payment date fix

Date: 1 January 2027. Base commit: `47e0a47`. Status: **code and automated tests complete; not committed, not deployed; live Razorpay behaviour not verified.**

New stockists pay nothing to register, get four full calendar months free, and then pay Rs.50 a month. The first payment is now on the **next 1st of a month at 00:00 IST on or after the day the four months are complete**.

## 1. Root cause

`maintenanceDate()` in `config/stockistBilling.js` added four months to the registration date and returned the same day of the month. It never moved on to the next 1st. Someone registered on 10 January was due on 10 May, 10 June and so on.

Changing that function alone was not enough. Four other places could still use the old day:

| Place | Problem |
| --- | --- |
| Due dates already saved on new-policy accounts | Billing state, `start_at` and sign-in read the saved same-day date |
| Auto-pay replacement check | Compared `start_at` with the raw saved date, so a correct replacement could be rejected and cancelled |
| Unpaid subscriptions already created with the old `start_at` | Were reused or reported as "already authorised" |
| Early-charge check | Ignored credited months, so a charge during a credited month was accepted |

## 2. Files modified

| File | Change |
| --- | --- |
| `config/stockistBilling.js` | New rule in `maintenanceDate()`; new `firstPaymentDate()` and `newPolicyChargesEarly()`; `maintenanceDueDate()` never returns a date before the first payment date |
| `controllers/stockistPaymentController.js` | Replacement check, replacement trigger and early-charge check use the shared rule |
| `routes/auth.js` | The "maintenance overdue" sign-in reply returns the corrected due date |
| `scripts/lib/billingAudit.js` | The read-only audit also marks subscriptions dated by the old rule as `replace` |
| `tests/stockistFirstPaymentDate.test.js` | New: 10 date-rule tests |
| `tests/stockistFreePolicy.test.js` | Expected dates updated to the new rule; 9 whole-flow tests added |
| `docs/STOCKIST_BILLING_OPERATIONS.md`, `docs/PRODUCTION_READINESS_AUDIT.md` | New rule documented |
| `../security-audit-reports/STOCKIST_BILLING_POLICY_REPORT.md` | Note that its dates are superseded (this file is outside the repository) |

`controllers/stockistController.js` and `services/stockistCreditService.js` needed no edit. They call `maintenanceDate()`, so admin-created accounts, self-registered accounts and credit follow the new rule.

## 3. Old and new behaviour

| | Before | Now |
| --- | --- | --- |
| First payment | Same day of the month, four months later | Next 1st on or after that day |
| Later due dates | Same day each month | Each following 1st |
| Rs.100 credit | Used on the first two same-day dates | Used on the first two 1sts; payment starts on the third |
| Razorpay `start_at` | Same-day date | The 1st, 00:00 IST |
| Grace and blocking | From the same-day date | From the 1st: seven days of grace, then blocked |
| Saved old date | Used as it is | Read as the correct 1st; the record is not rewritten |
| Unpaid Rs.50 subscription with an old date | Reused | Replaced; the old one is cancelled only after the new one is authorised |
| Existing Rs.100 subscribers | - | Unchanged: price, plan, subscription and dates |

`freeUntil` in the billing summary is now also the 1st. The app and website show the day before it, so 10 January reads "Free maintenance until 31 May" and "First payment 1 June". No app or website change is needed.

## 4. Date calculation

    complete = registration date (IST) + 4 calendar months, limited to the last day of the month
    first    = first 1st of a month, 00:00 IST, on or after the later of complete and STOCKIST_BILLING_START
    n-th     = first + n calendar months

| Registered (IST) | Four months complete | First payment |
| --- | --- | --- |
| 1 Jan 2027 | 1 May 2027 | 1 May 2027 |
| 10 Jan 2027 | 10 May 2027 | 1 June 2027 |
| 15 Jan 2027 | 15 May 2027 | 1 June 2027 |
| 28 Jan 2027 | 28 May 2027 | 1 June 2027 |
| 31 Jan 2027, 23:59:59 | 31 May 2027 | 1 June 2027 |
| 1 Feb 2027, 00:30 (31 Jan in UTC) | 1 June 2027 | 1 June 2027 |
| 31 Oct 2026 | 28 Feb 2027 | 1 March 2027 |
| 31 Oct 2027 (leap year follows) | 29 Feb 2028 | 1 March 2028 |
| 31 Dec 2026 | 30 Apr 2027 | 1 May 2027 |
| 10 Jan 2027, billing start 1 Aug 2027 | 10 May 2027 | 1 Aug 2027 |
| 10 Jan 2027, Rs.100 fee paid earlier | 10 May 2027 | Credit 1 June and 1 July; payment 1 Aug 2027 |

Registration at any time on the 1st counts as the 1st. A registration on the 2nd waits for the following month's 1st.

## 5. Tests executed

All tests use a temporary local database, synthetic data and a fake Razorpay.

| Check | Result |
| --- | --- |
| `npm test` | 454 run, 454 passed, 0 failed, 0 skipped, 0 cancelled (435 before this change) |
| 15 billing, payment and webhook test files, run separately | 267 run, 267 passed, 0 skipped |
| Same tests against the old code | 18 of the 36 then in the two date files failed, as expected |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `git diff --check` | Clean |
| `npm run preflight` | **Exit 1**: the command does not load `.env`, so required settings are missing |
| `node --env-file=.env scripts/preflight.js` on this computer | **Exit 1**: 4 problems, all in the local `.env` and unrelated to this change: a web origin without https, no public password reset address, `ALLOW_LOCAL_ORIGINS`, `ENFORCE_HTTPS=0` |

Expected dates are written by hand from the business rule. One test also checks every day from 2024 to 2031, at both ends of the day. During test writing, three new tests failed because the fake Razorpay had no refunds, did not really cancel, and repeated subscription ids. The fake was corrected; no check was loosened.

## 6. Security and compatibility

- Amount, plan, billing date and free period still come only from the server. A test sends its own values and they are ignored.
- Authentication, signature checks, payment verification, duplicate protection and rate limits are unchanged.
- **Stricter in one case:** a charge taken before the first payment date, including during credited months, is not counted as payment and goes to the existing automatic refund path.
- No migration and no record rewrite. Response fields are unchanged; only dates differ.
- No stockist is due earlier than before. New-policy due dates stay the same or move later by less than a month.
- Nobody is moved from Rs.100 to Rs.50 by this change.

## 7. Remaining issues and deployment prerequisites

**Resolved later with option 3: see `OVERDUE_MAINTENANCE_PAYMENT.md`.** The original note follows.

**Decision needed: auto-pay set up after the due date.** If someone due on 1 June authorises on 10 June, the overdue month is charged at once, as before, because that payment is what restores access. Razorpay is then expected to renew on the 10th, **so later payments for that person would not be on the 1st**. Options:

1. Keep it: no lost payment, but those accounts renew on another day.
2. Start on the next 1st: always on the 1st, but that month is not collected, and access rules must change so the person is not blocked while waiting.
3. Collect the overdue month as a one-time payment and start the subscription on the next 1st: meets both aims, but needs new payment code and testing with Razorpay test keys. Recommended.

**Subscriptions that have already charged on another day** are not replaced and keep that day. It was not checked whether any exist, because production was not accessed.

**Not verified with Razorpay (BLOCKED, needs test keys and dashboard access):**

- that it accepts `start_at` at 00:00 IST on the 1st and charges on that day, and how late the charge can arrive
- that the invoice's `billing_end` is the next 1st; the next due date is taken from it
- renewals over several months, including short months
- replacement, cancellation and early-charge refund with real subscriptions
- that the Rs.50 monthly plan exists

**Before deployment:**

1. Settle the decision above.
2. Run the full cycle in Razorpay test mode.
3. On the server, run `node scripts/listStockistAutopayBeforeStart.js --razorpay` (only reads, from MongoDB and Razorpay) to find subscriptions dated by the old rule.
4. Keep `STOCKIST_BILLING_START` no earlier than the day payments are switched on.
5. Run `node --env-file=.env scripts/preflight.js` on the server and clear every problem.
6. Close the open items in `PRODUCTION_READINESS_AUDIT.md`, including the exposed credentials that have not been changed.

## 8. Production was not modified

No production database, server, PM2 process, `.env`, credential, Razorpay plan or subscription was accessed or changed. Stockist payments were not switched on. Nothing was committed, pushed or deployed. The local `.env` was only read by the preflight check, which connects to nothing.
