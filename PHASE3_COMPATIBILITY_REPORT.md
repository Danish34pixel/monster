# Meditrap Phase 3 — Compatibility Report

No route was removed or renamed, and no web or mobile code was changed in this phase.

| Change | Effect on clients | Risk |
|---|---|---|
| `NODE_ENV` must be `development` for open CORS and the debug route | A server without `NODE_ENV=production` now enforces the origin allowlist. Web origins missing from `FRONTEND_URL`/`FRONTEND_URLS` will be blocked. Native mobile sends no origin and is unaffected. Phone testing over LAN needs `NODE_ENV=development` | **Check before deploy** |
| Body limit 1 MB | Clients send files as multipart; no client was found sending files in JSON. Larger bodies get 413 | Low |
| `/uploads` restrictions | Database records that point at a local identity or licence file would stop loading. Current code stores these in Cloudinary | **Check data before deploy** |
| `GET /api/stockist/:id` | For other accounts: 404 unless approved; no `licenseImageUrl` | Low |
| `GET /api/stockist/by-medicine` | No `email`; neither app displays it | None found |
| `POST /api/purchasing-card/request` | 400 if any chosen stockist is not approved, or more than 50; 429 after 5 tries. The web app sends a stored selection after payment, so a stockist declined in between now makes that request fail | Low |
| Urgent requests and chat | 429 past the limits, 400 for oversize input | Low. Screens that poll messages are not limited; only sending and reporting are |
| `POST /api/payment/verify` | For a rejected account: same fields, different `message` | None |
| Declined stockist login | Decline message, no `paymentToken` | Intended |
| Medicine and company lists | Out-of-range `page`/`limit` are clamped instead of failing | None |

## Final security patch

| Change | Effect on clients | Risk |
|---|---|---|
| HTTPS is required unless `NODE_ENV` is `development` or `test` | The proxy must send `x-forwarded-proto: https`. `ENFORCE_HTTPS=0` turns this off | **Check before deploy** |
| `DEBUG_API` no longer enables the debug route | Development mode only | None for clients |
| `npm run preflight` is stricter | Also fails without an https `FRONTEND_URL`, without `RAZORPAY_WEBHOOK_SECRET`, or with `DEBUG_TOKEN`/`DEBUG_API` set | A deploy step that runs it may now stop |
| Stockist images: 5 MB, JPEG/PNG/WebP only | Large phone photos and PDF licences are refused. No stockist client was found sending PDF | Low to medium |
| Stockist upload limit 20 per 15 min | 429 after that. Anonymous users behind one address share it | Low |
| Refunds and disputes change access | A suspended customer sees the payment-required state | Intended |
| `/uploads` refuses profile and personal photo names | Old records pointing at local files would stop loading | **Check data before deploy** |
| Disputed stockist registration | An open dispute returns 403 on a new order | Intended |

No route or response field was removed. Medical owner, staff and purchaser uploads are unchanged.

Still pending from Phase 2: the web and mobile changes made then must ship with, or before, this backend.
