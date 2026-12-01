# Charging goals, tariffs and push notifications

Server side live on the CPMS since 11 November 2026 (migration `017_charging_goals.sql`). Homeowners
use it from the SolGrid app **0.3.0**; the phone on record still has 0.2.2, which does not show
these screens. Push notifications are built but **off** until a Firebase project is connected.
Nothing here has been tried on a real EV Miles charger yet: see [Before relying on it](#before-relying-on-it).

## What a homeowner can do

| Feature | In the app | What the server does |
|---|---|---|
| Charge until X kWh | Enter the energy to add, e.g. 10 kWh | Starts now (or follows the session already running on their card) and stops the session when that much energy has gone in |
| Ready by | Enter the energy and when the car must be ready | Works out a start time, starts the session then, stops at the energy target or at the ready time |
| Electricity tariff | Flat rate, or a peak rate plus a cheaper off-peak window | Prices every session with the tariff in force when it started |
| Push notifications | Allow notifications on the phone | Sends goal results (and the other inbox messages) to the phone. Off for now |

The inbox (persistent messages in the app) already works without push.

## How a charging goal works

### 1. Saving a goal

The app sends the energy target (`targetKwh`), the power the homeowner expects (`expectedKw`) and,
for Ready by, the ready time (`readyBy`). The server refuses the goal when:

| Check | Message |
|---|---|
| The homeowner has no charging card | Add your charging card first |
| The charger is offline | Charger must be online when saving a goal |
| Target outside 0 to 300 kWh | Energy target must be greater than 0 and at most 300 kWh |
| Expected power under 0.5 kW or above the charger's rating | Expected power must be 0.5 kW up to the installed charger rating |
| Ready time without a time zone, in the past, or more than 7 days ahead | Departure needs a timezone / must be within the next seven days |
| Not enough time to deliver the energy | Not enough time at the expected power, including a 15% time allowance |
| The charger already has another active goal | This charger already has an active goal |
| Someone else is charging, or Ready by while any session runs | Charger already has a session; finish it before scheduling |

**Start time for Ready by** = ready time minus the charging time, with 15% extra for slower charging:

```
charging time = targetKwh / expectedKw x 1.15
start         = readyBy - charging time
```

Example: 20 kWh at 7 kW, ready by 07:00. 20 / 7 x 1.15 = 3.29 hours (3 h 17 min), so the
charger starts at about 03:43.

The start time comes from kWh and kW only. The server does not know the car's battery percentage.

**Charge until X kWh** has no ready time: it starts at once and gives up after 24 hours. If the
homeowner's own card is already charging on that charger, the goal follows that session and counts
only the energy added from now on.

### 2. The goal's life

A background worker checks every active goal every 2 seconds, and at once whenever a session
starts, changes or ends.

```mermaid
stateDiagram-v2
    [*] --> scheduled: Ready by saved
    [*] --> charging: Charge until X kWh, own session already running
    scheduled --> starting: start time reached, charger online and free
    scheduled --> scheduled: charger offline or in use (waits, says why)
    starting --> charging: the homeowner's session appears
    charging --> stopping: energy target reached, or ready time reached
    stopping --> completed: session ended, target reached
    stopping --> failed: session ended, target not reached
    charging --> failed: session ended early (unplugged, stopped by hand)
    scheduled --> expired: ready time passed, no session
    starting --> expired: ready time passed, no session
    scheduled --> cancelled: homeowner cancels, or loses access or changes card
    charging --> cancelled: homeowner cancels (session keeps running)
    completed --> [*]
    failed --> [*]
    expired --> [*]
    cancelled --> [*]
```

When a goal ends (completed, failed, expired, or cancelled by the system), the homeowner gets an
inbox message, and a push notification once push is on.

### 3. One goal, step by step

```mermaid
sequenceDiagram
    participant App as Homeowner app
    participant API as CPMS API
    participant W as Goal worker
    participant Hub as OCPP hub
    participant C as Charger

    App->>API: POST /homes/:id/charging-goals (20 kWh, 7 kW, ready 07:00)
    API-->>App: goal saved, starts 03:43
    Note over W: every 2 s: nothing to do before 03:43
    W->>W: 03:43, charger online and free: mark "starting" first
    W->>Hub: start with the homeowner's card
    Hub->>C: RemoteStartTransaction
    C->>Hub: StartTransaction
    Hub->>W: session event: goal is now "charging"
    loop while charging
        C->>Hub: MeterValues (energy register)
        Hub->>W: session energy updated
        W->>W: delivered = session energy - energy at goal start
    end
    W->>W: delivered >= 20 kWh (or 07:00 reached): "stopping"
    W->>Hub: RemoteStopTransaction (again every 30 s until it ends)
    Hub->>C: RemoteStopTransaction
    C->>Hub: StopTransaction
    Hub->>W: session ended: goal "completed"
    W->>App: inbox message (and push, once on)
```

### Safety rules built in

- **Never two starts.** The worker saves "starting" before it sends the start. After a crash or a
  timeout it looks for the homeowner's session instead of starting again.
- **Only the charger's own meter counts.** Energy comes from the session's MeterValues energy
  register. A reading for another transaction, an older reading, or one from the future is ignored.
- **Stop is retried.** If the charger refuses or does not answer, the worker tries again every 30
  seconds and tells the homeowner to check the car. If the charger is offline, it retries when it
  reconnects.
- **The ready time is a hard stop.** At the ready time charging stops even if the target is not reached.
- **Access is checked again at the start.** If the homeowner lost access to the home, lost the
  right to charge, or changed card since saving, the goal is cancelled instead of starting.
- **One goal per charger** at a time (enforced by the database).
- **Cancelling stops nothing.** A cancelled goal leaves a running session alone: the homeowner
  stops it in the app or at the charger.

### With the site limit on

The site limit can give the charger less power than the homeowner expected. Charging then takes
longer; if the target is not reached by the ready time, charging stops at the ready time and the
goal ends as failed. The 15% allowance covers only small shortfalls.

## How the tariff works

A home has one tariff:

- **Flat:** one rate in RM per kWh.
- **Time of use:** a normal rate, plus an off-peak rate for a daily window (for example 22:00 to
  08:00). Windows across midnight work. Times are in the home's time zone (Edit home).

Until a homeowner saves one, the home's electricity rate from Edit home is used as a flat tariff.

**Pricing a session:**

1. When a session starts, the server stores the home's tariff with it. Editing the tariff later
   does not change sessions already running.
2. Each MeterValues reading adds the energy since the previous reading. That energy is spread
   evenly over the time between the two readings and priced minute by minute.
3. The running total is saved on the session, so the app shows the cost while charging.

Example: off-peak 22:00 to 08:00 at RM 0.20, otherwise RM 0.50. Readings at 21:50 and 22:10 show
2 kWh between them: 1 kWh falls before 22:00 and 1 kWh after, so RM 0.50 + RM 0.20 = RM 0.70.

Sessions that started before 11 November have no stored tariff and are priced at the home's flat
rate when they end. CP-9B68's rate is RM 0.00 at the moment.

## How push notifications work (once switched on)

```mermaid
sequenceDiagram
    participant App as Homeowner app
    participant API as CPMS API
    participant P as Push worker
    participant F as Firebase (FCM)

    App->>API: PUT /me/push-devices (phone token)
    Note over API: an inbox message is created (goal ended, fault, plan)
    P->>P: every 5 s: messages from the last 15 minutes not yet sent
    P->>P: skip categories the homeowner turned off
    P->>F: send (signed with the Firebase service account)
    F->>App: notification on the phone
```

- A message is sent only within 15 minutes of being created, so a phone that was off does not get
  a pile of old alerts. The inbox still has them all.
- A failed send is retried up to 5 times, waiting 30 s, 60 s, 120 s and so on.
- A phone token Firebase reports as no longer registered is deleted.

**To switch it on:**

1. Create the Firebase project and the app's build settings: follow
   `RaspberryPi_AllScript/solgrid_direct/docs/firebase-push-setup.md`.
2. Download a Firebase **service account** key (JSON) and copy it to the server, for example
   `~/solgrid/deploy/firebase.json`, readable only by its owner.
3. In `~/solgrid/deploy/docker-compose.yml`, under the `cpms` service, mount the file and set
   `FIREBASE_SERVICE_ACCOUNT_FILE` to its path inside the container. Restart with
   `docker compose up -d --no-build cpms`.
4. `GET /api/me/push-status` then answers `{"configured": true}`.
5. Build the app with the Firebase build values and install it.

## API

All routes need a signed-in person (not a meter or API key) with access to the home.

| Route | Who | Does |
|---|---|---|
| `GET /api/homes/:id/charging-goals` | charge.own | The caller's last 30 goals at that home |
| `POST /api/homes/:id/charging-goals` | charge.own | Save a goal: `{ chargerId, targetKwh, expectedKw, readyBy? }` (`readyBy` as ISO time with zone) |
| `POST /api/homes/:id/charging-goals/:goalId/cancel` | charge.own | Cancel the caller's active goal |
| `GET /api/homes/:id/tariff` | anyone with access | `{ settings, timezone, currency }` |
| `PUT /api/homes/:id/tariff` | charge.own | `{ type: "flat", flatRate }` or `{ type: "timeOfUse", flatRate, offPeakRate, offPeakStart: "22:00", offPeakEnd: "08:00" }`, rates 0 to 100 RM/kWh |
| `GET /api/me/push-status` | signed in | `{ configured }` |
| `PUT` / `DELETE /api/me/push-devices` | signed in | Register or remove a phone token `{ token, platform: "android" or "ios" }` |

## Database (migration 017)

| Table | Holds |
|---|---|
| `charging_goals` | One row per goal: target, expected power, start and ready times, status, energy delivered, last message |
| `home_tariffs` | The tariff each home saved |
| `session_tariffs` | The tariff captured when each session started, and the running cost |
| `push_devices` | Phone tokens per user |
| `push_deliveries` | Which message went to which phone, attempts, next retry |

## Code

| File | Part |
|---|---|
| `backend/ocpp/goals.js` | Goal checks, start-time maths, the goal worker |
| `backend/ocpp/tariffs.js` | Tariff checks, rate at a time, interval pricing |
| `backend/push.js` | Firebase sign-in and delivery worker |
| `backend/api/chargingGoals.js` | The routes above |
| `backend/ocpp/hub.js` | Captures the tariff at session start, prices each reading, ignores readings for unknown transactions |
| `backend/test/goals.test.js` | Ready-by maths, overnight tariff, push signing (mocked), a full simulated energy goal |

The module was written for the app release and staged in
`RaspberryPi_AllScript/.scratch/charging-goals`; only its new files and hooks were merged, keeping
the load-control work already in this project.

## Before relying on it

Tested so far: 103 backend tests, including a simulated charger reaching an energy target. Not
yet tested on hardware. With a real car on the EV Miles charger, check once:

- [ ] A 1 kWh "charge until" goal starts the session and stops it at about 1 kWh.
- [ ] A Ready by goal set 15 minutes ahead starts at the computed time with no one touching anything.
- [ ] Unplugging during a goal ends it as failed, with an inbox message.
- [ ] The charger accepts remote stop while the car is charging; the session's energy matches the charger's display.
- [ ] A session across the off-peak start time is priced at both rates.

## Rollback

`docker tag solgrid-cpms:pre-goals-20261111 solgrid-cpms:latest`, then
`cd ~/solgrid/deploy && docker compose up -d --no-build cpms`. The new tables can stay. Database
backup from just before: `~/solgrid-upgrade-backups/full-20261110/cpms-before-goals.dump`.
