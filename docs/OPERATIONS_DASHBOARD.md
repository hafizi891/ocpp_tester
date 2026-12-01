# SolGrid operations dashboard

Updated 8 November 2026 (Asia/Kuala_Lumpur).

The standalone CPMS at `C:\Users\hafiz\Desktop\solgrid_standalone` now opens an operations overview for staff, technicians and viewers. Homeowners keep their existing home-focused experience. Existing home, charger, session, card, energy and site-limit pages remain available.

## Screens

| Screen | Functions |
|---|---|
| Overview | Clickable counts for available, charging, paused, occupied, unavailable, faulted and offline chargers; total open alerts and critical alerts; recent reported fleet power; today's session energy; active sessions. |
| Power graph | Choose a charger and a 1, 6 or 24 hour period. Plot recorded measured power with timestamp labels. Inspect the underlying readings in an accessible table. Missing history has an explicit empty state. |
| Weekly energy | Seven days of session energy for visible homes, grouped by session start date in Asia/Kuala_Lumpur. A data list provides the values without relying on the chart or mouse hover. |
| Meter readings | Selected charger's latest power and cumulative energy register; home's latest grid import; L1/L2/L3 voltage and current where reported; current meters against the configured circuit amp ceiling. Timestamps and freshness labels distinguish current readings from old values. |
| All chargers | Search by ID, name, home, manufacturer, model or firmware. Filter by home and operating state. View connector states, power age, accepted load limit, active sessions, last contact and firmware. Links open the existing detailed charger and site-sharing pages. |
| Alerts | Open/recovered filters, severity filter, detection time, acknowledgement and assignment to an authorised staff member or technician. Conditions recover automatically; acknowledgment does not clear an active fault. |
| Homes | Existing grouped home view, now labelled Homes. Its attention metric explicitly counts homes rather than chargers. |

The charger power chart and energy chart use recorded server data. The application does not add sample curves or invented readings when records are absent. Native current meters show only reported current; absent voltage/current is labelled not reported. Graph geometry resizes to preserve readable axis text at phone widths.

## Measurements and totals

- `powerAt` is the timestamp of the newest valid charger power sample. Old OCPP arrivals cannot overwrite a newer live power value.
- The operations service samples the newest fresh reading per charger every 30 seconds and whenever the operations snapshot is refreshed. Repeated refreshes do not duplicate a charger/timestamp pair.
- Raw charger graph samples are retained for 14 days. Graph requests select the latest sample in each time bucket, with at most approximately 240 points for the chosen period. Intermediate readings may not be recorded between collection rounds.
- A gap beyond the configured charger freshness threshold breaks the graph line. It is not drawn as zero consumption.
- Fleet power is the sum of recent reported power from connected, visible chargers. Coverage is shown as reporting chargers / total chargers; an incomplete fleet is not presented as a complete measurement.
- Today's energy counts energy from sessions started on the current local date of each home. The weekly chart uses Asia/Kuala_Lumpur for a common comparison. Neither metric splits an overnight session's energy across midnight. Active sessions can change an earlier start day's total.
- Power is kW; energy is kWh; current is A; voltage is V. The energy register is cumulative charger energy rather than the current session's energy.

## Incident lifecycle

The service detects offline chargers, charger-reported faults, stale power during an active session, and existing site-load warnings such as rejected profiles or missing building readings. A session older than ten minutes that currently reports no power while still in a charging state creates a check-the-car/charger warning; it does not claim the car has drawn zero throughout those ten minutes. Suspended connectors are classified as paused.

Open conditions retain their original detection time and acknowledgement/assignment across refreshes. Recovery sets a resolved timestamp. A recurrence creates a new incident, retaining the previous occurrence's history. Recovered incidents are displayed for seven days and retained for 30 days. There is no manual resolve action that can hide a condition still being reported.

The queue returns up to 500 recent incidents. Overview counts include every open incident in the caller's scope, including those outside that display limit. Alerts are dashboard records; external email/SMS/push delivery is not included.

## Access

Staff, technicians and viewers receive `operations.view`. Staff and technicians receive `alerts.manage`; super admins retain full access. Technicians see only assigned homes. Viewers cannot acknowledge or assign alerts. Homeowners and meter keys cannot open operations or query its graphs.

An assignee must be a staff member, super admin or technician with access to the incident's home. Assignment choices contain only relevant usernames, without account email addresses. All incident updates require a signed-in person and are recorded as `operations.alert_updated` in the audit log.

## API and database

| Endpoint | Purpose |
|---|---|
| `GET /api/operations` | Scoped homes, chargers, live load state, incidents, counts, weekly energy, totals and eligible assignees. |
| `GET /api/operations/power?chargerId=ID&hours=1` | Scoped measured power series. Hours must be 1, 6 or 24. |
| `POST /api/operations/alerts/:id` | Acknowledge using `{"acknowledge":true}`; assign using `{"assignedTo":"username"}`; unassign using `{"assignedTo":null}`. |

Migration `015_operations.sql` creates `operations_alerts` and `charger_meter_samples`, including the unique index that permits only one open occurrence of a condition. Migrations run automatically at backend startup. Deploy the updated backend and built frontend together. These changes have not been deployed by this task.

Main implementation: `backend/operations.js`, `backend/db/operations.js`, `backend/api/operations.js`, `frontend/src/pages/Operations.jsx`. The new routes use the existing permissions and home-scope checks.

## Verification

Results: **86/86 backend tests passed**, the production frontend build passed, and the operations browser check passed without page errors. Tests used disposable local databases and simulated chargers.

```powershell
$env:TEST_DATABASE_ADMIN_URL = 'postgres://cpms:cpms@127.0.0.1:5434/postgres'
npm test --prefix backend
npm run build --prefix frontend
```

`backend/test/operations.test.js` covers state classification, home isolation, measured-power persistence/deduplication, graph request limits, incident acknowledgment/assignment permissions, recovery/recurrence and central load warnings.

`backend/tools/check-operations-ui.js` uses an existing playwright-core installation selected by `PLAYWRIGHT_MODULE_PATH`, and optional `CHROMIUM_PATH`. It checks recorded graphs, three-phase meters, time-range buttons, data disclosures, empty history, charger selection/search/filtering, KPI links, alert actions, homes navigation, error retry, keyboard focus, and page overflow at 375/768/1440 px. Test screenshots are written to the OS temporary directory and are not production data.

## Antislop delivery gate

Mode: during, as selected by the user. Direction: the existing SolGrid operations interface, ENERGY 1 / RHYTHM 2 / MOTION 1. Navy represents primary navigation/control; teal marks measured energy; red and amber indicate faults/warnings. Typography and spacing follow the existing dashboard.

| Gate | Result and evidence |
|---|---|
| Hard gate | PASS for changed UI. Built and exercised against the real API using temporary test data. Functional controls, labels, loading/error/empty states, keyboard focus and three viewport widths verified. No decorative assets, invented values or unsupported product claims were added. |
| Purpose gate | PASS. Counts link to operating-state filters. The power and energy charts answer different questions; phase meters compare reported current with the configured circuit ceiling. Warnings use existing fault colours; detailed settings remain on the existing pages. |
| Liveliness | PASS. Explicit 1/2/1 dials; operational counts lead; power and daily-energy plots form the next reading level; phase measurements and incidents follow. Existing SolGrid brand, readout typography and restrained energy accent retained. |
| Craftsmanship | PASS for changed screens. Real API/browser flow, error retry, role/scope tests, responsive chart sizing and no browser errors. Measured contrast: teal on white 5.19:1; warning text on white 6.04:1; secondary text on raised surfaces 4.86:1. |

Physical charger enforcement and manufacturer-specific metering still require hardware validation. This delivery gate covers the new operations screens rather than a fresh audit of every existing screen.
