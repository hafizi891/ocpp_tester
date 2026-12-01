# SolGrid CPMS: REST API layer and authentication

SolGrid is a Node 22 + Express + PostgreSQL server that manages home EV chargers over OCPP 1.6J (a standard WebSocket protocol between a charger and a central server). This document covers the HTTP side: how `backend/server.js` starts everything, how sign-in and permissions work, every REST route (84 routes), the command channel the mobile apps use (`POST /api/sites/:serial/commands`), error handling, four end-to-end flows, and problems found in these files. Paths are from the repo root. Line numbers are from the files as they are on disk now.

Date: 2026-12-01
Source: working tree of solgrid_standalone (commit d387fe1 plus uncommitted changes)

Terms used below. **Home**: one customer site; it owns chargers, cards and users. **Scope**: the list of home ids a caller may see. **Permission**: a string such as `chargers.control`; every route checks one. **Session token**: a random string the client sends as `Authorization: Bearer <token>`. **API key**: a long-lived token starting with `cpms_`.

---

## 1. Server bootstrap

### 1.1 What `main()` wires up (`backend/server.js:70`)

Order of start-up:

1. Run database migrations (`migrate`, `backend/server.js:71`). Create the first admin if none exists (`ensureAdmin`, `backend/server.js:44`): needs `BOOTSTRAP_ADMIN`; if no password is set, a random 12-character one is logged once (`backend/server.js:51-54`).
2. Build the services (`backend/server.js:74-85`): `OcppHub` (charger connections), the homeowner notification inbox (`db/homeownerNotifications.attach`, listens to hub `session` events), `LoadManager` (site load balancing), `CardSync`, `PendingChargers`, `ApiSolar` (meter feed), `Operations`, `ChargingGoals`, `PushDelivery` (Firebase push, off unless `FIREBASE_SERVICE_ACCOUNT_FILE` is set, `backend/server.js:84`).
3. Put them in one `ctx` object (`backend/server.js:87-91`) that every router factory receives.
4. Build the Express app.

### 1.2 Middleware order (`backend/server.js:94-131`)

| Order | Line | What |
|---|---|---|
| 1 | `backend/server.js:95-96` | `x-powered-by` off. `trust proxy` is `1` only when `TRUST_PROXY=true`, else `false`. This decides what `req.ip` is. |
| 2 | `backend/server.js:97` | `securityHeaders`: nosniff, no-referrer, X-Frame-Options DENY, COOP same-origin (`backend/server.js:57-65`). No HSTS or CSP here. |
| 3 | `backend/server.js:98` | `express.json({ limit: '64kb' })` |
| 4 | `backend/server.js:100` | `GET /api/health` (checks `SELECT 1`, returns `{ ok, chargersOnline }`). Open, no auth. |
| 5 | `backend/server.js:104` | Every `/api` reply gets `Cache-Control: no-store` |
| 6 | `backend/server.js:105-106` | Open routers: `api/auth` and `api/account` (login, sign-up, password reset). Some routes inside add their own `requireUser`. |
| 7 | `backend/server.js:107` | `requireUser` for everything after this point (401 `sign in again` if no valid token) |
| 8 | `backend/server.js:109-110` | Meter-key guard: a `meter` role may only call `/homes/<id>/load/reading`, else 403 |
| 9 | `backend/server.js:111-116` | Routers: `sites`, `homes`, `homeowner`, `operations`, `chargingGoals`, `admin`, all mounted at `/api` |
| 10 | `backend/server.js:117` | JSON 404 for unknown `/api/*` |
| 11 | `backend/server.js:120-130` | Dashboard: if `frontend/dist/index.html` exists, serve static files (`assets/` cached 1 year, others `no-cache`) and `GET *` returns `index.html` with a Content-Security-Policy (`backend/server.js:67-68`). If not built, it only logs a message. |
| 12 | `backend/server.js:131` | `errorHandler` (section 5) |

### 1.3 WebSockets (`backend/server.js:133-175`)

One HTTP server carries two WebSocket services, split by URL in the `upgrade` handler.

| Endpoint | Who | Auth | Code |
|---|---|---|---|
| `/socket.io/` | Dashboard and apps (live updates) | Session token in `socket.handshake.auth.token`; meter keys refused | `backend/server.js:139`, `backend/live.js:16-26` |
| `/ocpp` and `/ocpp/<charger-id>` | Chargers | HTTP Basic Auth checked by `hub.authenticate` (`backend/server.js:156`; implementation is in `backend/ocpp/hub.js`, outside this document) | `backend/server.js:144-175` |

Notes on the OCPP upgrade path:
- Subprotocol: answers `ocpp1.6` if asked, else none, so chargers that ask for nothing still connect (`backend/server.js:148`).
- Max message 64 KB (`backend/server.js:146`).
- An unknown charger id (error 404) is held in a "pending" list for staff to approve (`backend/server.js:161-163`, `ocpp/pending.js`).
- Anything else gets a raw `401`, `404` or `500` and the socket closes (`backend/server.js:164-167`). A last `.catch` closes only that one socket so a bad connection cannot crash the process (`backend/server.js:171-174`).
- `destroyUpgrade: false` stops socket.io closing OCPP upgrades while they wait for authentication (`backend/server.js:138-139`).

Live rooms (`backend/live.js`): after sign-in a socket joins rooms by what it may see.

| Room | Who joins | Receives | Code |
|---|---|---|---|
| `staff` | Users whose scope is "all homes" (superadmin, staff, viewer, unless an API key limits them) | charger, session, command events of every home; `pending` events | `backend/live.js:31-32`, `backend/live.js:51-53`, `backend/server.js:141` |
| `home:<id>` | Everyone with that home in scope | `charger` events | `backend/live.js:35`, `backend/live.js:51` |
| `homeall:<id>` | Non-homeowners with that home | all `session` and `command` events | `backend/live.js:36` |
| `tag:<home>:<card>` | A homeowner with a card | their own sessions | `backend/live.js:37`, `backend/live.js:52` |
| `cp:<charger>` | On `watch` event, needs `ocpp.log` and home access | raw OCPP messages | `backend/live.js:40-45`, `backend/live.js:54` |

Every 60 seconds the server re-checks each socket's token and disconnects it if the session is gone or its role, card or homes changed (`backend/live.js:57-69`). So a logout can take up to a minute to cut a live socket.

### 1.4 Background timers and shutdown

| Timer | Interval | Does | Code |
|---|---|---|---|
| Heartbeat | 30 s, hardcoded | `hub.heartbeat()` | `backend/server.js:179` |
| Prune | 1 h, hardcoded | Delete old OCPP messages (`MSG_RETENTION_DAYS`), expired login sessions, expired email codes, old audit rows, old pending chargers | `backend/server.js:180-186` |
| Live re-check | 60 s | See 1.3 | `backend/live.js:57` |

The services started in step 2 run their own timers (card sync, load control, solar feed, operations, goals, push); those are not in the files covered here. `SIGTERM` and `SIGINT` stop the timers, close the services and DB pool, and exit; a 10 s force-exit guard is set (`backend/server.js:195-219`).

### 1.5 Environment variables (`backend/config.js`)

`num()` (`backend/config.js:6`) returns the default when the variable is missing, empty or not a number.

| Variable | Default | Meaning | Line |
|---|---|---|---|
| `PORT` | `3001` | HTTP port | `backend/config.js:23` |
| `HOST` | `0.0.0.0` | Bind address | `backend/config.js:24` |
| `PUBLIC_URL` | `http://localhost:3001` | Public address; trailing `/` removed; `http` becomes `ws` for the charger URL (`backend/server.js:41`) | `backend/config.js:26` |
| `DATABASE_URL` | (built from `DB_*`) | Wins if set | `backend/config.js:13-14` |
| `DB_USER` / `DB_PASSWORD` / `DB_HOST` / `DB_PORT` / `DB_NAME` | `cpms` / `cpms` / `localhost` / `5432` / `cpms` | Used only without `DATABASE_URL` | `backend/config.js:15-19` |
| `DB_SSL` | off | `true` adds `?sslmode=require` | `backend/config.js:18` |
| `DB_POOL_MAX` | `10` | Pool size | `backend/config.js:28` |
| `FRONTEND_DIR` | `<repo>/frontend/dist` | Built dashboard | `backend/config.js:30` |
| `TRUST_PROXY` | off | `true` = trust one proxy hop | `backend/config.js:32` |
| `SESSION_HOURS` | `12` | Login token lifetime | `backend/config.js:34` |
| `OCPP_HEARTBEAT_INTERVAL` | `60` | Seconds told to chargers | `backend/config.js:35` |
| `CMD_PENDING_TTL_S` | `300` | How long a queued command may wait | `backend/config.js:36` |
| `COMMAND_REPLY_TIMEOUT_S` | `20` | Wait for a charger's reply | `backend/config.js:37` |
| `MSG_RETENTION_DAYS` | `14` | OCPP message log retention | `backend/config.js:38` |
| `DEFAULT_CHARGER_MAX_KW` | `22` | Max kW when a charger is created without one (`backend/server.js:90`) | `backend/config.js:39` |
| `CARD_SYNC_DELAY_S` | `30` | Delay before pushing a card list | `backend/config.js:41` |
| `LOAD_CONTROL_S` | `30` | Load management round | `backend/config.js:43` |
| `API_SOLAR_URL` / `_EMAIL` / `_PASSWORD` / `_POLL_S` | empty / empty / empty / `60` (min 1) | api_solar meter feed; empty URL = off | `backend/config.js:46-51` |
| `BOOTSTRAP_ADMIN` / `BOOTSTRAP_ADMIN_PASSWORD` | empty | First superadmin | `backend/config.js:54-55` |
| `SMTP_HOST` / `_PORT` / `_SECURE` / `_REQUIRE_TLS` / `_USER` / `_PASSWORD` / `_FROM` | empty / `587` / on for port 465 / on / empty / empty / `SMTP_USER` | Outgoing mail; empty host = email off | `backend/config.js:58-68` |

`FIREBASE_SERVICE_ACCOUNT_FILE` is read by `backend/push.js`, not `config.js`. `.env` is loaded by `dotenv` (`backend/config.js:3`).

---

## 2. Authentication and authorization

### 2.1 Login

`POST /api/login` (`backend/api/auth.js:16`) calls `sessions.login(username, password, req.ip)` (`backend/auth/sessions.js:16`):

1. **Lockout check.** In-memory map `failures` keyed `ip|username`. If locked, 429 `too many attempts, try again in 15 minutes` (`backend/auth/sessions.js:17-20`).
2. **Password check.** `users.getWithHash` then `checkPassword` (scrypt, `backend/auth/crypto.js:12`). Format is `scrypt:<salt hex>:<hash hex>` (`backend/auth/crypto.js:7-10`).
3. **On failure** count within a 15 minute window; the 5th failure locks that key for 15 minutes (`backend/auth/sessions.js:12-13`, `22-29`). Returns 401 `wrong username or password`. The route writes a `login.failed` audit row (`backend/api/auth.js:20`).
4. **On success** the failure counter is cleared and `start()` makes a token (`backend/auth/sessions.js:31-33`).
5. `start()` (`backend/auth/sessions.js:37`): `randomToken()` is 32 random bytes in base64url (`backend/auth/crypto.js:37`). Only the **SHA-256 hash** is stored in table `auth_sessions (token_hash, username, expires_at)` (`backend/auth/sessions.js:40-41`). Expiry is `now + SESSION_HOURS` (default 12 h). No sliding renewal: the token dies at a fixed time.
6. Reply: `{ token, expires_at, installer, role, user }` (`backend/api/auth.js:24`). `installer` is the username (a name kept from an older backend).

Logout deletes the hash (`backend/auth/sessions.js:45`). Expired rows are deleted hourly (`backend/auth/sessions.js:83`). Changing a password deletes every other session of that user (`backend/db/users.js:84`).

```mermaid
sequenceDiagram
    participant C as Client (app or dashboard)
    participant R as api/auth.js POST /api/login
    participant S as auth/sessions.js login()
    participant U as db/users.js
    participant DB as PostgreSQL
    C->>R: { username, password }
    R->>S: login(username, password, req.ip)
    S->>S: failures map: locked for ip|username?
    alt locked
        S-->>R: httpError 429
    end
    S->>U: getWithHash(username)
    U->>DB: SELECT user + password_hash
    DB-->>U: row or none
    S->>S: checkPassword (scrypt, timing-safe compare)
    alt wrong or unknown user
        S->>S: count failure, 5th locks 15 min
        S-->>R: httpError 401
        R->>DB: audit login.failed (not awaited)
        R-->>C: 401 { error }
    else correct
        S->>S: token = randomToken(); store sha256(token)
        S->>DB: INSERT auth_sessions(token_hash, username, expires_at)
        S-->>R: { token, expires, user }
        R->>DB: audit login (not awaited)
        R-->>C: 200 { token, expires_at, installer, role, user }
    end
```

### 2.2 Who is calling: `userForToken` (`backend/auth/sessions.js:75`)

The token is read from `Authorization: Bearer <t>` or the `X-API-Key` header (`backend/auth/sessions.js:88-92`). Then:

- Token starts with `cpms_` (`API_KEY_PREFIX`, `backend/auth/sessions.js:50`): treated as an **API key**.
- Otherwise: look up `sha256(token)` in `auth_sessions` where not expired, then load the user (`backend/auth/sessions.js:78-80`). The user row is read again on every request, so a role or home change applies at once.

`requireUser` (`backend/auth/access.js:37`) sets `req.user` or answers 401 `sign in again`.

### 2.3 API keys and scopes

Lookup (`backend/auth/sessions.js:55-70`): hash the key, find an active row (`revoked_at IS NULL` and not expired, `backend/db/apiKeys.js:34-37`). `last_used_at` is updated at most once a minute per key (`backend/auth/sessions.js:51`, `57-60`). The key becomes a user-shaped object `{ username: "api:<name>", role, homes, keyHomes, idTag: '', apiKey }`.

| Key scope | Acts as role | Meaning | Code |
|---|---|---|---|
| `write` | `staff` | Staff permissions | `backend/auth/sessions.js:66` |
| `read` | `viewer` | View only | `backend/auth/sessions.js:66` |
| `meter` | `meter` (not a person's role) | Only `load.reading`; the server-level guard allows only `/homes/<id>/load/reading` | `backend/auth/permissions.js:46`, `backend/server.js:109-110` |
| unknown value | `viewer` | Safe fallback | `backend/auth/sessions.js:66` |

`keyHomes` (the key's `homes` column) limits the key to those homes; null means "as the role allows" (`backend/auth/access.js:15`, `21`).

`requirePerson` (`backend/auth/access.js:54`) answers 403 `API keys cannot do this; sign in as a person`. It is attached to account, setup, charger-password, alert, push and homeowner-inbox routes. It is **not** attached to every sensitive route (see issues I-3, I-4).

Only meter keys can be created through the API (`POST /api/homes/:homeId/load/keys`, `backend/api/homes.js:534-544`; the key is shown once, its first 12 characters are stored as `prefix`). Not verifiable from code: how `write` and `read` keys are created. No route or script in `backend/` or `scripts/` calls `apiKeys.create` for them, so it must be done directly in the database.

### 2.4 Roles and permissions (`backend/auth/permissions.js`)

Fixed roles (`backend/auth/permissions.js:12`): `superadmin`, `staff`, `technician`, `viewer`, `driver` (labelled "Homeowner"). Routes check a permission, never a role name (`backend/auth/permissions.js:3-4`), through `can(user, permission)` (`backend/auth/permissions.js:51`). `*` means everything.

`VIEW` set (`backend/auth/permissions.js:21-24`): `homes.view chargers.view sessions.view cards.view profiles.view load.view ocpp.log audit.view operations.view`.

| Permission | superadmin | staff | technician | viewer | driver | meter |
|---|---|---|---|---|---|---|
| `homes.view`, `chargers.view`, `sessions.view`, `profiles.view` | yes | yes | yes | yes | yes | |
| `cards.view`, `load.view`, `ocpp.log`, `audit.view`, `operations.view` | yes | yes | yes | yes | | |
| `homes.manage` | yes | yes | | | | |
| `homes.join_code` | yes | yes | yes | | | |
| `homes.delete` | yes | | | | | |
| `chargers.manage` | yes | yes | | | | |
| `chargers.control` | yes | yes | yes | | | |
| `chargers.maintain` | yes | | yes | | | |
| `sessions.fix` | yes | | yes | | | |
| `cards.manage` | yes | yes | | | | |
| `profiles.manage`, `profiles.apply` | yes | yes | yes | | yes | |
| `load.manage` | yes | yes | | | | |
| `load.reading` | yes | yes | | | | yes |
| `users.manage_homeowners`, `users.manage_technicians` | yes | yes | | | | |
| `alerts.manage` | yes | yes | yes | | | |
| `charge.own` | yes | yes | yes | | yes | |
| `setup.manage` | yes | | | | | |

Source lines: superadmin `backend/auth/permissions.js:27`, staff `28-34`, technician `35-41`, viewer `42`, driver `44`, meter `46`. `setup.manage` and `homes.delete` appear in no list; only `*` reaches them. Note `chargers.maintain` is not in the staff list, so staff (and write API keys) cannot send raw OCPP commands, unlock, reset, change configuration or update firmware.

`canManageRole(user, role)` (`backend/auth/permissions.js:62`): superadmin manages every role; staff manage `driver` (homeowners) and `technician`; nobody else manages anything. Staff, viewer and other superadmin accounts are managed only by a superadmin.

### 2.5 Home scoping (`backend/auth/access.js`)

| Function | Rule | Line |
|---|---|---|
| `seesAllHomes(user)` | Role in `ALL_HOMES` (superadmin, staff, viewer; `backend/auth/permissions.js:19`) and not limited by an API key | `backend/auth/access.js:15` |
| `homeScope(user)` | `keyHomes` if set; else `null` (all homes) for `seesAllHomes`; else `user.homes` (rows of `user_homes`) | `backend/auth/access.js:21` |
| `canSeeHome` / `assertHome` | In scope or throw 404 `home not found` (404, not 403, so ids cannot be probed) | `backend/auth/access.js:23-30` |
| `ownCardOnly(user)` | True for `driver` | `backend/auth/access.js:18` |

- **Technician**: sees only homes linked to their account in `user_homes`. Assignment is set by an admin through `homes` in `POST /api/users` and `PATCH /api/users/:username` (`backend/api/admin.js:68`, `90`). A technician is also a valid alert assignee only if `canSeeHome` (`backend/api/operations.js:57-61`).
- **Homeowner (`driver`) own-card rules**: they see their homes, but sessions, stats, energy, fleet "last session" and live session events are filtered to sessions whose `id_tag` equals their own card (`ownTag`, `backend/api/homes.js:55`; used at `backend/api/homes.js:153`, `311`, `314`, `341-343`, `370`; `backend/live.js:36-37`). With no card they get empty results (`backend/api/homes.js:311`, `369`). Their card is set by themselves through `POST /api/me/card` (`backend/api/auth.js:36`); a card belongs to one account only (`backend/api/auth.js:41-44`). These filters apply to REST routes only; the command channel does not apply them (issue I-1).
- **Sign-up** adds the new homeowner to one home chosen by the join code (`backend/api/account.js:115-118`).

### 2.6 Rate limiting

| Limit | Key | Rule | Line |
|---|---|---|---|
| Login lockout | `ip|username` | 5 failures within 15 min locks 15 min; in memory; map capped at 10,000 entries (oldest dropped) | `backend/auth/sessions.js:12-14`, `22-29` |
| `rateLimit` factory | `req.ip` | `max` calls per `windowMs`, else 429 with `Retry-After`; map capped at 10,000 | `backend/auth/rateLimit.js:7-26` |
| `signup` | IP | 10 per hour | `backend/api/account.js:27` |
| `code` | IP | 20 per 15 min (verify and reset) | `backend/api/account.js:28` |
| `send` | IP | 6 per 15 min (resend and forgot) | `backend/api/account.js:29` |
| `change` | IP | 10 per 15 min (change password) | `backend/api/account.js:30` |

All are per process and reset on restart (`backend/auth/rateLimit.js:3-4`). Not verifiable from code: how many server processes run in production.

### 2.7 Sign-up, email codes, password reset (`backend/api/account.js`)

Codes are 6 digits (`crypto.randomInt`, `backend/db/emailCodes.js:12`), stored as a SHA-256 salted with the username (`backend/db/emailCodes.js:14`), compared in constant time (`backend/db/emailCodes.js:16-20`). `MAX_ATTEMPTS` is 5 (`backend/db/emailCodes.js:10`). A new code can be asked for only after 60 s (`RESEND_AFTER_MS`, `backend/api/account.js:23`, `44`). All three flows need SMTP; otherwise 503 (`backend/api/account.js:40-42`).

Sign-up:
1. `POST /api/signup` validates username (`USERNAME`, 2-32 chars), email, password (10-200 chars, `backend/api/account.js:33-38`) and the **join code** (`homes.byJoinCode`). A wrong join code is audited (`backend/api/account.js:67-70`).
2. Refuses a taken username, or a pending sign-up by a different email (409). Stores a pending row with the password hash, emails the code. If the email fails the pending row is deleted and 502 returned (`backend/api/account.js:77-81`). Reply 202.
3. `POST /api/signup/resend` sends a fresh code (`backend/api/account.js:86`).
4. `POST /api/signup/verify`: wrong codes add an attempt; after 5 the pending row is deleted. The right code creates a `driver` user linked to the home with `emailVerified: true`, deletes the pending row and returns a session token (201) (`backend/api/account.js:101-125`).

Forgotten password:
1. `POST /api/password/forgot` always answers `{ ok: true }` whether or not the account exists. For each matching account with an email (a login containing `@` matches all accounts using that email, `backend/db/users.js:88-92`) it sends a code unless one was sent within the last minute (`backend/api/account.js:130-143`).
2. `POST /api/password/reset` needs login, code and a new password. A matching open code sets the new password, marks the email verified, deletes the code and, through `users.setPassword`, ends every session of that user (`backend/api/account.js:145-160`, `backend/db/users.js:84`).

Change password while signed in: `POST /api/me/password` checks the current password and keeps only the calling session (`backend/api/account.js:164-177`).

### 2.8 An authorised API request

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Express app (server.js)
    participant RU as requireUser (auth/access.js)
    participant SS as userForToken (auth/sessions.js)
    participant DB as PostgreSQL
    participant RT as Router (e.g. api/homes.js)
    participant H as Handler
    C->>A: GET /api/homes/5/stats  Authorization: Bearer T
    A->>A: securityHeaders, json parser, Cache-Control no-store
    A->>RU: requireUser
    RU->>SS: userForToken(bearer(req))
    alt token starts with cpms_
        SS->>DB: api_keys by sha256(key), active only
        SS-->>RU: user-shaped object (role staff/viewer/meter, keyHomes)
    else session token
        SS->>DB: auth_sessions by sha256(T) not expired
        SS->>DB: users.get(username) with homes and permissions
        SS-->>RU: user
    end
    alt no user
        RU-->>C: 401 { error: "sign in again" }
    end
    A->>A: meter role and path is not /homes/N/load/reading ? 403
    A->>RT: matching router
    RT->>RT: requirePermission(permission) uses can(user, permission), else 403
    RT->>H: handler
    H->>H: assertHome(user, homeId): homeScope else 404
    H->>DB: db function
    H-->>C: 200 JSON
```

---

## 3. Endpoint reference

All routers are mounted at `/api` (`backend/server.js:105-116`), so the full path is `/api` plus the Path column. "any signed in" means `requireUser` only (no permission string). "home access" means `assertHome` (404 if the home is outside the caller's scope). Handler lines are the line of the `r.<method>(` call. Router-level checks (`requirePerson`) are marked as "+person".

Total: 84 routes (1 in `server.js`, 83 in `api/*.js`).

### 3.0 `backend/server.js`

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/health` | none (open) | none | `{ ok: true, chargersOnline }` | `backend/server.js:100` | `pool.query('SELECT 1')`, `hub.list` |

### 3.1 `backend/api/auth.js` (sign-in and own card)

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| POST | `/api/login` | none (open) | body `{ username, password }` | `{ token, expires_at, installer, role, user }`; 401, 429 | `backend/api/auth.js:16` | `sessions.login`, `misc.audit` |
| POST | `/api/logout` | none (open; works with any bearer) | none | `{ ok: true }` | `backend/api/auth.js:27` | `sessions.logout` |
| GET | `/api/me` | any signed in | none | `{ user }` (for an API key: the key-shaped user) | `backend/api/auth.js:32` | none |
| POST | `/api/me/card` | any signed in, +person | `{ idTag }` (1-20 printable ASCII, empty removes) | `{ user }`; 400, 409 if card is another account's | `backend/api/auth.js:36` | `users.byTag`, `users.setCard`, `misc.audit`, `cardSync.homesChanged` |
| POST | `/api/pass` | any signed in, +person | none | `{ pass (base64), signature: '', installer, role, expires_at, devices: [] }` (legacy shape for old apps) | `backend/api/auth.js:57` | none (builds the pass in memory, 48 h `exp`) |

### 3.2 `backend/api/account.js` (self-service accounts)

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| POST | `/api/signup` | none; rate limit `signup` | `{ username, email, password, joinCode }` | 202 `{ username, email, home, minutes }`; 400, 409, 429, 502, 503 | `backend/api/account.js:58` | `homes.byJoinCode`, `users.get`, `codes.signup`, `codes.putSignup`, `mail.send`, `codes.deleteSignup`, `audit` |
| POST | `/api/signup/resend` | none; `send` | `{ username }` | `{ username, email, minutes }`; 404, 429, 502 | `backend/api/account.js:86` | `codes.signup`, `homes.get`, `codes.resendSignup`, `mail.send` |
| POST | `/api/signup/verify` | none; `code` | `{ username, code }` | 201 `{ token, expires_at, installer, role, user }`; 400, 404 | `backend/api/account.js:101` | `codes.signup`, `codes.codeMatches`, `codes.addAttempt`, `users.create`, `codes.deleteSignup`, `sessions.start`, `users.get`, `audit` |
| POST | `/api/password/forgot` | none; `send` | `{ login }` (username or email) | `{ ok: true, minutes }` (same for unknown accounts) | `backend/api/account.js:130` | `users.forLogin`, `codes.resets`, `codes.putReset`, `mail.send`, `audit` |
| POST | `/api/password/reset` | none; `code` | `{ login, code, password }` | `{ ok: true, username }`; 400 | `backend/api/account.js:145` | `users.forLogin`, `codes.resets`, `codes.codeMatches`, `codes.addAttempt`, `users.setPassword`, `codes.deleteReset`, `audit` |
| POST | `/api/me/password` | any signed in, +person; `change` | `{ current, password }` | `{ ok: true }`; 400 | `backend/api/account.js:164` | `users.getWithHash`, `checkPassword`, `users.setPassword` (keeps this session), `audit`, `mail.send` |

Mount-order note: `/api/me` and `/api/me/card` (in `auth.js`) and the `account.js` routes run **before** the server-wide `requireUser` and the meter-key guard (`backend/server.js:105-110`), so a meter key can call `GET /api/me` (issue I-12).

### 3.3 `backend/api/sites.js` (apps' "online" path)

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/sites` | any signed in | none | `{ sites: [{ serial (home code), name, home_id, online, lee_number, address, chargers: [{ id, name, online }] }] }` for homes in scope | `backend/api/sites.js:15` | `homes.list(homeScope)`, `hub.list` |
| POST | `/api/sites/:serial/commands` | per command (section 4); home access by code | `:serial` 4-32 letters/digits; body `{ cmd, ...args }` | HTTP 200 with `{ cmd, ok, msg, data, id? }` even when the command failed; 400 bad id or no `cmd`; 403 no access | `backend/api/sites.js:33` | `homes.getByCode`, `canSeeHome`, `commands.run` |

### 3.4 `backend/api/homes.js` (homes, chargers, sessions, cards, car profiles, site limit)

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/homes` | any signed in | none | array of homes in scope | `backend/api/homes.js:80` | `homes.list` |
| GET | `/api/homes/:homeId` | home access | none | home object | `backend/api/homes.js:84` | `homes.get` |
| POST | `/api/homes` | `homes.manage` | `{ name (required), address, timezone, tariffPerKwh (0 to <100), openAuth, leeNumber, stationCode }` | 201 home; 400, 409 (Lee number or station already used) | `backend/api/homes.js:102` | `homes.getByLeeNumber`, `homes.getByStationCode`, `homes.create`, `audit` |
| PATCH | `/api/homes/:homeId` | `homes.manage`, home access | same fields, all optional | updated home | `backend/api/homes.js:111` | `homes.update`, `audit` |
| GET | `/api/homes/:homeId/join-code` | `homes.join_code` | none | `{ joinCode }` (null = sign-up off) | `backend/api/homes.js:122` | `homes.joinCode` |
| POST | `/api/homes/:homeId/join-code` | `homes.manage`, +person | `{ off?: true }` | `{ joinCode }` (new code; old stops working) | `backend/api/homes.js:128` | `homes.setJoinCode`, `audit` |
| DELETE | `/api/homes/:homeId` | `homes.delete` (superadmin) | none | `{ ok: true }`; 409 while chargers remain | `backend/api/homes.js:136` | `homes.remove`, `audit` |
| GET | `/api/fleet` | any signed in | none | `{ homes: [{ ...home, chargers: [charger + lastSession], online, faults, charging }] }` | `backend/api/homes.js:145` | `homes.list`, `sessionsDb.lastPerCharger`, `hub.list` |
| GET | `/api/chargers` | any signed in | query `homeId?` | array of charger views | `backend/api/homes.js:168` | `hub.list` |
| GET | `/api/chargers/:chargerId` | home access (via charger) | none | charger view | `backend/api/homes.js:178` | `hub.get`, `hub.view` |
| GET | `/api/pending-chargers` | `chargers.manage`, all-homes callers only | none | list of waiting chargers | `backend/api/homes.js:187` | `ctx.pending.list` |
| POST | `/api/pending-chargers/:chargerId/approve` | `chargers.manage`, access to target home | `{ homeId, name?, maxKw? (0-350), phases? (1 or 3, default 3) }` | 201 charger view | `backend/api/homes.js:192` | `homes.get`, `pending.approve`, `audit` |
| POST | `/api/pending-chargers/:chargerId/reject` | `chargers.manage`, all-homes callers only | none | `{ ok: true }` | `backend/api/homes.js:204` | `pending.reject`, `audit` |
| POST | `/api/chargers` | `chargers.manage` | `{ id (1-48 of A-Za-z0-9._-), homeId, name?, maxKw?, phases? }` | 201 `{ charger, password, url }` (password shown once) | `backend/api/homes.js:211` | `homes.get`, `chargers.create`, `hashPassword`, `hub.reload`, `pending.forget`, `audit` |
| PATCH | `/api/chargers/:chargerId` | `chargers.manage` | `{ name?, maxKw?, phases?, homeId? }` | charger view | `backend/api/homes.js:229` | `chargers.update`, `hub.reload`, `profiles.forget`, `hub.sendSafetyMax`, `audit` |
| POST | `/api/chargers/:chargerId/password` | `chargers.manage`, +person | none | `{ password, url }` (new password, charger is disconnected) | `backend/api/homes.js:250` | `chargers.setPassword`, `hub.reload`, `hub.disconnect`, `audit` |
| DELETE | `/api/chargers/:chargerId` | `chargers.manage` | none | `{ ok: true }` | `backend/api/homes.js:260` | `chargers.remove`, `hub.reload`, `audit` |
| POST | `/api/chargers/:chargerId/commands` | `chargers.maintain` | `{ action (3-40 letters), payload?, wait? }` | `wait:true`: the charger's reply; else 202 with the queued command | `backend/api/homes.js:270` | `hub.request` or `hub.send`, `audit` |
| POST | `/api/chargers/:chargerId/commissioning` | `chargers.maintain` | none | verdict per OCPP command | `backend/api/homes.js:283` | `commissioning.runOcppChecks`, `audit` |
| GET | `/api/chargers/:chargerId/commands` | `ocpp.log` | query `limit` (default 80, DB caps 500) | command history | `backend/api/homes.js:289` | `ocppDb.listCommands` |
| GET | `/api/chargers/:chargerId/messages` | `ocpp.log` | query `limit`, `format=csv` | raw OCPP messages (JSON or CSV) | `backend/api/homes.js:294` | `ocppDb.listMessages`, `sendCsv` |
| GET | `/api/sessions` | any signed in | query `homeId?`, `chargerId?`, `from?`, `to?`, `limit` (default 200, DB caps 2000), `format=csv` | sessions with `user` name; homeowners see own card only | `backend/api/homes.js:303` | `sessionsDb.list`, `users.namesByTag`, `sendCsv` |
| POST | `/api/sessions/:id/force-close` | `sessions.fix` | none | closed session | `backend/api/homes.js:325` | `sessionsDb.get`, `hub.forceClose`, `audit` |
| GET | `/api/homes/:homeId/stats` | home access | none | `{ activeSessions, totalKwhToday, costToday, totalKwhAllTime, costAllTime, chargers, online, faults }` | `backend/api/homes.js:334` | `P.localMidnightIso`, `sessionsDb.totals` or `sessionsDb.list` (homeowner), `hub.list` |
| GET | `/api/homes/:homeId/energy` | home access | query `days` (1-400, default 30) | `{ timezone, tariffPerKwh, days: [...] }` | `backend/api/homes.js:366` | `sessionsDb.daily` |
| GET | `/api/homes/:homeId/id-tags` | `cards.view` | none | RFID cards of the home | `backend/api/homes.js:375` | `tags.list` |
| PUT | `/api/homes/:homeId/id-tags/:idTag` | `cards.manage` | `{ status? (Accepted/Blocked/Expired/Invalid/ConcurrentTx), expiryDate?, parentIdTag?, note? }` | saved card | `backend/api/homes.js:379` | `tags.upsert`, `audit`, `cardSync.homeChanged` |
| DELETE | `/api/homes/:homeId/id-tags/:idTag` | `cards.manage` | none | `{ ok: true }`; 404 | `backend/api/homes.js:395` | `tags.remove`, `audit`, `cardSync.homeChanged` |
| GET | `/api/homes/:homeId/car-profiles` | `profiles.view` | none | car profiles | `backend/api/homes.js:422` | `profiles.listCar` |
| POST | `/api/homes/:homeId/car-profiles` | `profiles.manage` | `{ name (max 60), maxKw (0-350), phases (1/3), schedule, color? }` | 201 profile | `backend/api/homes.js:426` | `profiles.insertCar`, `P.normalizeSchedule`, `audit` |
| PUT | `/api/homes/:homeId/car-profiles/:profileId` | `profiles.manage` | same | updated profile | `backend/api/homes.js:433` | `profiles.getCar`, `profiles.updateCar` |
| DELETE | `/api/homes/:homeId/car-profiles/:profileId` | `profiles.manage` | none | `{ ok: true }` | `backend/api/homes.js:439` | `profiles.deleteCar`, `audit` |
| POST | `/api/homes/:homeId/car-profiles/:profileId/apply` | `profiles.apply` | `{ chargerId? }` (optional if the home has one charger) | `{ reply: { status }, running }` | `backend/api/homes.js:447` | `P.carProfileProblem`, `planService.applyPlan`, `audit` |
| GET | `/api/homes/:homeId/load` | `load.view` | none | load-manager state plus `feed` status and `meterTestTools` flag | `backend/api/homes.js:465` | `ctx.load.get`, `ctx.feed.status`, `getSetting` |
| GET | `/api/homes/:homeId/load/history` | `load.view` | `limit`, `format=csv` | history rows (CSV: one line per charger per round) | `backend/api/homes.js:470` | `db/load.history`, `sendCsv` |
| GET | `/api/homes/:homeId/load/check` | `load.view` | none | commissioning check of load balancing | `backend/api/homes.js:484` | `commissioning.loadCheck` |
| GET | `/api/api-solar/stations` | `load.manage`, +person | query `search` (max 80) | stations with the linked home | `backend/api/homes.js:490` | `ctx.feed.enabled`, `ctx.feed.stations`, `homes.getByStationCode` |
| POST | `/api/homes/:homeId/load` | `load.manage` | any of the load-config fields (validated in `LoadManager.update`) | new load state | `backend/api/homes.js:501` | `ctx.load.update`, `audit` |
| POST | `/api/homes/:homeId/load/reading` | `load.reading` (staff, superadmin, meter key) | `{ kw` or `watts, at? (ISO or Unix s) or minutesAgo?, phaseKw? }` | meter key: `{ ok, at, mode }`; person: full load state | `backend/api/homes.js:511` | `ctx.load.addReading`, `ctx.load.tick`, `ctx.load.get` |
| GET | `/api/homes/:homeId/load/keys` | `load.manage`, +person | none | meter keys of the home (no secrets) | `backend/api/homes.js:530` | `apiKeys.list` |
| POST | `/api/homes/:homeId/load/keys` | `load.manage`, +person | `{ name? (max 60) }` | 201 `{ id, name, key }` (key shown once) | `backend/api/homes.js:534` | `randomToken`, `sha256`, `apiKeys.create`, `audit` |
| DELETE | `/api/homes/:homeId/load/keys/:keyId` | `load.manage`, +person | none | `{ ok: true }`; 404 | `backend/api/homes.js:546` | `apiKeys.list`, `apiKeys.revoke`, `audit` |

### 3.5 `backend/api/homeowner.js` (homeowner app: plans, notifications)

Router-level `requirePerson` on `/homes/:homeId/charging-plans`, `/homes/:homeId/notifications` and `/me/notification-preferences` (`backend/api/homeowner.js:11`).

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/homes/:homeId/charging-plans` | `profiles.view`, +person | none | one plan state per charger | `backend/api/homeowner.js:16` | `hub.list`, `planService.planState` |
| POST | `/api/homes/:homeId/charging-plans/:chargerId/enabled` | `profiles.apply`, +person | `{ enabled: boolean }` | `{ reply: { status }, running }`; 404 if no plan saved | `backend/api/homeowner.js:20` | `charger_plans` read, `planService.applyPlan` |
| GET | `/api/me/notification-preferences` | any signed in, +person | none | `{ charging, fault, plan }` (default all true) | `backend/api/homeowner.js:29` | `homeowner_notification_preferences` |
| PUT | `/api/me/notification-preferences` | any signed in, +person | `{ charging, fault, plan }` all booleans | saved prefs | `backend/api/homeowner.js:33` | same table (upsert) |
| GET | `/api/homes/:homeId/notifications` | home access, +person (no permission string) | none | up to 100 notifications of the last 30 days `{ id, category, message, createdAt, readAt }` | `backend/api/homeowner.js:39` | three reconcile `INSERT ... SELECT` statements, then a select (flow 6.3) |
| POST | `/api/homes/:homeId/notifications/:id/read` | home access, +person | none | `{ ok: true }`; 404 | `backend/api/homeowner.js:58` | `UPDATE homeowner_notifications` |

### 3.6 `backend/api/operations.js` (operations board)

Router-level `requirePermission('operations.view')` on `/operations` (`backend/api/operations.js:15`).

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/operations` | `operations.view` | none | `{ at, homes (with load), chargers (with state and activeSessions), alerts, alertCounts, energy, totals, counts, power, assignees }` | `backend/api/operations.js:17` | `ctx.operations.refresh`, `homes.list`, `store.alerts/energy/totals/alertCounts`, `users.list` (only for `alerts.manage` persons), `hub.list`, `category`, `ctx.load.get` |
| GET | `/api/operations/power` | `operations.view` | query `chargerId`, `hours` (1, 6 or 24) | `{ chargerId, hours, samples }` | `backend/api/operations.js:39` | `hub.get`, `store.series` |
| POST | `/api/operations/alerts/:id` | `operations.view` and `alerts.manage`, +person | `{ acknowledge?: true, assignedTo?: username or null }` | updated alert; 409 if already recovered | `backend/api/operations.js:49` | `store.getAlert`, `users.get`, `store.updateAlert`, `audit` |

### 3.7 `backend/api/chargingGoals.js` (charging goals, tariff, push)

Router-level `requirePerson` on `/homes/:homeId/charging-goals`, `/homes/:homeId/tariff`, `/me/push-devices`, `/me/push-status` (`backend/api/chargingGoals.js:12`).

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/homes/:homeId/charging-goals` | `charge.own`, +person | none | caller's last 30 goals `{ id, chargerId, targetKwh, expectedKw, startAt, readyBy, status, deliveredKwh, message }` | `backend/api/chargingGoals.js:15` | `charging_goals` select |
| POST | `/api/homes/:homeId/charging-goals` | `charge.own`, +person | `{ chargerId, ...goal fields }` (validated in `goals.create`) | 201 goal | `backend/api/chargingGoals.js:19` | `hub.list`, `goals.create` |
| POST | `/api/homes/:homeId/charging-goals/:id/cancel` | `charge.own`, +person | none | cancelled goal; 409 if a command holds the lock, 404 if not active | `backend/api/chargingGoals.js:25` | advisory lock `goal:<id>`, `UPDATE charging_goals` |
| GET | `/api/homes/:homeId/tariff` | home access, +person (no permission string) | none | `{ settings, timezone, currency: 'MYR' }` | `backend/api/chargingGoals.js:34` | `tariffs.get` |
| PUT | `/api/homes/:homeId/tariff` | `charge.own`, +person | tariff settings (checked by `tariffs.normalize`) | `{ settings, timezone, currency }` | `backend/api/chargingGoals.js:35` | `tariffs.normalize`, upsert `home_tariffs` |
| GET | `/api/me/push-status` | any signed in, +person | none | `{ configured }` | `backend/api/chargingGoals.js:40` | `push.configured` |
| PUT | `/api/me/push-devices` | any signed in, +person | `{ token (20-4096 chars), platform: 'android' or 'ios' }` | `{ ok: true }` | `backend/api/chargingGoals.js:41` | upsert `push_devices` |
| DELETE | `/api/me/push-devices` | any signed in, +person | `{ token }` | `{ ok: true }` | `backend/api/chargingGoals.js:46` | delete `push_devices` |

### 3.8 `backend/api/admin.js` (users, setup, audit)

| Method | Path | Permission | Request | Response | Handler | Calls |
|---|---|---|---|---|---|---|
| GET | `/api/roles` | any signed in | none | `[{ role, label, canManage, allHomes }]` | `backend/api/admin.js:56` | `canManageRole` |
| GET | `/api/users` | +person, `managesUsers` | none | all users | `backend/api/admin.js:60` | `users.list` |
| POST | `/api/users` | +person, `managesUsers`, then `canManageRole` for the role | `{ username, role (default driver), homes[], password? (>=10), email? }` | 201 `{ user, password (null if typed), emailed, emailError }` | `backend/api/admin.js:62` | `homes.list`, `users.create`, `hashPassword`, `newPassword`, `mail.send`, `audit` |
| PATCH | `/api/users/:username` | +person, `managesUsers`; role of target and new role both checked | `{ role?, homes?, email? }` | `{ user }` | `backend/api/admin.js:82` | `users.get`, `users.update`, `audit`, `cardSync.homesChanged` |
| POST | `/api/users/:username/password` | +person, `managesUsers`, role check | none | `{ password, emailed, emailError }` (a new random password) | `backend/api/admin.js:100` | `users.setPassword`, `newPassword`, `mail.send`, `audit` |
| DELETE | `/api/users/:username` | +person, `managesUsers`, role check | none | `{ ok: true }`; 400 on self | `backend/api/admin.js:111` | `users.remove`, `audit`, `cardSync.homesChanged` |
| GET | `/api/setup` | `setup.manage` (superadmin), +person | none | `{ publicUrl, ocppUrl, mail status, meterTestTools }` | `backend/api/admin.js:124` | `mail.status`, `getSetting` |
| PATCH | `/api/setup` | `setup.manage`, +person | `{ meterTestTools: boolean }` | `{ meterTestTools }` | `backend/api/admin.js:134` | `setSetting`, `audit` |
| POST | `/api/setup/test-email` | `setup.manage`, +person | `{ to? }` (default: own email) | `{ sent: true, to }`; 502 on failure | `backend/api/admin.js:143` | `mail.send`, `audit` |
| GET | `/api/audit` | `audit.view` | query `homeId, kind (signin/accounts/homes/chargers/commands/cards/profiles/sitelimit/setup), actor, from, to, q, before, offset, limit (default 200, DB caps 1000)` | audit rows `{ id, ts, actor, homeId, action, detail }` | `backend/api/admin.js:193` | `auditList` |
| GET | `/api/audit/count` | `audit.view` | same filters | `{ total }` | `backend/api/admin.js:198` | `auditCount` |

Plus two catch-alls that are not counted as endpoints: `/api/*` returns 404 `{ error: 'not found' }` (`backend/server.js:117`); any other GET returns the dashboard `index.html` (`backend/server.js:125`).

---

## 4. App command channel (`backend/sites/commands.js`)

**What it is.** One route, `POST /api/sites/:serial/commands` (`backend/api/sites.js:33`), carries a body `{ cmd, ...args, confirm? }`. It exists so the Charger Setup and EV Charging apps keep the command names, arguments and messages they used with the old Raspberry Pi bridge (`backend/sites/commands.js:3-6`). Commands run on the server, where the charger connections are. The home is named by its **code** (`:serial`); the caller needs access to that home.

**Dispatcher** `run(ctx, req)` (`backend/sites/commands.js:551`):
1. Unknown `cmd` returns `unknown cmd '<name>'`.
2. `can(user, entry.permission)` else `your account is not allowed to use <name>` (`backend/sites/commands.js:560`).
3. Commands marked `confirm` need `"confirm": true` in the body (`backend/sites/commands.js:561`).
4. Runs the function; on success `ok: true`, and writes an audit row for everything except commands needing only `chargers.view` and `driver.status`/`driver.history` (`backend/sites/commands.js:564-568`). For `ocpp.set_config` the key and new value are recorded.
5. A `CommandError` becomes a message of at most 200 characters; any other error is logged and the caller sees `internal error` (`backend/sites/commands.js:569-575`).
6. **The HTTP status is always 200** (`backend/sites/commands.js:577`); the client must read `ok`. Reply shape: `{ cmd, ok, msg, data, id? }`.

Commands that talk to a charger use `send()` (`backend/sites/commands.js:60`): refuse if the charger is not connected, else `hub.request` and wait for the reply (timeout `COMMAND_REPLY_TIMEOUT_S`). With one charger in the home, `charge_point` may be omitted (`find`, `backend/sites/commands.js:49-58`).

| Command | Permission | Confirm | What it does | Line |
|---|---|---|---|---|
| `ocpp.overview` | `chargers.view` | | Lists chargers with status, kW, last seen and active session (including the session's `id_tag`) | `backend/sites/commands.js:88` |
| `ocpp.sessions` | `chargers.view` | | Last 1-50 sessions of the home, any card | `backend/sites/commands.js:104` |
| `ocpp.meter` | `chargers.view` | | Last meter reading of a charger | `backend/sites/commands.js:115` |
| `ocpp.messages` | `chargers.view` | | Last 1-50 raw OCPP messages (payload cut to 240 chars) | `backend/sites/commands.js:121` |
| `ocpp.get_config` | `chargers.view` | | Sends `GetConfiguration` | `backend/sites/commands.js:131` |
| `ocpp.trigger` | `chargers.view` | | Sends `TriggerMessage` (StatusNotification, BootNotification, Heartbeat, MeterValues) | `backend/sites/commands.js:143` |
| `ocpp.start` | `chargers.control` | | `RemoteStartTransaction` with a typed `id_tag` (default `GUEST`) | `backend/sites/commands.js:166` |
| `ocpp.stop` | `chargers.control` | | `RemoteStopTransaction` for the active session | `backend/sites/commands.js:167` |
| `ocpp.unlock` | `chargers.maintain` | | `UnlockConnector` | `backend/sites/commands.js:169` |
| `ocpp.availability` | `chargers.maintain` | | `ChangeAvailability` (Operative or Inoperative) | `backend/sites/commands.js:176` |
| `ocpp.set_config` | `chargers.maintain` | | `ChangeConfiguration` for one key | `backend/sites/commands.js:183` |
| `ocpp.reset` | `chargers.maintain` | yes | `Reset` Soft or Hard | `backend/sites/commands.js:191` |
| `ocpp.schedule` | `chargers.view` | | `GetCompositeSchedule`; converts amps to watts with the charger's phases and 230 V | `backend/sites/commands.js:200` |
| `ocpp.set_limit` | `chargers.control` | | Session limit in kW: checks min amps and the charger's max, then `L.applyLimit` (new sessions and the running one) | `backend/sites/commands.js:220` |
| `ocpp.set_max_current` | `chargers.control` | | Safety maximum in amps (6-80) through `SetChargingProfile`, never above the charger's Max kW | `backend/sites/commands.js:255` |
| `ocpp.clear_limit` | `chargers.control` | | `ClearChargingProfile` for `session`, `max` or `all`; re-sends the safety max if it was cleared | `backend/sites/commands.js:272` |
| `ocpp.reservations` | `chargers.view` | | Active reservations of the home or one charger | `backend/sites/commands.js:311` |
| `ocpp.reserve` | `chargers.control` | | `ReserveNow` for a card for 1-1440 minutes | `backend/sites/commands.js:312` |
| `ocpp.cancel_reservation` | `chargers.control` | | `CancelReservation` | `backend/sites/commands.js:313` |
| `ocpp.update_firmware` | `chargers.maintain` | yes | `UpdateFirmware` from an http(s) or ftp(s) URL | `backend/sites/commands.js:317` |
| `ocpp.get_diagnostics` | `chargers.maintain` | | `GetDiagnostics` upload to a URL | `backend/sites/commands.js:324` |
| `ocpp.local_list_version` | `chargers.view` | | `GetLocalListVersion` | `backend/sites/commands.js:340` |
| `ocpp.send_local_list` | `chargers.maintain` | yes | Forces a card-list sync now (`cardSync.syncCharger`) | `backend/sites/commands.js:344` |
| `ocpp.clear_cache` | `chargers.maintain` | | `ClearCache` | `backend/sites/commands.js:359` |
| `ocpp.data_transfer` | `chargers.maintain` | | `DataTransfer` | `backend/sites/commands.js:364` |
| `ocpp.command` | `chargers.maintain` | yes | Any action from a fixed list of 19 OCPP actions (`ACTIONS`, `backend/sites/commands.js:29-32`) with a raw payload | `backend/sites/commands.js:375` |
| `ocpp.force_close` | `sessions.fix` | yes | Marks a session completed in SolGrid only; nothing goes to the charger | `backend/sites/commands.js:383` |
| `cpms.summary` | `chargers.view` | | Today and all-time energy and revenue | `backend/sites/commands.js:392` |
| `cpms.tags` | `chargers.view` | | All cards of the home (limit default 200) | `backend/sites/commands.js:401` |
| `cpms.tag_save` | `cards.manage` | | Save a card, then `cardSync.homeChanged` | `backend/sites/commands.js:408` |
| `cpms.tag_delete` | `cards.manage` | | Remove a card, then `cardSync.homeChanged` | `backend/sites/commands.js:418` |
| `cpms.car_profiles` | `chargers.view` | | List car profiles | `backend/sites/commands.js:425` |
| `cpms.car_profile_save` | `profiles.manage` | | Insert or update a car profile | `backend/sites/commands.js:438` |
| `cpms.car_profile_delete` | `profiles.manage` | | Delete a car profile | `backend/sites/commands.js:451` |
| `cpms.car_profile_apply` | `profiles.apply` | | `planService.applyPlan` for a charger | `backend/sites/commands.js:457` |
| `cpms.server_log` | `chargers.view` | | Last 10-150 audit rows of the home as text lines | `backend/sites/commands.js:470` |
| `driver.status` | `charge.own` | | Per charger state for the homeowner: `offline`, `charging_you`, `busy`, `fault`, `reserved_you`, `reserved`, `available`; plus `has_card` | `backend/sites/commands.js:487` |
| `driver.start` | `charge.own` | | Remote start with the account's own card; refuses if a session is active | `backend/sites/commands.js:506` |
| `driver.stop` | `charge.own` | | Stop, only if the session used the caller's card | `backend/sites/commands.js:513` |
| `driver.history` | `charge.own` | | Last 1-50 sessions of the caller's card | `backend/sites/commands.js:522` |
| `driver.reserve` | `charge.own` | | Reserve 5-60 min with own card; one reservation per card | `backend/sites/commands.js:530` |
| `driver.cancel_reservation` | `charge.own` | | Cancel a reservation held by own card | `backend/sites/commands.js:539` |

That is 42 command names. A driver card is never taken from the request: `requireTag` reads `ctx.user.idTag` (`backend/sites/commands.js:480-483`).

---

## 5. Error handling

Helpers:
- `httpError(status, message)` (`backend/auth/crypto.js:43`): an `Error` with a `status` property. Re-exported by `backend/api/util.js:37`.
- `wrap(fn)` (`backend/api/util.js:6`): Express 4 does not catch rejected promises, so each async handler is wrapped to pass errors to `next`.
- `intParam` (`backend/api/util.js:24`): positive safe integer or 400 `<name> must be a positive integer`.
- `optionalString` (`backend/api/util.js:30`): trimmed string up to a maximum or 400.
- `CommandError` (`backend/sites/commands.js:20`): used only in the command channel; it never sets an HTTP status.
- `requirePermission`, `requirePerson`, `requireUser` answer directly with `res.status(...).json(...)` (`backend/auth/access.js:37-57`).

Central handler `errorHandler(log)` (`backend/api/util.js:8-22`), in this order:

| Condition | Status | `error` text |
|---|---|---|
| `entity.too.large` (body over 64 kb) | 413 | `request too large` |
| `entity.parse.failed` | 400 | `invalid JSON` |
| Postgres `23505` (unique) | 409 | `that already exists` |
| Postgres `23503`, `23514`, `22P02` (foreign key, check, bad format) | 400 | `invalid value` |
| Any error with a `status` | that status | the error message |
| Anything else | 500 | `internal error` (full stack is logged with method and path) |

Error JSON shape everywhere: `{ "error": "<message>" }`. Status codes used by these files: 200, 201, 202 (sign-up code sent, queued OCPP command), 400, 401, 403, 404, 409, 413, 429, 500, 502 (email or api_solar failure), 503 (email or api_solar not set up). Meter-key and `requirePerson` rejections use the same shape.

Uncaught errors: a thrown error inside a `wrap`ped handler reaches `errorHandler`. Errors thrown in the OCPP upgrade handler close only that socket (`backend/server.js:158-174`). Startup errors print and exit with code 1 (`backend/server.js:222-225`). Not verifiable from code: whether a process-level `unhandledRejection` handler exists; none is in the files read, and the comment at `backend/server.js:170` says an unhandled rejection stops the process on Node 22. The command channel logs unknown errors with `console.error`, not the shared `log` (`backend/sites/commands.js:571`).

---

## 6. End-to-end flows

### 6.1 Remote start by a homeowner (`driver.start`)

```mermaid
sequenceDiagram
    participant App as EV Charging app
    participant S as api/sites.js POST /api/sites/:serial/commands
    participant Cmd as sites/commands.js run()
    participant Hub as ocpp/hub.js
    participant CP as Charger (OCPP 1.6J)
    participant DB as PostgreSQL
    App->>S: { cmd: "driver.start", charge_point, connector }
    S->>S: requireUser, meter guard, regex on serial
    S->>DB: homes.getByCode(serial)
    S->>S: canSeeHome(user, home.id) else 403
    S->>Cmd: run({user, home, hub}, body)
    Cmd->>Cmd: can(user, "charge.own") else CommandError
    Cmd->>Cmd: requireTag: user.idTag from the account
    Cmd->>Hub: find charger in home, activeSession check
    Cmd->>Hub: hub.request(id, "RemoteStartTransaction", {connectorId, idTag})
    Hub->>CP: OCPP CALL
    CP-->>Hub: CALLRESULT { status: Accepted }
    Hub-->>Cmd: { reply }
    Cmd->>DB: audit "driver.start" (not awaited)
    Cmd-->>S: { status: 200, body: { cmd, ok: true, msg } }
    S-->>App: 200 { cmd, ok, msg, data: null }
    Note over CP,DB: Later the charger sends StartTransaction; the hub writes the session and emits "session"
```

References: `backend/api/sites.js:33-47`, `backend/sites/commands.js:506-511`, `152-156`, `60-71`, `551-577`.

### 6.2 Apply site-limit settings (`POST /api/homes/:homeId/load`)

```mermaid
sequenceDiagram
    participant UI as Dashboard Site limit tab
    participant R as api/homes.js:501
    participant A as auth/access.js
    participant L as ocpp/loadManager.js LoadManager
    participant DB as PostgreSQL
    UI->>R: POST /api/homes/5/load { fields }
    R->>A: requirePermission("load.manage")
    R->>R: loadHome: assertHome, homes.get
    R->>L: load.update(5, body)
    L->>L: validate each field, phase limits, charger phase map, meter id
    L-->>R: throws httpError 400 on bad input
    L->>DB: save the home's load config
    L-->>R: new load state
    R->>DB: audit "load.updated" with the raw body
    R-->>UI: 200 new state
    Note over L: The next control round (LOAD_CONTROL_S) sends charger limits; this route sends nothing to chargers itself
```

References: `backend/api/homes.js:501-506`, `backend/ocpp/loadManager.js:225-250` (validation). Not verifiable here: the exact persistence call inside `update` after line 250 and the control-round behaviour (outside the files covered). Meter readings feed this through `POST /homes/:homeId/load/reading` (`backend/api/homes.js:511`), which calls `addReading` then `tick` right away.

### 6.3 Homeowner notifications reconciliation (`GET /api/homes/:homeId/notifications`)

Events normally reach the inbox as they happen: the hub `session` event calls `recordSession` (`backend/db/homeownerNotifications.js:4`, wired at `backend/server.js:76`), and `applyPlan` calls `recordPlan` (`backend/ocpp/planService.js:29`). The GET route also fills in anything that was missed.

```mermaid
sequenceDiagram
    participant App as Homeowner app
    participant R as api/homeowner.js:39
    participant DB as PostgreSQL
    App->>R: GET /api/homes/5/notifications
    R->>R: requireUser, requirePerson, homeFor: assertHome + homes.get
    R->>DB: read preferences (default all true)
    opt prefs.charging and user has a card
        R->>DB: INSERT notifications FROM sessions (id_tag = my card, last 30 days) ON CONFLICT DO NOTHING
    end
    opt prefs.fault
        R->>DB: INSERT FROM operations_alerts (home, charger alerts, last 30 days) ON CONFLICT DO NOTHING
    end
    opt prefs.plan
        R->>DB: INSERT FROM charger_plans (chargers of the home, not pending) ON CONFLICT DO NOTHING
    end
    R->>DB: SELECT last 30 days, newest first, LIMIT 100
    R-->>App: [{ id, category, message, createdAt, readAt }]
    App->>R: POST /api/homes/5/notifications/:id/read
    R->>DB: UPDATE read_at = COALESCE(read_at, now()) WHERE id, home, username
```

The unique key `(username, home_id, fingerprint)` makes each insert safe to repeat, and keeps `read_at` because existing rows are left alone. Fingerprints: `session:<id>:<status>`, `fault:<alert id>`, `plan:<charger>:<requested_at>` (`backend/api/homeowner.js:44`, `48`, `52`).

### 6.4 Approve a pending charger

```mermaid
sequenceDiagram
    participant CP as Unknown charger
    participant Srv as server.js upgrade handler
    participant P as ocpp/pending.js
    participant St as Staff (dashboard)
    participant R as api/homes.js:192
    participant DB as PostgreSQL
    CP->>Srv: WebSocket /ocpp/NEW-ID (Basic Auth)
    Srv->>Srv: hub.authenticate fails with 404 (unknown id)
    Srv->>P: pending.admit(request, id)
    P-->>Srv: admitted: socket is held, first-seen password stored
    P-->>St: socket.io "pending" event to staff room
    St->>R: POST /api/pending-chargers/NEW-ID/approve { homeId, name, maxKw, phases }
    R->>R: requirePermission("chargers.manage"), assertHome(homeId), homes.get, maxKw 0-350
    R->>P: pending.approve(id, homeId, opts)
    P->>DB: pendingDb.get: must be 'waiting'; refuse if no password or password conflict (409)
    P->>DB: chargersDb.create(... passwordHash = the one the charger already uses)
    P->>DB: pendingDb.remove(id)
    P->>P: hub.reload(id); close held socket with code 4002 "approved: connect again"
    R->>DB: audit "charger.approved"
    R-->>St: 201 charger view
    CP->>Srv: reconnects, now authenticates normally
```

References: `backend/server.js:158-163`, `backend/api/homes.js:192-202`, `backend/ocpp/pending.js:133-149`. The charger keeps the password it already uses; no new password is issued, unlike `POST /api/chargers` (`backend/api/homes.js:221-226`).

---

## 7. Issues and limitations

Severity: **bug** = wrong behaviour now; **risk** = can cause harm under some conditions; **limitation** = works as written but has a known edge.

| # | Sev | Where | Finding |
|---|---|---|---|
| I-1 | bug | `backend/sites/commands.js:88-129`, `401-406`, `470-475` vs `backend/api/homes.js:55`, `311` | Homeowner own-card filtering is only in REST. A `driver` has `chargers.view` (`backend/auth/permissions.js:44`), so `ocpp.sessions`, `ocpp.overview` (active session `id_tag`), `cpms.tags` (every card plus notes, which REST protects with `cards.view`), `ocpp.messages` and `cpms.server_log` (audit rows of the home) return other people's data. Case: two homeowners share a home via the join code; one calls `cpms.tags` and reads the other's card id. |
| I-2 | risk | `backend/sites/commands.js:131`, `143`, `564` | `ocpp.get_config` and `ocpp.trigger` need only `chargers.view`, so a viewer or homeowner can send OCPP messages (`GetConfiguration`, `TriggerMessage`) to a charger. They are also not audited because the audit skip covers all `chargers.view` commands. |
| I-3 | risk | `backend/api/homes.js:211-227`, `192-202`, `229`, `260` vs `backend/auth/access.js:5-6` | The file header says API keys never manage charger passwords. A `write` key (acts as staff) can still create a charger and receive its password, approve pending chargers, edit and delete chargers: only `POST /chargers/:id/password` has `requirePerson` (`backend/api/homes.js:250`). |
| I-4 | risk | `backend/api/homes.js:122` | `GET /homes/:homeId/join-code` has no `requirePerson`. A `write` API key can read the join code, which lets anyone create a homeowner account for that home (`backend/api/account.js:66`). The POST that rotates it does require a person (`backend/api/homes.js:128`). |
| I-5 | risk | `backend/auth/sessions.js:14`, `17`, `28`; `backend/api/auth.js:17` | The lockout key is `ip|username` and the username has no length limit (body up to 64 kb). The map holds up to 10,000 entries, so repeated failed logins with 60 kb usernames can hold roughly 600 MB in memory. |
| I-6 | risk | `backend/auth/sessions.js:22`, `backend/auth/crypto.js:12` | `checkPassword` uses `scryptSync` on the main thread, though the async version exists (`backend/auth/crypto.js:22-35`). Each login attempt blocks all requests for the hash time; 5 tries per `ip|username` are allowed, but many different usernames are not limited. Sign-up also hashes synchronously (`backend/api/account.js:77`). |
| I-7 | risk | `backend/auth/sessions.js:21-22` | For an unknown username `!user ||` skips the scrypt work, so a login for a non-existing user returns faster than one for an existing user. This reveals which usernames exist. |
| I-8 | risk | `backend/server.js:96`, `backend/auth/rateLimit.js:11`, `backend/auth/sessions.js:16` | Every limit uses `req.ip`. Without `TRUST_PROXY=true` behind nginx, all users share the proxy's address, so 10 sign-ups an hour or 5 failed logins for one name lock out everyone from that name. The OCPP path uses `X-Real-IP` instead (`backend/auth/crypto.js:49`), so the two disagree. Not verifiable from code: whether production sets `TRUST_PROXY`. |
| I-9 | risk | `backend/config.js:16-17` | Database defaults are user `cpms`, password `cpms`, host `localhost`. A missing `.env` starts the server against weak default credentials with no warning. |
| I-10 | risk | `backend/api/homeowner.js:39-57` | The notifications route has no permission check and writes rows for any signed-in person (staff, technician, viewer), not only homeowners. A technician's inbox gets "Your charger needs attention: ..." rows for every charger alert of the home. A GET with database writes also runs on every poll. |
| I-11 | risk | `backend/api/chargingGoals.js:35` | `PUT /homes/:homeId/tariff` needs `charge.own`, which staff and technicians have too (`backend/auth/permissions.js:33`, `40`). A technician can change a homeowner's tariff. Reading it (`backend/api/chargingGoals.js:34`) has no permission string. |
| I-12 | limitation | `backend/server.js:105-110`, `backend/api/auth.js:32` | `GET /api/me` runs before the meter-key guard, so a meter key (whose purpose is only meter readings) can read its own name and homes. Small, but it contradicts `backend/server.js:108`. |
| I-13 | limitation | `backend/sites/commands.js:577` | A failed command still returns HTTP 200; only `ok: false` shows the failure. Monitoring or HTTP clients that trust the status see success. |
| I-14 | limitation | `backend/api/homes.js:273` vs `backend/sites/commands.js:29-32`, `561` | The REST command route accepts any action named by 3-40 letters (unlimited OCPP surface) and no `confirm`, while the app channel uses a 19-action list and requires `confirm` for `Reset`, `UpdateFirmware`, `ocpp.command`. Same permission, different guard rails. |
| I-15 | limitation | `backend/sites/commands.js:427-436` vs `backend/api/homes.js:405-414` | Car-profile validation is duplicated and differs: REST caps name at 60 and colour at 20 characters; the command channel (`cpms.car_profile_save`) has neither limit. |
| I-16 | limitation | `backend/api/homes.js:344-350` | A homeowner's "all-time" kWh and cost are summed from at most 2000 sessions (`sessionsDb.list` max 2000, `backend/db/sessions.js:77`), so older sessions are silently dropped. |
| I-17 | limitation | `backend/api/homes.js:187`, `192`, `204` | `allHomesOnly` is on list and reject but not on approve. Approve instead relies on `assertHome(homeId)` (`backend/api/homes.js:195`), so behaviour differs by route for a home-limited key. |
| I-18 | limitation | `backend/api/homes.js:117`, `246`, `504` | The audit row for `home.updated`, `charger.updated` and `load.updated` stores the whole request body unfiltered. `home.removed` stores no home id (`backend/api/homes.js:140`), so scoped users never see it. |
| I-19 | limitation | `backend/api/chargingGoals.js:34`, `38`; `backend/api/homes.js:62`, `71` | Currency `'MYR'` is hardcoded, and the home `tariffPerKwh` error message says "RM". There are two separate tariff stores (`homes.tariffPerKwh` and `home_tariffs`). |
| I-20 | limitation | `backend/sites/commands.js:35`, `213`, `265`; `backend/server.js:179`, `186`; `backend/api/account.js:23`, `27-30`; `backend/auth/sessions.js:12-13` | Hardcoded values: guest card id `GUEST`, 230 V mains for amps/kW, heartbeat 30 s, prune 1 h, resend 60 s, rate-limit numbers, lockout 5 tries and 15 min. None is an env variable. |
| I-21 | limitation | `backend/api/account.js:21-22`, `backend/api/admin.js:15`, `71`, `57` | Duplicates: the `USERNAME` regex twice, minimum password `10` as a literal in admin and as `MIN_PASSWORD` in account, and the "all homes" role list typed again instead of using `ALL_HOMES` (`backend/auth/permissions.js:19`). `homeFor` is copied in `backend/api/homeowner.js:12` and `backend/api/chargingGoals.js:13` from `loadHome` at `backend/api/homes.js:38`. |
| I-22 | limitation | `backend/sites/commands.js:403` | `cpms.tags` `limit` is not range-checked: `-1` drops the last card, `0` returns none. Other list commands clamp (`backend/sites/commands.js:105`, `122`). |
| I-23 | limitation | `backend/api/operations.js:17-22` | Each `GET /operations` runs `operations.refresh()` and loads the full user list for people who manage alerts, so a polling board makes a full users query each time. |
| I-24 | limitation | `backend/api/homeowner.js:20-27` | Turning a charging plan on or off writes no audit row (the car-profile apply route does, `backend/api/homes.js:459`). |
| I-25 | limitation | `backend/auth/sessions.js:40`, `backend/live.js:57` | Login tokens have a fixed 12 h life with no sliding renewal, no "list my sessions" and no per-user cap. A logged-out socket can stay connected up to 60 s. |
| I-26 | limitation | `backend/api/auth.js:55`, `57` | `POST /api/pass` is a legacy route kept for old apps; the comment marks it for removal (`shortcut:`). Still called by `charger_core/lib/account.dart` and `charger_core/lib/protocol.dart`, so do not remove yet. |
| I-27 | limitation | `backend/server.js:57-65` | No `Strict-Transport-Security` header and no CSP on API replies. Not verifiable from code: whether nginx adds them. |

### Routes no front end calls

Searched `frontend/src` (dashboard), `solgrid_pwa/frontend/src` and the Dart apps (`driver_app/lib`, `charger_core/lib`, `charger_setup/lib`) for each path.

| Route | Result |
|---|---|
| `GET /api/health` | No caller found in any front end; used by deployment health checks (`deploy/docker-compose.yml`, `Dockerfile`) and tests. Not a dead route. |
| `PUT/DELETE /api/me/push-devices`, `GET /api/me/push-status` | No caller found in `frontend/src`, `solgrid_pwa/frontend/src`, `driver_app/lib`, `charger_core/lib`, `charger_setup/lib`. Push stays off until `FIREBASE_SERVICE_ACCOUNT_FILE` is set. Not verifiable from code: whether a different, unsearched client uses them. |
| `charging-goals`, `tariff`, `charging-plans`, `notifications`, `notification-preferences` | Called by `solgrid_pwa/frontend/src` only, not by the dashboard. |
| `signup`, `signup/resend`, `signup/verify`, `password/forgot`, `password/reset`, `me/password`, `/pass` | Called by `charger_core/lib/account.dart` (and `protocol.dart` for `/pass`), not by either web front end. |
| All other routes | Found in `frontend/src` or `solgrid_pwa/frontend/src` (grep on path fragments; a match proves the string appears, not that the code path is reachable). |

Not verifiable from code: how `write` and `read` API keys are issued, how many server processes run, whether `TRUST_PROXY` is set in production, and the OCPP basic-auth logic inside `backend/ocpp/hub.js` (outside this part).
