# Upgrade completed, 9 November 2026

Android `my.com.time.solgrid_direct` version **0.2.0**, versionCode **2**, was
installed with update semantics on device `Y5FQEARSAMG6BUZL`. The app was launched
and reloaded after server verification. App-specific Flutter/Android runtime
error output was empty. The displayed summary correctly showed zero own-card
energy/cost for the account without a card; missing physical meter readings
remained labelled Not reported.

The live CPMS was upgraded, with migrations `015_operations.sql` and
`016_homeowner_features.sql` recorded successfully. Public HTTPS health and
authenticated plan/inbox/preference/statistics/session/energy reads passed.
An out-of-scope home request returned 404. Temporary verification sessions were
revoked; no user password or session token was printed or retained in reports.
No charging session was active immediately before either server restart.

## Production compatibility

The deployed image was older than the local standalone project. The release was
adapted against the actual deployed source and tested separately, preserving
the production FusionSolar integration, existing load manager, frontend and
deployment configuration. Unrelated local API-solar/office-dashboard work was
not deployed. The additional operations collector/tables support homeowner
attention notifications; no new office dashboard route was introduced.

Production-compatible regression suite: **63 tests passed**. The standalone
development suite previously passed 91; app analysis was clean and all 50 app
tests passed. Targeted tests additionally confirmed the no-card correction
discovered during on-phone startup verification.

That correction removes a NUL-containing no-card sentinel from database queries.
No-card owners get empty own-session/energy results and zero own-card statistics;
fleet rows continue to hide another card's session details. The fix and scoped
person-only middleware were synchronized into the standalone project source.

## Recovery information

- Final production image ID:
  `sha256:6bfa0bfbf5733b8709975566c69fb40783d2bb4d4e8c663ba8a36f072320150b`.
- Release tag: `solgrid-cpms:homeowner-0.2.0`, also tagged `solgrid-cpms:latest`.
- Previous image: `solgrid-cpms:pre-homeowner-20261109`.
- Server backups:
  `/home/hafizi_pauzi/solgrid-upgrade-backups/homeowner-20261109/`.
- The backup directory contains the database dump, previous source archive,
  rollback metadata, final production-compatible rebuild bundle and deployment
  result. Credentials/environment files were excluded from the source archive.
- The local production-compatible source/bundle and test results are under
  `.scratch/solgrid-homeowner/production-release/` and its parent.

The local standalone project intentionally retains its newer pre-existing
integration work. Use the production-compatible bundle when rebuilding this
specific release; do not assume a whole-project rebuild is equivalent.

Schedules, charger current, RFID cards and vehicle sessions were not changed
or started during deployment verification. Persistent inbox delivery is enabled;
OS background push and physical scheduled-charge acceptance remain separate
validation/setup work.
