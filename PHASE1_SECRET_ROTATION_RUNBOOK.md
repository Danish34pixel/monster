# Phase 1 Secret Rotation Runbook

**Status: NOT STARTED. Every step below needs your approval and is done by hand.**
This file contains no credential values. Do not add any.

The exposed values are in the history of a public repository. Treat them as copied: rotating them is the fix. Cleaning history is secondary and does not replace it.

## What was found (names and commits only)

| Credential | Commit | Same as current local `.env`? |
|---|---|---|
| MongoDB connection string | `1b7ce75` | **Yes** |
| `JWT_SECRET` | `1b7ce75` | **Yes** |
| `JWT_REFRESH_SECRET` | `1b7ce75` | **Yes** |
| Cloudinary API key and secret | `1b7ce75` | **Yes** |
| `RAZORPAY_WEBHOOK_SECRET` | `1b7ce75` | **Yes** |
| Razorpay test key ID and secret | `1b7ce75` | No |
| Email app password | `916c1d3` | No |
| Older MongoDB connection strings | `ebc0ab3`, `b6dcef6` | No |
| Debug token | `b6dcef6` | No |

"No" does not mean the value is dead at the provider. Revoke it anyway. Production values were not inspected.

## Before you start
1. Pick a low-traffic window and tell users they will need to sign in again.
2. Back up the server's environment file to a secure location outside the project folder.
3. Find which file the server really reads. `server.js` uses the first of `config.env` or `.env` that exists and lets it override process-manager variables. Its startup log names the file.
4. Restart the process after each edit (for example through PM2), then check `/health`.

## Order
1. MongoDB  2. JWT secrets  3. Cloudinary  4. Razorpay webhook  5. Old email, test keys, old database users, debug token

## 1. MongoDB credentials and network access
- **Configured in:** `MONGO_URI` (also accepted: `MONGODB_URI`, `DB_URI`). Set only one, to avoid confusion.
- **Depends on it:** the whole API, and every script in `scripts/`.
- **Rotate:** In Atlas, create a second database user with `readWrite` on the application database only. Put its connection string in the server environment, restart, confirm the connection log, then delete the old user (and any users matching the older strings). Update local machines.
- **Network:** In Atlas Network Access, remove `0.0.0.0/0` if present and allow only the server's outbound IP (plus your own when needed).
- **Test:** login, medicine list, create and read a demand, admin panel.
- **Invalidates sessions:** No.
- **Afterwards:** Review Atlas access history and project activity for unknown addresses, new users or exports. If you find any, treat it as a data breach and get advice on notification duties.

## 2. JWT access and refresh secrets
- **Configured in:** `JWT_SECRET`, `JWT_REFRESH_SECRET`.
- **Depends on it:** all login sessions; `JWT_SECRET` also signs stockist checkout tokens.
- **Rotate:** Generate two different values, each at least 32 characters (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`). Replace both together and restart.
- **Test:** old session is rejected; fresh login and token refresh for medical owner, stockist, purchaser, staff and admin on web and mobile; open a new stockist checkout link.
- **Invalidates sessions:** **Yes, all of them.** Everyone signs in again and checkout links already issued stop working. Password-reset links are not affected.

## 3. Cloudinary
- **Configured in:** `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`.
- **Depends on it:** licence, identity, profile and ad image uploads and deletions.
- **Rotate:** Create a new API key pair in the Cloudinary console, update the environment, restart, test, then disable and delete the old pair.
- **Test:** signup with a licence image, purchaser creation, ad upload.
- **Invalidates sessions:** No. Existing image URLs keep working.
- **Also:** Look for unfamiliar uploads. The web app's unsigned upload preset is a separate issue (frontend audit) and is not fixed by this.

## 4. Razorpay webhook secret
- **Configured in:** Razorpay Dashboard webhook settings and `RAZORPAY_WEBHOOK_SECRET`. Both must match.
- **Depends on it:** subscription activation by webhook, stockist registration and maintenance events, refund status.
- **Rotate:** Change the secret in the dashboard and on the server as close together as possible, then restart. Deliveries in the gap are rejected with 400; check the dashboard's delivery log and confirm they were retried or reconcile them by hand.
- **Test:** in test mode, trigger one event and confirm a 2xx delivery; a request signed with the old secret gets 400.
- **Invalidates sessions:** No.
- **Also:** Compare recently "paid" registrations and subscriptions with actual Razorpay payments, in case forged events were sent. The live API key secret was not found in history.

## 5. Historical credentials
| Credential | Action | Test | Sessions |
|---|---|---|---|
| Email app password (`SMTP_PASS` / `EMAIL_PASS`) | Revoke the old app password in the Google account. If in doubt, create a new one and update the server. | Request a password reset for a test account. | Unaffected |
| Razorpay test key pair | Regenerate test keys in the dashboard; update local `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` if used. | A test-mode checkout locally. | Unaffected |
| Older database strings | Delete those database users or change their passwords. | Server still connects. | Unaffected |
| `DEBUG_TOKEN` | Keep `DEBUG_API` unset in production; change the token if it was ever reused. | `/api/debug/users` returns 404. | Unaffected |

## Git history cleanup (recommendation only, not performed)
Do this **after** rotation.
1. Consider making the repository private now. If the server deploys by pulling from GitHub, give it a deploy key first.
2. With `git filter-repo`, on a fresh mirror clone: remove `.env.example` from all history and replace the credential strings in old `README.md` versions.
3. Force-push all branches and tags; every collaborator and server clone must re-clone.
4. Ask GitHub Support to purge cached commits. Forks and existing clones cannot be recalled.
5. Turn on GitHub secret scanning and push protection.

## Environment variables the application reads
- **Core:** `NODE_ENV`, `PORT`, `HOST`, `MONGO_URI`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `JWT_ACCESS_EXPIRES`, `JWT_REFRESH_EXPIRES`, `BACKEND_URL`, `FRONTEND_URL`, `FRONTEND_URLS`, `FRONTEND_BASE_URL`, `ENFORCE_HTTPS`, `RESET_PASSWORD_BASE_URL`
- **Payments:** `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_STOCKIST_PLAN_ID`, `STOCKIST_PAYMENTS_ENABLED`, `STOCKIST_*` billing settings
- **Media:** `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_DISABLED`
- **Email:** `SMTP_*` or `EMAIL_*`, `USE_ETHEREAL`, `USE_SENDGRID`, `SENDGRID_API_KEY`
- **Optional:** `REDIS_*`, `*_RATE_LIMIT_MAX` (including the new `DEMAND_RATE_LIMIT_MAX`, default 30 per 15 minutes), `DEBUG_API`, `DEBUG_TOKEN`, `DEMO_*`, `TEST_*`
