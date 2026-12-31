# Meditrap Phase 3 — Security Audit Report

Date: 2026-12-30. Scope: `monster` backend, with read-only checks of the web and mobile clients. Method: code review, then tests against a throwaway local MongoDB. Production, its database and `.env` were not touched.

**Do not commit these reports to the public repository before the fixes are deployed.**

No Critical finding in the application code. The Critical dependency advisories are listed in the last section.

## Findings fixed in this phase

| ID | Severity | Area | Finding | Where |
|---|---|---|---|---|
| P3-01 | High | BE-10/13 | JSON and form bodies up to 200 MB accepted from anyone (memory exhaustion) | `server.js` |
| P3-02 | Medium | BE-13 | Any `NODE_ENV` other than `production`, including unset, meant development: CORS open to all origins and a debug route enabled | `server.js` |
| P3-03 | Medium | BE-11 | `GET /api/debug/users` returned whole user documents, including password hashes (needs `DEBUG_TOKEN`) | `server.js` |
| P3-04 | Medium | BE-11 | `/uploads` served to anyone, including temporary identity-document files and import spreadsheets. File names are hard to guess | `server.js` |
| P3-05 | Medium | BE-11 | Unauthenticated regex injection in the workplace lookup: `.*` selected any business; crafted patterns could load the database | `POST /api/auth/staff-signup`, `POST /api/staff` |
| P3-06 | Medium | BE-09 | Any signed-in account could read any stockist's drug licence document, including unapproved and declined stockists | `GET /api/stockist/:id` |
| P3-07 | Low | BE-11 | Anonymous medicine search returned stockist email addresses | `GET /api/stockist/by-medicine` |
| P3-08 | Medium | BE-10/14 | A card request could name unlimited, unapproved or repeated stockists and mailed each one, with no per-account limit | `POST /api/purchasing-card/request` |
| P3-09 | Medium | BE-11 | Requester and stockist names inserted unescaped into the approval email (HTML/link injection) | same |
| P3-10 | Low | BE-10 | No per-account limit on urgent requests or chat messages; unbounded item count; oversize text caused a 500 | `/api/urgent-request/*`, `/api/demand/:id/messages` |
| P3-11 | Low | BE-10 | Negative `page`/`limit` caused errors or odd results | `GET /api/medicine`, `GET /api/company` |
| P3-12 | Medium | BE-12/14 | A payment settling after an admin rejection set the account back to `active`, and could overwrite a rejection made mid-settlement | `controllers/paymentController.js` |
| P3-13 | Medium | BE-12 | Two paid orders settling together extended the subscription once: money taken twice, one period granted | same |
| P3-14 | Medium | BE-12/14 | A declined stockist could still receive a payment token at login and start new charges | `/api/auth/login`, `/api/stockist-payment/*` |

## Closed by the final patch

| ID | Was | Now |
|---|---|---|
| O-01 | Refunds and chargebacks did not remove access | Handled by the access policy in the remediation report |
| O-02 | Stockist image uploads had only the global limit | 5 MB, JPEG/PNG/WebP with content check, 20 uploads per 15 min (admins exempt) |
| O-03 | No webhook event-id record | Events are de-duplicated by `x-razorpay-event-id` for 30 days |

## Open items (not fixed)

| ID | Severity | Item | Why left |
|---|---|---|---|
| O-04 | Low | Simultaneous registration-order requests can create two orders; a double payment is not refunded automatically | Needs a lock |
| O-05 | Low | Stockist payment token stays valid for 2 h regardless of password reset | Declined case now covered |
| O-06 | Low | Public: `/api/auth/status/:id`, `/staff-status/:id`, `/medical-owners`; medicine and company catalogues; medicine search (names and phones, all approved stockists when nothing matches) | Clients depend on them |
| O-07 | Low | Signup reveals whether an email is registered; forgot-password response time differs for existing accounts | Common trade-off |
| O-08 | Low | Any medical owner or purchaser can add companies to the shared catalogue | Product decision |
| O-09 | Low | Stockist phone uniqueness is checked but not enforced by an index | Existing data must be checked first |
| O-10 | Low | Production CORS allowlist still includes `localhost` development origins (auth uses bearer tokens, so impact is small) | May be in use for local development |
| O-11 | Low | A rejected upload can leave the other files of the same request on disk (fixed for stockist uploads; medical owner, staff and purchaser uploads unchanged) | Cleanup work |
| O-12 | Low | Ad uploads are not content-sniffed (admin only) | Admin only |
| O-13 | Info | `routes/debug.js` and `routes/verify.js` are not mounted; the latter's QR code use of `jimp` does not match the installed version | Dead code |
| O-14 | Info | HTTPS enforcement accepts any `x-forwarded-proto` containing `https` | Depends on proxy setup |

## Upload and payment risks found in the final patch (open)

| ID | Severity | Item | What closing it takes |
|---|---|---|---|
| O-15 | Medium | The web app's admin stockist form (`utils/cloudinaryUpload.js`) uploads straight to Cloudinary with an unsigned preset, so none of the server checks apply to it | Change the web client and restrict or remove the preset in Cloudinary |
| O-16 | Medium | A Cloudinary URL works for anyone who has it. Access control is only on the API that hands the URL out | Private or signed Cloudinary delivery, and a plan for existing files |
| O-17 | Low | `image-*` files under `/uploads` stay public because older ad media uses that name | Check stored records, then narrow the rule |
| O-18 | Low | Payments made before the `payments` collection existed have no record, so a refund of one changes nothing | Review those by hand in the Razorpay dashboard |
| O-19 | Info | The web admin stockist form sends `licenseImageUrl`, which the backend ignores (predates this work) | Decide whether the field should be stored |

## Reviewed and found sound

- Admin routers (`/api/admin`, `/api/user`, medicine import) require authentication and the admin role.
- Demand, urgent-request, staff, purchaser and card-status routes check ownership of the record named in the URL.
- Razorpay: signature, amount, currency, order ownership and capture status are checked server-side; a client-supplied amount is refused; activation is claimed once per order; refund routes are admin only.
- Sign-up and profile updates drop unknown fields, so a client cannot set its own role or approval.
- JSON, query and URL-encoded input has `$` operators stripped. Multipart fields are not covered by that middleware; by code reading the handlers coerce them to strings or validate them.
- Passwords are bcrypt-hashed and removed from serialised documents. Session, refresh rotation and lockout behaviour from Phase 2 is unchanged.
- Card-request approval tokens are not sent to other stockists (tests added).

## Dependencies

`npm audit`: 4 (3 critical, 1 high); `npm audit --omit=dev`: 3 (2 critical, 1 high). Unchanged since Phase 2.

- `mongodb` (through `mongoose`): GHSA-qmhq-mh7j-xr7c applies to `mongodb+srv` connection strings; GHSA-c5cf-gf4q-92vj applies to OIDC authentication.
- `mongodb-memory-server-core`: test only.
- `zod`: GHSA-mrhx-c7xc-m3w5, mitigated by the list length limits added in Phase 2.

The fixes need major or forced upgrades, so none was applied.
