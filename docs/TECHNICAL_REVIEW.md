# SolGrid technical review

A senior technical review of SolGrid, the charging management server (CPMS) and its admin website: how sound it is, what can go wrong at 300 homes, and what to fix in which order. Written for the SolGrid engineering team and whoever signs off growth beyond the current homes. Every finding cites the file and line it comes from, relative to `solgrid_standalone/`.

## Summary

SolGrid runs the chargers, the homes, the accounts, load control and the admin website from one Node.js process and one PostgreSQL database. The design is sound and deliberately small: few dependencies, one permission table, all SQL in one folder, and a load controller that fails safe when data is missing. 110 automated server tests pass in 32 seconds, and the browser checks for the Overview and Site limit pages pass.

The review found no way for one home's user to reach another home's data, no SQL built from user input, and no path where a charger message crashes the server. The problems are of three kinds: a few actions that can take a charger out of load control or offline, a public sign-in route that can be abused to fill the disk, and a database that writes far more than a small server can keep at 300 homes.

**Verdict: safe to keep running for today's homes; fix the four High findings before adding many more.** None of them needs a redesign; each is a contained change.

| Area | Assessment |
|---|---|
| Architecture | Sound. One process, one database, clear module boundaries, documented |
| Load control safety | Good design (safe floor, expiring limits, stale-data fallback); one test step can bypass it (finding 1) |
| Security | Good permission model and home scoping; public login route open to abuse (finding 2); homeowners see more than their own data in a few commands (finding 5) |
| Data and billing | Careful energy accounting; three edge cases lose or distort sessions (findings 7, 8, 18) |
| Scale (300 homes) | Database write volume is the limit (finding 3); several smaller per-request costs |
| Admin website | Clean, accessible, permission-aware; one dangerous one-click action (finding 4) and stale views after reconnecting (finding 12) |
| Operations | Backups on the same disk (finding 10); large uncommitted work; production two images behind |
| Tests | 110 server tests and 2 browser checks pass; nothing yet against a real charger at scale |

## How SolGrid is built

One Node.js 22 process is the OCPP 1.6J server the chargers connect to (`ocpp/hub.js`), the HTTP API under `/api` (`api/*.js`), the live update channel (Socket.IO, `live.js`) and the web server for the admin website (React, `frontend/`). Background work runs on timers in the same process: the load manager every 30 seconds, operations alerts every 30 seconds, card sync, charging goals every 2 seconds, push delivery, the smart meter poller and an hourly prune. PostgreSQL 16 holds everything that must survive a restart. In production it runs with Docker Compose behind nginx on one small Google Cloud VM, with a nightly database dump. The full description is in `docs/BACKEND_GUIDE.md`.

**What a home depends on, in order of harm if it fails:** the charger's floor profile (a permanent safe limit stored on the charger), the live limit the load manager renews every 30 seconds, the smart meter reading from api_solar, and the server being up to accept charger messages. The design keeps a home safe if the server or the meter stops: the live limit expires and the charger falls back to the floor.

## What is done well

| Practice | Where | Why it matters |
|---|---|---|
| A limit counts only after the charger says Accepted; the live limit expires after three rounds and the charger falls back to a permanent floor | `ocpp/loadManager.js:47-48`, `483`, `493-503` | A dead server or lost reply cannot leave a car at an old, higher limit |
| Building load is matched to the charger power at the meter's own time; stale or missing data shrinks the budget to the fallback | `ocpp/loadManager.js:54-59`, `450-456` | A 5-minute-old meter reading is still used safely |
| Cuts before increases; increases at most 1 kW per round; amps round down; under 6 A becomes 0 | `ocpp/loadManager.js:119-128`, `504-512` | Two cars sharing a limit never overlap above it during a change |
| One OCPP call at a time per charger, with a time limit on queued commands; offline chargers refuse `request()` | `ocpp/hub.js:491`, `507-508`, `647` | Matches OCPP; no burst of stale commands on reconnect |
| A broken charger message becomes an OCPP error reply, not a crash; the upgrade handler cannot throw | `ocpp/hub.js:197-213`, `server.js:162-175` | One bad charger cannot stop the others |
| One permission table; every route checks a permission and the home | `auth/permissions.js`, `api/homes.js` (`assertHome`) | Role changes are made in one place; no cross-home access found |
| Login tokens and API keys stored as hashes; sessions re-checked every minute on the live channel | `auth/sessions.js:42-47`, `live.js:62-72` | A stolen database does not reveal working logins; a removed user is cut off quickly |
| All SQL parameterised and in `db/`; every list has a limit | `db/*.js` | No SQL injection found; no unbounded responses |
| Migrations run once, in a transaction, under a lock | `db/migrate.js` | A failed migration leaves the database as it was |
| App port on localhost only, database not published, non-root container, TLS and HSTS at nginx | `deploy/docker-compose.yml`, `Dockerfile`, `deploy/nginx/cpms.conf` | Small attack surface |
| Admin website: no raw HTML from data, labelled form fields, native dialogs with focus trap, confirmations on remove and restart, controls follow the same permissions as the server | `frontend/src/ui.jsx:383-404`, `pages/*.jsx` | Safe to render charger strings; usable by keyboard; few accidental deletions |

## Findings

Ranked by harm. **High:** can take chargers out of load control or offline, or stop the service for every home. **Medium:** wrong data, privacy inside a home, or reliability at 300 homes. **Low:** polish or rare edge cases. "Estimate" marks figures worked out from the code, not measured.

### 1. High: the "OCPP checks" test can leave a charger outside load control for good

- **Evidence:** the commissioning test sends a full-rating `ChargePointMaxProfile` with id 99 at stack level 3 (`ocpp/commissioning.js:42-49`). The live limit is stack 2 and the floor stack 1 (`ocpp/loadManager.js:47-48`), so the test profile wins. It is sent as a normal command, so the hub saves it and re-sends it after every charger boot (`ocpp/hub.js:579-582`, `605-619`). It is removed only if the test's own Clear step succeeds; that step is not in a `finally` (`ocpp/commissioning.js:36`, `66`). When the Clear succeeds it also deletes the home's saved `ChargePointMaxProfile` record (`ocpp/hub.js:587-590`).
- **Scenario:** a technician runs OCPP checks while a car charges in a home with the site limit on; for that minute the car draws the charger's full rating. If the charger drops or does not answer the Clear, the full-rating profile stays on the charger and is re-sent after every reboot, so load control no longer limits that charger.
- **Fix:** send the test profile with `auto: true` so it is never saved, at a stack level below the live limit, and clear it in a `finally`. Refuse to run the test while a session is active.

### 2. High: the public sign-in route can be used to fill the disk and memory

- **Evidence:** `POST /api/login` accepts any length of username (`api/auth.js:17`), writes it into a `login.failed` activity entry kept for a year (`api/auth.js:20`, `db/misc.js:52-53`), and uses it in the key of an in-memory failure map of up to 10,000 entries (`auth/sessions.js:17-30`). There is no per-address limit on this route; the request body may be 64 kB.
- **Scenario:** anyone on the internet sends failed logins with a different 60 kB username each time. Each adds 60 kB to the database for a year and up to 60 kB to server memory; the lockout never triggers because every username is new.
- **Impact:** at 20 requests a second that is tens of GB a day (estimate). A full disk or an out-of-memory crash stops every charger and every home.
- **Fix:** reject usernames over 64 characters with a 400 before anything else, and add a per-address rate limit on `/login` (the account routes already have one, `api/account.js:27-30`). Add `limit_req` for `/api/login` in nginx as a second line.

### 3. High: the database writes far more than a small server can keep at 300 homes

- **Evidence:** Every OCPP message in both directions, including every Heartbeat and MeterValues, is stored with its full payload for 14 days (`ocpp/hub.js:631-635`, `config.js:38`). Each MeterValues also runs a cost transaction and two other writes (`ocpp/hub.js:420`, `442`; `ocpp/tariffs.js:42-53`). Every 30 seconds the load manager sends a `SetChargingProfile` to every online charger, idle ones included (an idle charger is sent 0 A), each costing about five rows (`ocpp/loadManager.js:479`, `504`). Every round writes a full status row to `load_history`, kept 14 days, and rewrites the home's runtime snapshot (`ocpp/loadManager.js:426`, `530`; `db/load.js:9-27`). Each meter reading posted with a meter key triggers an extra round and history row, with no rate limit (`api/homes.js:518-519`).
- **Impact (estimate):** at 300 homes, millions of message rows and about 860,000 history rows a day; roughly 12 million history rows kept, tens of GB on the VM disk, constant vacuum work, and a 10-connection pool shared with live charger traffic. Disk full stops the service (and the nightly backup, finding 10).
- **Fix, in order of size of win:** do not store Heartbeat and MeterValues payloads (or keep one in ten); skip sending a limit that has not changed and still has more than one round to run, and send idle chargers nothing beyond the floor; write `load_history` only when something changed or every five minutes; skip the cost transaction when energy has not changed; rate-limit meter readings to one per 10 seconds per key. Then measure on a copy with a simulator before 300 homes.

### 4. High: one click can change a charger setting that disconnects it

- **Evidence:** the charger Settings page saves any key the charger reports on one click (`frontend/src/pages/ChargerConfig.jsx:112`, `134-135`, `160-167`), and the server accepts any key and value from a technician or super admin (`sites/commands.js:183-189`). The page itself warns that raising `SecurityProfile` "cuts the connection" (`ChargerConfig.jsx:72`). Restart, by contrast, needs a confirmation on both sides (`sites/commands.js:191`).
- **Scenario:** a technician edits `SecurityProfile`, `AuthorizationKey` or the server address in "All settings" and presses Save. The charger accepts, disconnects or reconnects with credentials SolGrid does not have, and can no longer be fixed remotely.
- **Fix:** a confirmation for every key outside the known safe groups, naming the risk; on the server, require `confirm: true` for a short list of connection keys (`SecurityProfile`, `AuthorizationKey`, `CentralSystemUrl` and the vendor's equivalent).

### 5. Medium: homeowners can read home-wide data through five site commands

- **Evidence:** `ocpp.overview`, `ocpp.sessions`, `ocpp.messages`, `cpms.tags` and `cpms.server_log` need only `chargers.view` (`sites/commands.js:88`, `104`, `121`, `401`, `470`), which homeowners have (`auth/permissions.js:44`). The matching REST routes need `ocpp.log`, `cards.view` or `audit.view`, or filter to the person's own card (`api/homes.js:55`, `294`, `314`, `375`; `api/admin.js:195`).
- **Scenario:** a homeowner sends `{"cmd":"cpms.server_log"}` for their own home and gets the home's activity log, which includes sign-up entries with other residents' email addresses and IP addresses; `cpms.tags` returns every card with notes.
- **Impact:** no other home is reachable, but the rule "a homeowner sees only their own card" does not hold inside a shared home.
- **Fix:** give these commands the same permissions as their REST routes, and filter `ocpp.sessions` and the overview to the person's own card.

### 6. Medium: a command that timed out is still sent later

- **Evidence:** when a `request()` times out, the waiter is rejected but the command stays in the charger's queue (`ocpp/hub.js:499-505`) and is sent when the queue frees, up to 5 minutes later (`ocpp/hub.js:511`, `647`). The comment at `ocpp/hub.js:486` says queued starts and resets must not fire later.
- **Scenario:** a charger is slow on a long card-list update. A homeowner taps Stop; the app reports a timeout. Two minutes later the stop is delivered anyway. The same applies to Start, Reset and the goals worker's starts and stops.
- **Fix:** in `_rejectWaiter`, if the command is still pending, remove it from the queue and mark it failed.

### 7. Medium: sessions left open after a power cut are never closed

- **Evidence:** only staff (`api/homes.js:329`) or a homeowner command (`sites/commands.js:386`) can close a session that the charger never stopped. Nothing in boot or status handling reconciles it (`ocpp/hub.js:218-223`, `276-287`).
- **Scenario:** a charger loses power mid-session and its firmware forgets the transaction. The session stays "charging": charging goals say the charger is in use, the load manager counts a car that is not there and holds the home at the fallback, and the session's duration keeps growing until the next session starts on that connector.
- **Fix:** when a connector reports Available after a boot, or for more than two minutes, close its open session with reason PowerLoss and its last known energy.

### 8. Medium: a charger clock running fast drops readings and billing

- **Evidence:** MeterValues stamped more than 5 seconds in the future are ignored for power, energy and cost (`ocpp/hub.js:404`, `415`, `433`, `438`; `ocpp/loadManager.js:306`; `ocpp/tariffs.js:48`).
- **Scenario:** a charger without time sync runs 20 seconds fast. It never contributes power samples, so its home stays on the fallback budget with a "stale" alert; live energy stays 0, so charging goals never reach their target; the session's cost stays at 0.
- **Fix:** keep each charger's clock offset from its first message and use arrival time when the offset is large; price the end of the session at stop with the server's clock. Check the EVL008 clock behaviour on site; this depends on the firmware.

### 9. Medium: password reset codes can be guessed faster than intended

- **Evidence:** sending a new code resets the attempt count to 0 (`db/emailCodes.js:63-66`), and the reset route reads the count, checks the code, then increments, so parallel requests share one count (`api/account.js:138-150`).
- **Scenario:** with an account's email known, an attacker requests codes and guesses in parallel; with many addresses this gives a real chance at a 6-digit code within hours, including for a super admin.
- **Fix:** do not reset the count when a new code is sent (cap attempts per account per hour instead), and increment atomically before comparing.

### 10. Medium: backups live on the same disk, and failed backups still delete old ones

- **Evidence:** dumps go to `./backups` on the VM (`deploy/docker-compose.yml:65`). `deploy/backup.sh:16-17` deletes dumps older than the keep period even when tonight's dump failed. There is no copy off the VM, no alert and no restore test.
- **Scenario:** the disk fills (finding 2 or 3) and dumps fail for two weeks; every good dump ages out. Or the VM disk is lost, with every dump on it.
- **Fix:** skip the delete when the dump failed; copy each dump to a Cloud Storage bucket; alert on failure; restore one dump into a scratch database once a month.

### 11. Medium: sign-in limits count by address, and the app signs everyone in from one address

- **Evidence:** login lockout and the account rate limits key on the client address (`auth/sessions.js:17`, `auth/rateLimit.js:11`). The homeowner app's server calls SolGrid's login itself (`solgrid_pwa/backend/app.js:98`) without passing the person's address.
- **Scenario:** anyone sends five wrong passwords for a homeowner's username through the app; SolGrid locks that username for everyone using the app for 15 minutes. Busy sign-up days share one sign-up limit for all homes.
- **Fix:** have the app server send the person's address in a header SolGrid trusts only from the app server, and add a per-username lock that does not depend on address.

### 12. Medium: admin pages show old data after the live connection drops

- **Evidence:** Pages load once and then follow live events; on reconnect nothing reloads (`frontend/src/hooks.js:16-18`). Background refresh keeps running in hidden tabs (no `document.hidden` check anywhere in `frontend/src`), and the Overview reloads the whole fleet every 15 seconds (`backend/api/operations.js:15-37`). The Site limit and Commissioning pages hide a failed refresh once they have data (`frontend/src/pages/home/Load.jsx:300`, `Commissioning.jsx:98`).
- **Scenario:** a staff laptop sleeps for two minutes; a session ends meanwhile. On waking the sidebar says Live but the card still says Charging, and staff press Stop or Start on that picture. A technician commissioning load control keeps reading numbers that stopped updating.
- **Fix:** reload the page's data on reconnect; skip refreshes while the tab is hidden and refresh once when it becomes visible; show "Updates stopped" when a refresh fails.

### 13. Medium: dates in the admin website use the browser's time zone

- **Evidence:** the Energy tab builds day bars in browser time while the server groups days in the home's time zone (`frontend/src/pages/home/Energy.jsx:216-222`, `backend/api/homes.js:366-371`); card expiry is saved as 23:59:59 browser time (`frontend/src/pages/home/Cards.jsx:223`, `231`); `fmtDateTime` and the Activity date filters also use browser time (`frontend/src/ui.jsx:205`, `pages/Activity.jsx:132-133`).
- **Scenario:** on a laptop set to UTC, today's energy bar shows 0 until 08:00 Malaysian time, and a card set to expire on 30 November keeps working until 07:59 on 1 December.
- **Fix:** format with the home's time zone, which the API already returns; send card expiry as a date and let the server apply the home's zone.

### 14. Medium: the charging goals worker turns into a constant database loop as goals grow

- **Evidence:** the worker runs every 2 seconds and again on every session event, which every MeterValues raises (`ocpp/goals.js:40`, `ocpp/hub.js:424`); each run takes a lock, reads, and updates every active goal even when nothing changed (`ocpp/goals.js:46-66`, `90`); it processes at most 100 goals (`ocpp/goals.js:43`); one slow charger blocks the rest for up to 25 seconds.
- **Fix:** listen to session start and stop only; update a goal only when its delivered energy changed; page through all goals; send charger commands outside the scan.

### 15. Medium: staff can give themselves technician powers

- **Evidence:** who may create whom checks only the role name (`auth/permissions.js:62-67`); staff may create a technician with every home and a chosen password (`api/admin.js:84-96`). Technicians hold `chargers.maintain` and `sessions.fix`, which staff do not.
- **Impact:** a staff account can, through a technician account it creates, send any OCPP command to any charger, including a firmware update from any address.
- **Fix:** if not intended, let only super admins create or reset technician accounts. Decide and record it either way.

### 16. Medium: CSV exports can carry spreadsheet formulas

- **Evidence:** the CSV writer quotes commas and quotes but does not defuse a leading `=`, `+`, `-` or `@` (`api/util.js:38-45`); homeowners choose their own card ID (`api/auth.js:37-38`), which appears in the sessions export (`api/homes.js:321`).
- **Scenario:** a homeowner sets their card to a formula; staff open the export in Excel and it runs.
- **Fix:** prefix `'` to any cell starting with `=`, `+`, `-`, `@`, tab or carriage return. The homeowner app already does this for its own export.

### 17. Low: smaller issues

Server:
- A charger that reconnects while a command is in flight blocks its queue for up to 25 seconds (`ocpp/hub.js:132-135`, `155`, `508`).
- The smart meter poller has no overlap guard and fetches 14 days of history for every home in the same pass, every hour (`ocpp/apiSolar.js:58`, `147-149`).
- A new session waits up to 30 seconds at 0 A before its first limit, because a session start does not trigger a round (`ocpp/loadManager.js:153-164`, `479`).
- A StopTransaction whose meter value is below the start value closes the session with 0 kWh while keeping the interim cost (`ocpp/hub.js:366-368`).
- To verify on site: if a 3-phase charger's meter reports current on only one phase, the car is treated as single-phase and its amp limit is three times too high (`ocpp/profiles.js:27-30`).
- Usernames can be discovered from sign-up and from login timing (`api/account.js:80`, `auth/sessions.js:21-22`).
- An API key limited to some homes can create a new home (`api/homes.js:102`).
- Invalid dates in session filters and card expiry return 500 with a stack trace instead of 400 (`db/sessions.js:74-75`, `api/homes.js:387`).
- No `unhandledRejection` handler: Node 22 stops the process on one, and Docker restarts it (`server.js`).
- Three moderate dependency advisories: `qs` (fixable now) and `nodemailer` (needs a major upgrade).

Admin website:
- The Homes page re-renders every home on every charger message (`frontend/src/pages/Fleet.jsx:60-65`); fine today, heavy at 300.
- Approving a new charger with "New home" can create the home twice if approval fails and is retried (`frontend/src/pages/PendingChargers.jsx:131-137`).
- Start, Stop and Remove limit run without confirmation (`frontend/src/pages/Charger.jsx:33-34`, `46`).
- Changing Activity page or "Show older" sessions blanks the table while loading (`frontend/src/hooks.js:50-52`).

## What was checked, and what was not

**Checked on 27 November 2026:**

- All server code read: `server.js`, `config.js`, `api/`, `auth/`, `db/` and migrations, `sites/commands.js`, `ocpp/`, `live.js`, `operations.js`, `mail.js`, `push.js`; the deploy files; every file of the admin website.
- The High and most Medium findings re-checked line by line against the code after the first read.
- `npm test` in `backend`: 110 of 110 pass. The admin website builds. `tools/check-operations-ui.js` and `tools/check-load-ui.js` pass.
- `npm audit --omit=dev`: 3 moderate advisories, no high or critical.

**Not checked:**

- A load test: all figures for 300 homes are estimates from the code.
- Real charger behaviour: clock sync, single-phase meter reporting, how the EVL008 handles stack levels and profile expiry, and firmware that forgets transactions after a power cut.
- The production server's configuration and disk use; access to the server was not available to this review.
- `scripts/user.js`, the test files themselves, and the older docs beyond the backend guide and load management notes.

**State of delivery:** the work of 27 November (restyle, Activity pages, Overview list, security updates) is not committed; production still runs the earlier image. Image `solgrid-cpms:2026-11-27b` is in Artifact Registry, waiting to be installed.

## Recommended order of work

| # | Work | Size | Fixes |
|---|---|---|---|
| 1 | Commit the current work in small commits; install `2026-11-27b` on the server | Small | Delivery |
| 2 | Login: 64-character cap, per-address limit, nginx limit | Small (hours) | Finding 2 |
| 3 | Commissioning test: never saved, below the live limit, cleared in `finally`, refused during a session | Small | Finding 1 |
| 4 | Confirmation for connection settings, in the page and on the server | Small | Finding 4 |
| 5 | Backups: no delete on failure, copy to Cloud Storage, alert, monthly restore test | Small | Finding 10 |
| 6 | Permissions on the five site commands; own-card filter | Small | Finding 5 |
| 7 | Drop timed-out commands; close sessions after power loss | Medium | Findings 6, 7 |
| 8 | Write volume: stop logging heartbeats and meter values, send only changed limits, history on change | Medium | Finding 3 |
| 9 | Load test with 300 simulated chargers on a copy of the server; measure disk per day and round times | Medium (days) | Confirms 3, 14 |
| 10 | Reset codes, address forwarding from the app, CSV, technician creation rule | Small each | Findings 9, 11, 15, 16 |
| 11 | Admin website: reload on reconnect, pause hidden tabs, time zones | Medium | Findings 12, 13 |
| 12 | Charger clock offset; goals worker; Low list | Medium | Findings 8, 14, 17 |
