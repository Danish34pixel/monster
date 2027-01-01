# Production deployment runbook

For whoever deploys the backend. Assumes `/root/monster`, PM2 process `monster-backend` and nginx on the same server; these come from earlier documentation and were not checked. Nothing here has been run on the server.

**Do not deploy commit `8cfbc53`: it does not start.**

## 1. Before the first deployment

### Node.js

Node.js **20.19 or later** is required (tested on 24.13 with npm 11.8).

    node -v

### Change the exposed credentials

Each of these is in Git history. Put new values only in the server's `.env`. To generate a secret:

    node -e 'console.log(require("crypto").randomBytes(48).toString("hex"))'

1. **Database:** create a new database user, update `MONGO_URI`, deploy, confirm `/ready`, then delete the old user. Allow connections only from the server's address.
2. **`JWT_SECRET` and `JWT_REFRESH_SECRET`:** two new, different values. **Everyone is signed out**, so choose a quiet time.
3. **Cloudinary:** create a new API key, update, test one upload, then disable the old key.
4. **Razorpay webhook secret:** change it in the dashboard and `.env` together, then restart. Deliveries in between fail and Razorpay retries them.

Then look through the database and Razorpay access logs for anything you do not recognise.

### Razorpay

- Webhook address: `https://meditrap.tech/api/payment/webhook`. Events: see `STOCKIST_BILLING_OPERATIONS.md`, including refunds and disputes.
- In the dashboard, create a monthly plan of **Rs.50** and set `RAZORPAY_STOCKIST_NEW_PLAN_ID`. `scripts/createStockistPlan.js` creates the **old Rs.100** plan; do not use it for this.
- **On a separate test server with test keys and a test database**, go through: payment, failed payment, auto-pay set-up, refund, dispute, and sending the same webhook twice.

## 2. Each deployment

### Back up

    cd /root/monster
    set -a; . ./.env; set +a
    mongodump --uri="$MONGO_URI" --gzip --archive="/root/backups/meditrap-$(date +%F-%H%M).gz"
    git rev-parse HEAD > /root/last-good-commit

If `.env` has values the shell cannot read (spaces, `&`), use your database provider's snapshot instead. Restore a backup into a **separate** database from time to time to prove that it works. Keep backups private: they hold personal data.

### Install

    git fetch origin
    git checkout <reviewed-commit>
    npm ci --omit=dev

### Check, without restarting

    npm run preflight
    npm run db:indexes

Stop if preflight fails. `db:indexes` only reads; exit code 2 means indexes are missing, and it counts duplicates that would block a unique one. To create them, at a quiet time and after a backup:

    npm run db:indexes -- --create

It never drops an index or edits a record. If a unique index fails, the collection holds duplicates: **do not delete any**; find out why first. Payments depend on the `Payment`, `WebhookEvent`, `StockistRefund` and `PaymentAdjustment` indexes.

No data migration is needed.

### Restart

First time only. PM2 normally kills a process after 1.6 seconds, which is too short to finish running requests:

    pm2 delete monster-backend
    pm2 start server.js --name monster-backend --kill-timeout 11000 --time
    pm2 save
    pm2 startup

Afterwards:

    pm2 restart monster-backend --update-env

Run **one** process, not cluster mode: request limits are kept in memory. Expect a few seconds of interruption.

### Verify

    curl -fsS -H 'X-Forwarded-Proto: https' http://127.0.0.1:5002/ready
    curl -fsS https://meditrap.tech/ready
    curl -s -o /dev/null -w '%{http_code}\n' https://meditrap.tech/api/auth/me
    pm2 logs monster-backend --lines 100 --nostream

Expect `ready` twice, then `401`. Use your own `PORT`. In the log, look for `server.started` and the mailer check; there should be no `Configuration:` line and no `"alert":true`.

Then, by hand: sign in on the website and the app, open the medicine list, upload one image with a test account, and request a password reset for yourself. Do not make real payments as a test.

## 3. Reverse proxy and HTTPS

    server {
      listen 443 ssl;
      http2 on;
      server_name meditrap.tech;
      # ssl_certificate and ssl_certificate_key: certbot fills these in
      client_max_body_size 55m;            # advertisement media may be 50 MB

      location / {
        proxy_pass http://127.0.0.1:5002;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
      }

      location = /api/purchasing-card/stream {   # event stream
        access_log off;                    # its address contains a token
        proxy_pass http://127.0.0.1:5002;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 1h;
      }
    }
    server { listen 80; server_name meditrap.tech; return 301 https://$host$request_uri; }

Test with `nginx -t` before `systemctl reload nginx`.

- Without `X-Forwarded-Proto: https`, every request is answered 426.
- The application trusts exactly one proxy. With another in front (such as Cloudflare), rate limits would see its address; ask for a code change first.
- Close the application port in the firewall, or set `HOST=127.0.0.1`.

## 4. Monitoring

| Address | Meaning | On failure |
| --- | --- | --- |
| `/health` | The process is running | Restart |
| `/ready` | The database answers; 503 if not | Check the database first; restarting rarely helps |

Check `/ready` every minute from outside the server. Events are JSON lines:

    pm2 logs monster-backend --raw | grep '"alert":true'

| Event | Do this |
| --- | --- |
| `payment.grant_needs_review` | A customer paid and may lack access. Compare the payment with the account |
| `payment.grant_failed` | Will be retried. Check that customer if it repeats |
| `audit.write_failed` | The line contains the event; keep it |
| `database.disconnected`, `database.error` | Check the database and network |
| `database.unique_index_missing` | Run `npm run db:indexes` |
| `process.uncaught_exception`, `process.unhandled_rejection` | The server restarted; report the error |
| `security.webhook_signature_invalid`, repeated | The webhook secret differs from the dashboard, or someone is forging |
| `security.login_failed`, `security.rate_limited`, many | Possible password guessing |

Each answer has an `X-Request-Id`; search the log for it. No error-tracking service is connected: something must watch these lines. Limit log size:

    pm2 install pm2-logrotate

The refund sweep must run from cron; see `STOCKIST_BILLING_OPERATIONS.md`.

## 5. Rollback

    cd /root/monster
    git checkout "$(cat /root/last-good-commit)"
    npm ci --omit=dev
    pm2 restart monster-backend --update-env

- The database does not need restoring: new fields are optional and older code ignores them. **Restoring a backup would erase payments made since.**
- Older code does not finish interrupted payments. Before rolling back, search the log for `payment.grant`.
- Keep the new credentials; never return to the old ones.
