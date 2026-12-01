# SolGrid Project Report, June to November 2026

Written 16 November 2026. Covers all work on SolGrid from the first commit on 21 June 2026 to today: 99 commits over five months.

## Summary

SolGrid is a charge point management system (CPMS) for home EV chargers. It talks to chargers over OCPP 1.6J, keeps each house under its electricity limit using the house's smart meter, and gives three groups of people their own view: office staff, technicians and homeowners.

The project went through three designs:

1. **June: a Raspberry Pi in each house** ran a small CPMS for one charger.
2. **October: a central server for many homes**, with the Pi in each house still between the charger and the server.
3. **November: no Pi.** Chargers connect straight to the central server, and the server does load balancing from the smart meter data.

The third design runs in production at `https://cpms.hafizitech.cloud` since 10 November 2026. On 13 November it was tested with a real charger and car at home 1. Load balancing worked, and three faults were found and fixed.

| Area | Status today |
|---|---|
| Chargers connect directly to the server | Live |
| Load balancing from the smart meter (site limit) | Live, tested on a real charger. Home 1 must be linked to the right meter. |
| Predictive check | Live in shadow mode. It reports, it does not control. |
| Staff dashboard: overview, chargers, alerts, homes, users, activity | Live |
| Commissioning tab for new installs | Live |
| Homeowner Android app 0.2.0 | Installed on a test phone 9 November |
| Charging goals and tariffs | Live. Push notifications are off until Firebase is set up. |
| Documentation | 9 guides, 5 also in Word |

## Phase 1: Raspberry Pi in the house (21 to 26 June)

The first version ran on a Raspberry Pi next to one charger.

- OCPP 1.6 server with PostgreSQL, later moved to SQLite on the Pi.
- A phone-friendly web page for one charger: start, stop, live power, and the limit in force.
- A Control page with the full OCPP 1.6 command set, the last reply from the charger, live L1/L2/L3 meters and a system log.
- Charging profiles that survive a charger restart.
- Car profiles: named charging presets per car, with an optional daily or one-time schedule.
- A solar tab, and an MQTT bridge for remote monitoring.
- A charger simulator for testing without hardware.

Faults fixed in this phase: transaction IDs too large for the charger, wrong power readings from MeterValues, and two charging profiles that clashed.

## Phase 2: one server for many homes (12 to 29 October)

The server became the centre, with each Pi signing in for its house's chargers.

- Multi-home CPMS on PostgreSQL, with a dashboard for every home.
- Deployed with Docker Compose, PostgreSQL, Mosquitto and daily backups, behind nginx with HTTPS.
- Fixed roles with permissions (admin, staff, technician, viewer, homeowner), plus API keys.
- Email, app sign-up with a home join code, and password reset by email.
- Technician tools: set up a new Pi by its Lee number, a single-use VPN key from Headscale, Pi access over Bluetooth, a site list with VPN status, and a web terminal into a Pi for super admins.
- Charging cards kept in sync on every charger in a home.
- Power limits in amps, never below 6 A per phase, the lowest current a car accepts.
- Solar limit that expires after 15 minutes and is renewed every 5 minutes, so a lost server never leaves a stale limit.

## Phase 3: no Pi, chargers connect directly (5 to 16 November)

### 5 and 6 November: the new design

- Chargers connect straight to the server. Unknown chargers wait in a list until staff approve them into a home.
- **Site limit (dynamic load balancing)** replaces solar control. The server reads the house's smart meter and keeps the house under its limit by setting each charger's current.
- Smart meter readings come through the company's api_solar service, not from Huawei directly. Each home is linked to its FusionSolar station and smart meter.
- Charger page: the settings stored on the charger, read live and changed from the web.
- Security review of the new charger and meter code, with fixes. A malformed web address that could crash the server was fixed.
- Dashboard design review (antislop audit): 15 findings, all fixed. Dashboard rearranged to one panel per job, full width, with a live picture of the charger and car.
- Phone apps already in use could not sign in after the change. Fixed the same day.

### 9 and 10 November: reliable load control, operations dashboard, homeowner app, production

- **Load control made reliable on delayed meter data.** Huawei meter readings arrive about 5 minutes late. The controller now pairs each meter reading with the car's power at the moment of the reading, handles missing or old data, holds a cushion for loads that switch on between readings, and drops chargers to a safe fallback when data is too old.
- **Predictive check** in shadow mode: it predicts the house load from 14 days of meter history and flags when the live controller allows more than the prediction.
- **Operations dashboard for staff:** overview with counts and power graphs, all chargers with filters, and central alerts that can be acknowledged and assigned.
- **Homeowner features:** charging windows, acknowledgements, an inbox, preferences and CSV export. Android app 0.2.0 installed on a test phone on 9 November.
- **Production.** On 10 November the predictive check went live first. The same evening production was switched to run this project as it is, replacing an older separate copy. Backups and rollback images were kept.
- Charger settings page: a plain description for every OCPP 1.6 key.
- Edit home: pick the FusionSolar station from a search.

### 11 and 12 November: commissioning and documentation

- Smart meter table per phase, with the meter's own value and import or export.
- **Charging goals:** charge until a set kWh, or be ready by a set time, with flat or off-peak tariffs. Push notifications are built but off until Firebase is set up.
- CSV download for load history, sessions and OCPP messages.
- **Commissioning tab:** runs every OCPP command SolGrid uses against a charger and gives a verdict for each, then checks every load balancing value while a car charges. Each command's full reply opens under its row.
- Documentation written: system guide, backend guide, load management, backend logic, operations dashboard, charging goals, web app guide with screenshots, homeowner app, and a test plan for OCPP and load balancing. Charging goals, backend guide, web app guide and test plan also in Word.

### 13 November: real charger test

Tested at home 1 with charger E1W125K100097 (X-Miles, 3-phase, 22 kW) and a real car. Full details are in [TEST_REPORT_2026-11-13](TEST_REPORT_2026-11-13.md).

| Check | Result |
|---|---|
| OCPP commands | 13 of 13 pass |
| Server sends limits, charger accepts | Pass. Every 30 s, accepted in 0.5 to 1.5 s. |
| Car follows a cut | Pass. Within 6 s. |
| Power comes back after a cut | Pass. 1 kW per round. |
| Fallback when meter data is missing | Pass |
| House meter sees the charger | Not tested. Home 1 was linked to another house's meter. |

Faults found and fixed:

1. A zero power reading sent outside a charging session went stale after 2 minutes and pushed the home to its fallback. Fixed in code (`0e437d5`).
2. An old 14.5 A session limit from 6 November was re-sent on every boot and held the car at 13 A. Cleared.
3. The charger's firmware reports its limit in watts for one phase only, so "Check current limit" showed a third of the real figure. SolGrid now asks in amps and works out kW (`0dc0450`).

The car, a Proton e.MAS 7 rated for 16 A per phase (11 kW), stopped at about 14 A per phase (9.8 to 10.3 kW), even when the charger allowed 26.8 A. SolGrid is not limiting it; the cause is in the car or the charger's own settings.

### 16 November: change password

A **Change password** button was added to the sidebar of the web app, for every signed-in person including the admin. Other sign-ins end when the password changes.

## How it was checked

- Automated backend tests on a throwaway database: 108 of 108 passed on 13 November. Each fault fix has a test that fails without it.
- Browser checks of the operations dashboard and site limit pages at phone, tablet and desktop widths.
- Each deploy to production keeps the previous image for rollback, and is followed by a health check and a check that the new page is served.
- Real charger and car test on 13 November.

## What is left to do

1. **Link home 1 to the right smart meter**, the one at the house where the charger is installed, then repeat the site limit test.
2. **Change the admin password** with the new button. The current one has been shared in a chat.
3. **Meter report with the car's limit:** a CSV of every meter reading with the car's current limit next to it. Asked for, not built yet. Load history does not store the raw meter values today, so this starts from the day it is built.
4. **Decide on a session limit** for the home 1 charger. The old one was removed.
5. **Find what holds the car at 14 A.** The Proton e.MAS 7 takes 16 A per phase, 11 kW. Check the car's AC current setting, then the charger's installer app.
6. **Set up Firebase** to turn on push notifications.
7. **Test on hardware:** what the charger does when the server is offline for a long time, and offline card charging.
8. **Technicians approving new chargers from the app** has been discussed but not built.

## Where things are

| What | Where |
|---|---|
| Live system | `https://cpms.hafizitech.cloud`, server `ocpp-prod` |
| Source code | `solgrid_standalone`, branch `feature/solgrid-standalone` |
| Guides | `docs/` folder: SYSTEM_GUIDE, BACKEND_GUIDE, LOAD_MANAGEMENT, OPERATIONS_DASHBOARD, CHARGING_GOALS, WEB_APP_GUIDE, TEST_PLAN, HOMEOWNER_APP |
| Deploy and test records | PREDICTIVE_DEPLOY_20261110, HOMEOWNER_APP_UPGRADE_20261109, TEST_REPORT_2026-11-13 |
| Rollback | Previous image kept as `solgrid-cpms:pre-pwd-20261116` |
