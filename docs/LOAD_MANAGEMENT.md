# SolGrid load management

Updated 30 November 2026 (Asia/Kuala_Lumpur).

Requirements for charger-only homes: [BRS — SolGrid CPMS](https://claude.ai/artifact/47cB3YuUg6jQhfX79dFfjR) and [BRS — SolGrid PWA](https://claude.ai/artifact/Q4s8cGwA24hkezTMYU97n2).

This note describes the standalone server in `C:\Users\hafiz\Desktop\solgrid_standalone`. It supersedes the earlier load-controller shortcuts for this repository. It does not describe the older Raspberry Pi CPMS or the separate EV Charger CPMS build.

## What changed

| Area | Implemented behaviour |
|---|---|
| Charger replies | Floor and live profiles count as accepted only after an OCPP `Accepted` response. Rejections and timeouts create warnings and retry on later rounds. |
| Actual consumption | Fresh measured consumption more than 0.5 kW above the accepted limit after 30 seconds creates a critical "not following" alert and blocks increases. Since 30 November 2026 that extra draw is also taken out of the budget the other chargers share, so the site stays under its limit. With one charger per home there is no one to take it from: the alert is the only response, and the session is not stopped automatically. Acceptance alone does not prove physical enforcement. |
| Allocation transfers | Reductions finish before increases. Another charger waits while the reduced charger's last measured consumption remains above the new limit. Offline chargers retain a reservation for their last unexpired limit or floor; an unknown floor reserves the configured charger maximum. |
| Historical EV power | Timestamped OCPP power samples are matched at or before the building meter's own timestamp. A sample after that time is never used. Old or missing history selects fallback. Batched and out-of-order OCPP power samples are supported. |
| Persistence | `load_runtime` stores one hour of recent readings, power samples, accepted allocations, fallback rates, waiting priorities and pending cleanup. `load_history` stores control rounds for 14 days. Runtime snapshots are saved each completed round and on graceful shutdown. A hard crash can lose samples since the last snapshot. |
| Freshness | Active chargers with power readings older than `chargerStaleAfterS` restrict the shared budget to the lower of the calculated budget and fallback. Offline reservations are deducted afterwards. |
| Fairness | Waiting sessions move ahead after a running session's configured sharing turn. The default turn is five minutes. |
| Reconnect cleanup | Disabling sharing records cleanup work, including offline chargers. Removal retries on reconnect, boot and periodic rounds until the charger accepts it or reports the profile unknown. |
| Power conversion | Amp limits round down. Single-phase cars on three-phase chargers retain the configured circuit's amp ceiling. Repeated early rounds cannot add multiple 1 kW upward steps inside one control interval. |
| Trend reserve | Optional `predictBuilding` extrapolates a recent upward building-load trend through the meter delay. Falling trends do not grant extra power. It defaults off. |
| Phase limits | Optional L1/L2/L3 limits constrain allocation with phase-resolved grid readings. Single-phase cars require a supply-phase mapping. Missing data pauses live allocation. |
| Operator visibility | The Site limit tab shows requested and accepted limits, measured power, warnings, pending offline cleanup, advanced settings and recent control history. Alert and recovery transitions are written to the activity log. |

## How the budget works

```text
background at meter time = grid import - EV power at the same time
cushion = max(configured minimum, largest observed rise over the delay horizon)
available = max(0, site limit - estimated background - cushion)
online budget = max(0, available - offline charger reservations - draw above accepted limits)
```

The cushion horizon is at least five minutes and grows with the latest reading's age. Negative grid import represents export. With no usable reading, the configured fallback is used instead. Fallback is a commissioned allowance; the software cannot infer that it is suitable for every possible building load.

An upward step is at most 1 kW per configured control interval, except that resuming a paused car may jump directly to its minimum charging current. A downward step is immediate when the round runs. Live profiles expire after three control intervals; the permanent lower-stack fallback remains.

## Settings and defaults

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Enable site sharing. |
| `siteLimitKw` | `0` | Total grid-import budget; must be set before enabling. |
| `fallbackKw` | `6` | Combined fallback allowance across the home's chargers. |
| `minCushionKw` | `2` | Minimum reserve for changing background load. |
| `staleAfterMin` | `15` | Maximum building-meter reading age. |
| `chargerStaleAfterS` | `120` | Maximum age of active charger power readings. |
| `rotationMin` | `5` | Sharing turn before waiting cars get priority. |
| `predictBuilding` | `false` | Add a reserve for the recent upward trend. |
| `phaseLimitsKw` | `null` | Optional object containing positive `L1`, `L2`, `L3` limits in kW. |
| `chargerPhaseMap` | `{}` | Charger ID to `L1`, `L2` or `L3`, for a single-phase car's actual supply wiring. |

Settings are available in the Site limit tab. Phase wiring controls appear for online chargers after a control round. Integrations can also configure them through `POST /api/homes/:id/load`.

## Phase readings

**Meter direction.** Huawei power sensors count power fed into the grid as positive, so by default SolGrid takes grid import as the negative of api_solar's `active_power_w` (load setting `meterExportPositive`, default on; settable through the API for a meter that counts import as positive). The meter's counters cannot confirm it: api_solar names them by the opposite assumption. The Site limit page shows the meter's own value and Import/Export for the total and each phase. Every home linked to a station is read every minute, with the site limit on or off; with it off the reading is only shown.

The api_solar integration passes L1/L2/L3 grid power (its `phases.a/b/c.active_power_w`) along with the total, but only when the three add up to the total within 0.3 kW. Otherwise the reading is total-only, and the Smart meter line on the Site limit page says "no usable phase readings". A gateway can also supply phase readings:

```json
{
  "watts": 12000,
  "at": "2026-11-08T14:00:00+08:00",
  "phaseKw": { "L1": 5, "L2": 4, "L3": 3 }
}
```

Post to `/api/homes/:id/load/reading` using the home's meter key. The example timestamp must be replaced with the actual measurement time. Phase values are in kW and must sum to the total within 0.3 kW.

Phase allocation deliberately retains historical EV consumption in the phase background because the controller does not yet store EV power separately for each supply phase. This under-allocates rather than crediting consumption to the wrong phase. Each phase gets a cushion based on its own observed grid-power rises. Three-phase cars are budgeted equally across phases; single-phase cars use the configured supply-phase map.

## Predictive check (shadow mode)

Following the brief `predictive_ev_load_balancing.md` (rollout gate 3, shadow mode), every control round also works out what a per-phase predictive controller would do. **It sends nothing to the chargers.** The live controller above keeps control. The result is in `status.predictive` of `GET /api/homes/:id/load`, in each control-history row, and in the **Predictive check** panel on the Site limit page, where predicted limits sit next to the live ones.

- **History:** once an hour, SolGrid reads 14 days of the home's meter from api_solar `GET /meters/history?dev_id=&hours=336` (added to api_solar on 10 Nov 2026, in `routes/meters.js`). It subtracts the chargers' power at each reading time, using `charger_meter_samples` (also kept for 14 days). A charger with no sample within the charger freshness time counts as 0 kW (idle). Until api_solar is deployed with the endpoint, the panel says so and the reserve uses the last hour only.
- **Forecast:** persistence. The building load is assumed to stay at its latest time-matched level.
- **Reserve:** the biggest rise in building load over the reading's age (at least 5 minutes), measured in elapsed time across the whole history, and never below the smallest cushion. With phase limits, each phase gets its own reserve.
- **Budget:** site limit (and each phase limit) minus the building load, the reserve and what offline chargers may still draw. Cars share it as in the live controller. With phase limits, each car's share also comes out of every phase it draws from.
- **States**, from the brief's illustrative thresholds, measured from the meter's `collect_time`:

| State | When | What it would do |
|---|---|---|
| `PREDICTIVE` | Reading at most 6 min old, data complete | Share the budget |
| `DEGRADED` | Reading over 6 min old | Hold every limit, no increases |
| `FALLBACK` | No reading, over 10 min old, charger power at the reading time unknown, phase limits without phase data, or a charger refused or did not follow its limit | Safe fallback share |
| `DISABLED` | Site limit off, or phase limits on with an unmapped single-phase charger | Nothing |

Limits of this check: api_solar's `collect_time` is when Airflow polled Huawei, not the meter's own measurement time, so a reading can be up to about 10 minutes older than it looks. The phase power fields and their units are api_solar's mapping and have not been checked against a site. The 6 and 10 minute thresholds are the brief's examples, not validated values. Nothing here protects against instantaneous overload.

## History and alerts

- `GET /api/homes/:id/load` returns current status, accepted limits and warnings.
- `GET /api/homes/:id/load/history?limit=100` returns recent rounds, newest first. Limit is capped at 1,000. It requires `load.view` and access to the home. Meter keys cannot read history.
- The dashboard's **Show control history** button displays the latest 100 rounds.
- The activity log records `load.alert` when a fault begins and `load.recovered` when it clears. Repeated unchanged faults do not create an entry every round.
- These alerts are local dashboard, activity-log and server-log records. Email, SMS and push delivery are not implemented here.

## Verification

The backend tests use throwaway databases on the existing local PostgreSQL service. No production database or physical charger was used.

Results on 8 November 2026: **79/79 backend tests passed**, including **20 load-reliability tests**; the production frontend build passed; the headless browser check passed without page errors at 375, 768 and 1280 px. JavaScript syntax and Git whitespace checks passed.

```powershell
$env:TEST_DATABASE_ADMIN_URL = 'postgres://cpms:cpms@127.0.0.1:5434/postgres'
npm test --prefix backend
npm run build --prefix frontend
```

`backend/test/load-reliability.test.js` covers missing and out-of-order history, rejected commands, timeouts, stale power, offline reservations, failed reductions, upward rate limits, downward amp rounding, circuit limits, restart restoration, reconnect cleanup, phase constraints, trend reservation, fairness and alert transitions.

`backend/tools/check-load-ui.js` runs a headless browser against another disposable test server. Set `PLAYWRIGHT_MODULE_PATH` to an installed `playwright-core` module and optionally `CHROMIUM_PATH` to a Chromium executable. It exercises settings, phase readings, accepted-limit display, history refresh and retry, meter-key creation/copy/revocation, keyboard focus, 375/768/1280 px widths and disabling sharing. It does not install browser dependencies into the application.

## Deployment and remaining work

The new migration `014_load_runtime.sql` runs automatically at server startup. Rebuild the dashboard and deploy the updated backend together. These changes have not been deployed by this task.

Before enabling a real site's sharing, verify the site's settings and the target charger's behaviour with accepted, rejected and expired profiles; reconnects; loss of meter data; and single-phase versus three-phase cars. Physical behaviour, persistent profiles after an offline reboot and consumption response times still require hardware validation.

Delayed readings and an observed historical cushion cannot guarantee a hard instantaneous site limit under an unseen load jump. A local fast-meter control path is not implemented. Phase limits require actual phase data and correct wiring information; they cannot be inferred from total-only api_solar readings.

The mobile apps are outside this repository. Technician approval of pending chargers from the phone app remains a separate permissions and app-integration task, as described in `docs/APP_CHANGES.md`.

## Antislop delivery check

Mode: during, selected by the user for this work. Direction: the existing SolGrid navy/red operations interface, Space Grotesk readouts, Roboto body text, ENERGY 1 / RHYTHM 2 / MOTION 1. The accepted-limit table remains the operational focal point; warnings use the existing fault colour and advanced controls stay behind a native disclosure.

| Gate | Result and evidence |
|---|---|
| Hard gate | PASS for changed UI. Production build and real-API browser checks completed. New controls have labels and handlers; history has loading, empty and error states; keyboard focus was checked; page overflow was checked at 375, 768 and 1280 px. No fabricated claims, images, navigation or statistics were introduced. |
| Purpose gate | PASS. Existing colours and typography preserve product identity. Fault red marks actionable controller warnings. The table compares requested and accepted limits; the disclosure groups commissioning settings. No decorative effects or assets were added. |
| Liveliness | PASS within the existing operations design. Explicit 1/2/1 dials, prominent power readout, SolGrid typography, restrained brand accent and spacing between live status, settings and history. |
| Craftsmanship | PASS for changed controls. Browser actions covered save, phase controls, readings, history toggle/refresh/retry, meter keys and disabling. No browser errors were observed. The warning text/background contrast is 5.14:1; secondary text on white is 5.50:1, measured with the installed contrast checker. |

This check covers the changed load-control screen and does not claim a fresh accessibility audit of every existing screen.
