# Meditrap Phase 3 — Final Security Checklist

## Before deployment (blockers)

- [ ] In the Razorpay dashboard, the webhook has `refund.created`, `refund.processed`, `refund.failed` and all `payment.dispute.*` events enabled. Without them nothing in the refund policy happens.
- [ ] Refunds and disputes verified in Razorpay test mode. **Outstanding: never run.** Check in particular the event payloads and what a reversal looks like.
- [ ] Production has `NODE_ENV=production`, and `FRONTEND_URL`/`FRONTEND_URLS` list every web origin over https (including `www` if used).
- [ ] The proxy sends `x-forwarded-proto`.
- [ ] `DEBUG_TOKEN` and `DEBUG_API` are removed.
- [ ] No database record points at a local `/uploads` identity, licence or photo file.
- [ ] Phase 1 secret rotation is done.
- [ ] Existing accounts checked with `scripts/diagnoseAccountStatus.js`.
- [ ] Web and mobile changes from Phase 2 are released together with the backend.
- [ ] Reports are kept out of the public repository until the fixes are live.

## After deployment

- [ ] Web login and API calls work from each production origin.
- [ ] A Razorpay test-mode payment activates an account.
- [ ] A purchasing-card request and an email approval work.
- [ ] A stockist registration with images works.
- [ ] `GET /api/debug/users` returns 404.
- [ ] Watch logs for 403, 413 and 429 responses from legitimate users, and for failed webhooks.

## Decisions for the owner

- [ ] Direct-to-Cloudinary uploads and public Cloudinary URLs (O-15, O-16)
- [ ] Plan the `mongoose`/`mongodb` and `zod` upgrades
- [ ] Payments older than the payment records (O-18)

## Work status

- [x] 14 audit findings fixed
- [x] Refund and chargeback policy, stockist image checks, server-level tests
- [x] 355 tests passing
- [x] `.env` unchanged; no production access, real payments, refunds or emails
- [ ] Committed, pushed, deployed: **not done, awaiting your approval**
