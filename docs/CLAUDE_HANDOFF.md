# SolGrid handoff to Claude

Saved 10 November 2026, Asia/Kuala_Lumpur.

## Start here

Workspace: `C:\Users\hafiz\Desktop\solgrid_standalone`. The user is handing this project to Claude. This handoff saves progress; it does not request another feature, production deployment or password reset.

1. Read this handoff and inspect `git status --short` before editing. The workspace contains substantial uncommitted work from more than one workstream.
2. Read the document relevant to the next user request using the references below. Inspect implementation before treating an older note as current behaviour.
3. Preserve the existing working files and ignored runtime configuration. Confirm the intended next task with the user's next instruction.

Base project HEAD at handoff: `0a5e100a8ef0101719dadbd173c507f14c4ba18b`. No project commit, push or merge was performed in this conversation. A separate temporary source-snapshot repository was created solely for diagram provenance.

## Project and user intent

SolGrid is a standalone Node.js/PostgreSQL OCPP 1.6J CPMS with a React dashboard. Chargers connect directly to a central server; the standalone design removes the home's Raspberry Pi dependency.

The user wanted:

- Review of the project and the Word reference `C:\Users\hafiz\Downloads\ev_load_management (1).docx`.
- Load-control reliability fixes for approximately five-minute-delayed Huawei meter observations.
- A practical CPMS dashboard with graphs, meter readings, charger filtering and central alerts.
- Plain-language diagrams and detailed documentation, including internet-loss behaviour.
- Progress and documentation saved in the existing Obsidian vault.

The most recent discussion explained the installer, staff approval and homeowner app setup flow. The user has not yet asked to implement a new onboarding wizard or expand technician approval permissions.

## Completed in this conversation

### Load management

The controller now tracks charger replies before recording accepted profiles; keeps timestamp-correct EV history; handles missing history and stale EV readings; persists runtime/control history; reserves offline allocations; retries cleanup after reconnect; rotates waiting cars; rounds amp caps down; and supports optional trend reserves and phase constraints. It checks measured power separately from acceptance and blocks increases on failed reductions/non-following conditions.

Key files: `backend/ocpp/loadManager.js`, `backend/ocpp/hub.js`, `backend/ocpp/meter.js`, `backend/db/load.js`, migration `014_load_runtime.sql`, `backend/test/load-reliability.test.js`, `backend/test/load.test.js` and the updated Site limit screen.

Important behaviour to preserve:

- Huawei total grid import is paired with EV power at the meter's measurement timestamp, not download time or current EV draw.
- Default control interval: 30 seconds. Live profile duration: three intervals, normally 90 seconds from its schedule start.
- Default building stale threshold: 15 minutes from measurement time. Default EV freshness: 120 seconds.
- The online fallback budget is shared among active cars, while the permanent fallback is divided across all registered chargers. A share below the model's 6 A minimum becomes a pause.
- Offline reserve uses the larger of the known floor and last unexpired accepted allocation; an unknown floor reserves the charger maximum.
- Expiry, fallback, offline RFID and profile persistence require actual charger support and hardware validation. Delayed meter data cannot prove a hard instantaneous building limit.

### Operations dashboard

Added the staff Overview, All chargers and Alerts routes. Includes state-count links, measured-power graphs for 1/6/24 hours, seven-day session-energy graph, timestamped charger/grid readings, phase voltage/current meters, search/state/home filtering, accepted-limit visibility and incident acknowledgement/assignment/recovery. Homeowner navigation remains separate.

Key files: `frontend/src/pages/Operations.jsx`, `frontend/src/App.jsx`, `frontend/src/styles.css`, `backend/operations.js`, `backend/api/operations.js`, `backend/db/operations.js`, migration `015_operations.sql`, permission updates and `backend/test/operations.test.js`.

Graph samples and control history are retained for 14 days. Resolved incidents are shown for seven days and retained for 30. New alert occurrences preserve earlier recovered occurrences. Staff/technicians manage incidents within their permitted home scope; viewers inspect only. Homeowners and meter keys cannot use staff operations endpoints.

### Documentation and diagram

| Read when | Document |
|---|---|
| Understanding the complete system | [System guide](SYSTEM_GUIDE.md): 19 numbered sections, worked delayed-meter examples, outage timelines, fallback distinctions, dashboard use, settings, APIs, retention and troubleshooting. |
| Reviewing load-control implementation | [Load management](LOAD_MANAGEMENT.md). |
| Reviewing fleet dashboard behaviour | [Operations dashboard](OPERATIONS_DASHBOARD.md). |
| Following measurements and commands | [Backend logic](BACKEND_LOGIC.md). |
| Updating native app integration | [App changes](APP_CHANGES.md), then inspect current routes because parts of this older document have drifted. |

Diagram source and verified standalone HTML: `.archify/architecture-solgrid-backend-20261108-180258/`. The final internet-loss revision uses `outage-review-2/` receipts and `outage-visual-check/` captures. Source, artifact and browser checks passed; updated desktop capture was inspected. There are three automatic crossover bridges, not additional semantic connections.

`frontend/dist/backend-logic.html` is only a convenience copy, served at `http://localhost:3001/backend-logic.html`. A frontend rebuild removes it. The original `.archify` artifact remains. The diagram snapshot predates the newer homeowner work below.

## Newer homeowner work found at handoff

These files appeared after the earlier work in this conversation. Preserve them and read their own reports before changing overlapping modules:

- [Homeowner features](HOMEOWNER_APP.md).
- [9 November upgrade/deployment record](HOMEOWNER_APP_UPGRADE_20261109.md).
- `backend/api/homeowner.js`, `backend/db/homeownerNotifications.js`, `backend/ocpp/planService.js`, `backend/ocpp/schedules.js`, migration `016_homeowner_features.sql`, and `backend/test/homeowner.test.js`.
- Changes also overlap `hub.js`, `profiles.js`, `homes.js`, `sites/commands.js`, `server.js` and test fixtures.

The newer documents report Android app 0.2.0/build 2, charging-window management, acknowledgement tracking, persistent homeowner inbox/preferences and CSV export. They also report a production-compatible deployment on 9 November that deliberately preserved production integrations and did not deploy the whole newer standalone office-dashboard/api_solar workstream.

Those deployment/device/test claims were read from the newer documents, not independently reproduced during this handoff. In particular, older statements that no mobile app/production changes exist are historical, not a current deployment inventory. The production-compatible bundle is documented under `.scratch/solgrid-homeowner/production-release/`; inspect its availability and contents before using it. A whole-workspace rebuild is not established as equivalent to that production release.

## Verification evidence

Last full backend run performed in this conversation: **86/86 passed**, with disposable databases on the local PostgreSQL service at port 5434. Production frontend build passed. Operations browser checks passed at 375/768/1440 px, including real-API graph data, phase meters, filters, incident actions, error retry and keyboard focus. The earlier Site limit browser check also passed.

Scripts: `backend/tools/check-operations-ui.js` and `backend/tools/check-load-ui.js`. They require an existing `playwright-core` through `PLAYWRIGHT_MODULE_PATH`, optionally `CHROMIUM_PATH`, and a test database URL. They do not add a browser dependency to the application.

The newer upgrade report separately records standalone, production-compatible and app test results. Those are different source/build contexts. The current combined dirty workspace was not freshly retested as part of this documentation-only handoff.

Use a throwaway test database, following `backend/test/helpers.js`. Do not mistake an older passing count for validation of changes made since that run.

## Runtime and credentials

On 8 November the local backend was launched as a hidden background Node process, serving the built dashboard at `http://localhost:3001`. Migrations 014/015 were applied to the existing local `cpms` database. An ignored `backend/.env` was created and the local admin login configured. Runtime credentials remain in that ignored configuration; passwords and tokens are omitted here and from Obsidian.

At handoff on 10 November, `GET http://localhost:3001/api/health` **timed out after three seconds**. Current runtime health is therefore unconfirmed. No service restart, database change or password reset was attempted during this handoff.

If the user requests local startup, check the current listener/process, PostgreSQL availability, configuration and `solgrid.out.log` / `solgrid.err.log` before starting another process. The earlier local PostgreSQL connection used port 5434; `.env.example` defaults may differ. The local process was loopback-only, not a publicly reachable service. Use the newer deployment record for production context.

## Installer and homeowner onboarding discussion

The current source supports this backend flow:

1. Office creates a home and assigns a technician, or creates the home while approving a pending charger.
2. Installer uses the charger's own supported setup method to configure its network and OCPP URL/ID/password.
3. Unknown chargers appear under Homes → New chargers waiting. Staff approve into the correct home; the charger keeps its submitted password and reconnects.
4. Homeowner joins using the home join code, username/password and email verification, provided SMTP and the app screens support the flow. Alternatively, staff create an account linked to the home.
5. Homeowner registers their card through the existing own-card API, then the installer/customer verify charging, stopping and measurements.

The homeowner should not configure OCPP. The OCPP charger credentials, technician login, homeowner login and home join code have different purposes. Technician approval of new chargers from the app remains a separate permission/UI change, not something authorised by the handoff request.

Known documentation drift: `docs/APP_CHANGES.md` says `/api/pass` returns 404, but `backend/api/auth.js` currently retains a compatibility response for older apps. Inspect the actual app and server before removing or relying on that path.

## Preferences and destinations

- User selected **antislop during changes** in this conversation. Skills are installed under `.agents/skills/`; preserve the existing antislop block in `CLAUDE.md`.
- Cloudflare's `security-audit` skill was installed, but its full audit was not run in this conversation.
- Obsidian vault: `C:\save_memory_ai`, project folder `Projects\CPMS`.
- Existing notes: SolGrid System Guide, SolGrid Backend Logic, SolGrid Load Management, SolGrid Operations Dashboard and Current Work. The offline diagram is `Projects\CPMS\Attachments\solgrid-backend.html`.
- Project documentation and source-of-truth changes should be distinguished from dated deployment reports. Keep credentials in runtime configuration and preserve other workstreams' changes.
