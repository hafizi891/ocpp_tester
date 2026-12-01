# SolGrid issues and limitations (combined)

The most important problems found while documenting the CPMS and the PWA, ranked. Each one points to the document that has the full detail and code references. Every item here was found by reading code, not by running it. Items marked ✓ were re-checked against the code while this list was being put together.

Date: 2026-12-01. Source: working tree of `solgrid_standalone` (commit d387fe1 plus uncommitted changes) and `solgrid_pwa` (commit ac9d8bf plus uncommitted changes).

## Fix first: wrong results users see

| # | Problem | Where | Detail |
| --- | --- | --- | --- |
| 1 ✓ fixed 1 Dec | PWA "Meter power" always shows a dash. The PWA reads `meter.total.power`; the CPMS sends `power_kw`. | `solgrid_pwa/frontend/src/main.js:192`, `backend/ocpp/meter.js:10` | PWA_CODEBASE.md I-2 |
| 2 ✓ fixed 1 Dec | PWA Device page "Serial" is always a dash. It reads `c.serial`; the CPMS sends `serialNumber`. | `solgrid_pwa/frontend/src/main.js:297`, `backend/db/chargers.js:18` | PWA_CODEBASE.md I-1 |
| 3 ✓ fixed 1 Dec | Deleting a charging plan in the PWA was refused (403), confirmed in Chrome. A DELETE with no body failed the gateway's JSON check. | `solgrid_pwa/backend/app.js:31`, `solgrid_pwa/frontend/src/settings.js:236` | PWA_CODEBASE.md I-3 |
| 4 ✓ | After Save on the Site limit tab, the Smart meter box says "Not connected" and the test tools vanish for up to 10 s. The page swaps in the POST reply, which lacks those fields. | `frontend/src/pages/home/Load.jsx:314` | 05-admin-dashboard.md §5 |
| 5 | Energy chart days can shift: the browser groups by its own date, the server by the home's time zone. | `frontend/src/pages/home/Energy.jsx:7-15`, `backend/api/homes.js:370` | 05-admin-dashboard.md §5 |
| 6 | Phone push stops when the CPMS token expires (default 12 h), long before the 7-day PWA sign-in. The owner must sign in and enable push again. | `solgrid_pwa/backend/push.js`, CPMS `backend/config.js:34` | PWA_CODEBASE.md I-7 |

## Fix before wider rollout: security

| # | Problem | Where | Detail |
| --- | --- | --- | --- |
| 7 | Homeowners can read other people's sessions, cards and OCPP logs at their home through the app command channel. REST filters to their own card; commands do not. Same as audit run 2's medium finding. | `backend/sites/commands.js:88-129` | 02-backend-api.md I-1 |
| 8 | Viewers and homeowners can send GetConfiguration and TriggerMessage to a real charger (needs only `chargers.view`), unaudited. Opening a charger page does this for every viewer. | `backend/sites/commands.js:131,143,564`, `frontend/src/pages/ChargerConfig.jsx:132` | 02 I-2, 05 §5 |
| 9 ✓ | `write` API keys can create and approve chargers, read charger passwords and the home join code, despite the rule that keys never manage passwords. | `backend/api/homes.js:122,192,211,260`, `backend/auth/access.js:5-8` | 02-backend-api.md I-3, I-4 |
| 10 ✓ | Failed-login lockout map stores usernames of any length: about 600 MB at its 10,000-entry cap. Login hashing is synchronous and blocks the server. Unknown usernames answer faster, revealing which exist. | `backend/auth/sessions.js:14-28`, `backend/auth/crypto.js:12` | 02 I-5, I-6, I-7 |
| 11 | Rate limits use `req.ip`. Unless `TRUST_PROXY=true` behind nginx, every user shares one bucket. Production value not verifiable from code. | `backend/server.js:96`, `backend/auth/rateLimit.js:11` | 02-backend-api.md |
| 12 ✓ | New-account and password-reset emails contain the password in plain text. | `backend/mail.js:73,92` | 03 I-19 |
| 13 | The PWA gateway forwards every sub-route under `homes/` and `chargers/`, including delete home and charger passwords. Only CPMS role checks protect them. | `solgrid_pwa/backend/app.js:209` | PWA_CODEBASE.md I-4 |

## Reliability

| # | Problem | Where | Detail |
| --- | --- | --- | --- |
| 14 | A session the charger never stops stays open forever. It raises "stale chargers" and holds the home at its fallback limit until an admin closes it. | `backend/ocpp/hub.js:276`, `backend/ocpp/loadManager.js:450` | 03 I-6 |
| 15 | A charger command times out for the caller after about 45 s but stays queued for 300 s, so it can still be sent after "failed" was shown. | `backend/ocpp/hub.js:477,511` | 03 I-1 |
| 16 | Deleting a home with load control on leaves the load manager saving for it: a foreign-key error and an alert every 30 s until restart. | `backend/api/homes.js:138` | 03 I-10 |
| 17 | The dashboard does not reload data after its live connection drops and returns. Changes in between are missed until you change page. | `frontend/src/hooks.js:17-19` | 05 §5 |
| 18 | Site limit and Commissioning hide poll errors once data is shown, so stale limit numbers stay on screen without a warning. | `frontend/src/pages/home/Load.jsx:300`, `Commissioning.jsx:98` | 05 §5 |
| 19 | Missing indexes on tables scanned often (push checks `homeowner_notifications` every 5 s; hourly prunes). `sessions`, `charging_goals` and `reservations` are never pruned. | migrations | 04 D-3 to D-7, D-13, D-14 |

## Design choices to know (not bugs)

- Card checks accept every card when the database is briefly unreachable, so home charging is never blocked by a database hiccup (`backend/ocpp/hub.js:306`, comment in the code) ✓.
- A charger drawing above its limit raises a critical alert but is not stopped automatically.
- `deploy/docker-compose.yml` has no Mosquitto service, though the README lists one ✓.

## Unused code

- `backend/solar.js` is never required ✓; tables `solar_config` and `devices` are never queried (04).
- Push routes `/me/push-devices`, `/me/push-status`: no frontend calls them (02).
- Sign-up, password-reset and `/pass` routes are used only by the Dart app, not the dashboard or PWA (02).

## Full lists

| Document | Issues | Section |
| --- | --- | --- |
| [02-backend-api.md](02-backend-api.md) | 27 | §7 |
| [03-ocpp-and-services.md](03-ocpp-and-services.md) | 30 | §5 |
| [04-database.md](04-database.md) | 21 | §5 |
| [05-admin-dashboard.md](05-admin-dashboard.md) | see section | §5 |
| `solgrid_pwa/docs/codebase/PWA_CODEBASE.md` | 29 | §7 |
