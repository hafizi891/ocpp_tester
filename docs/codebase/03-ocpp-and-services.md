# 03 - OCPP handling and background services

**Date:** 2026-12-01
**Source:** working tree of solgrid_standalone (commit d387fe1 plus uncommitted changes)

This document describes how the SolGrid server talks to chargers over OCPP 1.6J (the open charger protocol, JSON over WebSocket) and what runs in the background: the load manager, the meter feed, card sync, charging goals, push, mail and others. Every claim carries a `file:line` reference. Things that depend on charger firmware or on outside services are marked "Not verifiable from code". Section 5 lists issues found in these files. The database is described in `04-database.md`.

Conventions: "charger" = one OCPP charge point. "Home" = one site (a row in `homes`). A "tick" = one control round of the load manager. All paths are relative to the repo root `solgrid_standalone/`.

---

## 1. The OCPP hub (`backend/ocpp/hub.js`)

### 1.1 How the hub is built

- `OcppHub` extends Node's `EventEmitter` (`backend/ocpp/hub.js:42`). It keeps three maps: `chargers` (id to charger plus live state), `active` (charger id to connector id to charging session) and `waiters` (command id to a promise waiting for a reply) (`backend/ocpp/hub.js:46-48`).
- At start, `init()` marks unfinished commands from before a restart as failed, loads every charger row, loads every session with status `charging` into `active`, and starts a 30 s timer that expires stale queued commands (`backend/ocpp/hub.js:51-56`, `backend/db/ocpp.js:51`).
- Live fields added to each charger: socket, connection state, last seen, connector states, outbox (queue) and inflight command (`backend/ocpp/hub.js:58-64`).
- Events emitted (`backend/ocpp/hub.js:7-10`, plus `power` and `boot`): `charger`, `session`, `command`, `message`, `boot`, `power`. Every payload carries `homeId` so the live layer can send it only to that home's viewers.
- Started from `backend/server.js:74-75`. Heartbeat (WebSocket ping) runs every 30 s (`backend/server.js:179`).

### 1.2 Connection and authentication

| Step | What happens | Reference |
|---|---|---|
| Upgrade request | Only paths `/ocpp` or `/ocpp/...` are handled. Other paths (except `/socket.io/`) get the socket destroyed. | `backend/server.js:151-154` |
| Subprotocol | If the charger asks for `ocpp1.6` the server answers with it. A charger that asks for nothing still connects. Max message size 64 KB. | `backend/server.js:144-149` |
| Charger id | Taken from the URL path after `/ocpp/`, percent-decoded. A bad `%` escape returns `''` instead of throwing. | `backend/ocpp/hub.js:34-40` |
| Known charger? | Id must exist in the in-memory `chargers` map, else HTTP 404. | `backend/ocpp/hub.js:116-118` |
| Basic Auth | Header `Authorization: Basic ...` required, else 401. Username must equal the charger id. Password is checked against the stored hash (`chargers.password_hash`). A charger with no hash cannot connect. | `backend/ocpp/hub.js:119-128`, `backend/db/chargers.js:37` |
| Success | `attach()` stores the socket, marks `connected`, wires `message`/`close`/`error`/`pong`, logs `WebSocketConnect`, writes `last_seen_at`, emits `charger`, and starts the command queue. | `backend/ocpp/hub.js:131-152` |
| Same charger reconnects | The old socket is closed with code 4000 and the new one wins. | `backend/ocpp/hub.js:132-135` |
| Failure reply | 404 / 401 / 500 are written to the raw socket. 401 adds `WWW-Authenticate: Basic`. | `backend/server.js:164-167` |
| Dead socket | Every 30 s the hub pings each socket. A socket that did not answer the previous ping is terminated. | `backend/ocpp/hub.js:165-172` |
| Close | Marks `disconnected`, fails the inflight command (`charger disconnected before answering`). The queue (outbox) is kept. | `backend/ocpp/hub.js:154-162` |
| Admin actions | `reload(id)` re-reads a row after an API change (closes the socket with 4001 if the charger was deleted). `disconnect(id)` drops the socket (used after a password reset). | `backend/ocpp/hub.js:91-110`, `backend/api/homes.js:254-255` |

Not verifiable from code: whether a given charger model supports Security Profile 2 (TLS plus Basic Auth). TLS is expected to be terminated by a proxy in front (`backend/config.js:31-32` `trustProxy`); the server itself listens on plain HTTP (`backend/server.js:133`).

### 1.3 Unknown ("pending") charger flow (`backend/ocpp/pending.js`)

A charger with an id the server does not know is not rejected straight away. `server.js` catches the 404 and asks `pending.admit()` (`backend/server.js:158-163`). The idea is trust on first use: the first Basic Auth password the charger sends is kept (hashed) and becomes its real password when staff approve it (`backend/ocpp/pending.js:1-12`).

Admission rules (`backend/ocpp/pending.js:50-75`):

1. Id must match `^[A-Za-z0-9._-]{1,48}$` and must not already be a known charger (line 51, 19).
2. A row with status `rejected` is refused forever (line 54).
3. New ids are refused above 200 waiting rows (`MAX_WAITING`, line 20) or 10 waiting ids per IP (`MAX_WAITING_PER_IP`, line 21).
4. Open held sockets are capped at 100 total and 5 per IP (lines 22-23, 57-60).
5. If the row already has a password hash, the charger must send the same password. A different or missing password sets `password_conflict = true` and the connection is refused (lines 62-68, `backend/db/pendingChargers.js:42`).
6. Otherwise the row is created or updated (`seen`), storing the hash of the first password (line 71, `backend/db/pendingChargers.js:34`).

What a held charger may do (`backend/ocpp/pending.js:91-117`):

| Message from charger | Answer |
|---|---|
| `BootNotification` | `status: "Pending"`, `interval: 60`. Vendor, model, serial and firmware (cut to 40 chars) are stored at most every 30 s. |
| `Heartbeat` | `{currentTime}` |
| `StatusNotification` | `{}` |
| Anything else | CALLERROR `SecurityError` "this charger is not approved yet" |

A held socket that sends nothing for 3 x 60 s is terminated (`backend/ocpp/pending.js:25, 81-83`). Staff see the list through `GET /api/pending-chargers` (`backend/api/homes.js:187`).

Staff actions:

| Action | API | Effect | Reference |
|---|---|---|---|
| Approve | `POST /api/pending-chargers/:chargerId/approve` | Needs a stored password hash and no password conflict. Creates the `chargers` row with the stored hash, deletes the pending row, reloads the hub, closes the held socket with 4002 so the charger reconnects. Defaults: `maxKw` 22 (`DEFAULT_CHARGER_MAX_KW`), `phases` 3. | `backend/ocpp/pending.js:133-149`, `backend/api/homes.js:192`, `backend/config.js:39` |
| Reject | `POST /api/pending-chargers/:chargerId/reject` | Row set to `rejected`, socket closed 4003. | `backend/ocpp/pending.js:151-157` |
| Add by hand | `POST /api/chargers` | Calls `pending.forget(id)` so an old first-seen password can never be approved later. | `backend/api/homes.js:224`, `backend/ocpp/pending.js:126-130` |

Waiting rows not seen for 30 days are pruned hourly (`backend/db/pendingChargers.js:61`). Rejected rows are kept.

### 1.4 Messages from the charger (inbound CALLs)

Frame handling: the hub parses JSON, requires an array with a string unique id, then routes by type: 2 = CALL, 3 = CALLRESULT, 4 = CALLERROR (`backend/ocpp/hub.js:176-191`). Bad JSON or frames are logged (`InvalidJson`, `InvalidFrame`, `UnsupportedMessageType`). Every inbound and outbound message is stored in `ocpp_messages` (`backend/ocpp/hub.js:631-635`).

If handling throws, the charger gets CALLERROR `InternalError` (`backend/ocpp/hub.js:197-213`). An action the hub does not know gets CALLERROR `NotImplemented` (`backend/ocpp/hub.js:203-208`).

**10 messages are handled** (`backend/ocpp/hub.js:227-274`):

| # | Message | What the server does | Reply | Reference |
|---|---|---|---|---|
| 1 | `BootNotification` | Stores vendor, model, serial, firmware, `lastBoot`; writes them to `chargers` (`saveBoot`); marks accepted charging plans "unknown" (`planService.beginBoot`). After the reply: sends the safety maximum profile, schedules restoring saved profiles after 2 s, emits `boot` (which the load manager and card sync listen to). | `Accepted`, `currentTime`, `interval` = `OCPP_HEARTBEAT_INTERVAL` (60 s default) | `backend/ocpp/hub.js:230-238, 218-223`, `backend/db/chargers.js:70`, `backend/ocpp/planService.js:60` |
| 2 | `Heartbeat` | Nothing stored (only the in-memory last-seen from the frame). | `currentTime` | `backend/ocpp/hub.js:240-241, 178` |
| 3 | `StatusNotification` | Stores per-connector `{status, errorCode, info}`. Charger status: `fault` if connector 0 or any plug is `Faulted`; `active` if any plug is `Charging`, `SuspendedEV` or `SuspendedEVSE`; else `idle`. Sets `kw = 0` unless active. Saves status and kw to the DB. Connector 0 is the charger as a whole and never counts as a plug. | `{}` | `backend/ocpp/hub.js:243-245, 276-287` |
| 4 | `Authorize` | Resolves the idTag (see below). Does not check reservations. | `{idTagInfo}` | `backend/ocpp/hub.js:247-248` |
| 5 | `StartTransaction` | Resolves the idTag. A repeated start with the same connector, tag and timestamp returns the same transaction id. Takes a new id from the global sequence `ocpp_transaction_seq`. If the tag is not `Accepted`, returns the id with the refusal and creates no session. Otherwise closes any older session on that connector (reason `Other`), inserts a `sessions` row, captures the home's tariff for the session, emits `power` 0 kW, marks a used reservation, sets the charger `active`. Time is the charger's timestamp when valid (2020 up to +1 day), else server time. | `{transactionId, idTagInfo}` | `backend/ocpp/hub.js:313-346, 651-655`, `backend/db/sessions.js:25-36` |
| 6 | `StopTransaction` | Finds the session (in memory, then DB by transaction id and charger). If it is still `charging`, closes it: energy = (`meterStop` - `meterStart`) / 1000 kWh, or the last known energy if `meterStop` is missing; cost from the captured tariff; status `completed`; emits `session` and (if the charger is now idle) `power` 0 kW. If no session is open the charger is set `idle`. `transactionData` in the message is ignored. | `{}` or `{idTagInfo}` if the message had an idTag | `backend/ocpp/hub.js:348-379`, `backend/db/sessions.js:60` |
| 7 | `MeterValues` | See section 1.5. | `{}` | `backend/ocpp/hub.js:256-258, 398-445` |
| 8 | `DataTransfer` | Not inspected. | always `{status: "Accepted"}` | `backend/ocpp/hub.js:260-261` |
| 9 | `FirmwareStatusNotification` | Stores `status` in memory only. | `{}` | `backend/ocpp/hub.js:263-265` |
| 10 | `DiagnosticsStatusNotification` | Stores `status` in memory only. | `{}` | `backend/ocpp/hub.js:267-269` |

**Card check (`resolveIdTag`)** (`backend/ocpp/hub.js:290-311`), per home, in this order:

1. Empty tag: `Invalid`.
2. Tag found in `id_tags` for the home: its stored status. An `Accepted` tag past its `expiry_date` becomes `Expired`. Expiry and parent tag are copied into the reply.
3. Tag equals the card of a driver account that belongs to the home: `Accepted`.
4. Otherwise `Accepted` if `homes.open_auth` is true (default true, `backend/db/migrations/001_init.sql:11`), else `Invalid`.
5. If the database throws: `Accepted` (fail-open, so charging at home is not blocked; see issue I-2).

### 1.5 MeterValues in detail (`backend/ocpp/hub.js:398-445`)

1. Connector = `connectorId` or 1. Samples come from the last `meterValue` entry.
2. Live meter: if the newest timestamp is not older than the stored one and not more than 5 s in the future, the whole reading is kept in memory in `charger.meter` (`meterReading()` in `backend/ocpp/meter.js:21`). Not saved to the DB.
3. Session: found by `transactionId` among active sessions; with no transaction id, by connector. A reading for an unknown transaction is not credited to any session.
4. Energy: sample with no measurand or `Energy.Active.Import.Register`/`Energy.Active.Import`, and no phase. Unit `kWh` is multiplied by 1000, else treated as Wh. It is used only if it is not older than the session start, not older than the last energy reading, and not in the future. New energy = max(old energy, (Wh - meterStart)/1000). Cost is updated through `tariffs.cost`. If energy changed: `sessions.energy_kwh` is updated and `session` is emitted.
5. Power: for every `meterValue` entry, `powerKw()` (`backend/ocpp/meter.js:40-53`) uses `Power.Active.Import` (no phase = total, else sum of L1-L3), and if absent, current times voltage. Values outside 0 to 10000 kW are skipped. Each valid one emits `power` (this feeds the load manager). Zero power with no session open is marked `idle`.
6. The newest power value is stored on the charger (`kw`, `powerAt`) and saved with `saveLive`.

### 1.6 Commands the server can send (outbound CALLs)

Entry points: `hub.send()` queues a command; `hub.request()` queues it and returns a promise with the reply (`backend/ocpp/hub.js:464-497`). The set of actions an operator may send is in `backend/sites/commands.js:29-32`.

**19 actions** (`ACTIONS`): `RemoteStartTransaction`, `RemoteStopTransaction`, `Reset`, `UnlockConnector`, `ChangeAvailability`, `ChangeConfiguration`, `GetConfiguration`, `ClearCache`, `DataTransfer`, `TriggerMessage`, `GetDiagnostics`, `UpdateFirmware`, `GetLocalListVersion`, `SendLocalList`, `ReserveNow`, `CancelReservation`, `SetChargingProfile`, `ClearChargingProfile`, `GetCompositeSchedule`. `TriggerMessage` may request only `StatusNotification`, `BootNotification`, `Heartbeat`, `MeterValues` (`backend/sites/commands.js:28`).

Who sends what:

| Sender | Action(s) | `requestedBy` | Reference |
|---|---|---|---|
| Operators and apps through the command API | any of the 19 | the user name | `backend/sites/commands.js:60-71`, `backend/api/homes.js:270` |
| Hub, after every boot | `SetChargingProfile` safety max (id 1) | `safety-max` | `backend/ocpp/hub.js:598-603` |
| Hub, 2 s after boot | `SetChargingProfile` for each saved profile (not TxProfile) | `boot-restore` | `backend/ocpp/hub.js:605-619` |
| Load manager | `SetChargingProfile` (ids 30, 31), `ClearChargingProfile` (ids 30, 31) | `load` | `backend/ocpp/loadManager.js:438-545, 592-603` |
| Card sync | `GetLocalListVersion`, `SendLocalList` | `card-sync` | `backend/ocpp/cardSync.js:111-122` |
| Session limit and car plan | `SetChargingProfile` for new sessions, then once per active session as a `TxProfile` | the user | `backend/ocpp/limits.js:10-21` |
| Charging goals | `RemoteStopTransaction`; start through `driver.start` (RemoteStart) | the user | `backend/ocpp/goals.js:73, 88` |
| Commissioning test | `GetConfiguration`, `ChangeConfiguration`, 3 x `TriggerMessage`, `GetLocalListVersion`, `SetChargingProfile` (id 99), `GetCompositeSchedule`, `ClearChargingProfile` (id 99), `DataTransfer` | the user | `backend/ocpp/commissioning.js:19-40` |

### 1.7 Request and reply correlation, timeouts, queueing

- Each command gets a database id (`cmd-<16 hex>`) and a separate OCPP message id (random UUID). The message id is the correlation key (`backend/ocpp/hub.js:468-473`).
- One command is in flight per charger. The next waits for the answer or the timeout, as OCPP requires (`backend/ocpp/hub.js:507-509`).
- A CALLRESULT or CALLERROR is matched to `charger.inflight` by message id. A reply with another id is only logged (`backend/ocpp/hub.js:533-540`).
- `_pump` sends the first queued command. If it is older than `CMD_PENDING_TTL_S` (300 s) while still `pending`, it is failed with "Expired" instead (`backend/ocpp/hub.js:511-514, 647-649`).
- Timeouts:

| Timer | Value | Reference |
|---|---|---|
| In-flight timeout (charger never answers) | (`COMMAND_REPLY_TIMEOUT_S` 20 + 5) = 25 s | `backend/ocpp/hub.js:29, 519-521`, `backend/config.js:36-37` |
| Waiter timeout once the command was sent | `timeoutS` = 20 s by default | `backend/ocpp/hub.js:523-527` |
| Waiter timeout while queued | 25 s + `timeoutS` = 45 s | `backend/ocpp/hub.js:477` |
| Expiry sweep of queued commands | every 30 s | `backend/ocpp/hub.js:55, 621-627` |

- On a CALLRESULT the command becomes `accepted` (this means the charger answered, not that the reply status is `Accepted`). On a CALLERROR, timeout or disconnect it becomes `failed` (`backend/ocpp/hub.js:542-565`). The waiter resolves with `{command, reply}`, or rejects with HTTP 502 (error) or 504 (timeout) (`backend/ocpp/hub.js:499-505, 559-560`).
- Side effects after an answered command (`backend/ocpp/hub.js:567-593`): `ReserveNow` accepted creates a `reservations` row; `CancelReservation` accepted sets it `cancelled`; a manual `SetChargingProfile` accepted (not `auto`, not `TxProfile`) is saved in `saved_profiles`; a manual `ClearChargingProfile` accepted removes the matching saved profiles.
- Every command is stored in `ocpp_commands` (insert, `markSent`, `markResult`) (`backend/db/ocpp.js:34-48`).
- After each finished command the plan service is told, so it can confirm a restored charging plan (`backend/ocpp/hub.js:549`, `backend/ocpp/planService.js:63`).

### 1.8 Offline behaviour

- `hub.request()` (used by every automatic sender and the API with `wait`) refuses at once with HTTP 409 if the charger is not connected, "so nothing was sent" (`backend/ocpp/hub.js:491-493`). A queued Reset must not fire hours later.
- `hub.send()` (no wait) does queue for an offline charger. The command waits up to 300 s, is sent when the charger reconnects (`attach` calls `_pump`), or expires (`backend/ocpp/hub.js:151, 511-514, 621-627`). The API doc comment says the same (`backend/api/homes.js:268-269`).
- Commands still `pending` or `sent` when the server restarts are marked failed (`backend/ocpp/hub.js:52`).
- Charger state after disconnect stays in memory; `connectionState` becomes `disconnected`. The in-memory `lastSeen` comes from frames; the DB `last_seen_at` is written on connect, status, meter and boot (not on Heartbeat) (`backend/ocpp/hub.js:149, 286, 442`).
- Sessions stay open when a charger disconnects; they close on `StopTransaction`, on a new `StartTransaction` for the same connector, or by an admin (`forceClose`, `backend/ocpp/hub.js:382-396`).
- The load manager treats an offline charger as still drawing its floor or last accepted limit (reserve), see section 2.

---

## 2. Load manager (`backend/ocpp/loadManager.js`)

One controller instance serves all homes; state is kept per home (`backend/ocpp/loadManager.js:136, 189-196`). It shares a fixed site limit (kW) among the home's charging cars, using the building's own load estimated from a smart meter. Started in `backend/server.js:77-78`.

### 2.1 Config fields (table `load_config`, one JSON row per home)

Defaults are in `DEFAULTS` (`backend/ocpp/loadManager.js:28-38`). Validation is in `update()` (`backend/ocpp/loadManager.js:225-268`). Saved through `POST /api/homes/:homeId/load` (`backend/api/homes.js:501`).

| Field | Default | Rule when saved | Meaning |
|---|---|---|---|
| `enabled` | `false` | bool | Load control on. |
| `siteLimitKw` | `0` | when enabled: >0 and <=10000 | Total allowed import for the site. |
| `fallbackKw` | `6` | 0 to site limit (or 10000 if limit is 0) | Total shared by the home's chargers when the meter is missing or stale. Also the floor. |
| `minCushionKw` | `2` | 0 to site limit | Smallest safety margin for sudden building load. |
| `staleAfterMin` | `15` | 5 to 60 | Meter reading older than this means fallback. |
| `chargerStaleAfterS` | `120` | 30 to 600 | A charger power sample older than this is unknown. |
| `rotationMin` | `5` | 1 to 60 | How long a car runs before a waiting car may take its turn. |
| `predictBuilding` | `false` | bool | Adds a short-term forecast of the building load. |
| `apiSolarMeter` | `''` | digits only, up to 19 | Which meter of the home's station is the grid meter. |
| `meterExportPositive` | `true` | bool | Huawei sign convention: grid import = negative of `active_power`. |
| `phaseLimitsKw` | `null` | null or `{L1,L2,L3}`, each >0 and <=10000 | Per-phase site limits. |
| `chargerPhaseMap` | `{}` | up to 500 entries, id to `L1`/`L2`/`L3` | Supply phase of single-phase chargers. |

### 2.2 Constants (hardcoded)

`WINDOW_MS` 5 min; `KEEP_MS` 60 min of history; `READING_GAP_MS` 10 s (readings closer than this replace each other); `MAX_READINGS` 400; `READING_TICK_GAP_MS` 5 s; `UP_STEP_KW` 1; `DEADBAND_KW` 0.2; `FLOOR_PROFILE_ID` 30; `LIMIT_PROFILE_ID` 31 (`backend/ocpp/loadManager.js:40-48`). Round interval `LOAD_CONTROL_S`, default 30 s (`backend/config.js:43`). Volts fixed at 230 and minimum current 6 A (`backend/ocpp/profiles.js:20-21`).

### 2.3 How meter readings arrive

| Source | How | Reference |
|---|---|---|
| api_solar poll | The `ApiSolar` service logs in (JWT reused 50 min), reads `/meters/latest` for all linked stations every `API_SOLAR_POLL_S` (default 60 s; first poll 5 s after start), converts watts to kW with the sign rule, and calls `load.addReading`. Details in section 3.12. | `backend/ocpp/apiSolar.js:55-62, 114-153`, `backend/config.js:46-51` |
| Meter key POST | `POST /api/homes/:homeId/load/reading` with body `kw` or `watts`, optional `at` (ISO or Unix seconds) or `minutesAgo`, optional `phaseKw`. Needs permission `load.reading`. A key with scope `meter` may call only this path. It calls `addReading` then `tick`. Dashboard users can also type a reading here. | `backend/api/homes.js:511-521`, `backend/server.js:108-110`, `backend/db/migrations/010_meter_keys.sql` |
| Charger power | Every `MeterValues` with power emits `power`, which `recordPower` stores per charger (max 4000 samples each, last hour). | `backend/ocpp/hub.js:429-444`, `backend/ocpp/loadManager.js:305-324` |

`addReading` accepts -10000 to 10000 kW (negative = exporting solar) with a time in the last hour and not in the future. Building load = meter total minus the chargers' power at the reading's own time (`_powerAt`). If any charger's power at that time is unknown the building value is `null` until a later charger sample fills it in (`recordPower` patches earlier readings). Phase readings must have L1, L2, L3 adding to the total within 0.3 kW (`backend/ocpp/loadManager.js:272-324`). A reading triggers a round at once, but at most every 5 s, and only if control is enabled (lines 298-301).

### 2.4 The budget formula

```text
building  = meter_total(at t) - sum(charger_kw(at t))                 lines 284-285
cushion   = max(minCushionKw, worstRise over max(5 min, age of newest reading))   line 79
forecast  = predictBuilding ? max(0, (b_now - b_earlier) * (now - at) / (at - at_earlier)) : 0   lines 81-82
spare     = max(0, siteLimitKw - (building + forecast) - cushion)     line 84
spare    -= offline chargers' reserved kW + sum(overKw)               line 469
```

- `worstRise` is the biggest increase of the building load between any two readings no more than the window apart (`backend/ocpp/loadManager.js:62-70`).
- Modes from `spareFor` (`backend/ocpp/loadManager.js:73-85`): `no reading` (no readings), `stale` (newest older than `staleAfterMin`), `missing history` (newest has no building value), else `active`. In the first three, spare = `fallbackKw`.
- Extra mode `stale chargers`: a charger with an open session is offline or has no non-idle power sample newer than `chargerStaleAfterS`. Spare is then capped at `fallbackKw` (lines 450-456).
- `reserveKw`: for each offline charger, max(its floor rate or `maxKw`, its still-valid applied limit) is held back (lines 458-461).
- `overKw`: a charger that drew more than 0.5 kW above its accepted limit, 30 s after the limit last changed, takes the excess from the others (lines 463-469).

### 2.5 Control round, step by step (`_tick`, `backend/ocpp/loadManager.js:419-538`)

1. `tick()` runs one round at a time per home. If a round is running, it sets `again` and the round repeats once (lines 404-417).
2. Prune readings and power samples older than 1 h (line 422).
3. If control is off: send `ClearChargingProfile` for ids 31 and 30 to chargers in the `cleanup` set, save, and stop (lines 423-429, 540-549).
4. List the home's chargers; `online` = connected. Phases per charger come from the last meter (current >1 A on 2+ phases = 3, one phase = 1), else the stored `phases`. Charger maximum = `maxKw` scaled by live phases (lines 430-433).
5. Floor: `floorKw = fallbackKw / number of chargers`. For each online charger send `SetChargingProfile` id 30 (stack 1, no duration) with min(floor, charger max). Skipped if the same amps were already accepted (`floored` signature) (lines 435-445).
6. If the config was edited meanwhile (`revision` changed), abandon and rerun (line 446).
7. Compute budget (`spareFor`), apply the stale-chargers cap, add alerts, subtract reserve and `overKw` (lines 448-469).
8. Build the car list: online chargers with an open session, ordered by session start, then by `waitSince` so a waiting car rotates ahead (lines 470-477).
9. `share(spare, cars)`: each car in order gets its minimum (6 A worth of kW, `minKw(phases)`) if the minimums still fit, else 0 (paused). What remains is spread evenly, each car capped at its maximum (`backend/ocpp/loadManager.js:90-108`, `backend/ocpp/profiles.js:24`).
10. If `phaseLimitsKw` is set, `_phasePlan` re-limits every car by the room left on each phase it draws from; with no fresh phase reading, or an unmapped single-phase car, all cars get 0 (lines 479, 551-585).
11. For each online charger: `step(target, old, carMin)`: down at once, up at most 1 kW per round (or straight to the car minimum), ignore rises under 0.2 kW (lines 110-115). A rise is allowed only if no `command` alert and the last increase was at least one interval ago (lines 486-488). Build profile id 31 (stack 2) with duration = 3 x interval (90 s) (line 489). Raise `not following` if the charger draws above its accepted limit (lines 492-494).
12. Apply reductions first (`requestedKw <= oldKw`) in parallel; each is a `SetChargingProfile` request. On `Accepted` the limit, time, expiry and change time are recorded; the rotation clock restarts after `rotationMin` (lines 499-510).
13. If a reduced charger has not yet measured below its new limit (+0.2 kW) add alert `settling` and hold all increases at their old value (lines 511-518).
14. Apply increases (lines 515-518).
15. Write `h.status` (mode, spare, building, cushion, forecast, reserve, per-charger limits and draw, alerts). Compute the shadow predictive status in a try/catch so it can never stop the live controller (lines 520-535).
16. Persist state and one history row, then compare alerts with the previous round and write audit entries (lines 536-537, 605-622).

```mermaid
flowchart TD
    A["Trigger: 30 s timer, meter reading, boot, charger connects, config save"] --> B{"Round already running?"}
    B -- yes --> B2["Set again flag, return"]
    B -- no --> C["Prune readings and power samples older than 1 h"]
    C --> D{"Load control enabled?"}
    D -- no --> D2["Clear profiles 31 and 30 on chargers in cleanup set, save, end"]
    D -- yes --> E["Send floor profile id 30, stack 1, to each online charger if its amps changed"]
    E --> F{"Config revision changed?"}
    F -- yes --> F2["Abandon, run again"]
    F -- no --> G["spareFor: building = meter minus chargers at same time, cushion, spare"]
    G --> H{"Mode active?"}
    H -- no --> H2["Spare = fallbackKw, alert no reading, stale or missing history"]
    H -- yes --> I["Spare = site limit - building - cushion"]
    H2 --> J
    I --> J{"Charger with session offline or silent?"}
    J -- yes --> J2["Cap spare at fallbackKw, alert stale chargers"]
    J -- no --> K
    J2 --> K["Subtract offline reserve and over-limit draw"]
    K --> L["Order cars by session start then waitSince"]
    L --> M["share: minimums first, rest split evenly, cap at charger max"]
    M --> N{"Phase limits set?"}
    N -- yes --> N2["_phasePlan: cut each car to room left on its phases"]
    N -- no --> O
    N2 --> O["step: down at once, up 1 kW per round, deadband 0.2 kW"]
    O --> P["Send reductions: SetChargingProfile id 31, stack 2, expires after 90 s"]
    P --> Q{"Reduced chargers measured below new limit?"}
    Q -- no --> Q2["Alert settling, hold increases at old value"]
    Q -- yes --> R
    Q2 --> R["Send increases"]
    R --> S["Save status, shadow predictive status, load_runtime and load_history"]
    S --> T["Compare alerts with last round, write audit load.alert and load.recovered"]
```

### 2.6 Profiles: floor and live

| Profile | Id | Stack level | Purpose | Duration | Set by | Reference |
|---|---|---|---|---|---|---|
| Safety max | 1 | 0 | `ChargePointMaxProfile` | none | hub after boot; limit = `maxKw` in amps | `backend/ocpp/hub.js:598-603`, `backend/ocpp/profiles.js:131-140` |
| Session limit (new sessions) | 10 | 0 | `TxDefaultProfile` | none | limits and car plans | `backend/ocpp/profiles.js:13, 48-50` |
| Session limit (running session) | 11 | 0 | `TxProfile` | none | same, one per active session | `backend/ocpp/profiles.js:14, 108-116` |
| Floor | 30 | 1 | `ChargePointMaxProfile`, connector 0 | none (permanent) | load manager | `backend/ocpp/loadManager.js:47, 438` |
| Live share | 31 | 2 | `ChargePointMaxProfile`, connector 0 | 3 x interval = 90 s | load manager | `backend/ocpp/loadManager.js:48, 489` |
| Commissioning test | 99 | 3 | `ChargePointMaxProfile` | none | commissioning step | `backend/ocpp/commissioning.js:46` |

Payload shape (`maxPayload`, `backend/ocpp/loadManager.js:119-132`): unit `A`, one period starting at 0, `limit = floor(kW * 1000 / (230 * phases) * 10) / 10` amps, but 0 if under 6 A (the charger cannot run below 6 A, so 0 pauses it). `startSchedule` is "now". Idea of the design: when the 90 s live profile expires (server stopped), the permanent floor on the charger still caps it (comment at lines 14-17). Not verifiable from code: that each charger firmware honours stack levels and `duration` this way. Profiles 30 and 31 are not stored in `saved_profiles` because they are sent with `auto: true` (`backend/ocpp/hub.js:579`).

### 2.7 Alerts raised (`h.status.alerts`)

| Code | Raised when | Reference |
|---|---|---|
| `controller` | The round threw an exception | `backend/ocpp/loadManager.js:412-414` |
| `no reading` / `stale` / `missing history` | Budget mode is not `active` (alert code = mode) | `backend/ocpp/loadManager.js:75-77, 457` |
| `stale chargers` | A charger with an open session is offline or has no recent power sample | `backend/ocpp/loadManager.js:450-456` |
| `command` | A charger did not accept a command (reply other than `Accepted`, or error/timeout). For `ClearChargingProfile`, `Unknown` is fine. Blocks all rises. | `backend/ocpp/loadManager.js:592-603, 486` |
| `not following` | Charger draws more than 0.5 kW above its accepted limit (after 30 s) | `backend/ocpp/loadManager.js:463-467, 492-494` |
| `settling` | A reduced charger has not yet measured below the new limit | `backend/ocpp/loadManager.js:511-514` |
| `phase data` | Phase limits are on but no fresh L1/L2/L3 reading, or a single-phase car has no phase set | `backend/ocpp/loadManager.js:554-557, 562-565` |

`_alertChanges` compares alerts by `code:chargerId`. A new one logs and writes audit action `load.alert`; a cleared one writes `load.recovered` (`backend/ocpp/loadManager.js:614-622`). The operations service copies the home's alerts into `operations_alerts` as `load:<code>` (severity `critical` for `not following`, else `warning`) (`backend/operations.js:60`).

### 2.8 Persistence

| What | Where | How often | Reference |
|---|---|---|---|
| Config | `load_config` (JSON) | on save | `backend/db/profiles.js:74-79`, `backend/ocpp/loadManager.js:260` |
| Runtime state: readings, per-charger power samples, cleanup set, floor rates, applied limits, wait times | `load_runtime` (one JSON row per home, upsert) | every round and on shutdown | `backend/db/load.js:9-15`, `backend/ocpp/loadManager.js:605-612, 632` |
| Round result | `load_history` (one row per saved round, `status` JSON) | every round, plus each reading-triggered round | `backend/db/load.js:13`, `backend/ocpp/loadManager.js:298-301, 536` |
| Pruning | `load_history` older than 14 days deleted, at start and hourly | | `backend/db/load.js:22-24`, `backend/ocpp/loadManager.js:182-185` |
| Restore | `init()` reloads config and state, then prunes | at start | `backend/ocpp/loadManager.js:170-181` |
| History API and CSV | `GET /api/homes/:homeId/load/history` | | `backend/api/homes.js:470-475`, `backend/db/load.js:17` |

Hooks: `power` stores a sample; `boot` clears `floored`/`applied` for that charger and ticks; `charger` (first time a charger becomes connected) clears `floored` and ticks. When control is off the charger id is added to `cleanup` so old profiles 30/31 are cleared (`backend/ocpp/loadManager.js:144-168`).

### 2.9 Predictive (shadow) status (`backend/ocpp/predictive.js`)

Computed every round from the same readings plus up to 14 days of meter history (`api_solar /meters/history`, fetched hourly). It sends nothing. It reports a state: `DISABLED` (site limit off, or single-phase charger without phase), `FALLBACK` (no reading, reading older than 10 min, building value unknown, no phase data when phased, or a command failing), `DEGRADED` (reading older than 6 min: no limit goes up), `PREDICTIVE` (`backend/ocpp/predictive.js:12-13, 67-137`). It is compared with the live limits in the commissioning check (`backend/ocpp/commissioning.js:141-152`).

---

## 3. Other services

Timers are created in `backend/server.js:74-86, 177-187`.

### 3.1 `cardSync` (`backend/ocpp/cardSync.js`)

| Item | Detail |
|---|---|
| Purpose | Keep each charger's OCPP local authorization list the same as the home's card list, so cards work and block correctly when the charger is offline. |
| Trigger | Event: a card change calls `homeChanged(homeId)`, which raises `homes.card_list_version` and, after 30 s (`CARD_SYNC_DELAY_S`), syncs each connected charger of the home. `boot` event: sync after 5 s. A charger that connects or changes home: sync after 10 s. API "Send local list" forces it. |
| Callers of `homeChanged` | Card add/remove (`backend/api/homes.js:391, 399`, `backend/sites/commands.js:414, 421`), driver card change (`backend/api/auth.js:48`), user edits (`backend/api/admin.js:96, 118`). |
| Inputs | `id_tags`, driver cards (`users.id_tag` joined with `user_homes`), `homes.card_list_version`. |
| Outputs | `GetLocalListVersion`, then `SendLocalList` (type `Full`) if versions differ or forced. Results: `current`, `sent`, `unsupported`, `offline`, `no home`, `refused: <status>`. A charger answering version -1 or `NotSupported` is remembered as unsupported until its next boot. One sync per charger at a time. |
| DB tables | read `id_tags`, `users`, `user_homes`, `homes`; write `homes.card_list_version`. |
| Reference | `backend/ocpp/cardSync.js:20-34, 47-62, 70-92, 96-134` |

A listed card wins over a driver's own card, so a card staff blocked stays blocked (`backend/ocpp/cardSync.js:28-33`).

### 3.2 `commissioning` (`backend/ocpp/commissioning.js`)

| Item | Detail |
|---|---|
| Purpose | Checks that a charger answers every command SolGrid needs (step 1), and whether load balancing has what it needs (step 2). |
| Trigger | API only: the home's Commissioning tab (`backend/api/homes.js:286` for step 1, `:484-486` for step 2). |
| Step 1 | 10 commands in order (`STEPS`): `GetConfiguration`, `ChangeConfiguration` (HeartbeatInterval, same value), `TriggerMessage` x3 (Heartbeat, StatusNotification, MeterValues), `GetLocalListVersion`, `SetChargingProfile` (id 99, stack 3), `GetCompositeSchedule` (60 s), `ClearChargingProfile` (id 99), `DataTransfer` (SolGrid/Ping). Each gets pass, warn or fail. It then waits up to 8 s for the three triggered messages to arrive. |
| Step 2 | `loadCheck()` builds a pass/warn/fail list from the load status, chargers and meter feed: enabled, meter linked, feed reachable, reading fresh (<6 min pass), building known, mode, round ran in last 2 min, per charger online / power / limit accepted / follows limit / phase set, predictive state, history, live vs predicted, alerts. |
| DB tables | none directly. |
| Reference | `backend/ocpp/commissioning.js:19-83, 89-171` |

### 3.3 `goals` (charging goals, `backend/ocpp/goals.js`)

| Item | Detail |
|---|---|
| Purpose | A homeowner sets an energy target (kWh) and optionally a ready-by time. The service starts the charge at a computed time, watches the session, and stops it when the target or deadline is reached. |
| Trigger | A timer every 2 s plus every hub `session` event (`backend/ocpp/goals.js:40-41`). API creates goals: `create()` (`backend/ocpp/goals.js:26-37`). |
| Rules | Target 0 to 300 kWh; expected power 0.5 kW up to charger max; departure within 7 days; start time = departure minus (target / power x 1.15) (`timing`, lines 11-24). One active goal per charger (unique index, `backend/db/migrations/017_charging_goals.sql:20`). |
| Steps | Per goal under an advisory lock `goal:<id>`: if a session exists, track delivered energy, close as `completed` or `failed` when the session ends, or `RemoteStopTransaction` (retry every 30 s) when target or deadline is reached. If no session: expire after the deadline, wait for start time, cancel if the user, card or access changed, then set `starting` and call the `driver.start` command. A `starting` goal is never retried (to avoid a double start). |
| Outputs | Status changes and a `homeowner_notifications` row per final status (fingerprint `goal:<id>:<status>`). |
| DB tables | `charging_goals` (read, insert, update); `sessions` (read via `sessions.get`); `homeowner_notifications` (insert); `users`, `homes` (read). |
| Reference | `backend/ocpp/goals.js:38-93`; cancel API at `backend/api/chargingGoals.js:30` |

### 3.4 `planService` (charging plans, `backend/ocpp/planService.js`)

| Item | Detail |
|---|---|
| Purpose | Applies a car profile (schedule and rate) to a charger as a charging plan and tracks whether the charger really holds it. |
| Trigger | API: `applyPlan` from the car-profile apply route (`backend/api/homes.js:458`), the homeowner plan route (`backend/api/homeowner.js:26`) and the command `cpms` plan apply (`backend/sites/commands.js:463`). Event: `BootNotification` calls `beginBoot` (accepted plans become `unknown`); each finished command calls `observeRestore`. |
| Steps | Validate the profile against the charger rating; require the charger online; under advisory lock `plan:<charger>`, upsert `charger_plans` as `pending`, send the limit through `applyLimit`, then mark `accepted` or `rejected` with how the running session reacted; write a homeowner notification. `planState` reports `pending` older than 120 s as `unknown`, and `accepted` as `superseded` if the saved profile no longer matches. |
| DB tables | `charger_plans` (read, insert/update); `saved_profiles` (read); `homeowner_notifications` (insert via `recordPlan`). |
| Reference | `backend/ocpp/planService.js:8-39, 40-59, 60-68` |

### 3.5 `predictive` (`backend/ocpp/predictive.js`)

Pure functions, no timer, no DB. Called by the load manager each round (section 2.9). `buildingHistory` subtracts stored charger power from grid history; `splitPhases` puts charger power on supply phases (`backend/ocpp/predictive.js:21-55`). It requires `loadManager` lazily to avoid a circular import (line 68).

### 3.6 `schedules` and `profiles` (`backend/ocpp/schedules.js`, `backend/ocpp/profiles.js`)

Pure helpers, no timer, no DB. `normalizeSchedule` validates `always`, `daily`, `weekly` (days 1-7) and `once` (explicit time zone). `weeklyPeriods` and `nextWindow` build OCPP periods and the next active window. Weekly schedules throw for time zones with daylight saving changes in the next 13 months (`backend/ocpp/schedules.js:28-35`). `profiles.js` builds the OCPP payloads (section 2.6), converts kW to amps (230 V), and checks a car profile against the charger rating (`carProfileProblem`, `backend/ocpp/profiles.js:53-64`). `limits.js` sends a limit twice: for new sessions and as a `TxProfile` for each running session (`backend/ocpp/limits.js:10-21`). `meter.js` turns raw MeterValues into a per-phase reading and a power figure (section 1.5).

### 3.7 `tariffs` (`backend/ocpp/tariffs.js`)

| Item | Detail |
|---|---|
| Purpose | Price a session. A home tariff is `flat` or `timeOfUse` (off-peak rate between two times). The tariff in force at session start is copied (`capture`) so later edits do not change that session. |
| Trigger | Called by the hub at `StartTransaction` (`capture`), every energy MeterValues and at stop (`cost`). Tariff edited through `PUT` tariff API (`backend/api/chargingGoals.js:37`). |
| How | `cost` locks the `session_tariffs` row, prices only the new kWh since the last reading, spread evenly over the interval minute by minute, and writes the running amount to `session_tariffs` and `sessions.amount`. A reading that goes backwards or is in the future leaves the amount unchanged. If there is no captured tariff, the hub falls back to `homes.tariff_per_kwh`. |
| DB tables | `home_tariffs` (read), `session_tariffs` (insert, update), `sessions` (update `amount`), `homes` (read). |
| Reference | `backend/ocpp/tariffs.js:5-12, 34-54`; `backend/ocpp/hub.js:337, 370, 420` |

### 3.8 `operations` (`backend/operations.js`)

| Item | Detail |
|---|---|
| Purpose | Fleet alerts and power samples. |
| Trigger | Timer every 30 s (`refresh`, one at a time); retention every 1 h (`backend/operations.js:19-24`). |
| Alerts built | `offline` (warning), `fault` (critical), `stale power` (open session with no recent power), `zero power` (session over 10 min old, charging, under 0.1 kW), per home with control on: `load:<code>` from the load manager, `meter` (no reading or too old) (`backend/operations.js:39-62`). |
| Samples | One `charger_meter_samples` row per charger per refresh when its power reading is fresh (`backend/operations.js:53-55`). These feed the power chart and the predictive history. |
| Reconcile | In one transaction under an advisory lock: upsert open alerts by fingerprint, resolve alerts no longer present, insert samples (`backend/db/operations.js:5-17`). Then `recordFaults` copies charger alerts to homeowner notifications and deletes notifications older than 30 days (`backend/operations.js:65`, `backend/db/homeownerNotifications.js:21-29`). |
| Charger category | `offline`, `faulted`, `paused`, `charging`, `occupied`, `unavailable`, `available` from connector states (`backend/operations.js:5-14`). |
| DB tables | `operations_alerts` (insert, update, delete), `charger_meter_samples` (insert, delete), `homeowner_notifications` (insert, delete). |

### 3.9 `solar` (`backend/solar.js`)

An older solar-surplus module: manual or polled inverter value, minus `houseKw`, passed to an `onApply` callback (`backend/solar.js:6-61`). Nothing requires it (no `require` of `solar.js` anywhere in `backend/`; the table `solar_config` from migration 001 is also never queried). It is dead code. See issue I-15.

### 3.10 `mail` (`backend/mail.js`)

| Item | Detail |
|---|---|
| Purpose | Send email through SMTP with `nodemailer`: account created, password reset, sign-up code, reset code, password changed, test message. |
| Trigger | API calls only (`backend/api/account.js:51, 174`, `backend/api/admin.js:47, 146`). No queue, no retry. |
| Behaviour | Off unless `SMTP_HOST` is set. `send()` never throws; it returns `{sent, error}`. Timeouts 10 s connect, 20 s socket. `requireTLS` unless `SMTP_REQUIRE_TLS=false`. |
| DB | none. |
| Reference | `backend/mail.js:12-53, 58-155`; settings `backend/config.js:58-68` |

### 3.11 `push` (`backend/push.js`)

| Item | Detail |
|---|---|
| Purpose | Deliver homeowner notifications as phone pushes through Firebase Cloud Messaging (FCM v1). |
| Trigger | Timer every 5 s (`backend/push.js:41`). Off unless `FIREBASE_SERVICE_ACCOUNT_FILE` points to a valid service account. |
| Steps | Under advisory lock `push-delivery`: (1) insert `push_deliveries` for notifications from the last 15 min that match a registered device that existed before the notification; (2) pick up to 20 undelivered rows (attempts under 5, `next_attempt` due) whose user preferences allow the category; (3) send each. Success sets `delivered_at`. Failure backs off 30 x 2^attempts seconds. `UNREGISTERED` deletes the device. Token cached until 60 s before expiry; FCM message TTL 900 s. |
| DB tables | `homeowner_notifications` (read), `push_devices` (read, delete), `push_deliveries` (insert, update), `user_homes`, `homeowner_notification_preferences` (read). Devices are registered through `PUT /api/me/push-devices` (`backend/api/chargingGoals.js:41-44`). |
| Reference | `backend/push.js:18-39, 41-64` |

### 3.12 `apiSolar` (`backend/ocpp/apiSolar.js`)

| Item | Detail |
|---|---|
| Purpose | Reads smart-meter power from the company's separate api_solar service (which syncs Huawei FusionSolar). SolGrid never logs in to Huawei itself. |
| Trigger | Timer every `API_SOLAR_POLL_S` (default 60 s), first run 5 s after start. Off unless URL, email and password are set. |
| Inputs | `POST /login`, `GET /stations`, `GET /meters/latest?station_code=...` (100 codes per call), `GET /meters/history?dev_id=...&hours=336`. Homes with `stationCode`. |
| Logic | One meter at a station is used; with several the home's `apiSolarMeter` choice is used. A stale or empty meter is shown as an error and not used. Import kW = `active_power_w` x (-1 if `meterExportPositive`) / 1000. Phase kW only if all three phases are reported and add up to the total within 0.3 kW. Calls `load.addReading`. Hourly per home, fetches 14 days of history and stored charger samples and gives them to `load.setHistory`. |
| Outputs | `load.feedResult` (last result per home, for the dashboard), `status()` for the API. |
| DB tables | read `homes`; read `charger_meter_samples`. |
| Not verifiable from code | The api_solar response shape beyond what the code reads, the Huawei sign convention, and meter naming of import and export counters (stated only in comments at `backend/ocpp/apiSolar.js:16-20`). |
| Reference | `backend/ocpp/apiSolar.js:28-30, 55-62, 71-92, 114-175` |

### 3.13 Cleanup jobs started in `server.js`

One hourly timer runs: `ocppDb.prune`, `sessions.pruneExpired` (`auth_sessions`), `emailCodes.pruneExpired`, `misc.pruneAudit`, `pendingDb.prune` (`backend/server.js:180-186`). Periods and cutoffs are listed in `04-database.md` section 4.

---

## 4. Sequence diagrams

### 4.1 Charger boots, is approved, runs its first session

```mermaid
sequenceDiagram
    autonumber
    participant CP as Charger
    participant S as server.js
    participant H as OcppHub
    participant P as PendingChargers
    participant DB as PostgreSQL
    participant ST as Staff dashboard
    participant L as LoadManager
    participant CS as CardSync

    CP->>S: WebSocket /ocpp/CP1 with Basic Auth
    S->>H: authenticate
    H-->>S: 404 unknown charge point
    S->>P: admit(request, CP1)
    P->>DB: pending_chargers seen, store hash of first password
    P-->>CP: accept socket (on hold)
    CP->>P: BootNotification
    P->>DB: saveBoot vendor, model, serial, firmware
    P-->>CP: Pending, interval 60
    ST->>S: POST /api/pending-chargers/CP1/approve
    S->>P: approve(CP1, homeId)
    P->>DB: INSERT chargers (same password hash), DELETE pending row
    P->>H: reload(CP1)
    P-->>CP: close 4002 approved, connect again
    CP->>S: WebSocket /ocpp/CP1 with Basic Auth
    S->>H: authenticate (password matches hash)
    H-->>CP: socket attached
    CP->>H: BootNotification
    H->>DB: saveBoot, plan beginBoot
    H-->>CP: Accepted, interval 60
    H->>CP: SetChargingProfile id 1 safety max
    H->>L: event boot (tick, floor profile id 30)
    L->>CP: SetChargingProfile id 30 (if load control on)
    H->>CP: SetChargingProfile saved profiles (after 2 s)
    H->>CS: event boot
    CS->>CP: GetLocalListVersion, SendLocalList (after 5 s)
    CP->>H: StatusNotification Available
    CP->>H: Authorize idTag
    H->>DB: id_tags, users, homes.open_auth
    H-->>CP: idTagInfo Accepted
    CP->>H: StartTransaction
    H->>DB: nextval ocpp_transaction_seq, INSERT sessions, session_tariffs
    H-->>CP: transactionId, Accepted
```

### 4.2 A full charging session with MeterValues

```mermaid
sequenceDiagram
    autonumber
    participant CP as Charger
    participant H as OcppHub
    participant T as tariffs
    participant DB as PostgreSQL
    participant L as LoadManager
    participant N as Homeowner inbox

    CP->>H: StatusNotification Preparing
    CP->>H: Authorize idTag
    H-->>CP: Accepted
    CP->>H: StartTransaction idTag, meterStart
    H->>DB: INSERT sessions (status charging)
    H->>T: capture(session)
    H->>L: power 0 kW
    H->>N: event session (started)
    H-->>CP: transactionId
    CP->>H: StatusNotification Charging
    H->>DB: chargers status active
    loop every sample interval
        CP->>H: MeterValues (energy, power, voltage, current)
        H->>H: keep latest reading in memory
        H->>T: cost(session, kWh, time)
        H->>DB: UPDATE sessions energy_kwh
        H->>L: power kW (recordPower)
        H->>DB: chargers kw
    end
    CP->>H: StatusNotification SuspendedEV or Finishing
    CP->>H: StopTransaction meterStop, reason
    H->>T: cost(session, final kWh, stop time)
    H->>DB: UPDATE sessions status completed, energy, amount
    H->>L: power 0 kW idle
    H->>N: event session (ended)
    H-->>CP: {}
    CP->>H: StatusNotification Available
    H->>DB: chargers status idle
```

### 4.3 A load-control round lowers a limit

```mermaid
sequenceDiagram
    autonumber
    participant M as Smart meter via api_solar
    participant A as ApiSolar poll
    participant L as LoadManager
    participant H as OcppHub
    participant CP as Charger
    participant DB as PostgreSQL

    M->>A: new reading (building load rises)
    A->>L: addReading(home, kW, time)
    L->>L: building = meter total minus chargers at that time
    L->>L: tick (reading triggers a round, at most every 5 s)
    L->>L: spare = site limit - building - cushion, minus reserve
    L->>L: share minimums first, step down at once
    L->>H: request SetChargingProfile id 31, stack 2, lower amps, duration 90 s
    H->>CP: CALL SetChargingProfile
    CP-->>H: CALLRESULT status Accepted
    H->>DB: ocpp_commands accepted, ocpp_messages
    H-->>L: reply Accepted
    L->>L: record applied limit, expiry, change time
    CP->>H: MeterValues power falls
    H->>L: power sample
    L->>L: next round, charger now below limit, no settling alert
    L->>DB: load_runtime upsert, load_history insert
    L->>DB: audit_log load.alert / load.recovered when alerts change
```

---

## 5. Issues and limitations in these files

Severity: **bug** = wrong result in a reachable case; **risk** = can hurt under conditions; **limitation** = a design boundary or hardcoded value.

| ID | Where | Concrete case | Severity |
|---|---|---|---|
| I-1 | `backend/ocpp/hub.js:477` vs `:511-514` and `backend/config.js:36` | A waiting `request()` times out after about 45 s (25 s + 20 s) and the caller gets HTTP 504, but the command stays in the outbox until `CMD_PENDING_TTL_S` (300 s). If the charger is stuck and then frees up, the command is still sent later, after the caller was told it failed. | risk |
| I-2 | `backend/ocpp/hub.js:306-310` | If the database throws in `resolveIdTag`, every card is answered `Accepted`, including blocked cards, while the database is down. Deliberate, but it is fail-open. | risk |
| I-3 | `backend/ocpp/hub.js:314, 399` | `Number(p.connectorId) \|\| 1` turns connector 0 into 1. A MeterValues for connector 0 (whole charger) without a transaction id is credited to the connector 1 session. | limitation |
| I-4 | `backend/ocpp/hub.js:260`, `:348-364` | `DataTransfer` is always `Accepted` and never inspected. `transactionData` in `StopTransaction` is ignored (final meter data only from `meterStop`). | limitation |
| I-5 | `backend/ocpp/hub.js:480, 528, 550` | `insertCommand`, `markSent` and `markResult` are fire-and-forget on separate pool connections. A fast reply can run its UPDATE before the INSERT commits, leaving an `ocpp_commands` row stuck at `pending` or `sent` although the command finished. | risk |
| I-6 | `backend/ocpp/hub.js:276-287` and `backend/ocpp/loadManager.js:450-456` | Nothing closes a session when the charger later reports `Available` and never sent `StopTransaction` (for example lost while offline). The session stays open, the home counts it as an active car with no power, raises `stale chargers`, and the whole home sits on `fallbackKw` until an admin uses `forceClose`. | risk |
| I-7 | `backend/ocpp/hub.js:654` vs `backend/ocpp/tariffs.js:48` | `validTime` accepts a stop timestamp up to 1 day ahead, but `tariffs.cost` returns the old amount for any time more than 5 s in the future. A charger with a fast clock gets its last interval unpriced; `sessions.amount` is understated while energy is correct. | bug |
| I-8 | `backend/ocpp/tariffs.js:26` | For a `timeOfUse` tariff an interval over 7 days throws. In `_closeSession` (`backend/ocpp/hub.js:370`) this makes `StopTransaction` answer `InternalError` and the session stays `charging`. | risk |
| I-9 | `backend/ocpp/tariffs.js:42-54`, `backend/ocpp/hub.js:420` | Every energy MeterValues opens a pool connection and a transaction with `SELECT ... FOR UPDATE`. With many chargers and short sample intervals this uses much of the pool (max 10, `backend/config.js:28`). | limitation |
| I-10 | `backend/ocpp/loadManager.js:189-196`, `backend/api/homes.js:138` | Deleting a home does not tell the load manager. If that home had control enabled, `_save` fails every round on the `load_runtime` foreign key, raising a `controller` alert and a log line every 30 s until restart. | risk |
| I-11 | `backend/ocpp/profiles.js:20`, `backend/ocpp/loadManager.js:120, 589`, `backend/ocpp/predictive.js:17`, `backend/ocpp/commissioning.js:44` | Voltage is fixed at 230 V in five places; 6 A minimum is fixed. A site with another voltage gets wrong kW to amps conversion. | limitation |
| I-12 | `backend/ocpp/loadManager.js:298-301, 536, 605-612`, `backend/db/load.js:9-15` | Each round (every 30 s) and each reading-triggered round (up to every 5 s) rewrites the full state JSON (readings plus up to 4000 samples per charger) and inserts a `load_history` row. Up to about 17,000 history rows per home per day, kept 14 days. | risk |
| I-13 | `backend/ocpp/loadManager.js:614-622`, `backend/db/misc.js:52` | A flapping alert (`settling`, `command`) writes an `audit_log` row each time it appears and clears. The audit log is kept 365 days. | risk |
| I-14 | `backend/ocpp/commissioning.js:36, 46` | The test profile id 99 has stack level 3, above the floor (1) and live (2) profiles. If the `ClearChargingProfile` step fails or the charger drops, nothing retries the clear. Its limit equals the charger maximum, so a charger that gives higher stack levels priority would ignore the site limit until the profile is cleared or the charger reboots. Not verifiable from code: firmware stack-level behaviour. | risk |
| I-15 | `backend/solar.js` (whole file) | Dead code: no `require` of `solar.js` anywhere in `backend/`. Table `solar_config` (`backend/db/migrations/001_init.sql:150`) is never queried either. | limitation |
| I-16 | `backend/ocpp/profiles.js:127`, `backend/db/users.js:119` | `sessionLimitPayload` and `users.addHome` are defined and exported but never called (grep of the whole backend, tools and scripts). | limitation |
| I-17 | `backend/ocpp/goals.js:40-45` | Every 2 s the service runs a query on `charging_goals` and, per active goal, takes a pool connection and runs 2-4 more queries. The table is never pruned, and the status filter has no dedicated index (the partial index is on `charger_id`). | limitation |
| I-18 | `backend/ocpp/goals.js:79, 88` | If the remote start fails or times out the goal stays `starting` and is never retried (by design, to avoid a double start). The car does not charge unless the user plugs in and it is detected, until the goal expires. | limitation |
| I-19 | `backend/mail.js:73, 92` | Account-created and password-reset emails contain the plain password. | risk |
| I-20 | `backend/mail.js:48`, `backend/config.js:67` | `from` falls back to `SMTP_USER`, then to an empty string; many SMTP servers refuse an empty sender. No retry or queue: a failed email is lost. | limitation |
| I-21 | `backend/push.js:33` | One fixed title "SolGrid charging update" for every category (`charging`, `fault`, `plan`). Pushes are only created for notifications under 15 minutes old and for devices registered before the notification (`backend/push.js:50`), so a phone offline longer than that gets nothing. | limitation |
| I-22 | `backend/ocpp/apiSolar.js:58, 147-150` | No guard against overlapping polls. The hourly 14-day history fetch is awaited inside the per-home loop, so one slow history delays the live readings of every later home in the same round (timeouts 15-20 s per call). | risk |
| I-23 | `backend/server.js:156-168` (with `backend/auth/crypto.js:22`) | No rate limit or lockout for repeated wrong passwords on `/ocpp/<id>` for a known charger. Each attempt runs an async scrypt hash. Not verifiable from these files: any limit at the proxy. | risk |
| I-24 | `backend/ocpp/pending.js:62-71` | If the real charger sends no password, the first connection that does send one for that id becomes the stored password (trust on first use). Staff cannot tell the sender from the real charger. | risk |
| I-25 | `backend/ocpp/pending.js:20-26` | Held-connection limits (200 rows, 10 per IP, 100 sockets, 5 per IP, 30 s boot gap) are hardcoded constants, not configuration. | limitation |
| I-26 | `backend/ocpp/hub.js:91-97` | Removing a charger deletes it from the hub map but leaves its open session `charging` in the database and in `active`. On the next restart `init()` reloads that session. | risk |
| I-27 | `backend/ocpp/hub.js:240-241`, `:149` | A Heartbeat does not write `chargers.last_seen_at`; after a server restart the dashboard shows the last status, meter or connect time rather than the last heartbeat. | limitation |
| I-28 | `backend/ocpp/schedules.js:28-35` | Weekly schedules throw for any time zone with a daylight-saving change in the next 13 months. Not an issue for the default `Asia/Kuala_Lumpur`. | limitation |
| I-29 | `backend/ocpp/loadManager.js:35`, `backend/ocpp/apiSolar.js:137` | `meterExportPositive` defaults to true (grid import = negative power). If a meter uses the opposite sign and staff do not change it, building load is computed with the wrong sign. Not verifiable from code: the real meter convention. | risk |
| I-30 | `backend/ocpp/cardSync.js:120-131` | The local list is sent as one `Full` list with no size check against the charger's limit; a refusal is only logged. The `unsupported` set is memory only, so each restart probes every charger again. | limitation |

Only one marker exists in code comments: a `shortcut:` note about stored idle markers in `backend/ocpp/predictive.js:36`. There are no TODO or FIXME comments in these files.
