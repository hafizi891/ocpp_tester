# SolGrid Technical Documentation

Version 1.0, 16 November 2026. Covers the SolGrid charge point management system as it runs in production: the system and its logic, the backend, the frontend, and how they work together.

| Part | Covers |
|---|---|
| 1. System and logic | What SolGrid does, who uses it, and the rules it follows for sessions, limits and load balancing |
| 2. Backend | The Node.js server: OCPP, workers, load management, API, live updates, database, configuration, running and deploying |
| 3. Frontend | The React web app: structure, routing, data loading, live updates, permissions, pages, styling and builds |
| 4. End-to-end flows | Four everyday actions traced from the screen to the charger and back |
| 5. Reference | The other documents and where each topic is covered in more depth |

## Part 1. System and logic

### What SolGrid does

SolGrid manages home EV chargers from one central server. Chargers connect directly to the server over OCPP 1.6J. SolGrid:

- authorises charging cards and records every session with its energy and cost
- lets staff and homeowners start, stop and limit charging remotely
- keeps each house under its electricity import limit by reading the house's smart meter and setting each charger's current, which is called the site limit or dynamic load balancing
- raises alerts when a charger goes offline, faults, or stops following its limit
- gives each group of people its own view: office staff and technicians use the web app, and homeowners use the Android app

### Who uses it

| Role | Sees | Can do |
|---|---|---|
| Super admin | Everything | Everything, including users and server setup |
| Staff | Every home | Run homes and chargers, approve new chargers, set site limits, manage homeowner and technician accounts |
| Technician | The homes assigned to them | Commission and maintain chargers, control charging, fix stuck sessions, handle alerts |
| Viewer | Every home | Look only |
| Homeowner | Their own home | Start and stop with their own card, charging goals, tariffs, their own sessions |
| Meter key | Nothing | Post meter readings for one home, for meters not read through api_solar |

Permissions are a fixed list per role (`backend/auth/permissions.js`). The server checks every request; the apps only hide controls a person cannot use.

### The parts of the system

| Part | What it is |
|---|---|
| SolGrid server | One Node.js process: OCPP server, HTTP API, live updates, and the background workers |
| PostgreSQL | Every record: homes, chargers, sessions, cards, users, OCPP messages, load history, alerts |
| Web app | React app served by the same server, for staff, technicians and homeowners |
| Homeowner app | Android app using the same API |
| Chargers | Any OCPP 1.6J charger. Tested with X-Miles EVL008-APP |
| api_solar | The company service that reads Huawei FusionSolar smart meters. SolGrid polls it every 60 s |
| Mail server, Firebase | Email for accounts and password resets; push notifications (off until Firebase is set up) |

### Charging sessions

1. The charger asks SolGrid to authorise a card (Authorize). SolGrid accepts a card on the home's list, a homeowner's own card, or any card if the home allows it. If the database cannot be reached it accepts, so charging at home is never blocked by a server fault.
2. The charger reports the session start (StartTransaction). SolGrid opens a session, captures the home's tariff, and records the car at 0 kW.
3. Every 10 seconds or so the charger reports power, energy, and current and voltage per phase (MeterValues). SolGrid updates the session's energy and cost and passes the power to the load manager.
4. The charger reports the stop (StopTransaction). SolGrid closes the session and records the charger as idle.

A remote start or stop from the web app or the phone app is sent as RemoteStartTransaction or RemoteStopTransaction. The charger then reports the session as above.

### Charging limits

A limit is the highest current the charger may offer the car. The car takes what it wants up to that limit. When a charger holds several limits, the lowest one applies. A car cannot charge on less than 6 A per phase, so SolGrid never sets a session limit below 6 A; below that the car pauses.

SolGrid sends limits in amps per phase. kW = amps × 230 × phases ÷ 1000, so 6 A on three phases is 4.1 kW and 16 A is 11 kW.

| Limit | Set by | OCPP profile | Lasts |
|---|---|---|---|
| Safety maximum | SolGrid, from the charger's Max kW | ChargePointMaxProfile id 1 | Always. Re-sent at every boot. |
| Manual maximum | Staff, Set max current | ChargePointMaxProfile id 1 | Until cleared. Re-sent at every boot. |
| Session limit | Staff (Set limit), car profiles, charging windows | TxDefaultProfile id 10 for later sessions, TxProfile id 11 for the session running now | Until cleared. Re-sent at every boot. |
| Site limit floor | Load manager | ChargePointMaxProfile id 30, stack 1 | Always. Stays if the server stops. |
| Site limit live share | Load manager, every 30 s | ChargePointMaxProfile id 31, stack 2 | 90 s, unless renewed |

### Load balancing

The load manager keeps the house's grid import under the site limit. The meter is the Huawei smart meter at the grid connection, read through api_solar. Its readings arrive about every 5 minutes.

Every 30 seconds, and at once when a new meter reading arrives, the load manager runs a round for each home that has the site limit on:

1. **Building load** = meter reading − what the chargers drew at the moment of that reading. Using the moment of the reading, not the car's power now, keeps the figure right even though the reading is minutes old.
2. **Cushion** = the biggest rise the building made in any 5 minutes of the last hour, and never less than the minimum cushion (2 kW by default). It covers loads that switch on between readings.
3. **Spare** = site limit − building load − cushion − power kept for offline chargers.
4. **Share**: every charging car first gets its minimum (6 A per phase), oldest session first. What is left is split equally. A car that does not fit pauses and takes its turn after the sharing turn (5 minutes by default).
5. **Send**: each charger gets its share as the live limit, lasting 90 s. Cuts are sent at once. Rises are at most 1 kW per round, so a car climbs from 6 to 22 kW in about 8 minutes. A charger with no session gets 0 A.

When data is missing, SolGrid falls back to a fixed safe level:

| Condition | Result |
|---|---|
| No meter reading, or one older than the stale limit (15 min by default) | All chargers share the fallback (6 kW by default) |
| A charging car has sent no power reading for 120 s | The home uses the fallback |
| The server stops or loses its connection | The live share expires after 90 s and the charger drops to the floor: the fallback shared among the home's chargers |
| A charger refuses a limit or does not follow it | An alert; increases for that charger are blocked |

A **predictive check** runs alongside in shadow mode. It predicts the house load from 14 days of meter history and flags when the live controller allows more than the prediction. It never sends anything to a charger.

### Charging goals and tariffs

A homeowner can ask the app to charge until a set amount of energy is added, or to have the car ready by a set time. The goals worker starts and stops sessions to meet them, checking every 2 seconds. Each session is priced with the tariff in force when it started: one flat rate, or a peak rate with a cheaper off-peak window.

### Alerts

Every 30 seconds the operations worker checks each charger and home and raises an alert when a charger is offline or faulted, its power readings stop, it does not follow its limit, or a home's meter reading is missing. Alerts recover by themselves when the condition clears. Staff can acknowledge and assign them.

### Data kept

| Data | Kept |
|---|---|
| Sessions, homes, chargers, cards, users | Until deleted |
| OCPP messages | 14 days |
| Load control history and power graphs | 14 days |
| Resolved alerts | 30 days, shown for 7 |
| Audit log of who did what | Kept, with old rows pruned |

## Part 2. Backend


How the SolGrid server is built and how to work on it. For developers who maintain or extend
the backend. Read WEB_APP_GUIDE.md for what the pages do,
LOAD_MANAGEMENT.md and SYSTEM_GUIDE.md for the site limit in
depth, and CHARGING_GOALS.md for goals, tariffs and push.

### At a glance

One Node.js 22 process does everything: it is the OCPP 1.6J central system the chargers connect
to, the HTTP API, the live update channel, and the web server for the built dashboard. State that
must survive a restart lives in PostgreSQL 16. There is no message queue, no second service, no
background job runner: workers are timers inside the same process.

| Piece | What it is |
|---|---|
| HTTP API | Express, under `/api`, JSON only, 64 kB request limit |
| Chargers | WebSocket server at `/ocpp/<charger id>`, OCPP 1.6J, HTTP Basic Auth |
| Live updates | Socket.IO at `/socket.io`, rooms per home and per charger |
| Dashboard | The built React app in `frontend/dist`, served as static files |
| Database | PostgreSQL through `pg`, migrations applied at start-up |
| Smart meters | Polled from the company's api_solar service (Huawei FusionSolar data) |
| Email | SMTP through nodemailer, off until `SMTP_HOST` is set |
| Push | Firebase Cloud Messaging, off until a service account file is set |

Dependencies are deliberately few: `express`, `ws`, `socket.io`, `pg`, `nodemailer`, `dotenv`.

### Architecture

```mermaid
%% Figure 1. The backend and what talks to it
flowchart TB
  BR[Dashboard in a browser]
  APP[Homeowner app]
  CH[EV chargers<br/>OCPP 1.6J]
  SOL[api_solar<br/>smart meter readings]
  subgraph node [SolGrid process, one Node.js service]
    direction TB
    API[HTTP API<br/>api/*.js]
    LIVE[Live updates<br/>live.js]
    CMD[Site commands<br/>sites/commands.js]
    HUB[OCPP hub<br/>ocpp/hub.js]
    PEND[Pending chargers<br/>ocpp/pending.js]
    FEED[api_solar poller<br/>ocpp/apiSolar.js]
    LM[Load manager<br/>ocpp/loadManager.js]
    PRED[Predictive check<br/>ocpp/predictive.js]
    OPS[Operations<br/>operations.js]
    GOALS[Charging goals<br/>ocpp/goals.js]
    CARDS[Card sync<br/>ocpp/cardSync.js]
    PUSH[Push delivery<br/>push.js]
  end
  DB[(PostgreSQL<br/>every module reads and writes it)]
  FCM[Firebase push]
  SMTP[Mail server]
  BR -->|/api| API
  APP -->|/api| API
  BR <-->|Socket.IO| LIVE
  API --> CMD --> HUB
  CH <-->|WebSocket /ocpp/id| HUB
  CH -.->|unknown ID| PEND
  SOL --> FEED --> LM
  HUB -->|power samples| LM
  LM -->|SetChargingProfile| HUB
  LM --> PRED
  HUB -->|events| LIVE
  HUB -->|events| OPS
  HUB -->|events| GOALS
  GOALS -->|start, stop| HUB
  CARDS -->|SendLocalList| HUB
  API -->|email| SMTP
  PUSH --> FCM
  node --- DB
```

Everything in the process shares one `ctx` object (`server.js`): the hub, load manager, meter
feed, operations, card sync, pending chargers, push, the logger and the public OCPP URL. Each
API file is a function that takes `ctx` and returns an Express router.

### Start-up

`server.js` does these in order; a failure in any of them stops the process with the error:

1. Load `.env` and build `config` (`config.js`). Unknown or empty values fall back to defaults.
2. Apply any new migration in `db/migrations` (`db/migrate.js`, table `schema_migrations`).
3. Make the first super admin if no super admin exists (`BOOTSTRAP_ADMIN`, password from
   `BOOTSTRAP_ADMIN_PASSWORD` or generated and logged once).
4. Create the OCPP hub and load every charger from the database (`hub.init()`).
5. Attach the homeowner inbox to hub events; start the load manager (restores its runtime state),
   card sync, pending chargers, the api_solar poller, operations, charging goals and push.
6. Build the Express app: security headers, JSON body parsing, `no-store` on `/api`, then the
   routers (see [HTTP API](#http-api)), then the static dashboard with a fallback to `index.html`.
7. Create one HTTP server. Socket.IO attaches to it; the OCPP WebSocket server handles the
   `upgrade` event for `/ocpp/...` paths after authenticating the charger.
8. Start the timers: hub heartbeat check every 30 s, and an hourly prune of old OCPP messages,
   expired sessions, email codes, audit rows and pending chargers.
9. Listen on `HOST:PORT`. On SIGTERM or SIGINT, shut down in reverse: stop the timers, close the
   HTTP server, let the load manager finish its round and save, close the hub, then the pool.

### Folder map

| Path | Responsibility |
|---|---|
| `server.js` | Wiring: start-up, middleware order, upgrade routing, timers, shutdown |
| `config.js` | Every setting, read once from the environment |
| `api/auth.js` | Sign in and out, `/me`, the homeowner's own card, the legacy `/pass` reply for old apps |
| `api/account.js` | Public account routes: homeowner sign-up with a join code, email verification, password reset |
| `api/homes.js` | Homes, chargers, sessions, energy, cards, car profiles, site limit, meter keys, pending chargers, api_solar station search |
| `api/sites.js` | `POST /sites/:serial/commands`: the site command bus used by the apps and the charger page |
| `api/homeowner.js` | Charging plans (windows), inbox, notification preferences |
| `api/operations.js` | Fleet overview, power history, alert acknowledge and assign |
| `api/chargingGoals.js` | Charging goals, tariff, push device registration |
| `api/admin.js` | Users, roles, audit log, Setup page, test email |
| `api/util.js` | `wrap` for async handlers, the error handler, parameter checks |
| `auth/permissions.js` | Roles and the permission each one has; `can(user, permission)` |
| `auth/access.js` | Home scope: which homes a user sees; `requireUser`, `requirePermission`, `requirePerson` |
| `auth/sessions.js` | Login tokens, random, stored as SHA-256, valid `SESSION_HOURS` |
| `auth/crypto.js` | Password hashing (scrypt), `httpError`, client IP behind the proxy |
| `auth/rateLimit.js` | Per-IP limits on the public account routes, in memory |
| `ocpp/hub.js` | The OCPP central system: connections, messages, sessions, command queue, events |
| `ocpp/pending.js` | Unknown chargers held until staff approve them |
| `ocpp/meter.js` | Reads MeterValues: power, energy register, per-phase voltage and current |
| `ocpp/profiles.js` | Builds OCPP charging profiles: car profiles, session limits, minimum current, phase rules |
| `ocpp/limits.js` | Sends a limit both as the default for later sessions and to the session running now |
| `ocpp/schedules.js` | Charging windows (always, daily, weekly, once) as OCPP schedule periods |
| `ocpp/planService.js` | Applies a car profile or plan to a charger and records it |
| `ocpp/loadManager.js` | The site limit controller, one per home |
| `ocpp/predictive.js` | The predictive check, shadow mode, never sends anything |
| `ocpp/commissioning.js` | Commissioning checks: every OCPP command with a verdict, then the load balancing checks |
| `ocpp/apiSolar.js` | Reads smart meters and meter history from api_solar |
| `ocpp/cardSync.js` | Keeps each charger's local card list equal to the home's list |
| `ocpp/goals.js`, `ocpp/tariffs.js` | Charging goals worker; tariff capture and per-reading pricing |
| `operations.js` | Every 30 s: alert conditions, charger power samples for the graphs |
| `live.js` | Socket.IO sign-in and rooms; forwards hub events to the right viewers |
| `mail.js` | SMTP sending and the email texts |
| `push.js` | Firebase sign-in and the push delivery worker |
| `sites/commands.js` | The named commands (`ocpp.start`, `cpms.tag_save`, `driver.stop`, ...) with their permissions |
| `db/*.js` | One module per table group; all SQL lives here |
| `db/migrations/*.sql` | Schema, numbered, applied once each |
| `scripts/user.js` | Shell tool: add a user, reset a password, list users |
| `tools/` | Charger simulator, browser checks, screenshot script; not shipped in the image |
| `test/` | `node --test` suites; each starts a real server on a throwaway database |
| `solar.js` | Not used by anything since solar control was removed; safe to delete |

### The OCPP side

#### Connecting

A charger opens `wss://<server>/ocpp/<its id>` with HTTP Basic Auth: username = its ID, password
= the one stored for it (hashed in `chargers`). `hub.authenticate` checks both before the
WebSocket upgrade. Three outcomes:

- **Known ID, right password:** the socket is attached to the charger's state (`hub.attach`).
  Only one socket per charger; a new connection replaces the old one.
- **Unknown ID:** the charger is admitted on hold (`pending.admit`). Its BootNotification is
  answered `Pending`, so it stays connected but does not operate, and what it reports (vendor,
  model, serial, address) is stored in `pending_chargers` for the Homes page. The first password
  it sent is kept hashed and becomes its password on approval. A later connection with a
  different password flags the ID and blocks approval.
- **Wrong password or rejected ID:** refused with 401 or 404; the attempt is logged with the
  client IP.

Limits that protect the server: 64 kB per OCPP message, at most 100 held sockets and 200 waiting
IDs (10 and 5 per IP), and nginx rate-limits `/ocpp/` to 30 connections a minute per address.

#### Messages the hub handles

| From the charger | What the hub does |
|---|---|
| BootNotification | Stores vendor, model, firmware; answers Accepted with the heartbeat interval; emits `boot` (the load manager re-sends the floor) |
| Heartbeat, StatusNotification | Updates last-seen and connector status; emits `charger` |
| Authorize | Resolves the card: the home's card list, a homeowner's own card, or any card when the home has "any card can start charging"; database trouble answers Accepted so charging at home never blocks |
| StartTransaction | Creates the session row, captures the home's tariff, records a 0 kW power sample, emits `session` |
| MeterValues | Updates the charger's live meter and the session's energy and cost; emits `power` (timestamped) for the load manager. A reading under 0.1 kW with no session open counts as idle, like StopTransaction, so it never goes stale |
| StopTransaction | Closes the session with its energy and cost; records an idle 0 kW sample; emits `session` |
| DataTransfer, DiagnosticsStatusNotification, FirmwareStatusNotification | Logged; answered as accepted or ignored as OCPP allows |

Every message in both directions is stored in `ocpp_messages` for `MSG_RETENTION_DAYS` (14) and
shown on the charger page.

#### Sending commands

Outbound calls go one at a time per charger, as OCPP requires: the next CALL waits for the
previous answer or its timeout (`COMMAND_REPLY_TIMEOUT_S`, 20 s). Two entry points:

- `hub.request(chargerId, action, payload)` waits for the reply and resolves with it. Used by
  everything that needs the answer: the load manager, site commands, charging goals.
- `hub.send(...)` queues the call and returns at once; the reply arrives as a `command` event.

Each call is a row in `ocpp_commands` (requested by whom, sent, answered, result). A command that
cannot be sent because the charger is offline stays pending for `CMD_PENDING_TTL_S` (5 min) and is
then dropped. The hub emits `charger`, `session`, `command`, `message`, `boot` and `power`; every
payload carries the home ID, so `live.js` can send it only to that home's viewers.

#### A charging session, end to end

```mermaid
%% Figure 2. One session, from card tap to the dashboard
sequenceDiagram
    participant C as Charger
    participant H as OCPP hub
    participant DB as PostgreSQL
    participant LM as Load manager
    participant L as Live updates
    participant B as Browser

    C->>H: Authorize (card)
    H->>DB: card list, homeowner cards, home setting
    H-->>C: Accepted
    C->>H: StartTransaction
    H->>DB: insert session, capture tariff
    H->>LM: power sample 0 kW
    H->>L: session event
    L->>B: session (home room)
    loop every MeterValueSampleInterval
        C->>H: MeterValues (power, energy)
        H->>DB: update session energy and cost
        H->>LM: power sample (timestamped)
        H->>L: charger event
        L->>B: charger
    end
    Note over LM: every LOAD_CONTROL_S, if the home has a site limit
    LM->>H: SetChargingProfile (expiring limit)
    H->>C: SetChargingProfile
    C-->>H: Accepted
    C->>H: StopTransaction
    H->>DB: close session, final cost
    H->>LM: idle sample 0 kW
    H->>L: session event
    L->>B: session
```

#### What the charger does, day to day

A charger with no car plugged in is not silent. This is its normal life with SolGrid:

1. **Boot.** When it powers on or reconnects it sends BootNotification. The hub answers Accepted
   and tells it the heartbeat interval. The load manager then re-sends the floor profile, and
   card sync checks its card list five seconds later.
2. **Heartbeat.** Every `OCPP_HEARTBEAT_INTERVAL` seconds (60) the charger sends Heartbeat and
   the hub answers with the server time. This is standard OCPP 1.6: the charger asks for the
   interval at boot and the server decides it. SolGrid sets it from the `.env`; the charger's own
   `HeartbeatInterval` setting on the Charger page is only what the charger currently holds. A
   charger that sends anything else (status, meter values) may skip a heartbeat, so "last seen"
   moves on any message. On top of that the hub pings every socket every 30 s and drops one that
   does not answer, which is how a charger with a dead internet link shows offline within a
   minute.
3. **Status.** StatusNotification whenever a connector changes: Available, Preparing (plugged
   in), Charging, SuspendedEV (car full or paused), Finishing, Faulted. The Chargers page shows
   this colour.
4. **Card tap.** The charger sends Authorize with the card ID. The hub checks the home's card
   list, then the homeowners' own cards, then the home's "any card can start charging" setting.
   Accepted starts the session (StartTransaction). If the charger cannot reach the server it
   uses its local list instead (see card sync below).
5. **Charging.** MeterValues every `MeterValueSampleInterval` seconds (a setting on the charger,
   10 to 30 s is right; the Charger page can change it). Each one carries power and energy. The
   load manager uses the power; the session and the Energy page use the energy. The charger
   obeys whatever charging profile the load manager last sent and goes back to the floor when
   that profile expires.
6. **Stop.** Card tap again, or the car unplugs, or a remote stop (charging goal, dashboard
   button): StopTransaction closes the session with the final energy and cost.
7. **Offline.** The charger keeps working from what it has: the floor profile limits its power,
   the local card list decides who may charge, and it stores transactions and sends them when
   it reconnects. The hub accepts a late StartTransaction for a session it already knows.

**Card sync.** Staff add a card on the home's Cards page (two cards per home is the usual
install). Nothing is typed into the charger. The home's card list version goes up, and 30 s
later card sync asks each connected charger of that home for its list version
(GetLocalListVersion). If it differs, the hub sends the whole list (SendLocalList, full update):
the listed cards with their status (Accepted or Blocked) and expiry, plus the cards of the home's
driver accounts. The same check runs when a charger boots or moves to another home. A charger
that answers version -1 or NotSupported has no local list; it then asks the server for every
tap and is left alone until its next boot. Online, the server's answer always wins; the local
list only matters when the charger cannot reach the server.

### Background workers

All run inside the process on timers; none needs the API to be busy.

| Worker | Where | Every | Does |
|---|---|---|---|
| Heartbeat check | `hub.heartbeat` | 30 s | Marks a charger offline when it has been silent longer than its heartbeat interval allows |
| Load manager | `ocpp/loadManager.js` | `LOAD_CONTROL_S` (30 s), and on each new meter reading | One control round per home with the site limit on: floor, budget, share, send limits, save history; then the predictive check |
| api_solar poller | `ocpp/apiSolar.js` | `API_SOLAR_POLL_S` (60 s) | Reads every linked home's meter; hourly, 14 days of history |
| Operations | `operations.js` | 30 s | Alert conditions (offline, fault, stale power, limit not followed, meter missing) and a power sample per charger |
| Card sync | `ocpp/cardSync.js` | `CARD_SYNC_DELAY_S` (30 s) after a card change, and on boot | Sends the home's card list to its chargers (SendLocalList), so cards work offline |
| Charging goals | `ocpp/goals.js` | 2 s, and on session events | Starts and stops sessions for goals |
| Push delivery | `push.js` | 5 s | Sends new inbox messages to registered phones, when configured |
| Prune | `server.js` | 1 h | Housekeeping: deletes rows past their keep time so the database does not grow for ever. OCPP messages after `MSG_RETENTION_DAYS`, expired login sessions and email codes, old audit rows, pending chargers nobody approved; the load manager and operations prune their own tables |

Workers that write shared rows take a PostgreSQL advisory lock first (operations, goals, push),
so a second server process against the same database would not double-act. Nothing else is
designed for more than one process: rate limits, pending sockets and live rooms are in memory.

### Site load management with 5-minute meter data

The home's smart meter is Huawei equipment. FusionSolar publishes a new reading about every
5 minutes, api_solar copies it into its database, and SolGrid's poller asks api_solar every
`API_SOLAR_POLL_S` seconds (60). So most polls return the same reading as the last one; the
poller passes it on anyway and the load manager replaces the reading with the same timestamp
instead of adding a second one. A genuinely new reading triggers a control round at once.

Between meter readings the load manager still runs a round every `LOAD_CONTROL_S` seconds
(30). What changes from round to round is not the meter but the chargers: their power arrives
live from MeterValues every 10 to 30 s, and sessions start and stop. The round works like this:

1. **Building load.** The meter reading is total grid import at its own time, which includes
   the cars. The load manager stores one power sample per charger per MeterValues, so it can
   look up what the chargers drew at the meter's timestamp and subtract it. What is left is the
   house itself (lights, air conditioning, pumps), which changes slowly. This is why a reading a
   few minutes old is still useful: the fast part (the cars) is known live, the slow part (the
   house) is taken from the last reading.
2. **Cushion.** The biggest rise of the building load in any 5-minute window of the last hour,
   never less than `minCushionKw`. When the latest reading is older than 5 minutes the window
   grows to the reading's age, so an old reading means a bigger cushion, not a bigger budget.
3. **Spare.** Site limit minus building load minus cushion, minus what is kept for chargers that
   are offline (they may be charging at their floor).
4. **Share.** The spare is split among the charging cars, oldest session first, rotating a
   waiting car in every `rotationMin` minutes when not every car fits. A car that would get
   less than 6 A is paused rather than given a limit it cannot use.
5. **Send.** Each charger gets a ChargePointMaxProfile that expires after three rounds. Limits
   go down at once and up by at most 1 kW per round, so an underestimate corrects itself before
   it matters.

#### The formulas

```text
building(t)  = meter import at time t  -  chargers' power at time t
cushion      = max( minCushionKw , biggest rise of building in any window of max(5 min, reading age) )
spare        = max( 0 , siteLimitKw - building(latest) - cushion )
reserved     = sum over offline chargers of max( its floor , its still-valid limit )
budget       = max( 0 , spare - reserved )

floor per charger  = fallbackKw / number of chargers in the home
minimum per car    = 6 A x 230 V x phases   (1.4 kW single-phase, 4.2 kW three-phase)
amps on a profile  = kW x 1000 / (230 x phases)

share: every car gets its minimum first, in order; a car that cannot get its minimum is paused (0);
       what is left is split equally among the running cars, up to each car's maximum
step:  new limit = target           if target <= old limit  (down at once)
       new limit = old + 1 kW       if target is higher     (up slowly, never above target)
```

A worked example, one home, site limit 20 kW, fallback 6 kW, two chargers:

| Step | Value | How |
|---|---|---|
| Meter reading at 10:05 | 14.0 kW import | from api_solar |
| Chargers' power at 10:05 | 7.0 kW | charger A's MeterValues around 10:05 |
| Building at 10:05 | 7.0 kW | 14.0 - 7.0 |
| Cushion | 2.0 kW | biggest 5-min rise in the last hour was 1.5 kW; minimum 2 wins |
| Spare | 11.0 kW | 20 - 7.0 - 2.0 |
| Reserved | 3.0 kW | charger B is offline; its floor is 6 / 2 chargers |
| Budget | 8.0 kW | 11.0 - 3.0 |
| Share, only car A charging (three-phase, max 22) | 8.0 kW | minimum 4.2, then all the rest |
| Step, A's previous limit was 7.0 | 8.0 kW | up by 1 kW is allowed |
| Profile sent to A | 11.6 A | 8000 / (230 x 3) |

The same budget with two cars, A (three-phase) and C (single-phase, max 7.4 kW): minimums first,
4.2 + 1.4 = 5.6 kW, leaving 2.4 kW split equally, so A gets 5.4 kW (7.8 A) and C gets 2.6 kW
(11.3 A). If the budget had been 5 kW only one minimum fits: the car first in the queue (oldest
session, or the one whose waiting turn has come) gets its minimum and the other is paused until a
rotation turn or the end of the first session.

If no reading arrives for `staleAfterMin` minutes (15, at least 5) the home drops to the
fallback: the chargers share `fallbackKw` (6). A charger with a session but no fresh power
reading of its own (`chargerStaleAfterS`, 120 s) is treated the same way, because its draw at
the meter time is unknown.

#### The predictive check

The predictive controller runs in shadow mode: every round it computes what it would send and
the Site limit page shows that beside what the live controller actually sent. It uses the same
time-matched building load plus up to 14 days of readings fetched hourly from api_solar's
`/meters/history`, and it reserves per phase when phase limits are set. Its state follows the
age of the latest meter reading, measured from the meter's own `collect_time`:

| State | When | What it would do |
|---|---|---|
| PREDICTIVE | reading under 6 min old | Full budget, per phase when phase limits exist |
| DEGRADED | 6 to 10 min old | No limit goes up; cuts still apply |
| FALLBACK | over 10 min old, no reading, charger power at the reading time unknown, or a charger refused its last limit | Chargers share the floor |
| DISABLED | site limit off, or a single-phase charger has no supply phase set with phase limits on | Nothing |

With a 5-minute meter, a healthy home cycles between PREDICTIVE and the start of DEGRADED: the
reading is 0 to 5 minutes old most of the time and reaches 6 minutes only when FusionSolar or
api_solar is late. The live controller, with its 15-minute stale limit, is the one in charge
until the two have been compared on real homes. The maths, settings and verification record are
in LOAD_MANAGEMENT.md.

### HTTP API

#### Authentication and middleware order

`POST /api/login` with a username and password returns a token; the browser and the app send it
as `Authorization: Bearer <token>`. Tokens are random, stored hashed in `auth_sessions`, expire
after `SESSION_HOURS` (12), and survive a restart. Meter keys (API keys with scope `meter`) use
the same header and can only post their home's meter reading.

On `/api`, in order: security headers, JSON body (64 kB), `Cache-Control: no-store`, the public
routes (`auth`, `account`), then `requireUser` for everything else, a guard that confines meter
keys to the reading route, the remaining routers, a JSON 404, and the error handler, which turns
`httpError(status, message)` into `{ "error": message }` and anything else into a logged 500.

Every route checks a permission (`requirePermission`) and a home scope (`assertHome`,
`homeScope`): super admins, staff and viewers see every home; technicians and homeowners only the
homes linked to their account (`user_homes`). `requirePerson` keeps API keys out of routes meant
for people.

#### Routes

The permission is the one a role needs; `*` means super admin only; blank means any signed-in
user with access to the home.

**Sign in and account** (`api/auth.js`, `api/account.js`): `POST /login`, `POST /logout`, `GET /me`,
`POST /me/card`, `POST /me/password`, `POST /signup` and `/signup/verify`, `/signup/resend` (join
code and email code), `POST /password/forgot` and `/password/reset`, `POST /pass` (kept for apps
already installed).

**Homes and chargers** (`api/homes.js`):

| Route | Permission |
|---|---|
| `GET /fleet`, `GET /homes`, `GET /homes/:id`, `GET /homes/:id/stats`, `GET /homes/:id/energy` | |
| `POST /homes`, `PATCH /homes/:id`, `POST /homes/:id/join-code` | homes.manage |
| `DELETE /homes/:id` | homes.delete |
| `GET /homes/:id/join-code` | homes.join_code |
| `GET /chargers`, `GET /chargers/:id` | |
| `POST /chargers`, `PATCH /chargers/:id`, `DELETE /chargers/:id`, `POST /chargers/:id/password` | chargers.manage |
| `POST /chargers/:id/commands` (raw OCPP call) | chargers.maintain |
| `GET /chargers/:id/commands`, `GET /chargers/:id/messages` | ocpp.log; messages also as CSV with `?format=csv` |
| `GET /pending-chargers`, `POST /pending-chargers/:id/approve`, `.../reject` | chargers.manage |
| `GET /sessions` | also as CSV with `?format=csv` |
| `POST /sessions/:id/force-close` | sessions.fix |
| `GET /homes/:id/id-tags` | cards.view |
| `PUT`, `DELETE /homes/:id/id-tags/:tag` | cards.manage |
| `GET /homes/:id/car-profiles` | profiles.view |
| `POST`, `PUT`, `DELETE /homes/:id/car-profiles/:pid` | profiles.manage |
| `POST /homes/:id/car-profiles/:pid/apply` | profiles.apply |
| `GET /homes/:id/load`, `GET /homes/:id/load/history` | load.view; history as CSV with `?format=csv`, one row per charger per round (see TEST_PLAN.md) |
| `POST /homes/:id/load`, `GET`, `POST`, `DELETE /homes/:id/load/keys...`, `GET /api-solar/stations` | load.manage |
| `POST /homes/:id/load/reading` | load.reading (staff or a meter key) |
| `POST /chargers/:id/commissioning` | chargers.maintain; commissioning step 1, every OCPP command with its reply and a verdict |
| `GET /homes/:id/load/check` | load.view; commissioning step 2, pass, warn or fail for each load balancing check with the numbers behind it |

**Site commands** (`api/sites.js`): `GET /sites` and `POST /sites/:serial/commands` with
`{ cmd, ... }`. `sites/commands.js` holds about forty named commands, each with its permission:
`ocpp.*` (start, stop, set_limit, set_config, reset, reserve, send_local_list, ...), `cpms.*`
(summary, tags, car profiles, server log) and `driver.*` (the homeowner's own status, start, stop,
history, reservations). The charger page and the phone app use this bus rather than one route
per action.

`ocpp.schedule` (Check current limit) asks the charger for its composite schedule in amps and
works out kW from the charger's phases: amps x 230 x phases. Asked in watts, the X-Miles firmware
(v1.1.8) converts as if it had one phase, so it reports a third of the real limit.

**Homeowner features** (`api/homeowner.js`, `api/chargingGoals.js`): charging plans, inbox and
preferences, charging goals, tariff, push devices. Permissions `profiles.view`, `profiles.apply`,
`charge.own`.

**Operations** (`api/operations.js`): `GET /operations`, `GET /operations/power?chargerId=&hours=`,
`POST /operations/alerts/:id` (alerts.manage).

**Admin** (`api/admin.js`): `GET`, `POST`, `PATCH`, `DELETE /users...`, `POST /users/:name/password`
(who may manage whom is in `canManageRole`), `GET /roles`, `GET /audit` (audit.view), `GET /setup`
and `POST /setup/test-email` (setup.manage).

`GET /api/health` needs no login and returns `{ ok, chargersOnline }`; Docker's health check
uses it.

#### A dashboard request

```mermaid
%% Figure 3. A dashboard action, for example Start charging
sequenceDiagram
    participant B as Browser
    participant API as Express /api
    participant A as auth/access
    participant S as sites/commands
    participant H as OCPP hub
    participant DB as PostgreSQL

    B->>API: POST /sites/E1W.../commands {cmd: ocpp.start}
    API->>A: requireUser (token in auth_sessions)
    A-->>API: user
    API->>S: run command
    S->>A: can(user, chargers.control), assertHome
    S->>H: request(RemoteStartTransaction)
    H->>DB: insert ocpp_commands
    H-->>S: reply Accepted
    S->>DB: audit_log
    S-->>API: result
    API-->>B: 200 JSON
```

### Live updates

`live.js` attaches Socket.IO to the HTTP server. A socket sends its login token first, then joins
rooms by what it may see:

| Room | Who | Gets |
|---|---|---|
| `staff` | super admin, staff, viewer | every charger, session and command event; `pending` when a new charger waits |
| `home:<id>` | technicians and homeowners of that home | charger status of that home |
| `homeall:<id>` | technicians assigned to that home | every session and command of the home |
| `tag:<home>:<card>` | a homeowner | their own sessions |
| `cp:<charger>` | on demand (`watch`) | raw OCPP traffic of one charger, for the log |

The dashboard's **Live** indicator is this socket. The Overview page also polls `/operations`
every 15 s because its figures are aggregated, not event-driven.

### Database

PostgreSQL, one database, schema in `db/migrations`, applied at start-up in file order and
recorded in `schema_migrations`. A migration runs once; never edit one that has shipped, add a
new file.

| Group | Tables |
|---|---|
| Accounts | `users`, `user_homes`, `auth_sessions`, `api_keys`, `signups`, `password_resets`, `password` email codes |
| Homes and chargers | `homes`, `chargers`, `pending_chargers`, `id_tags`, `reservations`, `settings` |
| Charging | `sessions`, `session_tariffs`, `home_tariffs`, `car_profiles`, `saved_profiles`, `charger_plans`, `charging_goals` |
| OCPP log | `ocpp_messages`, `ocpp_commands` |
| Site limit | `load_config`, `load_runtime`, `load_history` |
| Operations | `operations_alerts`, `charger_meter_samples` |
| Homeowner | `homeowner_notifications`, `homeowner_notification_preferences`, `push_devices`, `push_deliveries` |
| Audit | `audit_log` |
| Legacy | `devices`, `solar_config` (from before the standalone design; unused) |

Retention: OCPP messages 14 days (`MSG_RETENTION_DAYS`); charger power samples and load history
14 days; resolved alerts 30 days; audit rows and expired tokens pruned hourly. Sessions, homes,
users and goals are kept.

All SQL is in `db/*.js`; nothing else builds queries. `db/pool.js` gives `pool.query` and
`transaction(fn)`.

### Configuration

Read once at start from the environment (`backend/.env` in development, the compose file in
production). Defaults in brackets.

| Setting | Meaning |
|---|---|
| `PORT` [3001], `HOST` [0.0.0.0] | Where to listen |
| `PUBLIC_URL` | The address chargers and apps use; shown on the Setup page |
| `TRUST_PROXY` [false] | Set true behind nginx so client IPs come from `X-Forwarded-For` |
| `DATABASE_URL`, `DB_POOL_MAX` [10], `DB_SSL` | PostgreSQL |
| `FRONTEND_DIR` | The built dashboard to serve |
| `SESSION_HOURS` [12] | Login token life |
| `BOOTSTRAP_ADMIN`, `BOOTSTRAP_ADMIN_PASSWORD` | The first super admin, made only when none exists |
| `OCPP_HEARTBEAT_INTERVAL` [60] | Seconds, told to chargers at boot |
| `COMMAND_REPLY_TIMEOUT_S` [20], `CMD_PENDING_TTL_S` [300] | Command queue timing |
| `MSG_RETENTION_DAYS` [14] | OCPP log retention |
| `DEFAULT_CHARGER_MAX_KW` [22] | For chargers approved without a maximum |
| `CARD_SYNC_DELAY_S` [30] | Delay before a changed card list is sent |
| `LOAD_CONTROL_S` [30] | Site limit round interval |
| `API_SOLAR_URL`, `API_SOLAR_EMAIL`, `API_SOLAR_PASSWORD`, `API_SOLAR_POLL_S` [60] | Smart meter source; empty URL = off |
| `SMTP_HOST`, `SMTP_PORT` [587], `SMTP_SECURE`, `SMTP_REQUIRE_TLS`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | Email; empty host = off, passwords shown on screen instead |
| `FIREBASE_SERVICE_ACCOUNT_FILE` | Push; unset = off |

### Security notes

- Passwords are hashed with scrypt; login tokens and OCPP passwords are stored hashed; API keys
  show only a prefix after creation.
- Every route checks a permission and a home scope. Role names are never compared in routes;
  `auth/permissions.js` is the single table to change.
- The public account routes are rate-limited per IP; join codes and email codes expire.
- Security headers are set on every response; `/api` responses are never cached.
- OCPP: Basic Auth over TLS (Security Profile 2), one socket per charger, message size cap, pending
  socket caps, nginx connection and rate limits on `/ocpp/`.
- A malformed `/ocpp/<id>` path, an unknown charger or an unexpected error on one connection
  closes that connection only; the upgrade handler never throws (an unhandled rejection would stop
  the process on Node 22).
- A meter key can post one home's reading and nothing else.
- Server secrets (`.env`, the signing key, the Firebase file) are never in the image or the repo.

### Running it

#### Production

`Dockerfile` builds the dashboard, then the backend, into one image (`solgrid-cpms`). On the server
`~/solgrid/deploy/docker-compose.yml` runs three containers: `cpms` (the image, port 3001 on
localhost only), `postgres` (volume `pg_data`) and `backup` (a nightly `pg_dump` kept
`BACKUP_KEEP_DAYS` days in `deploy/backups`). nginx on the host terminates TLS and proxies `/` and
`/ocpp/` to 3001 (`deploy/nginx/cpms.conf`). Settings come from `deploy/.env`.

Deploying a change, the way it was done on 10 and 11 November 2026:

1. `git archive` the commit to the server; `docker build -t solgrid-cpms:<tag> .` there.
2. `docker tag solgrid-cpms:latest solgrid-cpms:pre-<tag>` for rollback; `pg_dump` the database
   when the change has a migration.
3. Check no car is charging (`sessions.status = 'charging'`), then
   `docker tag solgrid-cpms:<tag> solgrid-cpms:latest` and `docker compose up -d --no-build cpms`.
4. Wait for the health check, confirm `chargersOnline` returns to its previous value and the log
   shows the migration applied.
5. Roll back by retagging `pre-<tag>` as `latest` and running the same compose command.

#### Development

```
cd backend && cp .env.example .env     # set DATABASE_URL and BOOTSTRAP_ADMIN
npm install && npm run dev             # node --watch server.js
cd ../frontend && npm install && npm run dev
```

The dashboard dev server proxies `/api` to the backend. `npm run build` in `frontend` writes
`dist`, which the backend serves.

#### Tests

`npm test` in `backend` runs every `test/*.test.js` with `node --test`. Each file starts a real
server on a fresh database (`test/helpers.js`), so a PostgreSQL that can create databases must be
reachable: `TEST_DATABASE_ADMIN_URL`, default `postgres://cpms:cpms@127.0.0.1:5433/postgres`. The
suites: server (API, chargers, sessions), signup, mail, pending chargers, card sync, load, load
reliability, predictive, operations, homeowner, goals. About 100 tests, 3 to 4 minutes.

`tools/sim-charger.js` is the charger used by the tests: it connects, boots, starts and stops
sessions, sends MeterValues with a chosen timestamp, and answers server calls with overridable
replies.

Browser checks need Playwright from another project: `tools/check-load-ui.js`,
`tools/check-operations-ui.js` and `tools/shoot-web-guide.js` (retakes the guide's screenshots),
run with `PLAYWRIGHT_MODULE_PATH` pointing to `playwright-core`.

#### Shell tools

`node scripts/user.js add <name> --role staff`, `node scripts/user.js password <name>`,
`node scripts/user.js list`. In production: `docker exec -w /app/backend cpms-cpms-1 node scripts/user.js ...`.

### Adding things

- **A new API route:** add it to the router whose file owns that area, check a permission with
  `requirePermission` and the home with `assertHome` or `homeScope`, put SQL in `db/`, and write
  the audit row for anything that changes data. Add a test in the matching suite.
- **A new charger action for the app or charger page:** add a `command('name', 'permission', fn)`
  in `sites/commands.js`; it is then available through `POST /sites/:serial/commands`.
- **A new table or column:** a new numbered file in `db/migrations`, never an edit to an old one.
- **A new background job:** a class with `start()` and `close()`, created in `server.js`, closed
  in `shutdown`; take an advisory lock if it writes shared rows.
- **A new setting:** add it to `config.js` with a default, document it in `.env.example` and
  `deploy/.env.example`, and pass it through in `deploy/docker-compose.yml`.

## Part 3. Frontend


How the SolGrid web app is built and how to work on it. For developers who maintain or extend the dashboard. What each page does for its users is in WEB_APP_GUIDE.md; the server side is Part 2.md.

### At a glance

| Item | Detail |
|---|---|
| Framework | React 18, function components and hooks |
| Build tool | Vite 5 |
| Other dependencies | socket.io-client for live updates; Roboto and Space Grotesk fonts. Nothing else. |
| Routing | Hash routes (`#/homes/1/load`), no router library |
| State | Component state and two small contexts (live socket, toasts). No global store. |
| Styling | One stylesheet, `src/styles.css`, with colour tokens on `:root` |
| Size | About 4,000 lines in 25 files |
| Served by | The backend, from `frontend/dist`, at the same address as the API |

The app never decides what a person may do. The server checks every request. The app only hides the controls a person cannot use, from the permission list sent with their account.

### Folder map

| Path | What it holds |
|---|---|
| `src/main.jsx` | Loads the fonts and the stylesheet, renders `App` |
| `src/App.jsx` | Sign-in page, the shell (sidebar, live indicator, change password, sign out) and the router |
| `src/api.js` | REST client, the stored session, sign in and out, `siteCommand` |
| `src/hooks.js` | Live socket, `useLiveEvent`, `useResource` for loading data, `useRoute` for hash routes, `useTick` |
| `src/perm.js` | `can(user, permission)`, `isHomeowner`, `managesUsers` |
| `src/ui.jsx` | Shared pieces: number and time formats, charger state, logo, icons, toasts, `useAction`, `Loading`, `ErrorBox`, `Empty`, `Dialog`, `Confirm`, `Field`, `OneTimeSecret`, `Tabs`, the charger-and-car picture |
| `src/styles.css` | All styles |
| `src/pages/` | One file per page: Operations, Fleet, Home, Charger, ChargerConfig, HomeForm, PendingChargers, Users, Activity, Setup |
| `src/pages/home/` | The tabs of a home: Chargers, Sessions, Energy, Cards, CarProfiles, Load (Site limit), Commissioning, JoinCode |
| `vite.config.js` | Dev server on port 5173 with `/api` and `/socket.io` sent to the backend |

### Start-up and sign-in

1. `main.jsx` renders `App`.
2. `App` reads the stored session with `getSession()`. The session is kept in `localStorage` under `cpms-session` as `{ token, expiresAt, user }`. An expired or unreadable session counts as none.
3. With no session, the sign-in page shows. `signIn()` posts to `/api/login` and stores the answer.
4. With a session, `App` asks `/api/me` once to pick up any change to the account's role or permissions since it signed in, opens the live socket, and draws the shell and the current page.
5. Any API answer of 401 clears the session and fires the `cpms:signed-out` window event. `App` listens for it and returns to the sign-in page.

Sign out posts to `/api/logout` and clears the stored session. Change password posts to `/api/me/password`; the server ends every other session of that account and keeps this one.

### Routing

Routes are the part of the address after `#`. `useRoute()` splits it into parts; `go(path)` changes it.

| Route | Page | Shown to |
|---|---|---|
| `#/` | Overview (Operations) for staff with `operations.view`; Fleet or My home otherwise | Everyone |
| `#/chargers` | All chargers (Operations) | `operations.view` |
| `#/alerts` | Alerts (Operations) | `operations.view` |
| `#/homes` | Homes list (Fleet) | Staff |
| `#/homes/<id>/<tab>` | A home, on one tab | Anyone who can see that home |
| `#/chargers/<id>` | A charger | Anyone who can see its home |
| `#/users` | Users | Those who manage at least one kind of account |
| `#/activity` | Activity log | `audit.view` |
| `#/setup` | Setup | `setup.manage` |

A route the person may not open falls back to the Fleet page. The router wraps each page in a keyed element, so moving to another home or charger starts that page fresh rather than showing the previous one's data.

The home tabs are built in `pages/Home.jsx`: Chargers, Sessions (My sessions for homeowners), Energy, then for staff Cards, Car profiles, Site limit and Commissioning (both need `load.view`) and Activity.

### Talking to the server

#### REST calls

`api(path, { method, body })` is the only way the app calls the server.

- It prefixes `/api`, adds the bearer token, and sends `body` as JSON.
- It returns the parsed JSON answer.
- It throws `ApiError(status, message)` with the server's `error` text on any non-2xx answer, and status 0 when the server cannot be reached.

`siteCommand(home, { cmd, ... })` posts to `/api/sites/<home code>/commands`, the same command bus the phone apps use. It throws when the answer has `ok: false`. The charger page uses it for start, stop, set limit, remove limit, check current limit, restart, and reading and changing the charger's settings.

#### Loading data

`useResource(load, deps)` runs an async loader and returns `{ data, error, loading, reload, setData }`.

- When `deps` change it starts empty, so a failed load never leaves another item's data on screen.
- `reload()` keeps the data on screen while it refreshes.
- Only the newest call's answer is kept, so a slow old answer cannot overwrite a newer one.

Pages show `Loading` while `loading` is true with no data, and `ErrorBox` with a retry button on error. A 403 or 404 shows "You do not have access to this, or it no longer exists."

#### Actions

`useAction()` returns `[run, busy]`. `run(fn, successMessage)` sets `busy`, runs `fn`, shows the success toast or the error message as an error toast, and returns the result, or `undefined` on failure. Buttons are disabled while `busy` is true, so a double click sends one request.

#### Live updates

`useLiveSocket(session)` opens one Socket.IO connection per tab, signed in with the session token. Its state drives the sidebar's Live, Connecting and Reconnecting indicator. `useLiveEvent(name, handler)` subscribes a component to one event while it is on screen.

| Event | Sent when | Used by |
|---|---|---|
| `charger` | A charger connects, disconnects, changes status or reports power | Fleet, a home's Chargers tab, the charger page |
| `session` | A session starts, updates or ends | Chargers tab, Sessions tab, charger page |
| `message` | An OCPP message goes in or out of a watched charger | The OCPP messages list on the charger page |
| `pending` | An unknown charger connects and waits for approval | Pending chargers |

The server decides which events a socket receives from the account's homes (see Live updates in Part 2). The app does not filter.

Some pages poll instead, because their figures are worked out on the server rather than sent as events:

| Page | Polls | Every |
|---|---|---|
| Overview, All chargers, Alerts | `/operations` | 15 s |
| Site limit tab | `/homes/<id>/load` | 10 s |
| Commissioning tab, step 2 | `/homes/<id>/load/check` | 10 s |

`useTick(ms)` re-renders a page on a timer so "3 min ago" style times stay correct.

### Permissions in the app

`can(user, permission)` checks the list the server sent with the account; `*` means everything. It is used only to show or hide controls. Examples:

| Control | Needs |
|---|---|
| Start and Stop, Set limit, Remove limit | `chargers.control` |
| Restart charger, change charger settings, run commissioning step 1 | `chargers.maintain` |
| Add, edit or remove a charger, new charger password | `chargers.manage` |
| OCPP messages list | `ocpp.log` |
| Site limit and Commissioning tabs | `load.view`; changing settings needs `load.manage` |
| Cards: add, block, remove | `cards.manage` |
| Car profiles: edit / apply | `profiles.manage` / `profiles.apply` |
| Force close a session | `sessions.fix` |
| Acknowledge and assign alerts | `alerts.manage` |
| Edit a home | `homes.manage` |

Homeowners (role `driver`) see My home, their own sessions and the homeowner start and stop (`driver.start`, `driver.stop`), which only work with their own card.

### Pages and the API they use

| Page | File | Reads | Changes |
|---|---|---|---|
| Overview, All chargers, Alerts | `Operations.jsx` | `GET /operations`, `GET /operations/power` | `POST /operations/alerts/<id>` |
| Homes / My home | `Fleet.jsx` | `GET /fleet` | |
| Edit or create a home | `HomeForm.jsx` | `GET /api-solar/stations?search=` | `POST /homes`, `PATCH /homes/<id>` |
| New chargers waiting | `PendingChargers.jsx` | `GET /pending-chargers`, `GET /homes` | `POST /pending-chargers/<id>/approve`, `.../reject` |
| A home | `Home.jsx` | `GET /homes/<id>` | |
| Chargers tab | `home/Chargers.jsx` | `GET /chargers?homeId=`, `GET /sessions?homeId=` | `POST /chargers`; start and stop through the command bus |
| Sessions tab | `home/Sessions.jsx` | `GET /sessions?homeId=` | `POST /sessions/<id>/force-close` |
| Energy tab | `home/Energy.jsx` | `GET /homes/<id>/energy`, `GET /homes/<id>/stats` | |
| Cards tab | `home/Cards.jsx` | `GET /homes/<id>/id-tags` | `PUT`, `DELETE /homes/<id>/id-tags/<card>` |
| Car profiles tab | `home/CarProfiles.jsx` | `GET /homes/<id>/car-profiles`, `GET /chargers?homeId=` | `POST`, `PUT`, `DELETE` profiles, `POST .../apply` |
| Site limit tab | `home/Load.jsx` | `GET /homes/<id>/load`, `GET /homes/<id>/load/history` | `POST /homes/<id>/load`, meter keys, `POST /homes/<id>/load/reading` |
| Commissioning tab | `home/Commissioning.jsx` | `GET /homes/<id>/load/check`, rounds CSV | `POST /chargers/<id>/commissioning` |
| Homeowner sign-up code | `home/JoinCode.jsx` | `GET /homes/<id>/join-code` | `POST /homes/<id>/join-code` |
| A charger | `Charger.jsx` | `GET /chargers/<id>`, `GET /chargers/<id>/messages`, `GET /sessions?chargerId=` | `PATCH`, `DELETE /chargers/<id>`, `POST /chargers/<id>/password`, command bus |
| Settings on the charger | `ChargerConfig.jsx` | `ocpp.get_config` | `ocpp.set_config` |
| Users | `Users.jsx` | `GET /users`, `GET /roles`, `GET /homes` | `POST`, `PATCH`, `DELETE /users/...`, `POST /users/<name>/password` |
| Activity | `Activity.jsx` | `GET /audit` | |
| Setup | `Setup.jsx` | `GET /setup` | `POST /setup/test-email` |

### Shared components

| Component | Use |
|---|---|
| `Dialog` | A native `<dialog>`: focus stays inside, Escape closes it |
| `Confirm` | A dialog with Cancel and one confirm button; `danger` makes the confirm button red |
| `Field` | Label, input and hint, tied together with a generated id |
| `OneTimeSecret` | Shows a password or key once, with a copy button |
| `Tabs` | Tab links that change the route |
| `Loading`, `ErrorBox`, `Empty` | The three states every list and page has besides its data |
| `ToastHost`, `useToast` | Short messages at the bottom; errors stay 7 s, others 4 s |
| `StateMark`, `chargerState` | One charger state (offline, available, plugged in, charging, fault) with its colour and word |
| `ChargeFlow` | The charger, cable and car picture, with motion while charging |
| `fmtKw`, `fmtKwh`, `fmtRm`, `fmtDateTime`, `fmtAgo`, `fmtDuration` | Number and time formats used everywhere |

### Styling

All styles are in `src/styles.css`. Colours are tokens on `:root`:

- Navy is the main action colour and the sidebar.
- TIME red marks the brand and the current page. It is never a button colour, except the confirm button of an action that deletes or cannot be undone.
- Teal means energy flowing into a car, amber means a car is plugged in, green means online.
- Space Grotesk is used for the wordmark, headings and meter readings; Roboto for everything else.

Layout rules:

- Below 900 px the sidebar becomes a top bar; below 720 px tables and graphs stack.
- On touch screens small buttons are at least 44 px high.
- Motion is switched off for people who ask their system for reduced motion.
- The app has a light theme only.

### Building, running and deploying

| Task | Command | Notes |
|---|---|---|
| Develop | `npm run dev` in `frontend/` | Port 5173. `/api` and `/socket.io` go to `BACKEND_URL`, default `http://localhost:3001`. |
| Build | `npm run build` | Writes `frontend/dist`. The backend serves it. |
| Production | Built into the server's Docker image | Hashed assets are cached for good; `index.html` is never cached, so a deploy shows at the next page load. |

There are no frontend unit tests. Behaviour is checked through the backend tests, which cover every API the pages use, and the browser checks in `backend/tools/` (`check-operations-ui.js`, `check-load-ui.js`), which drive the built app with Playwright at 375, 768 and 1440 px.

### Adding a page

1. Create the page in `src/pages/` (or a tab in `src/pages/home/`).
2. Load its data with `useResource` and handle the loading, error and empty states.
3. Use `useAction` for anything that changes data.
4. Add the route in `Page` in `App.jsx`, and a sidebar link in `Shell` or a tab in `Home.jsx`, each behind the same `can()` check the server applies.
5. If the page needs live data, use `useLiveEvent` with an existing event, or add the event in the backend's `live.js`.
6. Add the API route and its permission in the backend first, with a test.

## Part 4. End-to-end flows

Four everyday actions, traced through the frontend, the backend and the charger. Timings are those measured on a real X-Miles charger on 13 November 2026.

### Signing in and staying live

1. The sign-in page posts the username and password to `POST /api/login`. The server checks the password hash, creates a row in `auth_sessions`, and returns a token, its expiry and the account with its permissions.
2. `api.js` stores `{ token, expiresAt, user }` in `localStorage`.
3. `App` calls `GET /api/me` to pick up any role change, then `useLiveSocket` opens a Socket.IO connection with the token.
4. `live.js` checks the token and joins the socket to its rooms: `staff` for staff, viewers and super admins; `home:<id>` and `homeall:<id>` for a technician's homes; `home:<id>` and the homeowner's own card room for a homeowner.
5. From then on, hub events reach only the sockets allowed to see them, and the sidebar shows Live.
6. When the token expires or the password is changed elsewhere, the next API call answers 401. `api.js` clears the session and the app returns to the sign-in page.

### Setting a limit on the charger page

1. The technician enters 6 kW and presses **Set limit**. `Charger.jsx` calls `siteCommand(home, { cmd: 'ocpp.set_limit', charge_point, kw: 6 })` inside `useAction`, which disables the button until the answer comes back.
2. `POST /api/sites/<home code>/commands` passes through `requireUser`, then `sites/commands.js` checks `chargers.control` and that the charger belongs to the home.
3. `ocpp.set_limit` takes the phase count from the charger's last meter reading, converts 6 kW to 8.7 A per phase, and refuses values under 6 A or above the charger's Max kW.
4. `limits.applyLimit` sends SetChargingProfile, TxDefaultProfile id 10, through the hub. The hub writes the command to `ocpp_commands`, sends it over the charger's WebSocket, and waits for the reply.
5. With an Accepted reply and a session running, it sends the same limit as TxProfile id 11 for that session.
6. The answer goes back to the browser, and `useAction` shows a message that the limit is set and the session charging now is limited too.
7. Each message in and out is also sent as a `message` event to the `cp:<charger>` room. The charger page joined it with `watch`, so the OCPP messages list updates by itself.
8. The car follows within about 15 seconds. Its next MeterValues arrive as a `charger` event, and the live meter on the page shows the lower current.

### A household load switches on

```mermaid
%% Figure 4. From a meter reading to the car being cut
sequenceDiagram
    participant M as Smart meter
    participant AS as api_solar
    participant F as Meter poller
    participant LM as Load manager
    participant H as OCPP hub
    participant C as Charger and car
    participant UI as Site limit tab

    M->>AS: reading every 5 min
    F->>AS: poll every 60 s
    AS-->>F: grid import and per-phase kW
    F->>LM: addReading(home, kW, time)
    LM->>LM: building = meter - cars at that time, spare = limit - building - cushion
    LM->>H: SetChargingProfile id 31, lower amps, 90 s
    H->>C: send
    C-->>H: Accepted (0.5 to 1.5 s)
    C->>C: car cut within 6 s
    LM->>LM: save round to load_history
    UI->>LM: GET /homes/id/load every 10 s
```

1. A water heater switches on. The Huawei meter publishes its next reading within 5 minutes.
2. The api_solar poller fetches it within 60 seconds and calls `load.addReading` with the reading's own timestamp.
3. A new reading triggers a control round at once. The building load rises, the spare falls, and the car's share is cut in one step.
4. The load manager sends the lower live limit, profile 31, and the charger accepts it in 0.5 to 1.5 seconds. The car drops within 6 seconds.
5. The round is saved in `load_history`. The Site limit tab, which polls every 10 seconds, shows the new building load, cushion, spare and limit.
6. When the heater switches off, later rounds raise the limit by 1 kW every 30 seconds.

### A homeowner taps their card

1. The charger sends Authorize. The hub looks the card up in the home's list and the homeowners' own cards, and answers Accepted.
2. The charger sends StartTransaction. The hub opens a session in `sessions`, captures the tariff, records 0 kW for the load manager, and emits a `session` event.
3. `live.js` sends the event to the `staff` room, the home's `homeall` room, and the homeowner's own card room. The Chargers and Sessions tabs and the homeowner's app update without a reload.
4. At the next control round, within 30 seconds, the load manager gives the new session the 6 A minimum, then raises it 1 kW per round up to its share.
5. MeterValues every 10 seconds update the session's energy and cost and the live meter.
6. When the homeowner stops charging from the app or the car finishes, StopTransaction closes the session and the charger is recorded as idle at 0 kW.

## Part 5. Reference

| Topic | Document |
|---|---|
| What each page does, with screenshots | WEB_APP_GUIDE |
| Load balancing in depth, with worked examples and outage timelines | SYSTEM_GUIDE, LOAD_MANAGEMENT |
| Every command, what the charger and car do | COMMANDS_AND_CAR |
| Charging goals, tariffs and push | CHARGING_GOALS |
| Homeowner app features | HOMEOWNER_APP |
| Operations dashboard | OPERATIONS_DASHBOARD |
| Testing on a real charger | TEST_PLAN, TEST_SCRIPT_EV_CHARGER |
| Test results on 13 November 2026 | TEST_REPORT_2026-11-13 |
| Production releases and rollback | PREDICTIVE_DEPLOY_20261110, HOMEOWNER_APP_UPGRADE_20261109 |
