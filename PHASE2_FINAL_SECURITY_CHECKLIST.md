# Phase 2 Final Security Checklist

## Done and verified locally
- [x] BE-06, BE-07, BE-08 fixed, with tests
- [x] Per-account login lockout on both login endpoints
- [x] Single-flight refresh in the web client, verified at grace 0
- [x] Logout revokes the server session from web and mobile code
- [x] Email approval needs sign-in and POST
- [x] Decline and re-approval keep status fields consistent
- [x] Dependency findings reduced from 41 to 4
- [x] 289 / 289 tests, three runs
- [x] `.env` unchanged; no production connection; no server started; nothing committed

## Before staging
- [ ] Review the diffs in all three repositories
- [ ] Confirm the staging host runs Node 20 or newer
- [ ] Point staging at its own database, mail account and keys

## In staging
- [ ] Server starts and indexes are created (`authsessions`, `loginthrottles`)
- [ ] Login, refresh and logout in the web app (Chrome and Safari, two tabs)
- [ ] Logout on an Android build, online and offline
- [ ] Open an approval email, confirm on `/approve`
- [ ] Send one real email of each type (Nodemailer 11)
- [ ] Upload an image and a bulk medicine file (multer upgrade)
- [ ] Six wrong passwords give 429

## Before production
- [ ] Run `scripts/diagnoseAccountStatus.js` with a read-only user and resolve the findings
- [ ] Check whether the hosted database URI uses `mongodb+srv`
- [ ] Complete the Phase 1 secret rotation
- [ ] Deploy backend, then web, then mobile
- [ ] Set `REFRESH_REUSE_GRACE_SECONDS=0` after the web rollout

## Accepted or open risks
- [ ] Lockout can be triggered by anyone who knows an email
- [ ] 4 dependency findings (mongoose 9 and zod 4 migrations)
- [ ] Old mobile builds do not revoke sessions on logout
- [ ] Purchasing-card requests never expire
- [ ] A late payment can reactivate a rejected purchaser
