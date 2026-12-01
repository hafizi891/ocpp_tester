# 04 - Database

**Date:** 2026-12-01
**Source:** working tree of solgrid_standalone (commit d387fe1 plus uncommitted changes)

SolGrid stores everything in one PostgreSQL database. The schema is built by 17 SQL migration files in `backend/db/migrations/`, applied in file-name order at server start, each once, all inside one transaction (`backend/db/migrate.js:12-25`). This document lists every table (33 from migrations plus the bookkeeping table `schema_migrations`), the relations between them, which code reads and writes each table, how old rows are removed, and gaps found. Code that talks to the database is in `backend/db/*.js`; a few files in `backend/api/`, `backend/auth/`, `backend/ocpp/` and `backend/push.js` also run SQL directly and are included in the matrix. OCPP and service behaviour is in `03-ocpp-and-services.md`.

Notes on conventions:

- All paths are relative to the repo root `solgrid_standalone/`.
- Pool settings: max 10 connections (`DB_POOL_MAX`), 30 s idle timeout, 5 s connect timeout (`backend/db/pool.js:10-14`, `backend/config.js:28`).
- `BIGINT` (type 20) and `NUMERIC` (type 1700) are returned as JavaScript numbers, not strings (`backend/db/pool.js:6-8`).
- `transaction(fn)` wraps `BEGIN`/`COMMIT` with rollback on error (`backend/db/pool.js:20-33`).
- "Migration" = the file number, for example 001 = `backend/db/migrations/001_init.sql`.

---

## 1. Tables

### Migration history

| File | Adds or changes |
|---|---|
| 001 `001_init.sql` | tables `homes`, `users`, `user_homes`, `auth_sessions`, `settings`, `devices`, `chargers`, `id_tags`, `sessions`, `reservations`, `saved_profiles`, `car_profiles`, `solar_config`, `ocpp_commands`, `ocpp_messages`, `audit_log`; sequences `ocpp_transaction_seq`, `ocpp_reservation_seq` |
| 002 | table `api_keys` |
| 003 | `users.role` check replaced by five roles; old values migrated (`admin` to `superadmin`, `read` to `viewer`) |
| 004 | unique index `users_id_tag_unique` |
| 005 | `users.email` |
| 006 | `homes.join_code`, `users.email_verified_at`; tables `signups`, `password_resets` |
| 007 | `homes.lee_number` plus unique index |
| 008 | `homes.card_list_version` |
| 009 | table `load_config` |
| 010 | `api_keys.scope` check now allows `meter` |
| 011 | table `pending_chargers` |
| 012 | `chargers.phases` |
| 013 | `homes.station_code` plus unique index |
| 014 | tables `load_runtime`, `load_history` |
| 015 | tables `operations_alerts`, `charger_meter_samples` |
| 016 | tables `charger_plans`, `homeowner_notifications`, `homeowner_notification_preferences` |
| 017 | tables `charging_goals`, `home_tariffs`, `session_tariffs`, `push_devices`, `push_deliveries` |

Migrations 014 to 017 use plain `CREATE TABLE`; 009 and 011 use `CREATE TABLE IF NOT EXISTS`. There are no down migrations. If a migration throws, the whole batch rolls back (`backend/db/migrate.js:12-25`). An advisory lock (4242001) stops two servers from applying the same file (`backend/db/migrate.js:17`).

Column notation: `PK` primary key, `FK` foreign key, `NN` not null, `U` unique, `D` default.

### 1.1 Core: homes, users, access

**`homes`** - one row per site. Created 001; changed 006, 007, 008, 013.

| Column | Type | Constraints | From |
|---|---|---|---|
| `id` | BIGSERIAL | PK | 001 |
| `code` | TEXT | NN, U (site id the apps use) | 001 |
| `name` | TEXT | NN | 001 |
| `address` | TEXT | NN, D `''` | 001 |
| `timezone` | TEXT | NN, D `'Asia/Kuala_Lumpur'` | 001 |
| `tariff_per_kwh` | NUMERIC(10,4) | NN, D 0 (RM per kWh, estimate) | 001 |
| `open_auth` | BOOLEAN | NN, D true (accept cards not in list) | 001 |
| `created_at` | TIMESTAMPTZ | NN, D now() | 001 |
| `join_code` | TEXT | U, null = sign-up off | 006 |
| `lee_number` | TEXT | partial unique index `homes_lee_number_key` where not null | 007 |
| `card_list_version` | INTEGER | NN, D 1 | 008 |
| `station_code` | TEXT | partial unique index `homes_station_code` where not null | 013 |

**`users`** - Created 001; changed 003, 004, 005, 006.

| Column | Type | Constraints | From |
|---|---|---|---|
| `username` | TEXT | PK | 001 |
| `role` | TEXT | NN, check in (`superadmin`, `staff`, `technician`, `viewer`, `driver`) | 001, replaced 003 |
| `password_hash` | TEXT | NN | 001 |
| `id_tag` | TEXT | check null or length 1 to 20; unique index `users_id_tag_unique` where not null | 001, 004 |
| `created_at` | TIMESTAMPTZ | NN, D now() | 001 |
| `email` | TEXT | not unique | 005 |
| `email_verified_at` | TIMESTAMPTZ | | 006 |

**`user_homes`** (001) - which homes a user may see. PK (`username`, `home_id`). FK `username` to `users` (CASCADE delete and update). FK `home_id` to `homes` (CASCADE delete).

**`auth_sessions`** (001) - login tokens, stored hashed. `token_hash` TEXT PK; `username` NN FK to `users` (CASCADE delete and update); `expires_at` NN; `created_at` NN D now(). Index `auth_sessions_expires (expires_at)`.

**`settings`** (001) - key/value. `key` TEXT PK; `value` JSONB NN. Only key in code: `meter_test_tools` (`backend/api/admin.js:137`).

**`api_keys`** (002, check changed 010) - keys for other systems; only the SHA-256 is stored.

| Column | Type | Constraints |
|---|---|---|
| `id` | BIGSERIAL | PK |
| `name` | TEXT | NN, check length 1 to 60 |
| `prefix` | TEXT | NN |
| `key_hash` | TEXT | NN, U |
| `scope` | TEXT | NN, check in (`read`, `write`, `meter`) (`meter` added by 010) |
| `home_ids` | BIGINT[] | null = every home; no FK on array items |
| `created_by` | TEXT | NN (not a FK) |
| `created_at` | TIMESTAMPTZ | NN D now() |
| `expires_at`, `last_used_at`, `revoked_at` | TIMESTAMPTZ | nullable |

**`signups`** (006) - sign-ups waiting for an email code. `username` TEXT PK (not a FK, so a pending name is not yet a user); `email` NN; `password_hash` NN; `home_id` NN FK to `homes` (CASCADE); `code_hash` NN; `attempts` INT NN D 0; `sent_at` NN D now(); `expires_at` NN. Index `signups_expires (expires_at)`.

**`password_resets`** (006) - one open reset code per account. `username` TEXT PK and FK to `users` (CASCADE delete and update); `code_hash` NN; `attempts` INT NN D 0; `sent_at` NN D now(); `expires_at` NN. No index on `expires_at`.

### 1.2 Chargers, sessions, cards

**`chargers`** (001, `phases` added 012) - `id` is the OCPP identity used in the URL.

| Column | Type | Constraints |
|---|---|---|
| `id` | TEXT | PK, check matches `^[A-Za-z0-9._-]{1,48}$` |
| `home_id` | BIGINT | NN, FK to `homes` ON DELETE RESTRICT |
| `name` | TEXT | NN D `''` |
| `max_kw` | NUMERIC(8,2) | NN D 22 |
| `password_hash` | TEXT | null = cannot connect yet |
| `status` | TEXT | NN D `'idle'`, check in (`idle`, `active`, `fault`) |
| `kw` | NUMERIC(8,2) | NN D 0 |
| `vendor`, `model`, `serial_number`, `firmware` | TEXT | NN D `''` |
| `last_boot_at`, `last_seen_at` | TIMESTAMPTZ | nullable |
| `created_at` | TIMESTAMPTZ | NN D now() |
| `phases` | INTEGER | NN D 3, check in (1, 3) (012) |

Index `chargers_home (home_id)`.

**`id_tags`** (001) - cards per home. PK (`home_id`, `id_tag`). `home_id` FK to `homes` (CASCADE). `id_tag` TEXT NN check length 1 to 20. `status` NN D `'Accepted'` check in (`Accepted`, `Blocked`, `Expired`, `Invalid`, `ConcurrentTx`). `expiry_date` TIMESTAMPTZ; `parent_id_tag` TEXT; `note` NN D `''`; `created_at`, `updated_at` NN D now().

**Sequences** (001): `ocpp_transaction_seq` and `ocpp_reservation_seq`, both INTEGER, 1 to 2147483647, CYCLE. OCPP 1.6 transaction ids are 32-bit. One global sequence serves all chargers (`backend/db/sessions.js:25-28`, `backend/db/reservations.js:17-20`).

**`sessions`** (001) - one charging session. Comment in the migration: `charger_id` has no FK, so a home keeps its history after a charger is removed (`backend/db/migrations/001_init.sql:96`).

| Column | Type | Constraints |
|---|---|---|
| `id` | BIGSERIAL | PK |
| `home_id` | BIGINT | NN, FK to `homes` ON DELETE CASCADE |
| `charger_id` | TEXT | NN, no FK |
| `connector_id` | INTEGER | NN D 1 |
| `transaction_id` | INTEGER | NN |
| `id_tag` | TEXT | NN D `''` |
| `started_at` | TIMESTAMPTZ | NN |
| `stopped_at` | TIMESTAMPTZ | |
| `meter_start` | NUMERIC(14,1) | NN D 0 (Wh) |
| `meter_stop` | NUMERIC(14,1) | |
| `energy_kwh` | NUMERIC(12,3) | NN D 0 |
| `amount` | NUMERIC(12,2) | NN D 0 (estimate) |
| `status` | TEXT | NN D `'charging'`, check in (`charging`, `completed`) |
| `stop_reason` | TEXT | |

Indexes: `sessions_home_started (home_id, started_at DESC)`, `sessions_charger_status (charger_id, status)`, `sessions_transaction (transaction_id)` (not unique).

**`reservations`** (001) - `reservation_id` INTEGER PK; `home_id` NN FK (CASCADE); `charger_id` NN no FK; `connector_id` NN D 1; `id_tag` NN; `expiry_date` NN; `status` NN D `'active'` check in (`active`, `cancelled`, `used`); `created_at`. Index `reservations_charger (charger_id, status)`.

**`saved_profiles`** (001) - limits re-sent after a charger reboots. PK (`charger_id`, `purpose`). `charger_id` FK to `chargers` (CASCADE delete and update). `payload` JSONB NN; `updated_at` NN D now().

**`car_profiles`** (001) - per home. `id` BIGSERIAL PK; `home_id` NN FK (CASCADE); `name` NN; `max_kw` NUMERIC(8,2) NN; `phases` INTEGER NN D 3 check in (1, 3); `color`; `schedule` JSONB NN D `{"type":"always"}`; `created_at`. Index `car_profiles_home (home_id)`.

**`pending_chargers`** (011) - unknown charger ids waiting for approval. `id` TEXT PK (no format check); `status` NN D `'waiting'` check in (`waiting`, `rejected`); `password_hash`; `password_conflict` BOOLEAN NN D false; `vendor`, `model`, `serial_number`, `firmware`, `remote_address` TEXT NN D `''`; `first_seen`, `last_seen` NN D now(). No secondary index.

**`devices`** (001) - Raspberry Pi registry from an older design (`serial` TEXT PK, `home_id` FK to `homes` ON DELETE SET NULL, `public_key`, `fingerprint`, `status` in (`pending`, `approved`) and more). Index `devices_home (home_id)`. No code reads or writes it (grep of `backend/`); see issue D-9.

**`solar_config`** (001) - `home_id` BIGINT PK FK to `homes` (CASCADE), `config` JSONB NN. Used only by the dead `backend/solar.js`; never queried (issue D-9).

### 1.3 OCPP logs and charging plans

**`ocpp_commands`** (001) - `id` TEXT PK (`cmd-<hex>`); `ocpp_message_id` NN; `charger_id` NN (no FK); `action` NN; `payload` JSONB NN D `{}`; `status` NN D `'pending'` check in (`pending`, `sent`, `accepted`, `failed`); `requested_by` NN D `''`; `created_at` NN D now(); `sent_at`; `response_at`; `response` JSONB. Index `ocpp_commands_charger (charger_id, created_at DESC)`.

**`ocpp_messages`** (001) - raw message log. `id` BIGSERIAL PK; `ts` NN D now(); `charger_id` NN (no FK); `direction` NN; `action` NN; `payload` JSONB NN D `{}`. Indexes `ocpp_messages_charger_ts (charger_id, ts DESC)`, `ocpp_messages_ts (ts)`.

**`charger_plans`** (016) - one saved charging plan per charger. `charger_id` TEXT PK and FK to `chargers` (CASCADE); `profile_id` BIGINT FK to `car_profiles` ON DELETE SET NULL; `snapshot` JSONB NN; `payload` JSONB NN; `enabled` BOOLEAN NN; `status` NN check in (`pending`, `accepted`, `rejected`, `unknown`); `running` TEXT; `requested_at` NN D now(); `confirmed_at`; `requested_by` NN (text, not a FK).

**`charging_goals`** (017) - energy goals.

| Column | Type | Constraints |
|---|---|---|
| `id` | BIGSERIAL | PK |
| `home_id` | BIGINT | NN FK `homes` CASCADE |
| `charger_id` | TEXT | NN FK `chargers` CASCADE |
| `username` | TEXT | NN FK `users` CASCADE |
| `id_tag` | TEXT | NN |
| `target_kwh` | NUMERIC | NN, check >0 and <=300 |
| `expected_kw` | NUMERIC | NN, check >0 and <=350 |
| `start_at`, `ready_by` | TIMESTAMPTZ | NN |
| `status` | TEXT | NN D `'scheduled'`, check in (`scheduled`, `starting`, `charging`, `stopping`, `completed`, `cancelled`, `expired`, `failed`) |
| `session_id` | BIGINT | FK `sessions(id)`, no ON DELETE action |
| `baseline_kwh`, `delivered_kwh` | NUMERIC | NN D 0 |
| `last_attempt` | TIMESTAMPTZ | |
| `message` | TEXT | NN D `''` |
| `created_at`, `updated_at` | TIMESTAMPTZ | NN D now() |

Unique partial index `charging_goals_one_active (charger_id)` where status in (`scheduled`, `starting`, `charging`, `stopping`): one live goal per charger.

**`home_tariffs`** (017) - `home_id` PK FK `homes` (CASCADE); `settings` JSONB NN; `updated_at` NN D now().

**`session_tariffs`** (017) - tariff copied at session start. `session_id` BIGINT PK FK `sessions` (CASCADE); `settings` JSONB NN; `timezone` TEXT NN; `last_kwh` NUMERIC NN D 0; `last_at` TIMESTAMPTZ NN; `amount` NUMERIC NN D 0.

### 1.4 Load management and operations

**`load_config`** (009) - `home_id` BIGINT PK FK `homes` (CASCADE); `config` JSONB NN (fields in `03-ocpp-and-services.md` section 2.1).

**`load_runtime`** (014) - `home_id` PK FK `homes` (CASCADE); `state` JSONB NN; `updated_at` NN D now().

**`load_history`** (014) - `id` BIGSERIAL PK; `home_id` NN FK `homes` (CASCADE); `at` NN D now(); `status` JSONB NN. Index `load_history_home_at (home_id, at DESC)`.

**`operations_alerts`** (015) - `id` BIGSERIAL PK; `fingerprint` TEXT NN; `home_id` NN FK `homes` (CASCADE); `charger_id` TEXT (no FK); `code` NN; `severity` NN check in (`warning`, `critical`); `message` NN; `first_seen`, `last_seen` NN D now(); `resolved_at`; `acknowledged_by`, `acknowledged_at`, `assigned_to`. Indexes: `operations_alerts_home (home_id, resolved_at)`; unique partial `operations_alerts_open_fingerprint (fingerprint)` where `resolved_at IS NULL` (one open alert per fingerprint).

**`charger_meter_samples`** (015) - `id` BIGSERIAL PK; `home_id` NN FK `homes` (CASCADE); `charger_id` TEXT NN (no FK); `measured_at` NN; `kw` NUMERIC(12,3) NN; unique (`charger_id`, `measured_at`). Index `charger_meter_samples_home_time (home_id, measured_at DESC)`.

### 1.5 Homeowner features and push

**`homeowner_notifications`** (016) - `id` BIGSERIAL PK; `home_id` NN FK `homes` (CASCADE); `username` NN FK `users` (CASCADE); `fingerprint` NN; `category` NN check in (`charging`, `fault`, `plan`); `message` NN; `created_at` NN D now(); `read_at`; unique (`username`, `home_id`, `fingerprint`) so a repeated event is stored once. Index `homeowner_notifications_user (username, home_id, id DESC)`.

**`homeowner_notification_preferences`** (016) - `username` TEXT PK FK `users` (CASCADE); `charging`, `fault`, `plan` BOOLEAN NN D true.

**`push_devices`** (017) - `token` TEXT PK; `username` NN FK `users` (CASCADE); `platform` NN check in (`android`, `ios`); `updated_at` NN D now().

**`push_deliveries`** (017) - PK (`notification_id`, `token`); `notification_id` FK `homeowner_notifications` (CASCADE); `token` FK `push_devices` (CASCADE); `attempts` INTEGER NN D 0; `next_attempt` NN D now(); `delivered_at`.

### 1.6 Audit and migrations

**`audit_log`** (001) - `id` BIGSERIAL PK; `ts` NN D now(); `actor` NN D `''`; `home_id` BIGINT (no FK, so entries survive a home); `action` NN; `detail` JSONB NN D `{}`. Index `audit_log_ts (ts DESC)`.

**`schema_migrations`** (created by code, not by a migration) - `name` TEXT PK; `applied_at` NN D now() (`backend/db/migrate.js:13-14`).

---

## 2. Relationships

Solid lines are real foreign keys. Dotted lines are links by id text with no foreign key (kept on purpose or by omission; see section 5). Unlinked tables: `settings`, `api_keys` (array of home ids, no FK), `pending_chargers`, `ocpp_commands` and `ocpp_messages` (dotted to `chargers`), `audit_log` (dotted to `homes`), `schema_migrations`, `devices` (FK to homes, SET NULL).

```mermaid
erDiagram
    homes ||--o{ user_homes : "home_id CASCADE"
    users ||--o{ user_homes : "username CASCADE"
    users ||--o{ auth_sessions : "username CASCADE"
    users ||--o| password_resets : "username CASCADE"
    homes ||--o{ signups : "home_id CASCADE"
    homes |o--o{ devices : "home_id SET NULL"
    homes ||--o{ chargers : "home_id RESTRICT"
    homes ||--o{ id_tags : "home_id CASCADE"
    homes ||--o{ sessions : "home_id CASCADE"
    homes ||--o{ reservations : "home_id CASCADE"
    homes ||--o{ car_profiles : "home_id CASCADE"
    homes ||--o| solar_config : "home_id CASCADE"
    homes ||--o| load_config : "home_id CASCADE"
    homes ||--o| load_runtime : "home_id CASCADE"
    homes ||--o{ load_history : "home_id CASCADE"
    homes ||--o{ operations_alerts : "home_id CASCADE"
    homes ||--o{ charger_meter_samples : "home_id CASCADE"
    homes ||--o| home_tariffs : "home_id CASCADE"
    homes ||--o{ homeowner_notifications : "home_id CASCADE"
    homes ||--o{ charging_goals : "home_id CASCADE"
    users ||--o{ homeowner_notifications : "username CASCADE"
    users ||--o| homeowner_notification_preferences : "username CASCADE"
    users ||--o{ push_devices : "username CASCADE"
    users ||--o{ charging_goals : "username CASCADE"
    chargers ||--o{ saved_profiles : "charger_id CASCADE"
    chargers ||--o| charger_plans : "charger_id CASCADE"
    chargers ||--o{ charging_goals : "charger_id CASCADE"
    car_profiles |o--o{ charger_plans : "profile_id SET NULL"
    sessions ||--o| session_tariffs : "session_id CASCADE"
    sessions |o--o{ charging_goals : "session_id no action"
    homeowner_notifications ||--o{ push_deliveries : "notification_id CASCADE"
    push_devices ||--o{ push_deliveries : "token CASCADE"
    chargers ||..o{ sessions : "charger_id no FK"
    chargers ||..o{ reservations : "charger_id no FK"
    chargers ||..o{ ocpp_commands : "charger_id no FK"
    chargers ||..o{ ocpp_messages : "charger_id no FK"
    chargers ||..o{ charger_meter_samples : "charger_id no FK"
    chargers ||..o{ operations_alerts : "charger_id no FK"
    homes ||..o{ audit_log : "home_id no FK"

    homes {
        bigint id PK
        text code UK
        text join_code UK
        text lee_number UK
        text station_code UK
        int card_list_version
    }
    users {
        text username PK
        text role
        text id_tag UK
    }
    chargers {
        text id PK
        bigint home_id FK
        text password_hash
        int phases
    }
    sessions {
        bigint id PK
        bigint home_id FK
        text charger_id
        int transaction_id
        text status
    }
    charging_goals {
        bigint id PK
        bigint home_id FK
        text charger_id FK
        text username FK
        bigint session_id FK
    }
    session_tariffs {
        bigint session_id PK
        jsonb settings
    }
    charger_plans {
        text charger_id PK
        bigint profile_id FK
    }
    push_deliveries {
        bigint notification_id PK
        text token PK
    }
    homeowner_notifications {
        bigint id PK
        bigint home_id FK
        text username FK
    }
```

---

## 3. CRUD matrix

Format: db function, then `file:line` of its definition. A caller outside the db file is given when the function is not obvious. "none" = no code path found.

| Table | Read by | Inserted by | Updated by | Deleted by |
|---|---|---|---|---|
| `homes` | `list` `backend/db/homes.js:22`; `get` `:29`; `getByCode` `:34`; `getByStationCode` `:49`; `getByLeeNumber` `:54`; `byJoinCode` `:72`; `joinCode` `:79`; `cardListVersion` `:115`; direct: `backend/api/homeowner.js` via `get`; `remove` count `:127` | `create` `backend/db/homes.js:92` (`backend/api/homes.js:106`) | `update` `:101`; `setJoinCode` `:85`; `bumpCardListVersion` `:120` | `remove` `:127` (`backend/api/homes.js:138`); refused if chargers exist |
| `users` | `get` `backend/db/users.js:37`; `getWithHash` `:30`; `list` `:44`; `countByRole` `:50`; `forLogin` `:88`; `byTag` `:96`; `namesByTag` `:111` | `create` `:55` (`backend/api/admin.js:75`, `backend/api/account.js:115`, `backend/server.js:52`) | `update` `:66`; `setPassword` `:80`; `setCard` `:101` | `remove` `:105` (`backend/api/admin.js:116`) |
| `user_homes` | `homesOf` `backend/db/users.js:20`; `namesByTag` `:111`; joins in `backend/db/homeownerNotifications.js:4-27`, `backend/push.js:47-57` | `create` `:55`; `update` `:66` (re-insert); `addHome` `:119` (never called) | none (replace by delete and insert) | `update` `:66` (`DELETE` then insert); cascade from `users` and `homes` |
| `auth_sessions` | `backend/auth/sessions.js:78` | `backend/auth/sessions.js:40` | none | `backend/auth/sessions.js:46` (logout), `:84` (`pruneExpired`); `users.setPassword` `backend/db/users.js:84`; cascade from `users` |
| `settings` | `getSetting` `backend/db/misc.js:7` | `setSetting` `:12` (upsert) | `setSetting` (`backend/api/admin.js:137`) | none |
| `api_keys` | `list` `backend/db/apiKeys.js:20`; `byHash` `:34` (`backend/auth/sessions.js:56`) | `create` `:25` (`backend/api/homes.js:539`) | `touch` `:40`; `revoke` `:44` | none (revoked rows stay) |
| `signups` | `signup` `backend/db/emailCodes.js:26` | `putSignup` `:32` (upsert) | `putSignup`; `resendSignup` `:43`; `addAttempt` `:77` | `deleteSignup` `:50`; `pruneExpired` `:82` |
| `password_resets` | `resets` `backend/db/emailCodes.js:56` | `putReset` `:62` (upsert) | `putReset`; `addAttempt` `:77` | `deleteReset` `:71`; `pruneExpired` `:82`; cascade from `users` |
| `devices` | none | none | none | none (table unused) |
| `chargers` | `listAll` `backend/db/chargers.js:27`; `get` `:32`; `passwordHash` `:37` | `create` `:42` (`backend/api/homes.js:222`, `backend/ocpp/pending.js:143`) | `update` `:49`; `setPassword` `:56`; `saveLive` `:65` (every status, meter, connect); `saveBoot` `:70` | `remove` `:60` (`backend/api/homes.js:262`) |
| `id_tags` | `list` `backend/db/tags.js:18`; `get` `:23` | `upsert` `:28` | `upsert` (on conflict) | `remove` `:39`; cascade from `homes` |
| `sessions` | `active` `backend/db/sessions.js:38`; `byTransaction` `:44`; `get` `:51`; `list` `:69`; `totals` `:85`; `lastPerCharger` `:96`; `daily` `:104`; `backend/db/operations.js:42, 50`; `backend/api/homeowner.js:43` | `insert` `backend/db/sessions.js:30` (`backend/ocpp/hub.js:331`) | `updateEnergy` `:56`; `stop` `:60`; `tariffs.cost` `backend/ocpp/tariffs.js:51` (amount) | none (cascade from `homes` only) |
| `reservations` | `active` `backend/db/reservations.js:35` | `insert` `:22` (hub side effect `backend/ocpp/hub.js:571`) | `setStatus` `:30` (`backend/ocpp/hub.js:340, 577`); `insert` on conflict | none |
| `saved_profiles` | `saved` `backend/db/profiles.js:51`; `backend/ocpp/planService.js:43` | `save` `:56` (`backend/ocpp/hub.js:582`) | `save` (on conflict) | `forget` `:64` (`backend/ocpp/hub.js:585-589`, `backend/api/homes.js:243`); cascade from `chargers` |
| `car_profiles` | `listCar` `backend/db/profiles.js:20`; `getCar` `:25` | `insertCar` `:30` | `updateCar` `:38` | `deleteCar` `:46`; cascade from `homes` |
| `solar_config` | none | none | none | none (table unused) |
| `ocpp_commands` | `listCommands` `backend/db/ocpp.js:58` | `insertCommand` `:34` | `markSent` `:41`; `markResult` `:45`; `failUnfinished` `:51` | `prune` `:78` (4 x retention days) |
| `ocpp_messages` | `listMessages` `backend/db/ocpp.js:71` | `insertMessage` `:65` (`backend/ocpp/hub.js:633`) | none | `prune` `:78` |
| `audit_log` | `auditList` `backend/db/misc.js:37`; `auditCount` `:47` | `audit` `:18` (39 call sites in `backend/api/`, plus load manager `backend/ocpp/loadManager.js:618`) | none | `pruneAudit` `:52` |
| `pending_chargers` | `get` `backend/db/pendingChargers.js:13`; `listWaiting` `:18`; `countWaiting` `:23`; `countWaitingFrom` `:28` | `seen` `:34` (upsert) | `seen`; `markConflict` `:42`; `saveBoot` `:46`; `setStatus` `:52` | `remove` `:56`; `prune` `:61` |
| `load_config` | `loadConfigs` `backend/db/profiles.js:69` | `saveLoad` `:74` (upsert) | `saveLoad` | cascade from `homes` |
| `load_runtime` | `restore` `backend/db/load.js:5` | `save` `:9` (upsert) | `save` | cascade from `homes` |
| `load_history` | `history` `backend/db/load.js:17` | `save` `:9` (when a status is given) | none | `prune` `:22` |
| `operations_alerts` | `alerts` `backend/db/operations.js:19`; `getAlert` `:25`; `alertCounts` `:29`; `backend/db/homeownerNotifications.js:21` (fault source) | `reconcile` `:5` | `reconcile` (refresh and resolve); `updateAlert` `:34` | `prune` `:71` (resolved over 30 days) |
| `charger_meter_samples` | `series` `backend/db/operations.js:57`; `samplesSince` `:66` | `reconcile` `:5` | none | `prune` `:71` |
| `charger_plans` | `backend/ocpp/planService.js:41`; `backend/api/homeowner.js:24`; `backend/db/homeownerNotifications.js:13` | `backend/ocpp/planService.js:20` (upsert) | `planService.js:27, 32` (status); `beginBoot` `:60`; `observeRestore` `:63` | cascade from `chargers` |
| `homeowner_notifications` | `backend/api/homeowner.js:55`; `backend/push.js:47-57` | `recordSession` `backend/db/homeownerNotifications.js:4`; `recordPlan` `:13`; `recordFaults` `:21`; `backend/ocpp/goals.js:54`; `backend/api/homeowner.js:43-51` | `backend/api/homeowner.js:60` (`read_at`) | `recordFaults` `:28` (older than 30 days) |
| `homeowner_notification_preferences` | `backend/api/homeowner.js:30, 42` | `backend/api/homeowner.js:36` (upsert) | same upsert | cascade from `users` |
| `charging_goals` | `backend/api/chargingGoals.js:17`; `backend/ocpp/goals.js:43, 49` | `create` `backend/ocpp/goals.js:34` | `backend/ocpp/goals.js:53-90`; `backend/api/chargingGoals.js:30` (cancel) | none |
| `home_tariffs` | `tariffs.get` `backend/ocpp/tariffs.js:35` | `backend/api/chargingGoals.js:37` (upsert) | same upsert | cascade from `homes` |
| `session_tariffs` | `tariffs.cost` `backend/ocpp/tariffs.js:46` | `capture` `:40` | `cost` `:50` | cascade from `sessions` |
| `push_devices` | `backend/push.js:47-57` | `backend/api/chargingGoals.js:44` (upsert) | same upsert (`updated_at`) | `backend/api/chargingGoals.js:46` (user); `backend/push.js:60` (UNREGISTERED); cascade from `users` |
| `push_deliveries` | `backend/push.js:51-57` | `backend/push.js:47-50` | `backend/push.js:59-60` (success and backoff) | cascade from `homeowner_notifications` and `push_devices` |
| `schema_migrations` | `backend/db/migrate.js:18` | `backend/db/migrate.js:22` | none | none |

---

## 4. Retention and pruning jobs

| Job | Table(s) | Cutoff | Period | Where started | Reference |
|---|---|---|---|---|---|
| OCPP message and command prune | `ocpp_messages` | older than `MSG_RETENTION_DAYS` (default 14) | hourly | `server.js` timer | `backend/db/ocpp.js:78-82`, `backend/server.js:181`, `backend/config.js:38` |
| same | `ocpp_commands` | older than 4 x retention (56 days) | hourly | same | `backend/db/ocpp.js:80` |
| Expired login tokens | `auth_sessions` | `expires_at` past | hourly | `server.js` timer | `backend/auth/sessions.js:84`, `backend/server.js:182` |
| Expired email codes | `signups`, `password_resets` | `expires_at` past (codes live 30 min) | hourly | `server.js` timer | `backend/db/emailCodes.js:82-85`, `:9`, `backend/server.js:183` |
| Audit log | `audit_log` | older than 365 days | hourly | `server.js` timer | `backend/db/misc.js:52`, `backend/server.js:184` |
| Pending chargers | `pending_chargers` | status `waiting` and not seen for 30 days (rejected rows are kept) | hourly | `server.js` timer | `backend/db/pendingChargers.js:61`, `backend/server.js:185` |
| Load history | `load_history` | older than 14 days | at start and hourly | `LoadManager` | `backend/db/load.js:22`, `backend/ocpp/loadManager.js:182-185` |
| Power samples | `charger_meter_samples` | older than 14 days | hourly | `Operations` | `backend/db/operations.js:71-72`, `backend/operations.js:21` |
| Resolved alerts | `operations_alerts` | resolved more than 30 days ago | hourly | `Operations` | `backend/db/operations.js:73` |
| Homeowner notifications | `homeowner_notifications` (and `push_deliveries` by cascade) | older than 30 days | every 30 s (inside the operations refresh) | `Operations.refresh` | `backend/db/homeownerNotifications.js:28`, `backend/operations.js:65` |
| Load manager memory | in-memory readings and samples | older than 1 hour | each round | `LoadManager` | `backend/ocpp/loadManager.js:393-398` (not a DB job) |

Not pruned anywhere: `sessions`, `session_tariffs`, `charging_goals`, `reservations`, `id_tags`, `api_keys`, `charger_plans`, `saved_profiles`, `car_profiles`, `home_tariffs`, `push_devices` (only removed on UNREGISTERED or by the user), `load_runtime` and `load_config` (one row per home), `pending_chargers` rows with status `rejected`.

---

## 5. Issues and gaps

| ID | Where | Case | Kind |
|---|---|---|---|
| D-1 | `sessions` (`backend/db/migrations/001_init.sql:113-115`), query `lastPerCharger` `backend/db/sessions.js:96-101` | `DISTINCT ON (charger_id) ... ORDER BY charger_id, started_at DESC` has no `(charger_id, started_at DESC)` index; the fleet view sorts all the home's sessions. | missing index |
| D-2 | `sessions.id_tag` | Filters by card in `list` (`backend/db/sessions.js:74`), `daily` (`:109`) and the homeowner notification backfill (`backend/api/homeowner.js:43-45`, run on each notifications request) have no index on `id_tag`. They rely on the `home_id` index and filter the rest. | missing index |
| D-3 | `user_homes.home_id` | PK is (`username`, `home_id`), so lookups by `home_id` alone cannot use it: `namesByTag` (`backend/db/users.js:111-115`) runs on every Authorize of a card not in `id_tags` (`backend/ocpp/hub.js:303`) and on every card sync. Also the push and fault inserts join on `h.home_id`. | missing index |
| D-4 | `homeowner_notifications.created_at` | The push scan runs every 5 s with `created_at > now() - 15 minutes` (`backend/push.js:47-57`) and `recordFaults` deletes by `created_at` every 30 s (`backend/db/homeownerNotifications.js:28`). The only index starts with `username`. | missing index |
| D-5 | prune queries without a matching index | `load_history` delete by `at` (`backend/db/load.js:23`) cannot use `(home_id, at DESC)`; `charger_meter_samples` by `measured_at` (`backend/db/operations.js:72`) cannot use `(home_id, measured_at)` or the unique key; `operations_alerts` by `resolved_at` (`:73`) cannot use `(home_id, resolved_at)`; `ocpp_commands` by `created_at` (`backend/db/ocpp.js:80`) cannot use `(charger_id, created_at)`. Each hourly delete scans the whole table. `load_history` and `charger_meter_samples` are the largest tables. | missing index |
| D-6 | `audit_log` | Only an index on `ts`. The filters (`home_id`, `actor`, `action LIKE`, `ILIKE '%q%'` over action, actor and detail) in `AUDIT_WHERE` (`backend/db/misc.js:26-31`) and `auditCount` scan. Kept 365 days. | missing index |
| D-7 | `charging_goals` | The 2 s scan (`backend/ocpp/goals.js:43`) filters by `status = ANY(...)` and sorts by `start_at`; the partial unique index is on `charger_id`. The list API (`backend/api/chargingGoals.js:17`) filters by `home_id`, `username` and sorts by `created_at` with no index. `session_id` is a foreign key without an index. | missing index |
| D-8 | `chargers` hot row | `saveLive` updates `chargers` on every status and every MeterValues power value (`backend/ocpp/hub.js:286, 442`). With one row per charger this causes constant row churn on a table that is also read for every dashboard call. | risk |
| D-9 | `devices`, `solar_config` | Tables created in 001 that nothing reads or writes (grep of `backend/`; `solar_config` only belongs to the dead `backend/solar.js`). | unused tables |
| D-10 | no FK on `charger_id` | `sessions`, `reservations`, `ocpp_commands`, `ocpp_messages`, `charger_meter_samples`, `operations_alerts` store the charger id as plain text. For `sessions` this is intended (`backend/db/migrations/001_init.sql:96`). For the others, deleting a charger leaves rows (samples for 14 days, open alerts until the next refresh resolves them), and a new charger created with the same id inherits that history. | missing FK |
| D-11 | text references to people | `operations_alerts.acknowledged_by` and `assigned_to`, `charger_plans.requested_by`, `api_keys.created_by`, `audit_log.actor`, `reservations.id_tag`, `charging_goals.id_tag` are plain text. Renaming or deleting a user leaves stale names (the `audit_log` case is intended). | missing FK |
| D-12 | `charging_goals.session_id` | FK to `sessions(id)` with no `ON DELETE` action. A session can only be deleted through `homes` cascade, where the goal row is also cascaded, so it works today, but any future direct session cleanup will fail while a goal points at it. | gap |
| D-13 | unbounded tables | `sessions`, `session_tariffs`, `charging_goals` (scanned every 2 s), `reservations` (rows stay `active` after expiry; the read filters by `expiry_date`, `backend/db/reservations.js:37`), `api_keys`, rejected `pending_chargers`. No retention job. | unbounded |
| D-14 | `load_history` volume | One row per saved round plus one per reading-triggered round, each holding the full per-charger status JSON (`backend/ocpp/loadManager.js:298-301, 536`). Up to about 17,000 rows per home per day, kept 14 days. | unbounded (bounded by 14 days, large) |
| D-15 | `load_runtime` write size | The full state (up to 400 readings and 4000 samples per charger) is rewritten as one JSON value every round (`backend/ocpp/loadManager.js:605-612`). | risk |
| D-16 | `sessions.status` | Check allows only `charging` and `completed`; there is no state for an abandoned or failed session, so stuck sessions stay `charging` until an admin closes them (see I-6 in `03-ocpp-and-services.md`). `failUnfinished` only fixes `ocpp_commands`, not `sessions` (`backend/db/ocpp.js:51-56`). | gap |
| D-17 | `sessions.transaction_id` | The index is not unique and the sequence cycles at 2^31. Lookups take the newest row for (transaction, charger) (`backend/db/sessions.js:43-49`); that works but depends on `started_at` ordering. | limitation |
| D-18 | amount precision | `sessions.amount` is `NUMERIC(12,2)` but `tariffs.cost` writes 4-decimal values (`backend/ocpp/tariffs.js:51`); PostgreSQL rounds to 2 decimals on every write. The exact running amount lives in `session_tariffs.amount`. | limitation |
| D-19 | missing value checks | No check that `chargers.max_kw` is above 0, `homes.tariff_per_kwh` is not negative, or that `load_config.config` has the expected shape (validated only in code, `backend/ocpp/loadManager.js:225-268`). | gap |
| D-20 | `reservations` has no home index | `reservations.active()` filters by `home_id` (`backend/db/reservations.js:38`) but the only index is `(charger_id, status)`. Small table, low impact. | missing index |
| D-21 | `auth_sessions.username` | `users.setPassword` deletes by `username` (`backend/db/users.js:84`) with no index on `username`; only `expires_at` is indexed. Small table, low impact. | missing index |
