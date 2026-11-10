# SolGrid system guide

**For:** operators, support staff, installers and developers working on the standalone CPMS.  
**Reviewed:** 8 November 2026, Asia/Kuala_Lumpur.  
**Repository:** `C:\Users\hafiz\Desktop\solgrid_standalone`.

This guide explains the implemented backend and dashboard, with particular attention to five-minute-delayed Huawei meter readings and loss of connectivity. Numbers in worked examples are illustrative inputs, not measurements from an installed home. Defaults are software defaults, not approved settings for a particular electrical installation.

## Reading order

1. [Understand the parts](#1-understand-the-parts).
2. [Follow a charging session](#3-follow-a-charging-session).
3. [Understand the delayed meter calculation](#5-worked-example-five-minute-huawei-delay).
4. [Follow the load-control round](#7-what-happens-in-a-control-round).
5. [Understand internet loss and recovery](#10-internet-loss-and-recovery).
6. [Use the dashboard and troubleshoot](#13-read-the-dashboard).

The [interactive backend diagram](http://localhost:3001/backend-logic.html) shows the same flow. That URL works on the computer running the local service. Its original standalone file is `.archify/architecture-solgrid-backend-20261108-180258/solgrid-backend.html`; rebuilding the frontend removes the convenience copy under `frontend/dist`. Use the original HTML for an offline copy.

Related references: [Backend walkthrough](BACKEND_LOGIC.md), [Detailed load management](LOAD_MANAGEMENT.md), [Dashboard reference](OPERATIONS_DASHBOARD.md).

## 1. Understand the parts

SolGrid is a Charge Point Management System: it manages chargers, people, cards, sessions, charging limits and the records needed to operate them.

| Part | Responsibility | What it does not tell us by itself |
|---|---|---|
| Physical charger and car | Deliver electricity and report supported meter values. The charger receives OCPP instructions. | A network connection alone does not prove that a car is drawing power. |
| OCPP hub | Authenticate chargers, handle messages, track sessions, queue commands and match replies. | A successful message exchange does not prove physical enforcement of a limit. |
| Huawei grid meter through api_solar | Supply grid-import/export measurements with their own measurement timestamp. | A newly downloaded reading may describe the building several minutes ago. |
| Load controller | Estimate background load, reserve a cushion and allocate an EV charging budget per home. | Delayed readings cannot expose an unseen load jump immediately. |
| PostgreSQL | Persist users, homes, sessions, commands, histories and incidents. | A database record of a request is not a new meter measurement. |
| Operations service | Collect recent graph samples and detect/reconcile operational incidents. | A graph gap does not mean consumption was zero. |
| REST API and Socket.IO | Serve permitted data and controls to the dashboard and apps. | A disconnected browser cannot receive current server status. |
| Dashboard | Show fleet conditions, measured values, historical graphs and available controls. | Labels such as accepted or recent must still be interpreted with their timestamps. |

Each charger, session, card, car profile and site-limit configuration belongs to a home. The intended remote deployment has one server serving many homes; each charger connects directly to that server. There is no Raspberry Pi controller at each home in this repository.

The local service started during this work is available at `http://localhost:3001`. This is local access, not a published internet address. Production hosting and hardware commissioning are separate from starting this local process.

## 2. Units and words used in the dashboard

| Term | Meaning | Example |
|---|---|---|
| Current, A | Current reported by the charger, often for each phase. | L1 current = 16 A. |
| Voltage, V | Voltage reported by the charger. | L1 voltage = 230 V. |
| Power, kW | Rate of energy use at a particular moment. | A car is drawing 7 kW now. |
| Energy, kWh | Accumulated consumption over time. | A session has delivered 12 kWh. |
| Grid import | Power entering the home from the grid, including EV charging. | +25 kW means importing. |
| Grid export | Net power leaving the home for the grid. | -3 kW means exporting. |
| Background/building load | Grid load after subtracting the EV contribution at the same timestamp. | 25 kW total minus 7 kW EV = 18 kW. |
| Site limit | Configured total grid-import budget for the home/site. | 40 kW in the worked examples. |
| Cushion | Reserved headroom for uncertain background-load changes. | 3 kW in the worked examples. |
| Live share | Expiring charging cap calculated while SolGrid is operating. | A charger is allowed up to 9 kW. |
| Fallback/floor | A configured charging cap used when live control/data is unavailable. | A nominal 6 kW combined home allowance. |

The term **floor** is an implementation name. It is still a maximum charging profile, not a promise that a car will receive a minimum amount of power. A car may draw less, or stop charging entirely.

The current displayed in amps comes from a meter measurement. The backend does not carry electrical current; it carries messages describing measurements and requested actions.

## 3. Follow a charging session

### Connection and approval

The charger opens an OCPP 1.6J WebSocket connection to `/ocpp/<charger-id>`. For a known charger, the hub checks its identity and Basic Auth password. An unknown charger can be held pending approval; it does not immediately become an approved charger for a home.

After boot, the backend sends the configured charger maximum and restores supported saved profiles. The load controller also reacts to boot/reconnection when site sharing is enabled.

### Authorisation and start

A charger can send `Authorize` for a card and `StartTransaction` when a session begins. The backend checks the applicable card/account state, records the session and associates it with a home, charger and transaction ID. Remote starts can also be requested through an authorised app/dashboard action.

### Measurements

During charging, the charger sends `MeterValues`. Depending on the model and configuration, these may include power, accumulated energy, phase voltage/current and other values.

The hub updates the session's energy from the energy register and keeps timestamped power samples. An older arriving sample can contribute to history but does not replace a newer live power value. A missing or invalid value is not treated as a measured zero.

### Limits and stop

The load controller or an authorised user can request a limit through the OCPP command queue. The charger replies and, if supported, applies the profile. The car can still consume less than the permitted cap.

When `StopTransaction` arrives, the backend records the final available energy, stop time and reason. A physical unplug, remote stop, restart or power event can produce different stop reasons. Offline buffering and replay are charger-specific; the presence of a database does not establish that every offline event will be recovered automatically.

## 4. Two timestamps matter

For every delayed building reading, distinguish:

- **Measured at:** when the meter observed the power.
- **Received at:** when SolGrid downloaded or received that observation.

At 14:05, Huawei may provide a reading measured at 14:00. That observation is five minutes old even if the API request just succeeded.

The comparison must therefore be:

```text
Huawei total at 14:00 - EV power recorded at 14:00
```

Subtracting the EV power at 14:05 would mix two moments. A car might have started, stopped or changed its draw during that interval, producing a false building estimate.

The controller uses the latest EV sample at or before the meter timestamp. It also checks the sample's age relative to that historical moment. A sample after the meter timestamp cannot fill the gap. The matching calculation requires usable historical samples for the home's registered chargers, not just the car currently selected in the dashboard.

If matching history is missing, the reading's building-only value remains unknown and the controller selects fallback. After a fresh start, a five-minute-delayed meter can therefore require a history warm-up period unless suitable history was restored or delivered in a batch.

## 5. Worked example: five-minute Huawei delay

Assume the following illustrative inputs:

| Input | Timestamp | Value |
|---|---|---:|
| Site limit | Configuration | 40 kW |
| Huawei total grid import | Measured 14:00, received 14:05 | 25 kW |
| Total EV power in charger history | 14:00 | 7 kW |
| Cushion selected by the controller | Current calculation | 3 kW |

First separate the background load:

```text
background estimate = 25 - 7 = 18 kW
```

Then calculate the EV budget:

```text
available EV power = max(0, 40 - 18 - 3) = 19 kW
```

This means the controller has an estimated 19 kW budget to share, before offline reservations and optional phase constraints. It does not mean the cars are already drawing 19 kW or will receive that cap instantly.

With two active cars whose minimums and maximums permit an equal allocation, the plan is nominally 9.5 kW each. Actual transmitted caps are converted to amps and rounded down. Existing caps rise gradually, and the cars may draw less than their caps.

What remains unknown at 14:05 is how the non-EV building load changed after 14:00. Live EV readings remove EV uncertainty, but do not measure that missing background change.

### Solar/export example

If the grid meter reports -3 kW while EV history shows +4 kW at that same time:

```text
background net load = -3 - 4 = -7 kW
```

That negative background represents the combined non-EV/solar net contribution. It can leave more room under a grid-import budget. This repository does not implement a separate solar-only charging mode simply because export is present.

## 6. Cushion and optional prediction

The cushion is the larger of the configured minimum and the biggest observed positive background-load rise within the uncertainty horizon. The horizon is at least five minutes and grows with the latest meter reading's age. The retained recent history is about one hour; this is not an all-time record of the home's worst load change.

For example, if recent observed background load rose from 10 to 15 kW within the horizon, that is a 5 kW rise. A configured minimum cushion of 2 kW would therefore become a 5 kW cushion for that history.

The optional `predictBuilding` setting adds a reserve for an upward trend between recent usable observations, projected through the measurement delay. A falling trend does not grant extra charging power. This setting defaults off.

The prediction is a simple trend extrapolation, not a model of every appliance or future building behaviour. Neither it nor a historical cushion proves a hard instantaneous limit under an unseen load jump.

## 7. What happens in a control round

The default interval is 30 seconds. Readings and reconnects can also trigger rounds.

1. Check whether this home's sharing is enabled. If disabled, process pending profile removal instead of running live sharing.
2. Identify online chargers and their phase/circuit constraints.
3. Install or refresh the permanent fallback profile as needed, checking the reply.
4. Choose the building estimate and cushion, or fallback if there is no usable building reading/history.
5. Check freshness of active charger power. Missing, old or disconnected active chargers restrict the combined budget to the lower of its current calculation and fallback.
6. Reserve allowance for offline chargers, then subtract it from the online budget.
7. Allocate minimums to cars that fit, pause extras, and spread remaining power up to configured charger maximums. Waiting priorities rotate after the configured sharing turn.
8. Apply optional phase budgets when enabled.
9. Request reductions first. Do not release a reduced charger's share to another car while the observed power is still above its target or a reduction failed.
10. Request permitted increases, refresh expiring profiles, save runtime/history and record alert transitions.

### Why a car can be paused

The code uses a minimum offered current of 6 A and a nominal 230 V for conversion. Its planning minimum is rounded up: about 1.4 kW for one phase and 4.2 kW for three phases. These are implementation assumptions; they do not determine the site's electrical design.

If the budget cannot accommodate every active car at its minimum, some cars receive a zero live limit. A paused car is not necessarily faulted or disconnected.

### Fast down, slow up

When a lower target is needed, the next applicable control round requests it immediately. This does not mean the charger or car responds with zero physical delay.

Normally, an upward target increases by at most 1 kW per charger per configured interval. Resuming a paused car may jump directly to the minimum it can run at. Tiny upward changes below the 0.2 kW deadband wait; reductions are not held by that deadband. Repeated early rounds cannot repeatedly consume the upward step inside one interval.

Unused draw is not always redistributed optimally. The sharing algorithm respects configured charger maxima, but does not continuously infer each car's full demand curve or reclaim every watt unused because of a lower separate session profile.

## 8. Requested, accepted and measured are different

| Stage | Evidence | Interpretation |
|---|---|---|
| Requested | SolGrid calculated and sent/queued a profile. | An intended cap exists. It is not proof of acceptance. |
| Accepted | The matching charger reply contains `status: Accepted`. | The charger accepted the profile request. It is not proof of enforcement. |
| Measured | Fresh power readings show consumption after the request. | This is the observation used to assess actual behaviour. |

The hub sends outbound calls one at a time per charger and matches responses to the in-flight message. Interactive waiting requests reject an already offline charger. The generic queue path can hold commands subject to its pending expiry; not every command path has identical queuing behaviour.

Load-control rejection, timeout or missing reply status creates a warning and the profile is retried in later rounds. The controller does not record a rejected request as a new accepted allocation.

After more than 30 seconds since a limit change, fresh consumption above the effective accepted limit by more than 0.5 kW raises a `not following` warning and blocks increases. This observes a problem; it does not establish that the server can force a non-compliant charger to stop.

## 9. Understand the two fallback behaviours

### Fallback while the server is connected

With missing/stale building data, the server can still send expiring profiles that share `fallbackKw` among active cars, subject to reservations and other restrictions.

### Permanent fallback on each charger

The permanent fallback is divided among **all registered chargers of the home**, including chargers without an active car. Each share is capped by the charger circuit and converted to amps. A converted share below 6 A is sent as zero.

| Illustrative configuration | Permanent fallback result after live profiles expire |
|---|---|
| One three-phase charger; total fallback 6 kW | Nominal share 6 kW; about 5.93 kW after downward amp rounding. |
| Two three-phase chargers; total fallback 6 kW | Nominal share 3 kW each, below the minimum; both permanent profiles are zero/pause. |
| Server connected, two registered chargers, only one active car, no usable building reading | A live fallback allocation may give that active car the available combined budget even though its permanent fallback profile is zero. |

These examples show why the configured fallback number alone does not tell an operator whether a car will charge during an outage. Confirm the installed per-charger profiles and target charger behaviour.

The two load profiles are `ChargePointMaxProfile` IDs 30 and 31. ID 30 uses stack level 1 with no expiry; ID 31 uses stack level 2 with a duration of three control intervals. The intended effect is that the live profile supersedes the permanent fallback while valid. That behaviour requires support and acceptance on the actual charger.

## 10. Internet loss and recovery

### A. The home loses its connection to a remote SolGrid server

The charger-to-server OCPP connection is lost. The server detects a socket close or missed WebSocket heartbeat; detection may take time. During that gap, the server cannot obtain live meter values or deliver a new stop/limit to that charger.

The intended charger-side sequence is:

1. Continue obeying the last accepted live profile while its absolute schedule remains valid.
2. On expiry, fall back to the accepted permanent lower-stack profile.
3. Charge at or below that cap, or pause if the cap is zero or local offline settings prevent charging.

This is intended profile behaviour, not a hardware-validated promise for every charger. A charger that rejected profiles, ignores expiry, has incompatible stacking or loses profiles on an offline reboot may behave differently. Offline RFID authorisation and buffered transactions also depend on its capabilities, settings and previously synchronised local card list.

### B. Only Huawei/api_solar readings stop

If the charger still reaches SolGrid, OCPP commands can continue. The controller uses its last usable building estimate until the measurement is too old. The default threshold is 15 minutes **from measurement time**, not an extra 15 minutes after download or after a failed API request.

For a reading measured at 14:00 and received at 14:05:

| Time | Reading age | Default behaviour if other inputs remain usable |
|---|---:|---|
| 14:05 | 5 minutes | Delayed but within the age threshold. |
| 14:10 | 10 minutes | Still within the threshold; uncertainty remains. |
| Just after 14:15 | More than 15 minutes | The next round selects stale-data fallback. |

api_solar can also flag its own observation stale, in which case that new observation is not added. The previous accepted reading still ages normally. There is no automatic statement that every API error immediately stops charging.

### C. The server stops

A stopped server cannot send a final command. Intended protection comes from profiles already installed on the charger: the live schedule expires and the permanent fallback remains, if the charger supports and retains it.

### D. External internet is lost but local OCPP still works

If a charger and backend remain connected on the same local network, external internet loss alone does not necessarily break OCPP. It may instead stop only the remote Huawei data feed. Use the actual broken connection to select the right failure case.

### E. Internet returns

Reconnect or boot triggers a control round. SolGrid reinstalls the permanent floor as needed, checks sessions and data, calculates a budget and requests a fresh expiring profile. A boot clears remembered live acceptance for that charger. A simple reconnect does not prove that every earlier session/profile disappeared.

If the readings or history remain unusable, the controller stays restricted rather than treating the restored socket as proof that full power is available. Normal upward-step and command-acceptance checks continue to apply.

## 11. Worked outage timeline

Assume site sharing is enabled, one three-phase charger has accepted both profiles, and the configured interval is 30 seconds.

| Time | Event | Consequence |
|---|---|---|
| 14:05:00 | A live schedule starts with a 90-second duration. | Its intended expiry is 14:06:30. |
| 14:05:10 | Internet fails. | There are about 80 seconds left on that schedule, not a fresh 90 seconds from the failure. |
| After the break is detected | Server marks the charger offline. | Remote commands and live power are unavailable; an incident is recorded on a later operations check. |
| 14:06:30 | The schedule expires. | A compatible charger should use its installed permanent fallback, or pause at a zero floor. |
| 14:10:00 | Internet returns. | SolGrid checks the charger, reinstalls profiles as needed and calculates a new limited allocation. Old/missing data can keep it in fallback. |

A dashboard disconnected from the server cannot show the new incident immediately. Its old displayed reading is not current evidence of what the car is doing.

### Why the offline allowance is not immediately reused

For each offline charger, SolGrid reserves the greater of its known permanent fallback and last unexpired accepted live allowance. If the fallback is unknown, it reserves the configured charger maximum.

For example, an active offline charger with an unexpired 8 kW live allowance causes the active-stale budget to be restricted to a nominal 6 kW fallback, then the 8 kW reservation is deducted. The online remainder is clamped to zero. The controller does not assume that an unreachable charger stopped drawing because its socket disappeared.

## 12. Optional phase limits

Three-phase supply headroom can differ between L1, L2 and L3. A total kW limit alone does not describe those separate constraints.

`phaseLimitsKw` enables separate phase budgets. This mode needs recent L1/L2/L3 grid-import readings and a supply-phase mapping for single-phase cars. The current api_solar integration consumes total grid power, so a gateway must provide phase data for this mode. Missing required phase data pauses live allocation rather than inventing it.

The gateway's `phaseKw` numbers use kW, even if the top-level total uses watts. They must sum to the total within 0.3 kW. The phase calculation conservatively leaves historical EV consumption in each phase's background because phase-resolved EV history is not yet stored separately. It can therefore allocate less than the true spare capacity.

Example request body, with a timestamp that must be replaced by the actual measurement time:

```json
{
  "watts": 12000,
  "at": "2026-11-08T14:00:00+08:00",
  "phaseKw": { "L1": 5, "L2": 4, "L3": 3 }
}
```

## 13. Read the dashboard

| Question | Where to look | How to interpret it |
|---|---|---|
| Is a car drawing current? | Overview: select charger, then Meter readings; or Chargers → charger → Live meter. | Read reported phase current in A and its measurement time. Not reported is not zero. |
| How much power is being drawn? | Charger power in kW and the measured-power graph. | Check freshness and graph period. This is separate from an allowed limit. |
| What may the charger draw? | All chargers: Accepted limit; or Home → Site limit. | Compare requested/accepted caps and warnings. Expired/unconfirmed values are not current acceptance. |
| Why did charging slow or pause? | Home → Site limit and control history. | Inspect building estimate, cushion, fallback mode, offline reserve and phase warnings. |
| Which homes need action? | Overview and Alerts. | An open incident remains open after acknowledgment until the condition actually recovers. |
| How much energy has been delivered? | Session energy or home Energy. | Session kWh differs from the cumulative charger energy register. |

The graph uses real recorded samples. Missing periods are not filled with made-up consumption. Only recent reported connected chargers contribute to the displayed fleet power, and coverage is shown as a count.

The overview refreshes by HTTP every 15 seconds. Other charger/session/command events use Socket.IO where subscribed. A page refresh, a successful API request and the meter's measurement timestamp are three different events.

## 14. Operator troubleshooting

| Symptom | Check first | Expected interpretation/action |
|---|---|---|
| Charger offline | Last contact, local network and charger OCPP address/credentials. | Restoring a network path is necessary before a remote command can work. Do not treat an offline reading as live. |
| Huawei reading remains five minutes behind | Measurement timestamp changes as fresh delayed observations arrive. | Delay alone is expected in this design; a timestamp that stops advancing is different. |
| No building reading | api_solar configuration, station link, selected grid meter and feed error. | Without a usable observation the controller uses fallback. |
| Missing history after restart | Historical EV samples around the Huawei timestamp. | The controller needs matching data, not merely a newer current reading. |
| Import/export direction unconfirmed | Meter counters and the feed's direction status. | api_solar initially uses its documented sign convention, then learns direction from counter changes. Unconfirmed direction does not itself block all control. |
| Current is not reported | Charger MeterValues configuration and supported measurements. | A displayed dash is unknown data, not proof that the cable carries zero current. |
| Accepted limit but high measured draw | Fresh timestamp, requested/accepted profile and `not following` warning. | Record the exact model/firmware and request/reply/measurement sequence for investigation. |
| Paused after data loss | Combined fallback, number of registered chargers, phase minimum and offline settings. | A low permanent share can intentionally convert to a zero profile. |
| One car waits | Available budget, car/charger minimums and sharing-turn priority. | Some cars pause when all minimums cannot fit. |
| Phase mode pauses everything | Phase readings and single-phase supply mapping. | Total-only grid data cannot satisfy phase mode. |
| History graph empty | Selected charger/period and whether fresh samples have been collected. | Older raw readings may not have been collected; do not insert artificial history. |
| Sharing is off but an offline charger keeps a profile | Pending cleanup in Site limit. | Removal is retried after the charger reconnects. |

The staff incident queue supports acknowledgment and assignment. Those actions organise work; they do not repair the charger or override its physical state. Recovered incidents remain visible for seven days and are retained for 30 days. Recurrence creates a new incident.

## 15. Configuration reference

### Per-home settings

These are edited in Home → Site limit or through the authorised load API, rather than by putting one site's limits into the server environment.

| Setting | Software default | Accepted range / purpose |
|---|---|---|
| `enabled` | false | Enable sharing for this home. |
| `siteLimitKw` | 0 | Must be greater than 0 and at most 10,000 when enabled. |
| `fallbackKw` | 6 | 0 through the configured site limit; combined allowance, not per charger. |
| `minCushionKw` | 2 | 0 through the configured site limit. |
| `staleAfterMin` | 15 | 5–60 minutes; building observation age from measurement time. |
| `chargerStaleAfterS` | 120 | 30–600 seconds; freshness of EV power samples. |
| `rotationMin` | 5 | 1–60 minutes; sharing turn before waiting cars take priority. |
| `predictBuilding` | false | Add reserve for an upward trend. |
| `apiSolarMeter` | Empty | Grid-meter device ID if the linked station has multiple meters. |
| `phaseLimitsKw` | null | Optional positive L1/L2/L3 limits in kW. |
| `chargerPhaseMap` | Empty object | Charger IDs mapped to the actual L1/L2/L3 supply phase for single-phase cars. |

### Server settings

| Environment key | Default | Purpose |
|---|---|---|
| `LOAD_CONTROL_S` | 30 | Control interval in seconds; live profile duration is three intervals. |
| `API_SOLAR_POLL_S` | 60 | How often SolGrid asks api_solar for new readings. It does not change Huawei measurement delay. |
| `API_SOLAR_URL` | Empty | api_solar base URL; empty disables this integration. |
| `API_SOLAR_EMAIL` / `API_SOLAR_PASSWORD` | Empty | Dedicated service-account credentials. Keep them in the ignored runtime environment, not documents or source control. |
| `COMMAND_REPLY_TIMEOUT_S` | 20 | Waiting-request reply timeout; the hub has additional queue/in-flight handling. |
| `CMD_PENDING_TTL_S` | 300 | Expiry for queued commands on paths that permit queuing. |
| `DATABASE_URL` | Derived from DB fields | PostgreSQL connection. |
| `HOST` / `PORT` / `PUBLIC_URL` | Depends on environment; port 3001 | Listening interface and URL used by apps/chargers. The current local instance binds to loopback. |

Changing bootstrap credentials in an environment file does not reset an already existing admin automatically. Account-management procedures are separate from load settings. Real passwords and tokens are intentionally omitted from this guide.

## 16. Developer map and API reference

| Source | Main responsibility |
|---|---|
| [server.js](../backend/server.js) | Startup, migrations, service wiring, HTTP/WebSocket endpoints and shutdown. |
| [hub.js](../backend/ocpp/hub.js) | Charger authentication, sessions, measurements, command queue and replies. |
| [meter.js](../backend/ocpp/meter.js) | Parse measurements, supported units and aggregate power. |
| [loadManager.js](../backend/ocpp/loadManager.js) | Historical matching, budget, allocation, profiles, fallback and recovery. |
| [apiSolar.js](../backend/ocpp/apiSolar.js) | Poll linked stations/meters, preserve measurement timestamps and learn import direction. |
| [profiles.js](../backend/ocpp/profiles.js) | Current conversions, phase/minimum assumptions and session profiles. |
| [operations.js](../backend/operations.js) | Fleet conditions, incidents and periodic graph collection. |
| [live.js](../backend/live.js) | Authenticated Socket.IO room/event delivery. |
| [load persistence](../backend/db/load.js) | Save/restore controller state and control history. |
| [operations persistence](../backend/db/operations.js) | Incident lifecycle, graph history and fleet aggregation. |
| [operations routes](../backend/api/operations.js) | Home-scoped overview, graph and incident APIs. |
| [Operations.jsx](../frontend/src/pages/Operations.jsx) | Overview, graphs, meter readings, charger register and alerts. |

| Endpoint | Use |
|---|---|
| `GET /api/health` | Service/database health; not proof that every charger or meter is fresh. |
| `GET /api/operations` | Scoped fleet snapshot, incidents, totals and current load state. |
| `GET /api/operations/power?chargerId=ID&hours=1` | Recorded power for a visible charger; periods 1, 6 or 24 hours. |
| `POST /api/operations/alerts/:id` | Acknowledge or assign an incident with the required permission. |
| `GET /api/homes/:id/load` | Home configuration, current controller status and feed information. |
| `POST /api/homes/:id/load` | Change authorised home load settings. |
| `POST /api/homes/:id/load/reading` | Submit timestamped total grid import, optionally with phase values. |
| `GET /api/homes/:id/load/history` | Recent persisted control rounds. |

Homeowners have home/card restrictions and do not receive staff operations access. Technicians are scoped to assigned homes. Viewers can inspect operations but cannot acknowledge/assign incidents. A meter key can send readings for its own home and cannot read the dashboard, history or control chargers.

## 17. Persistence, restart and retention

| Data | Storage/lifetime | Restart implication |
|---|---|---|
| Home load configuration | `load_config` in PostgreSQL | Restored on startup. |
| Matching history and runtime | `load_runtime`; roughly one hour of readings/samples retained | Saved each completed round and on graceful shutdown; a crash can lose data since the last snapshot. |
| Control rounds | `load_history`; 14 days | Supports status/history review. |
| Graph power samples | `charger_meter_samples`; 14 days | Collected periodically/on refresh, not every incoming raw sample. |
| Incident records | `operations_alerts`; resolved records retained 30 days | Acknowledgment/assignment survives refresh and server restart. |
| api_solar learned direction | In memory | Learned again after restart; the documented sign is used until confirmed. |
| Charger-installed profiles | Charger-dependent | Server database persistence does not guarantee charger profile persistence after its own offline reboot. |

Database migrations run at startup. Migrations 014 and 015 added controller runtime/history and operations incidents/graph samples respectively. Backups preserve database contents, not all physical charger state.

## 18. What has and has not been established

The latest recorded software verification in this work was **86/86 backend tests passing**, a successful frontend production build and browser checks of the operations controls and graphs at 375, 768 and 1440 px. The tests use temporary databases and simulated chargers. This guide update does not claim a new hardware test or production deployment.

The software has logic for delayed timestamps, missing history, rejected/time-out commands, stale EV readings, offline reservations, profile cleanup, fairness, optional phase limits and incident recovery. The installed charger still needs model/firmware-specific verification for actual profile enforcement, schedule expiry, fallback, offline RFID behaviour, reboot persistence and response times.

There is no local fast-meter controller at each home in this repository. There is no separate solar-only charging mode or external alert delivery by SMS/push/email. The native mobile apps live outside this repository. More sophisticated demand redistribution, per-phase EV history and stronger background prediction remain possible future work.

## 19. Review questions for a site handover

Before describing a home as ready for automatic sharing, record the answers rather than assuming them:

1. Which meter is the actual grid-import/export meter, and what is its measurement delay?
2. Are its clock, timestamp and import/export sign understood?
3. Does OCPP supply usable current/power samples often enough to match that historical meter time?
4. What site budget, cushion, stale thresholds and fallback have been selected for this home?
5. What permanent cap will each registered charger receive after amp rounding and minimum-current handling?
6. Has the exact charger model/firmware accepted and physically followed the profiles?
7. What happened during a controlled loss of OCPP, loss of Huawei data, server restart and charger reboot?
8. After reconnecting, did the controller use fresh/matched data and did actual current follow the new accepted cap?
9. Who owns the incident queue and which measurements/logs are retained for investigation?

This list describes evidence needed to understand and review the system. It is not a claim that those commissioning checks have already been completed.
