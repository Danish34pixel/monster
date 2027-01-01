# Environment variables

The server reads the **first** file that exists: `config.env`, then `.env`, beside `server.js`. Its values replace any already set. Restrict it with `chmod 600 .env`.

Check the configuration without showing any value:

    npm run preflight

To see whether one name is set:

    node --env-file=.env -e 'console.log(Boolean(process.env.RAZORPAY_KEY_SECRET))'

Preflight reads the same file as the server and names it in its first line. With `NO_ENV_FILE=1`, both use only variables that are already set.

## Required in production

| Name | Purpose | Secret | Checked by |
| --- | --- | --- | --- |
| `NODE_ENV` | Must be `production` | No | Preflight |
| `MONGO_URI` (or `MONGODB_URI`, `DB_URI`) | Database | **Yes** | Startup stops without it |
| `JWT_SECRET` | Signs access tokens; 32+ characters | **Yes** | Startup stops |
| `JWT_REFRESH_SECRET` | Signs refresh tokens; 32+ characters, different from the above | **Yes** | Startup stops; preflight compares them |
| `FRONTEND_URLS` (or `FRONTEND_URL`) | Websites allowed to call the API, comma-separated, https | No | Preflight |
| `BACKEND_URL` (or `RESET_PASSWORD_BASE_URL`) | Public https address used in reset emails | No | Preflight |
| `RAZORPAY_KEY_ID` | Live key id | No | Preflight |
| `RAZORPAY_KEY_SECRET` | Confirms payments. Never put it in the website or app | **Yes** | Preflight |
| `RAZORPAY_WEBHOOK_SECRET` | Same value as in the Razorpay dashboard | **Yes** | Preflight |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` | File storage | No | Preflight |
| `CLOUDINARY_API_SECRET` | File storage | **Yes** | Preflight |
| `SMTP_USER` (or `EMAIL_USER`) | Mail account | No | Preflight |
| `SMTP_PASS` (or `EMAIL_PASS`) | Mail app password | **Yes** | Preflight; startup log |

## Stockist billing

| Name | Purpose | Default |
| --- | --- | --- |
| `STOCKIST_PAYMENTS_ENABLED` | `true` turns stockist billing on | Off |
| `RAZORPAY_STOCKIST_NEW_PLAN_ID` | Rs.50 monthly plan. Required when billing is on | None |
| `RAZORPAY_STOCKIST_PLAN_ID` | Previous Rs.100 plan, for existing subscribers. Must differ from the new one | None |
| `STOCKIST_BILLING_START` | First possible charge: 00:00 IST on the 1st of a month | 1 April 2027 |
| `STOCKIST_GRACE_DAYS` | Days after a missed due date | 7 |
| `STOCKIST_REGISTRATION_FEE_PAISE`, `STOCKIST_MAINTENANCE_FEE_PAISE` | **Previous** policy only. Leave unset | 10000 |
| `STOCKIST_SUBSCRIPTION_TOTAL_COUNT`, `STOCKIST_PAYMENT_TOKEN_TTL` | Number of charges; life of the payment-only token | In code; `2h` |

Current prices are in `config/stockistBilling.js` and `config/subscriptionPlans.js`, not here.

## Optional

| Name | Purpose | Default |
| --- | --- | --- |
| `PORT`, `HOST` | Listening address. Use `HOST=127.0.0.1` behind a proxy on the same machine | `5000`, `0.0.0.0` |
| `JWT_ACCESS_EXPIRES`, `JWT_REFRESH_EXPIRES` | Token life. The local `.env` uses `7d` and `30d`; shorter is safer | `15m`, `7d` |
| `REFRESH_REUSE_GRACE_SECONDS` | Tolerance for a repeated refresh | In code |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_FROM` (or `EMAIL_*`) | Mail server | Gmail, 587 |
| `USE_SENDGRID`, `SENDGRID_API_KEY` (secret) | SendGrid instead of SMTP | Off |
| `DB_AUTO_INDEX` | `1` builds indexes at startup. Prefer `npm run db:indexes` | Off in production |
| `STOCKIST_PASSWORD_MAX_ATTEMPTS`, `STOCKIST_PASSWORD_LOCK_MINUTES` | Lockout for password confirmation | In code |
| `*_RATE_LIMIT_MAX`: `GLOBAL`, `AUTH`, `REFRESH`, `PASSWORD_RESET`, `PAYMENT`, `ACCEPT`, `DEMAND`, `CHAT`, `PURCHASING_CARD`, `URGENT_REQUEST`, `STOCKIST_PASSWORD`, `STOCKIST_UPLOAD` | Request limits | In code |

## Never on a server

| Name | Why |
| --- | --- |
| `ALLOW_LOCAL_ORIGINS=1` | Lets pages on localhost call the API |
| `ENFORCE_HTTPS=0` | Accepts plain HTTP |
| `USE_ETHEREAL=true` | Sends mail to a test inbox |
| `DEBUG_TOKEN`, `DEBUG_API` | Development only |
| `CLOUDINARY_DISABLED=1` | Every upload fails |
| `NO_ENV_FILE=1` | For tests: ignores `.env` |

Preflight refuses all but the last.

## Set but not used by the code

`PLAN_AMOUNT_MEDICAL_OWNER`, `PLAN_AMOUNT_PURCHASER`, `JWT_EXPIRE`, `MAX_FILE_SIZE`, `UPLOAD_PATH`, `FORCE_ROOT`, `EXTRA_ADMIN_EMAILS`. Changing them has no effect. The plan amounts are misleading: they do not match the real prices.
