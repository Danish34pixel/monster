# Phase 2 Compatibility Report

Covers the backend, web (`Medi-trap-frontend`) and mobile (`Nebula`). The follow-up changed both clients; neither was run in a browser or on a device.

**Existing request and response formats are unchanged.** Tokens gain extra claims that neither client reads. New: an optional `refreshToken` body on logout, two email-approval POST endpoints, and 429 from login when an account is locked (the same shape as the existing rate-limit response).

## By endpoint

| Endpoint | Web | Mobile | Effect |
|---|---|---|---|
| Login, signup | Yes | Yes | Same shape. Declined accounts are now refused |
| `POST /auth/refresh` | Yes | No | Same shape. Each refresh token now works once (10 s grace) |
| `POST /auth/logout` | Called | Called | Ends the server session |
| `POST /purchaser/login` | Yes | Yes | Same shape; 429 when locked |
| `GET /purchasing-card/approve-web` | Not used | Not used | No longer approves; static page |
| `POST /purchasing-card/approve-email[/preview]` | New `/approve` page | No | New |
| `POST /stockist/verify-password` | `StockistCardView.jsx` | No | See below |
| `GET /purchasing-card/requests`, `/stream` | Yes | Requests | Stockist accounts only |
| `POST /purchasing-card/approve/:id` | Sends `{}` | Sends `{}` | Unchanged for listed stockists |
| `POST /purchasing-card/request` | After payment | Signup | Purchaser id must be the caller's own or one they created |

## Behaviour users may notice
- **Accounts previously declined or rejected are signed out** at their next request and cannot sign in. Check for wrongly flagged accounts first (manual action 1 in the remediation report).
- A password reset signs the account out on all devices.
- Five wrong passwords lock sign-in for 15 minutes.
- Stockists approving from email must sign in and press a button.
- Mobile already clears its session on 401, so it returns to the sign-in screen. The web tries one refresh, then signs out.

## Old mobile builds
They keep working. They never refresh and never call logout, so signing out in them does not end the server session. No forced update is needed. Do not shorten the access token lifetime while these builds only hold an access token.

## Existing sessions at deployment
Current access and refresh tokens keep working. A current refresh token can be exchanged once, then the new one must be used.

## Client changes made
- Web: single-flight refresh, logout call, new `/approve` page.
- Mobile: logout call from the three logout buttons (`utils/logout.js`). Needs a new store build or update.

## Deployment order
1. Backend first. The new clients depend on it (the old backend's logout ignores the refresh token, and the approval endpoints do not exist there).
2. Web next; then `REFRESH_REUSE_GRACE_SECONDS=0` once open tabs have reloaded.
3. Mobile release.

The web repository is on branch `chore/env-only-config`; check that this is the branch you deploy from. `Nebula/app.json` had an uncommitted change before this work and was left alone.

## Still recommended
1. Web `StockistCardView.jsx`: it sends no `Authorization` header, so it already receives 401 today, and nothing links to the page. To keep the feature, send the signed-in stockist's token; otherwise remove it. Handle 429.
2. Mobile `purchaser-signup.jsx`: it reads the token from AsyncStorage while login stores it in SecureStore, so the card request is usually skipped. This is an existing bug, not caused by this change.

## Rollback
No data migration to undo. Old code ignores the new fields, but it would **accept revoked and already-rotated tokens again**. If rolling back for a security incident, rotate the JWT secrets.
