# Stockist billing - operations guide

Nothing here has been verified against live Razorpay; all behaviour is covered by tests with a fake Razorpay only.

## Rules

- New stockists, self-registered or created by an admin: no registration fee, 4 calendar months free, then Rs 50/month
  (see "Pricing for new stockists"). 7-day grace after a missed due date, then blocked.
- Previous policy, still valid for stockists already on it: Rs 100 registration fee and Rs 100/month.
- Legacy stockists: free, never blocked.
- Paused autopay does NOT waive maintenance: due date and grace keep running; blocked after grace if unpaid.
- Pending subscriptions are preserved (never auto-cancelled/replaced). Only `halted`, `cancelled`, `completed`, `expired` are replaced (halted is cancelled and confirmed first).
- Paused subscriptions are resumed only by an admin: `POST /api/stockist-payment/admin/:stockistId/autopay/resume`.
  `POST .../admin/:stockistId/autopay/sync` re-reads Razorpay's status (no side effects).

## Razorpay Dashboard -> Webhooks

URL: `https://meditrap.tech/api/payment/webhook`, secret = `RAZORPAY_WEBHOOK_SECRET` (same one the server already uses).
Enable exactly these events:

- payment.captured, order.paid
- subscription.authenticated, subscription.activated, subscription.charged, subscription.pending,
  subscription.halted, subscription.paused, subscription.resumed, subscription.cancelled, subscription.completed
- payment.failed
- payment.dispute.created, payment.dispute.won, payment.dispute.lost, payment.dispute.closed,
  payment.dispute.under_review, payment.dispute.action_required
- refund.created, refund.processed, refund.failed (refund.speed_changed is acknowledged but changes nothing)

Webhooks are retried by Razorpay on non-2xx; all handlers are idempotent.

## Refunds (stale charges on replaced subscriptions)

- Only verified, captured payments are refunded; others are recorded as `not_eligible`.
- Unknown outcome (network error) stays `pending`. Before any retry, Razorpay's refund list is queried and an existing refund is adopted.
- Admin views: `GET /api/stockist-payment/admin/refunds[?status=]`, `GET .../admin/refunds/:paymentId` (status, reason, failureReason, Razorpay refund id/status, attempts).
- Manual retry: `POST .../admin/refunds/:paymentId/retry` (failed, or pending older than 10 minutes).
- RISK: Razorpay refunds need enough settlement balance. A `failed` refund is usually this or a bank rejection. Failed refunds are never retried automatically.

### Reconciliation (manual ops requirement)

The backend has no scheduler (single PM2 process, no cron library), so no in-process timer was added.
Run the sweeper from the OS, e.g. every 15 minutes:

    */15 * * * * cd /root/monster && /usr/bin/node scripts/reconcileStockistRefunds.js >> /var/log/stockist-refunds.log 2>&1

(exit code 2 = errors). Alternatively an admin can call `POST /api/stockist-payment/admin/refunds/sweep`.
It adopts unknown-outcome refunds older than 60 min, refreshes pending refunds older than 15 min, and never creates a duplicate.

## Pricing for new stockists

No registration fee; 4 calendar months free (IST); then Rs.50/month on `RAZORPAY_STOCKIST_NEW_PLAN_ID`.
Existing subscribers stay on Rs.100/month (`RAZORPAY_STOCKIST_PLAN_ID`). A verified, previously paid Rs.100 fee becomes credit for two months,
applied only where the stockist has no subscription yet; otherwise it is shown as on hold.
Set `STOCKIST_BILLING_START` to no earlier than the day payments are switched on, so credit is not spent on unbilled months.

## Deployment checklist (not done by me)

1. Razorpay Subscriptions must be enabled on the account. Create a monthly Rs 50 plan in the dashboard and set
   `RAZORPAY_STOCKIST_NEW_PLAN_ID`. Keep `RAZORPAY_STOCKIST_PLAN_ID` (Rs 100) for existing subscribers;
   `node scripts/createStockistPlan.js` creates that older plan only.
2. `NODE_ENV=production`; `FRONTEND_URLS=https://meditrap.in,https://www.meditrap.in`.
3. Change the exposed credentials: see `PRODUCTION_DEPLOYMENT_RUNBOOK.md`.
4. Deploy, `pm2 restart monster-backend --update-env`; rebuild web and app.
5. Install the cron line above.
