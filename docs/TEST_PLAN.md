# SolGrid test plan: OCPP and load management

What to test on a real charger and a real home, which parameter to change, what should happen,
and how to keep the proof as CSV. Written for whoever commissions a site or signs off a release.
The automated tests (`npm test` in `backend/`) cover the same rules with a simulated charger;
this plan is for the real hardware and the real smart meter.

## Before you start

You need:

- A dashboard login with the **admin** or **technician** role (technician cannot change users).
- The charger's ID and password, entered on the Homes page or taken from the installer.
- A home linked to its FusionSolar station (Edit home, station search), with the grid meter
  picked on the Site limit tab when the station has more than one meter.
- A terminal with `curl` for the CSV exports, and a token:

```text
curl -s -X POST https://<server>/api/login -H "Content-Type: application/json" \
  -d "{\"username\":\"<user>\",\"password\":\"<password>\"}"
```

The answer contains `token`. Below, `$T` means that token and `$H` the home's ID (shown in
the address bar on the home's page).

Every test has a **proof** column. Keep the CSV files named by test ID and date in one folder;
the record sheet at the end lists what to write down.

## The Commissioning tab

Each home has a **Commissioning** tab (staff and technicians) that runs the two parts of this plan
from the dashboard, so most tests below can be read off the screen instead of the CSV.

![Commissioning tab: step 1 results and step 2 checks](images/web/commissioning.png)

**Step 1, OCPP commands.** One button per charger. It sends, in order: GetConfiguration,
ChangeConfiguration (HeartbeatInterval, set to the value the charger already has),
TriggerMessage for Heartbeat, StatusNotification and MeterValues, GetLocalListVersion,
SetChargingProfile (a test limit at the charger's maximum, profile 99), GetCompositeSchedule,
ClearChargingProfile (removes profile 99) and DataTransfer. Each row shows the reply, the time it
took and Pass, Check or Fail. Three more rows show whether the triggered Heartbeat,
StatusNotification and MeterValues actually came back from the charger within 8 seconds. A
charger that answers `NotSupported` to SetChargingProfile fails: load balancing cannot limit it.
The run covers tests O1, O4, O6, O11, O13 and L2 in one go; the rest need a real card or cable.

**Step 2, load balancing.** Refreshes every 10 seconds while you watch. The checks list is:
site limit on, home linked to its meter, api_solar reachable, meter reading fresh (under 6
minutes), building load known, controller sharing from the meter, a control round in the last
2 minutes, then per charger: online, reports its power, accepted its limit, stays under its
limit, supply phase set when phase limits are on; then the predictive state, meter history, live
limit not above the predicted one, and no warnings. Under it, every number of the round (mode,
meter reading and age, building, cushion, spare, reserve, cars now, floor), each charger's
measured power, asked and applied limit and expiry, and the predictive table per phase. The
"Download rounds CSV" button saves the same rounds file as the curl command below.

## The CSV exports

Any of these three lists downloads as CSV when `format=csv` is added. Excel opens them.

| What | Command | One row is |
|---|---|---|
| Load control rounds | `curl -s -H "Authorization: Bearer $T" "https://<server>/api/homes/$H/load/history?format=csv&limit=1000" -o load-$H.csv` | One charger in one control round: time, mode, building kW, cushion, spare, reserve, the charger's requested and applied limit, its measured power, charging and paused flags, the predictive state and the predictive limit, alerts |
| Sessions | `curl -s -H "Authorization: Bearer $T" "https://<server>/api/sessions?format=csv&homeId=$H&limit=500" -o sessions-$H.csv` | One charging session: charger, card, start, stop, energy, amount, stop reason |
| OCPP messages | `curl -s -H "Authorization: Bearer $T" "https://<server>/api/chargers/<charger id>/messages?format=csv&limit=500" -o ocpp-<charger id>.csv` | One OCPP message in either direction with its full payload (kept 14 days) |

`limit` goes up to 1000 for rounds (about 8 hours at one round per 30 s) and 500 for the
others; pull the file once per test, straight after it. Rounds are kept 14 days.

Columns of the rounds file worth knowing:

| Column | Meaning |
|---|---|
| `mode` | `active` (budget from the meter), `no reading`, `stale`, `stale chargers` (fallback), `off` |
| `buildingKw` | Grid import at the meter's time minus the chargers' power at that time |
| `cushionKw` | Reserve for the house getting busier before the next reading (at least the minimum) |
| `spareKw` | Site limit minus building minus cushion, before offline reserves |
| `reserveKw` | Kept for chargers that are offline |
| `requestedKw` / `limitKw` | What the round asked the charger to hold, and the limit now valid on it (the floor when nothing newer was accepted) |
| `nowKw` | The charger's own latest power reading |
| `paused` | Charging but given 0, because its minimum did not fit |
| `predictiveState` / `predictiveKw` | What the shadow predictive controller would have done (PREDICTIVE, DEGRADED, FALLBACK, DISABLED) |

## Part 1: OCPP

Settings on the charger are read and changed on the charger's page, "Settings on the charger".
Server settings are in `backend/.env` on the server and need a restart.

| ID | Test | Parameter and values | Expected | Proof |
|---|---|---|---|---|
| O1 | Connect with the right password | Charger OCPP URL `wss://<server>/ocpp/<id>`, Basic Auth = ID and password | Chargers page shows it online within a minute; a BootNotification with `status: Accepted` in the messages | OCPP CSV: BootNotification and its reply |
| O2 | Wrong password | Change the password on the charger only | Stays offline; the server log shows a 401 with the charger's IP; nothing in the messages list | Server log line (`docker compose logs cpms`) |
| O3 | Unknown ID | A charger ID not yet created | Appears under Pending chargers on the Homes page with vendor, model, serial; BootNotification answered `Pending` | OCPP CSV after approval, screenshot of the pending row |
| O4 | Heartbeat interval | `.env` `OCPP_HEARTBEAT_INTERVAL` = 60 (default), then 30, restart, reboot the charger | BootNotification reply carries `interval`; Heartbeat messages arrive at that spacing; the charger's `HeartbeatInterval` setting shows the same value | OCPP CSV: time gaps between Heartbeat rows |
| O5 | Offline detection | Pull the charger's network cable | Shows offline within about a minute (the 30 s socket ping); an "offline" alert appears; back online after reconnecting with a new BootNotification | Alerts page, OCPP CSV |
| O6 | Status changes | Plug in, start, stop, unplug | StatusNotification rows: Preparing, Charging, Finishing, Available; the Chargers page colour follows | OCPP CSV |
| O7 | Card accepted | A card on the home's Cards page, status Accepted | Authorize answered `Accepted`; a session starts | OCPP CSV, sessions CSV |
| O8 | Card blocked | Set the same card to Blocked | Authorize answered `Blocked`; no session | OCPP CSV |
| O9 | Unknown card | A card not on any list, home setting "any card can start charging" off | Authorize answered `Invalid` | OCPP CSV |
| O10 | Any card | Same card, setting on | Accepted | OCPP CSV |
| O11 | Card list on the charger | Add or block a card, wait 30 s | GetLocalListVersion then SendLocalList with `updateType: Full` in the messages; the charger answers Accepted. A charger answering `-1` has no local list (note it) | OCPP CSV |
| O12 | Card works offline | Cable out, tap a listed card | Charging starts; after reconnect the StartTransaction arrives late and one session appears, not two | Sessions CSV (one row), OCPP CSV |
| O13 | Meter values | `MeterValueSampleInterval` = 10, then 30 | MeterValues rows at that spacing; each has `Power.Active.Import` and `Energy.Active.Import.Register`; the charger page shows live kW | OCPP CSV |
| O14 | Meter values content | `MeterValuesSampledData` must include `Power.Active.Import` | If removed, the Site limit tab reports "stale chargers" during charging and the rounds use the fallback | Rounds CSV: `mode` = `stale chargers` |
| O15 | Session energy and cost | Charge for 15 minutes with a tariff set on the home | Session row energy equals the meter register difference in kWh; amount equals energy × tariff | Sessions CSV, OCPP CSV (meterStart, meterStop) |
| O16 | Remote stop | Stop from the dashboard | RemoteStopTransaction accepted; StopTransaction with reason `Remote` | OCPP CSV, sessions CSV (stopReason) |
| O17 | Command to an offline charger | Charger offline, send Reset | The command waits as pending for 5 minutes (`CMD_PENDING_TTL_S`), then is dropped; the charger page says so | Charger page command list |
| O18 | Command timeout | A charger that answers nothing (or 20 s of no reply) | After `COMMAND_REPLY_TIMEOUT_S` the command shows "no reply" | Charger page command list |
| O19 | Message retention | `.env` `MSG_RETENTION_DAYS` = 14 | Oldest message in the list is at most 14 days old after the hourly prune | OCPP CSV (oldest `ts`) |
| O20 | Reboot keeps the floor | Site limit on, reboot the charger | After BootNotification a SetChargingProfile (profile 30, no duration) is sent again | OCPP CSV |

## Part 2: load management

All settings are on the home's Site limit tab (or `POST /api/homes/$H/load`). The ranges the
server accepts:

| Setting | Default | Accepted | What it does |
|---|---|---|---|
| `enabled` | off | on/off | Turns the controller on; needs a site limit first |
| `siteLimitKw` | 0 | 0.1 to 10000 | The grid import the home must stay under |
| `fallbackKw` | 6 | 0 to site limit | What all chargers share when the meter is missing, and the permanent floor |
| `minCushionKw` | 2 | 0 to site limit | Smallest reserve for the house getting busier |
| `staleAfterMin` | 15 | 5 to 60 | A meter reading older than this means fallback |
| `chargerStaleAfterS` | 120 | 30 to 600 | A charging charger with no power reading newer than this means fallback |
| `rotationMin` | 5 | 1 to 60 | How long a car charges before a waiting car gets priority |
| `meterExportPositive` | on | on/off | Huawei meters count export as positive; off only if a meter is wired the other way |
| `phaseLimitsKw` | none | L1, L2, L3 each 0.1 to 10000 | Per-phase limits; single-phase chargers then need a supply phase |
| `chargerPhaseMap` | none | charger → L1/L2/L3 | Which phase a single-phase charger is wired to |

Formulas and a worked example are in the backend guide, "Site load management". For the
expected numbers below use: minimum per car 1.4 kW (single-phase) or 4.2 kW (three-phase);
amps = kW × 1000 / (230 × phases).

| ID | Test | Parameter and values | Expected | Proof |
|---|---|---|---|---|
| L1 | Cannot enable without a limit | `enabled` on, `siteLimitKw` 0 | Save refused: "site limit: more than 0" | Screenshot |
| L2 | Floor on enable | `siteLimitKw` 20, `fallbackKw` 6, one charger | SetChargingProfile id 30, stack 1, no duration, 8.6 A (6 kW ÷ 3 phases, rounded down) | OCPP CSV |
| L3 | No reading yet | As L2, meter not linked | `mode` = `no reading`; expiring limit (id 31, duration 90 s) also at the fallback | Rounds CSV, OCPP CSV |
| L4 | Active budget | Link the meter; car charging at about 7 kW; house load steady | `mode` = `active`; `buildingKw` ≈ meter import minus `nowKw`; `spareKw` = 20 − building − cushion; the charger's limit rises by 1 kW per round towards that | Rounds CSV: a staircase in `limitKw` |
| L5 | Cushion minimum | `minCushionKw` 2, then 4 | `cushionKw` never below the setting; budget falls by the difference | Rounds CSV |
| L6 | Cushion from history | Switch on a 3 kW load in the house (kettle, air-con) for a few minutes | `buildingKw` rises at the next meter reading; `cushionKw` becomes at least 3 for the next hour; the car's limit drops at once (no staircase down) | Rounds CSV: `limitKw` falls in one round |
| L7 | Fast down, slow up | After L6, switch the load off | Limit climbs back 1 kW per round | Rounds CSV |
| L8 | Stale reading | Unplug the FusionSolar logger, or set `staleAfterMin` 5 and wait 6 minutes | `mode` = `stale`; chargers share `fallbackKw`; alert "Load control is using fallback: stale" | Rounds CSV, Alerts page |
| L9 | Stale charger | Set `MeterValueSampleInterval` to 300 on the charger, `chargerStaleAfterS` 60, charge | `mode` = `stale chargers`; alert names the charger; limit capped at the fallback | Rounds CSV |
| L10 | Offline charger reserve | Two chargers, one offline | `reserveKw` = the offline charger's floor (or its last limit if still valid); the online car gets `spare − reserve` | Rounds CSV |
| L11 | Two cars, enough budget | Budget 8 kW, cars A (3-phase) and C (1-phase) | Minimums first (4.2 + 1.4), the rest split equally: A 5.4 kW, C 2.6 kW | Rounds CSV, OCPP CSV (amps 7.8 and 11.3) |
| L12 | Two cars, not enough | Lower `siteLimitKw` until the budget is about 5 kW | The first car keeps its minimum, the other shows `paused` = true with limit 0 | Rounds CSV |
| L13 | Rotation | As L12, `rotationMin` 2 | After 2 minutes the paused car gets its turn and the other is paused | Rounds CSV: `paused` swaps between the chargers |
| L14 | Site limit raised | `siteLimitKw` 20 → 30 | Spare rises by 10; limits climb 1 kW per round | Rounds CSV |
| L15 | Site limit lowered | 30 → 15 | Limits cut in the next round | Rounds CSV |
| L16 | Limit expires | Stop the server for 2 minutes (`docker compose stop cpms`) during charging | The charger falls back to the floor (8.6 A for a 6 kW fallback) once the 90 s limit expires; it never charges unlimited | Charger's own display, OCPP CSV after restart |
| L17 | Charger refuses the limit | A charger that answers `Rejected` to SetChargingProfile | Alert "did not accept"; `mode` stays but that charger is excluded; `predictiveState` = FALLBACK | Rounds CSV, Alerts page |
| L18 | Meter sign | Solar exporting at midday, `meterExportPositive` on | Site limit tab shows grid export (negative import) and the full budget; with the setting off the same reading shows as import and the budget shrinks (wrong) | Screenshot of the smart meter table both ways |
| L19 | Phase limits | `phaseLimitsKw` L1 9, L2 9, L3 9; a single-phase charger mapped to L1 | The single-phase car is limited by L1 alone; the three-phase car by the lowest phase | Rounds CSV, Site limit tab phase table |
| L20 | Phase map missing | Phase limits set, single-phase charger with no phase | `predictiveState` = DISABLED with reason "no supply phase set" | Rounds CSV |
| L21 | Turn off | `enabled` off | Limits cleared (ClearChargingProfile for ids 30 and 31); `mode` = `off`; the charger charges at its own maximum | OCPP CSV |

### Predictive check (shadow mode, no effect on the charger)

| ID | Test | Expected | Proof |
|---|---|---|---|
| P1 | Fresh reading | `predictiveState` = PREDICTIVE while the meter reading is under 6 minutes old; `predictiveKw` close to `limitKw` once the live limit has climbed | Rounds CSV |
| P2 | Late reading | Between 6 and 10 minutes: DEGRADED, `predictiveKw` never above the live limit | Rounds CSV |
| P3 | No reading for 10 minutes | FALLBACK, `predictiveKw` = the floor share | Rounds CSV |
| P4 | History | After the first hour the Site limit tab shows "history: N readings" from api_solar; with the api_solar update not deployed it says so | Screenshot |

## Record sheet

For each test, note: test ID, date and time, charger ID, home, who ran it, the parameter value
set, what happened, pass or fail, and the CSV file name. A test passes only when the expected
column values are in the CSV, not only when the dashboard looked right.

| Test | Date | Charger | Value set | Result | Pass | CSV |
|---|---|---|---|---|---|---|
| | | | | | | |
