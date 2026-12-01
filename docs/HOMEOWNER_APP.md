# Homeowner schedules, inbox and export

Implemented 9 November 2026 in the Flutter app and the authorized
`C:/Users/hafiz/Desktop/solgrid_standalone` backend project. This release follows
the four prioritized homeowner improvements, rather than claiming all EVNEST
features. Production deployment and physical charger acceptance remain separate.
The coordinated Android build is version `0.2.0`, build `2`.

## Included

- Daily, selected-weekday and one-time charging-window editors, with nominal
  per-phase rate and the existing installed-limit checks.
- Server-side current/phase validation in REST profile apply, command profile
  apply and direct session-limit commands.
- Persistent applied-plan status, charger acknowledgements, next permitted
  window, and confirmed enable/disable. Turning a window off retains its rate
  ceiling and permits charging at any time; it does not start a transaction.
- Plan status is reconfirmed after a charger boot. A rejected restore is not
  presented as accepted. Untracked legacy limits are labelled existing settings.
- Homeowner-scoped inbox, durable read state and category preferences. Session
  and plan events are recorded server-side; charger-attention events come from
  the existing operations reconciliation. Missed events can be reconciled when
  the inbox is opened. Retention is 30 days; the inbox returns the latest 100.
- Native CSV file sharing for energy and session history on Android, with the
  corresponding iOS bridge implemented. Existing clipboard copying remains.

Only one plan controls each charger at a time; applying another replaces its
window. This avoids representing several conflicting plans as simultaneously
active. Stored snapshots separate the last requested change from charger
acceptance, and report pending, rejected, unknown or superseded states.

## Boundaries

Charging windows permit power; they are not automatic session-start jobs.
The car may need waking or charging restarted when a window opens. Verify the
first daily, weekly and one-time window on the actual EV Miles model, including
closing behavior and reboot persistence, before relying on unattended operation.

Weekday schedules use OCPP Weekly recurrence with the home's local Monday
anchor. Time zones with seasonal offset changes are rejected for weekday plans,
because a fixed UTC recurrence cannot promise unchanged local times through DST.
Asia/Kuala_Lumpur is supported. One-time dates are selected in the phone's time
zone and sent as explicit UTC instants; the editor states that distinction.
One-time payloads include zero-power periods before and after the window rather
than relying on profile expiry to stop power.

Notifications are a persistent inbox, not OS push. No Firebase/APNs delivery
credentials or push permissions were added. The UI explicitly says to open or
refresh the inbox. File export produces CSV, which spreadsheet apps can open;
it is not advertised as an XLSX workbook. Session export retains the disclosed
2,000-row cap and selected period. iOS compilation and native sharing require a
Mac/iPhone validation pass; the Windows Android build cannot establish those.

## Backend changes and contract

Migration: `backend/db/migrations/016_homeowner_features.sql` adds plan-state,
notification and preference tables. Existing tables/data are not dropped.

| Contract | Behavior |
| --- | --- |
| Existing car-profile create/update | Strict normalized always/daily/weekly/once input, time and weekday validation |
| Existing car-profile apply | Installed per-phase ceiling checks and persisted acknowledgement state |
| `GET /api/homes/:id/charging-plans` | Applied/unknown/superseded status and next window per charger |
| `POST /api/homes/:id/charging-plans/:charger/enabled` | Explicit boolean; acknowledged replacement profile, retaining rate |
| `GET /api/homes/:id/notifications` | Only the current person's assigned home and own-card sessions |
| `POST /api/homes/:id/notifications/:note/read` | Username and home-scoped mutation; inaccessible IDs return 404 |
| `GET/PUT /api/me/notification-preferences` | Explicit boolean categories; person session required |

An advisory lock serializes plan changes per charger. Raw installer changes are
detected by comparing the saved accepted payload with the recorded plan payload.
Existing role permissions remain authoritative. No broad office permission was
granted to homeowners, and no vendor-cloud binding was introduced.

Modified backend files: `api/homes.js`, `api/homeowner.js`, `ocpp/profiles.js`,
`ocpp/schedules.js`, `ocpp/planService.js`, `ocpp/hub.js`, `sites/commands.js`,
`db/homeownerNotifications.js`, migration 016, `operations.js`, `server.js`,
`test/homeowner.test.js` and relevant installed-rating test fixtures in
`test/server.test.js`. Existing unrelated uncommitted changes were preserved;
pre-change backups are under the workspace's `.scratch/solgrid-homeowner/`.

## Validation and release order

The complete backend suite passed 91 tests against isolated databases on the
local PostgreSQL test container, with simulated OCPP chargers. New checks cover
per-phase limits, Sunday-to-Monday windows, invalid schedules, once-window zero
gates, home scoping, REST/command apply, rejected changes, reboot acceptance/
rejection, inbox ownership and preferences.

The app suite passes 50 tests; analysis is clean and the Android debug APK builds.
New widget checks exercise weekly selection, one-time date validation/UTC
submission, confirmed toggling, inbox read persistence/preferences and the CSV
platform contract. Labelled fixture renders at 360 logical pixels with 1.5 text
scale cover the applied-plan and inbox layouts. Native Android export compiles;
the sharing handoff is mocked in widget tests, not claimed as a completed file
save on the physical phone.

Deployment order:

1. Back up the production database and current server image/source. Review the
   focused change manifest against the deployed source, since the local project
   also contains unrelated uncommitted changes.
2. Deploy the coordinated backend files and migration 016. Normal startup applies
   migrations; verify migration completion and health before exposing new screens.
3. Verify the authenticated, scoped plan/inbox endpoints without sending a charge
   command. Existing limit/profile records remain intact.
4. Install the matching Android APK. Then test file sharing and perform separately
   authorized EV Miles charging-window checks.

Do not install the new app expecting these endpoints to exist on the old live
server. A code rollback can leave the additive tables in place; do not drop them
as part of an application rollback. Restoring an older server does not undo a
plan already accepted by a charger.

No production migration, deployment, charger operation or phone update was
performed for this coordinated release while preparing the reviewable changes.

## Antislop delivery gate

During mode continues from the session choice. Design Read: calm homeowner
charging, existing teal/paper/ink, ENERGY 1 / RHYTHM 2 / MOTION 2. Status and
next-window information comes from the server; no sample readings ship.

The earlier full rule report remains in `reference-charging-features.md`.
This change rechecks all rules within the tested native-UI scope:

| Rules | PASS evidence |
| --- | --- |
| R-01 | Existing solid palette; no gradients or decorative effects. |
| R-02 | Authored UI source has no em dash. |
| R-03 | Narrow/scaled applied-plan and inbox tests and renders pass. |
| R-04 | Clock, notification, read/unread and share icons identify actual tasks. |
| R-05 | Plans and inbox follow charging tasks, not a dashboard template. |
| R-06 | Platform typography and text scaling retained for phone readability. |
| R-07 | No background patterns. |
| R-08 | No decorative CTA arrows. |
| R-09 | No ornamental badges; read state carries actual meaning. |
| R-10 | No glass effects. |
| R-11 | Existing input/action/panel radius hierarchy retained. |
| R-12 | Flat content; dialogs provide standard confirmation elevation. |
| R-13 | No glow. |
| R-14 | Grouped plan panels differ from inbox rows and compact history. |
| R-15 | Specific Save plan, Export file and notification actions. |
| R-16 | Copy describes acknowledged state and user actions, without marketing claims. |
| R-17 | Server data only; fixture captures are test-labelled. |
| R-18 | No testimonials. |
| R-19 | Existing finite/reduced-motion checks remain passing. |
| R-20 | Existing SolGrid identity retained. |
| R-21 | Established fixed light theme retained for the current home/installer workflow. |
| R-22 | No new illustrations. |
| R-23 | Inbox and schedule workflows explicitly authorized by the user. |
| R-24 | New actions reach implemented screens and platform handlers. |
| R-25 | Existing active-theme text contrast test passes. |
| R-26 | New principal interactions exercised with mocked contracts and simulated charger integration. |
| R-27 | Loading, empty, rejected, unknown and failure states included. |
| R-28 | No FAQ. |
| R-29 | Teal action and red error accents with neutral surfaces. |
| R-30 | Functional adaptation preserves SolGrid identity. |
| R-31 | Decisions: existing palette/type preserve familiarity; panels group plan state; inbox rows support scanning; spacing separates settings; icons reinforce actions; finite motion explains changes. |
| R-32 | Native labelled fields, pickers, chips and switches; existing keyboard checks pass. |
| R-33 | Features written directly in source; lint/format corrections are mechanical. |
| R-34 | No theme toggle introduced. |
| R-35 | Tests executed and Android built; native/iOS/live-device limits explicitly stated. |
| R-36 | No claim of push delivery, XLSX output or unmeasured performance. |
| R-37 | Session direction and dials declared before editing. |
| R-38 | No fabricated production content or binding results. |
| R-39 | Material semantics, busy/disabled controls and reduced-motion support retained. Web-only rules inapplicable. |
| R-40 | No new media or third-party rendering scripts; no performance figures claimed. |

Hard gate PASS; Purpose gate PASS; Liveliness PASS (declared dials, charging/status
focal point, structural spacing and teal emphasis); Craftsmanship PASS within the
validation scope above. Production deployment and hardware acceptance are not
represented by these UI gates.
