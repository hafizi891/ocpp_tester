# Predictive check deployed to the live CPMS, 10 November 2026

## Update, 13:17 UTC: production now runs this project as is

A second release the same evening replaced the ported build below with this project at commit
`d832be8`. Production had been built from commit `3c8b804` (plus the 9 Nov homeowner patch), so
these commits reached it for the first time: `1d8314a` (one panel per job), `08540e2` (full width,
charger picture), `0840f74` (cards for one charger per home), `f1905c5` and `2403646` (smart meter
through api_solar, home linked to its station), `8efc590` (charger settings page), `2efd40e`
(activity filters, live meter), `0a5e100` (chargers known by ID), and the operations dashboard.

- Checked first: every line production had over `3c8b804` is in this project (two lines differed
  only in spacing), and production's frontend was exactly `3c8b804`.
- Meter readings: production's direct Huawei reader is replaced by api_solar. Production's `.env`
  had no FusionSolar settings, so nothing was reading meters before. **api_solar is not configured
  yet**: add `API_SOLAR_URL`, `API_SOLAR_EMAIL` and `API_SOLAR_PASSWORD` to
  `~/solgrid/deploy/.env`, then `docker compose up -d --no-build cpms`.
- `~/solgrid/deploy/docker-compose.yml` now passes the `API_SOLAR_*` settings instead of
  `FUSIONSOLAR_*`; `.env.example` updated to match. Migration `013_home_station.sql` applied.
- Verified: 99 of 99 tests on the shipped commit; after deploy the container is healthy with no
  restarts, public health `{"ok":true,"chargersOnline":1}`, the served dashboard is the new build,
  and signed-in reads of homes, chargers, operations, power graph, charger page, site limit and
  activity all answer 200.
- Image `solgrid-cpms:full-20261110` (also `latest`), built from the full Dockerfile on the server.
  Roll back to the ported build: `docker tag solgrid-cpms:pre-full-20261110 solgrid-cpms:latest`,
  restore `docker-compose.yml.before`, then `docker compose up -d --no-build cpms`. Backups (database,
  previous source, compose file) are in `~/solgrid-upgrade-backups/full-20261110/`.
- `~/solgrid-src` on the server is now this commit.

The rest of this document describes the first release (the ported build).

The live CPMS (`https://cpms.hafizitech.cloud`, server `ocpp-prod`) now runs the reliable load
controller from this project and the predictive check in shadow mode. Deployed 12:45 UTC
(20:45 Malaysia time), with no charging session active.

## What changed on production

Production keeps its own source, which differs from this project: it reads Huawei FusionSolar
directly (`ocpp/fusionSolar.js`) instead of api_solar, and its dashboard is the older layout. The
release was ported onto the live source, not built from this project.

- Load manager replaced by this project's version, with production's FusionSolar settings kept
  (`fusionMeterId`, `fusionDevTypeId`, `fusionUnit`, `fusionExportPositive`).
- Migration `014_load_runtime.sql` (runtime state and 14-day control history), `db/load.js`,
  `GET /api/homes/:id/load/history`.
- Idle chargers count as 0 kW (`ocpp/hub.js`).
- `ocpp/predictive.js`: the shadow check. It sends nothing to chargers. Production has no
  `/meters/history` source, so its reserve uses the readings since the server started (up to an
  hour).
- FusionSolar power sensors (type 47) now pass L1/L2/L3 when `active_power_a/b/c` add up to the
  total. Readings still count as "now": the Huawei API gives no measuring time.
- Site limit page: names for the new modes, the controller's warnings, and the Predictive check
  section. The page no longer turns the phase settings into text when saving: without that fix,
  saving the site limit from the page would fail with the new controller.
- Shutdown waits for the load manager to save.

At deploy time production had one home, one charger and **no home with the site limit on**, so
charger control did not change. It changes when someone turns the site limit on for a home.

## Verification

- Production-compatible backend suite: 91 of 91 passed (the live suite plus the load reliability
  and predictive tests; one end-to-end test updated for intended changes: limits rounded down,
  readings matched at the meter time).
- Browser check of the ported page: predictive section, phase table, predicted vs live, saving
  the site limit, 375/768/1280 px without overflow, visible keyboard focus, no browser errors.
- After deploy: container healthy, no restarts, migration 014 recorded, public health
  `{"ok":true,"chargersOnline":1}`, the served dashboard is the tested build, load routes answer
  401 without a login.

## Recovery

- New image: `solgrid-cpms:predictive-20261110` (also `latest`), built as a thin layer on the
  previous image because the server disk was 94% full.
- Previous image: `solgrid-cpms:pre-predictive-20261110`
  (`sha256:6bfa0bfbf5733b8709975566c69fb40783d2bb4d4e8c663ba8a36f072320150b`).
- Backups on the server in `~/solgrid-upgrade-backups/predictive-20261110/`: database dump
  (`cpms.dump`), `~/solgrid-src` before the change, and the release packages.
- Roll back: `docker tag solgrid-cpms:pre-predictive-20261110 solgrid-cpms:latest`, then
  `cd ~/solgrid/deploy && docker compose up -d --no-build cpms`. The new tables from migration 014
  are unused by the old image and can stay.
- The ported source, release packages and test log are kept locally in
  `C:\Users\hafiz\Documents\RaspberryPi_AllScript\.scratch\solgrid-predictive\`. `~/solgrid-src`
  on the server now matches what runs.

## Still open

- The server disk is 94% full (about 640 MB free). Old images (`before-solar-removal`,
  `before-security-fixes`) could be removed after checking they are no longer needed.
- api_solar `/meters/history` is written but not deployed, and production does not use api_solar.
