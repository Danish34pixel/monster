# One-time payment of overdue maintenance

Applies only to new-policy stockists (Rs.50 a month). Rs.100 subscribers keep their existing flow.
**Tested with a fake Razorpay only. Not tested in Razorpay test mode, and not deployed.**

## Flow

1. A month is overdue from its due date (a 1st, 00:00 IST). Auto-pay cannot be set up until it is paid.
2. The stockist pays Rs.50 once on the hosted checkout page.
3. The server verifies the captured payment with Razorpay and moves the due date to the next 1st.
4. The stockist enables auto-pay. Its `start_at` is that 1st, 00:00 IST.

Example: due 1 June, paid on 10 June, auto-pay starts on 1 July, then 1 August, 1 September.

**Several months overdue:** still one payment of Rs.50. It covers the current period, and earlier unpaid periods are waived. Due 1 June and paid on 10 August: June and July are waived, August is paid, and auto-pay starts on 1 September.

The day the payment was made decides the next 1st, not when the webhook arrives. A payment at 00:00 IST on a 1st covers that whole month.

## API

Payment token required, as for the other `/api/stockist-payment` routes. The two POST routes use the payment rate limit. Nothing in the request body can set the amount, period or account.

| Route | Result |
| --- | --- |
| `GET /overdue/status` | What is owed, next recurring date, one-time payments made |
| `POST /overdue/order` | The open Razorpay order, a new one, or `paymentRequired: false` |
| `POST /overdue/verify` | Checks signature, ownership, amount, currency and captured status, then settles |

`POST /autopay/subscription` answers 409 with `overduePaymentRequired: true` while a month is overdue. `GET /status` also returns `overdue` and `nextRecurringDate`.

## Safeguards

- One order at a time per stockist; a refresh or retry reuses it. An order paid while the page was closed is recognised.
- `payment.captured` and `order.paid` settle the payment without the browser. Replays change nothing.
- Order entry and due date change in one atomic update, in `overdueOrders` on the stockist. Recurring charges are stored separately, as before.
- No one-time payment is offered while Razorpay may still collect the same month (auto-pay active, retrying or paused).
- Money that arrives when nothing is owed is refunded once, through the existing refund records (`reason: overdue_payment_not_due`).
- A recurring charge dated inside a month already paid once is refunded.
- A refund or open dispute makes the month owed again. Winning the dispute restores it without adding a month.
- `start_at` is never left out or moved. In the last 15 minutes before the due date, auto-pay is refused with a "try again after midnight" message. If Razorpay returns another start date, the subscription is cancelled and not used.

No migration is needed: `overdueOrders` is optional.

## Business decisions (1 January 2027)

1. **One payment, earlier periods waived.** Each waiver is stored with the payment (`waivedPeriods`, `waivedPaise` in `overdueOrders`), logged as a `stockist_overdue_waived` event and returned by `GET /overdue/status`. Nothing is waived until the payment is verified. If that payment is refunded or disputed, the waiver is void and the original due date returns. The record is kept when the account is deleted.
2. **Recurring billing stays on the 1st,** even if the one-time payment was made the day before. Paid on 30 June: auto-pay charges on 1 July.
3. **Shown before paying:** one-time amount, waived months, next recurring date and Rs.50 a month. The page says that the one-time payment does not start auto-pay. The Razorpay window repeats the one-time nature, or the monthly amount and start date.
4. **Rs.100 subscriptions are unchanged.**

Limits that follow from the rules:

- In the last 15 minutes of a month auto-pay cannot be scheduled. Someone who pays then and does not finish auto-pay pays the new month by one-time payment too.
- If a recurring charge is refunded while auto-pay stays active, the stockist must contact support. A missing webhook looks the same, and a one-time payment could charge twice.

## Preflight

**Cause:** `scripts/preflight.js` never loaded a file; only `server.js` did, with its own code. The documented `--env-file=.env` command worked, but would have checked the wrong file if `config.env` existed, and did not replace values already set.
**Fix:** both now use `config/loadEnv.js`, as does `db:indexes`. No check was removed or relaxed.

The local `.env` correctly fails on four settings. They suit local development and must not be copied to the server:

| Setting | Problem | On the server |
| --- | --- | --- |
| `FRONTEND_URLS` | 2 of its 5 addresses are local `http` addresses | Only public `https` addresses |
| `BACKEND_URL` | Local `http` address, so password reset links would not work | Public `https` address |
| `ALLOW_LOCAL_ORIGINS` | `1`: pages on localhost may call the API | Remove it |
| `ENFORCE_HTTPS` | `0`: plain HTTP is accepted | Remove it |

The same file is marked production and holds **live** Razorpay keys and the real database address. Do not run `npm start` with it on a development computer.

## Razorpay test mode

`npm run razorpay:test` is isolated: it reads only `.env.razorpay-test` (ignored by Git), refuses any key that is not `rzp_test_`, and always uses a temporary database on this computer with made-up stockists. The normal `.env` is never read.

1. In the Razorpay dashboard switch to **Test mode**, create test API keys and enable Subscriptions.
2. Create `.env.razorpay-test` beside `server.js`:

       RAZORPAY_KEY_ID=rzp_test_...
       RAZORPAY_KEY_SECRET=...
       RAZORPAY_WEBHOOK_SECRET=choose-a-test-value
       RAZORPAY_STOCKIST_NEW_PLAN_ID=

3. `npm run razorpay:test -- plan` creates the Rs.50 test plan. Put the printed id in the file.
4. `npm run razorpay:test -- probe` checks the plan, an order and that `start_at` on the 1st is kept.
5. `npm run razorpay:test -- server` starts the server on port 5056 and prints three checkout links: one month overdue, three months overdue, not due yet.
6. Give port 5056 a public https address with a tunnel. [Razorpay does not deliver to localhost](https://razorpay.com/docs/webhooks/validate-test/) and blocks some tunnel services. In **test mode**, add `https://<tunnel>/api/payment/webhook` with the secret from step 2 and the events listed in `STOCKIST_BILLING_OPERATIONS.md`. Stop the tunnel afterwards.

| # | Do | Expect |
| --- | --- | --- |
| 1 | Open "one month overdue" | Rs.50 once, next date and monthly amount shown before paying |
| 2 | Close the Razorpay window, refresh, pay | One order, one payment |
| 3 | Pay, then close the page at once | The webhook settles it; reopening shows only auto-pay |
| 4 | Open "three months overdue" and pay | Rs.50 taken, two months waived |
| 5 | Enable auto-pay | Dashboard shows the start on the next 1st |
| 6 | Dashboard: **Charge this now**, success | See the note below |
| 7 | Dashboard: **Charge this now**, failure, four times | Auto-pay becomes pending, then halted |
| 8 | Refund the one-time payment | The month is owed again |
| 9 | Resend a webhook | Nothing changes |
| 10 | Use a failing test payment | Nothing is recorded as paid |

Note on 6: [Charge this now](https://razorpay.com/docs/payments/subscriptions/test/) charges before the 1st, so our server should treat it as early and refund it. That confirms the safeguard. To see a renewal counted, leave the test running past a real 1st. Write down the invoice's `billing_end`, which sets the next due date.

Razorpay documents that [`start_at` must be in the future](https://razorpay.com/docs/api/payments/subscriptions/create-subscription/), that [an unauthorised subscription expires when `start_at` passes](https://razorpay.com/docs/payments/subscriptions/states/), and that a small Rs.5 authorisation charge is refunded at once (test page). It gives no minimum lead time and no time of day for the charge.

## Unique indexes

The payment safeguards need these unique indexes. The server never builds them by itself in production.

| Collection | Field | Protects against |
| --- | --- | --- |
| `StockistRefund` | `paymentId` | Refunding twice |
| `WebhookEvent` | `eventId` | Processing an event twice |
| `PaymentAdjustment` | `paymentId` | Conflicting refund and dispute records |
| `Payment` | `razorpayOrderId`, `razorpayPaymentId` | Granting a plan twice |
| `Stockist`, `User`, `Purchaser` | `email` | Duplicate accounts |

This change adds no index. **Production was not checked:** that needs its database. The tool was tested on a temporary database: it reported missing indexes, counted duplicates, left all rows in place when a build was refused, and then created every index.

Procedure, on the server:

1. `npm run db:indexes`. It only reads. "All declared indexes exist" means you are done.
2. If a unique index says `BLOCKED`, stop. Do not delete anything; find out why the duplicates exist and agree on a fix first.
3. Otherwise take a backup (see the runbook), then at a quiet time run `npm run db:indexes -- --create`. It creates missing indexes only; it never drops one or changes a document.
4. Run step 1 again. Do this **before** setting `STOCKIST_PAYMENTS_ENABLED=true`.

To undo, drop only the indexes that step 3 created.

## Git branch

`fix/overdue-maintenance-autopay` was created at 19:11:25 on 1 January 2027, and the folder was switched to `main` at 19:18:45. The Git log shows the switch but not who or what made it. The commands run for this work did not include it; VS Code or another terminal is the likely source. Nothing was lost: both branches point to `def069f` and uncommitted changes stay in place across such a switch. The folder was left on `main`.

To move the uncommitted work to the branch: `git switch fix/overdue-maintenance-autopay`. Git keeps the changes, because both branches are at the same commit.

## Results

| Check | Result |
| --- | --- |
| `npm test` | 493 run, 493 passed, 0 failed, 0 skipped |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `npm run preflight` | Reads `.env`; **fails** on the four local settings above |
| Razorpay test mode | **Not run**: no test keys available. The isolated server was started with dummy keys and answered correctly, without contacting Razorpay |
| Production indexes | **Not checked** |

## Blockers before production

1. Run the Razorpay test-mode steps above, including one renewal past a real 1st.
2. Confirm the unique indexes on the production database.
3. Pass preflight with the server's own `.env`.
4. Confirm the live Rs.50 monthly plan and the live webhook events in the dashboard.
5. Change the exposed credentials listed in `PRODUCTION_READINESS_AUDIT.md`.
