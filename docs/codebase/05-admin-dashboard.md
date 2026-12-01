# SolGrid CPMS Admin Dashboard: Frontend Reference

Date: 2026-12-01
Source: working tree of solgrid_standalone (commit d387fe1 plus uncommitted changes)

**Summary.** The dashboard is a React 18 single-page app built with Vite. It has no router library: it reads the URL hash (`#/homes/3/load`) and picks a page in one `switch`-style function. One bearer token (a long random string the server gives at sign-in) is kept in `localStorage` and sent on every REST call. Live changes (charger state, sessions, new pending chargers, OCPP messages) arrive over one Socket.IO connection; three pages also poll on a timer. What a person sees is decided by the permission list the server sends with the account (`user.permissions`); the server checks every request again. This document covers 18 page sections, every control on them, five end-to-end flows, and a list of problems found in the code.

How to read the references: `path:line` is repo-relative. Backend paths start with `backend/`. "Toast ok" means a green toast for 4 s, "toast error" a red toast for 7 s showing the server's message (`frontend/src/ui.jsx:129`, `frontend/src/ui.jsx:153`). Both come from `useAction` (explained in 1.6). Terms: **OCPP** is the protocol chargers speak to the server. **Home** is one customer site that owns chargers. **Site limit** is the cap on total power for a home (load balancing).

---

## 1. Frontend architecture

### 1.1 Build and tooling

| Item | Value | Reference |
|---|---|---|
| Package | `cpms-frontend`, ES modules, private | `frontend/package.json:2-5` |
| Scripts | `dev` = `vite`, `build` = `vite build`, `preview` = `vite preview` | `frontend/package.json:6-8` |
| Runtime deps | `react` and `react-dom` ^18.3.1, `socket.io-client` ^4.7.5, `@fontsource/roboto`, `@fontsource/space-grotesk` | `frontend/package.json:10-15` |
| Dev deps | `vite` ^5.3.4, `@vitejs/plugin-react` ^4.3.1 | `frontend/package.json:17-19` |
| Dev server port | `DEV_PORT` env or 5173 | `frontend/vite.config.js:9` |
| Dev proxy | `/api`, `/socket.io` (WebSocket on), `/labels`, `/vendor` all go to `BACKEND_URL` (default `http://localhost:3001`) | `frontend/vite.config.js:5,11-16` |
| Production | `npm run build` writes `frontend/dist`. The backend serves it as static files and answers every other non-API path with `index.html` | `backend/server.js:119-129`, `backend/config.js:30` |
| Cache headers | files under `assets/` cached one year (immutable), everything else `no-cache` | `backend/server.js:121-123` |
| Content-Security-Policy | set only on `index.html`: same-origin scripts, `style-src 'unsafe-inline'`, `connect-src 'self' ws: wss:` | `backend/server.js:67-68,126` |
| Output size | one JS bundle of about 339 kB and one CSS file of about 67 kB (all pages are imported statically, so no code splitting) | `frontend/dist/assets/` listing; `frontend/src/App.jsx:5-12` |
| PWA | `manifest.json` and `icon.svg` exist; no service worker is registered (grep for `serviceWorker` finds nothing) | `frontend/public/manifest.json`, `frontend/index.html:7-8` |

Note: the `/labels` and `/vendor` proxy entries are in the Vite config only. Nothing under `frontend/src` requests those paths (grep).

### 1.2 Entry point

`frontend/index.html:15-16` has `<div id="root">` and loads `src/main.jsx`. `frontend/src/main.jsx:9-14` imports fonts and `styles.css`, then renders `<App />` inside `React.StrictMode` (StrictMode runs effects twice in development only).

### 1.3 Routing (hash scheme)

`useRoute` (`frontend/src/hooks.js:62-71`) reads `window.location.hash`, splits at `?`, and returns `parts` (path pieces) and `query`. It listens to `hashchange` (`frontend/src/hooks.js:65-66`). Navigation is plain `<a href="#/...">` links or `window.location.hash = ...`. The `go` helper (`frontend/src/hooks.js:73`) is exported but never imported (see issue 5.18).

`Router` (`frontend/src/App.jsx:141-145`) splits `parts` into `[section, id, tab]` and renders `Page` inside a `div` keyed by `section/id`, so changing page or id remounts the page and replays the entrance animation. `Page` (`frontend/src/App.jsx:147-157`) picks the page top to bottom, first match wins:

| Order | URL hash | Condition | Page | Line |
|---|---|---|---|---|
| 1 | `#/homes/<n>[/<tab>]` | any signed-in user | `Home` (id as number, tab default `chargers`) | `App.jsx:148` |
| 2 | `#/chargers/<id>` | any signed-in user | `Charger` | `App.jsx:149` |
| 3 | `#/users` | `managesUsers(user)` | `Users` | `App.jsx:150` |
| 4 | `#/setup` | `can(user,'setup.manage')` | `Setup` | `App.jsx:151` |
| 5 | `#/activity` | `can(user,'audit.view')` | `Activity` | `App.jsx:152` |
| 6 | `#/` | `can(user,'operations.view')` | `Operations` overview | `App.jsx:153` |
| 7 | `#/chargers` (no id) | `operations.view` | `Operations` view `chargers` (accepts `?state=`) | `App.jsx:154` |
| 8 | `#/alerts` | `operations.view` | `Operations` view `alerts` | `App.jsx:155` |
| 9 | everything else | | `Fleet` (the homes list) | `App.jsx:156` |

Consequences: `#/homes` (no id) shows `Fleet`; an unknown hash or a page the person may not open (for example `#/users` as a technician) silently shows `Fleet`, not an error. Inside `Home`, an unknown or not-permitted tab falls back to `chargers` (`frontend/src/pages/Home.jsx:38`).

### 1.4 Auth state and token storage

| Topic | How it works | Reference |
|---|---|---|
| Storage key | `localStorage['cpms-session']` = `{token, expiresAt, user}` as JSON | `frontend/src/api.js:4,14-16` |
| Read | `getSession()` returns it only if `expiresAt` is in the future; corrupt or blocked storage gives `null` | `frontend/src/api.js:6-12` |
| App state | `App` keeps `session` in React state, initial value `getSession` | `frontend/src/App.jsx:160` |
| Sign-in | `signIn()` posts to `/login`, stores `{token, expiresAt: expires_at, user}` | `frontend/src/api.js:51-56` |
| Refresh account | after each new token, `refreshUser()` calls `GET /me` and stores the fresh `user` (role and permissions can change while signed in); failures are swallowed | `frontend/src/App.jsx:170-172`, `frontend/src/api.js:59-66` |
| Sign-out | `signOut()` posts `/logout` (errors ignored), clears storage; `App` then sets session to `null` and shows `SignIn` | `frontend/src/api.js:68-71`, `frontend/src/App.jsx:178` |
| Forced sign-out | `api()` fires a `cpms:signed-out` window event on any 401 (except `/login`); `App` listens and clears state | `frontend/src/api.js:42-46`, `frontend/src/App.jsx:163-167` |
| Token lifetime | set by the server: `SESSION_HOURS`, default 12 h | `backend/config.js:34`, `backend/auth/sessions.js:39` |
| Server side | token stored hashed in `auth_sessions`; looked up per request | `backend/auth/sessions.js:40,74-81`, `backend/auth/access.js:37-45` |

### 1.5 `api.js` request helper

`api(path, {method, body})` (`frontend/src/api.js:25-49`):

| Step | Behaviour |
|---|---|
| URL | always `/api` + path, same origin (no base URL setting) |
| Headers | `Content-Type: application/json` only when a body exists; `Authorization: Bearer <token>` when a session exists |
| Network failure | `fetch` rejection becomes `ApiError(0, 'Cannot reach the server. Check your connection.')` (`api.js:37-39`) |
| Body | tries `res.json()`; an empty or non-JSON body gives `data = null` (`api.js:41`) |
| 401 | if path is not `/login`: clear storage, fire `cpms:signed-out`, throw `ApiError(401, 'Your session ended. Sign in again.')` |
| Other non-2xx | throw `ApiError(status, data.error or 'Server error <status>')` |
| 2xx | returns parsed JSON (or `null`) |
| Not present | no timeout, no retry, no abort, no request de-duplication |

`siteCommand(home, body)` (`frontend/src/api.js:74-78`) posts to `/sites/<home.code>/commands`. The server answers HTTP 200 even when a command fails, with `{ok:false, msg}` (`backend/sites/commands.js:577`, `backend/api/sites.js:46`). So `siteCommand` throws `ApiError(400, msg)` when `ok === false`, which turns it into a normal toast error.

Server error shapes: every backend error is `{error: "<message>"}` (`backend/api/util.js:8-22`). The 404 for an unknown `/api` path is `{error:'not found'}` (`backend/server.js:117`).

### 1.6 `hooks.js` and `ui.jsx` helpers

| Hook | What it does | Reference |
|---|---|---|
| `useLiveSocket(session)` | One Socket.IO client per token: `io({auth: cb => cb({token}), transports:['websocket','polling']})`. State is `connecting`, `connected` or `reconnecting` (set on `connect`, `disconnect`, `connect_error`). Closed on sign-out. | `frontend/src/hooks.js:10-23` |
| `LiveContext` | provides `{socket, state}`; the sidebar shows the state as "Live / Connecting / Reconnecting" | `frontend/src/hooks.js:7`, `frontend/src/App.jsx:95,126` |
| `useLiveEvent(event, handler)` | subscribes the latest handler to a socket event, removes it on unmount | `frontend/src/hooks.js:25-36` |
| `useResource(load, deps)` | `{data, error, loading, reload, setData}`. A new `deps` value clears data and reloads; `reload()` keeps old data while loading. Responses from outdated requests are ignored via a sequence counter. A failed reload keeps the old `data` and sets `error`. | `frontend/src/hooks.js:41-58` |
| `useTick(ms=30000)` | re-renders on an interval so "3 min ago" text moves | `frontend/src/hooks.js:76-82` |
| `useAction()` (in `ui.jsx`) | returns `[run, busy]`. `run(fn, success)` sets `busy`, awaits `fn`, shows a green toast with `success` (string or function of the result), returns the result. On error it shows a red toast with `err.message` and returns `undefined`. | `frontend/src/ui.jsx:142-160` |

Socket events the server sends (`backend/live.js:51-54`) and who listens:

| Event | Sent to | Frontend listeners |
|---|---|---|
| `charger` | room `staff` and `home:<id>` | `frontend/src/pages/Fleet.jsx:100`, `frontend/src/pages/Charger.jsx:260`, `frontend/src/pages/home/Chargers.jsx:104` |
| `session` | `staff`, `homeall:<id>`, own-card room | `frontend/src/pages/Charger.jsx:261`, `frontend/src/pages/home/Chargers.jsx:105`, `frontend/src/pages/home/Sessions.jsx:17` |
| `message` | room `cp:<charger>`, joined by emitting `watch` | `frontend/src/pages/Charger.jsx:225` (and `watch`/`unwatch` at `Charger.jsx:220-223`) |
| `pending` | room `staff` only (`backend/server.js:141`) | `frontend/src/pages/PendingChargers.jsx:13` |
| `command` | `staff`, `homeall:<id>` | no listener in the frontend (grep) |

Polling (timers): Operations every 15 s (`frontend/src/pages/Operations.jsx:238`), Site limit tab every 10 s (`frontend/src/pages/home/Load.jsx:296`), Commissioning load checks every 10 s (`frontend/src/pages/home/Commissioning.jsx:83`). No page re-fetches after the socket reconnects (see issue 5.4).

### 1.7 `perm.js`: how permissions hide UI

`can(user, permission)` is true when `user.permissions` contains `'*'` or the exact name (`frontend/src/perm.js:4-7`). `isHomeowner` means role `driver` (`perm.js:9`). `managesUsers` means `*`, `users.manage_homeowners` or `users.manage_technicians` (`perm.js:12`). Pages use `can()` to decide whether to render a button, tab or section. This only hides controls. The server enforces the same permission per route with `requirePermission` (`backend/auth/access.js:48-51`) and per command (`backend/sites/commands.js:560`). The permission table is `backend/auth/permissions.js:26-47`:

| Role (label) | Permissions | Sees all homes? |
|---|---|---|
| `superadmin` (Super admin) | `*` | yes |
| `staff` (Staff) | view set, `homes.manage`, `homes.join_code`, `chargers.manage`, `chargers.control`, `cards.manage`, `profiles.manage`, `profiles.apply`, `load.manage`, `load.reading`, `users.manage_homeowners`, `users.manage_technicians`, `alerts.manage`, `charge.own` | yes |
| `technician` (Technician) | view set, `chargers.control`, `chargers.maintain`, `sessions.fix`, `alerts.manage`, `profiles.manage`, `profiles.apply`, `homes.join_code`, `charge.own` | only assigned homes |
| `viewer` (Viewer) | view set only | yes |
| `driver` (Homeowner) | `homes.view`, `chargers.view`, `sessions.view`, `charge.own`, `profiles.view`, `profiles.manage`, `profiles.apply` | own homes, own card's sessions |

The view set is `homes.view, chargers.view, sessions.view, cards.view, profiles.view, load.view, ocpp.log, audit.view, operations.view` (`permissions.js:21-24`). Only `superadmin` has `setup.manage` (through `*`).

### 1.8 Shared components (`frontend/src/ui.jsx`)

| Component or helper | Purpose | Line |
|---|---|---|
| `fmtKw`, `fmtKwh`, `fmtRm`, `fmtDateTime`, `fmtAgo`, `fmtDuration` | number and time formatting; `RM` currency and `toLocaleString(undefined)` are hardcoded in the helpers | 5-28 |
| `chargerState(c)` | turns a charger record into `{key, label, detail}` (Offline, Fault, Charging, Car plugged in, Finished, Turned off, Available) | 31-45 |
| `StateMark` | coloured dot plus state label | 47-49 |
| `ChargeFlow` | decorative SVG of charger, cable and car; animates only while charging | 54-80 |
| `LogoMark`, `Wordmark`, `Icon` | brand marks and four line icons (`fleet`, `users`, `activity`, `setup`) | 85-117 |
| `ToastHost`, `useToast` | toast stack (keeps the last 4), `role="status" aria-live="polite"` | 121-139 |
| `useAction` | busy flag plus toast for an async action | 142-160 |
| `Loading`, `ErrorBox`, `Empty` | standard states. `ErrorBox` shows a fixed "no access or no longer exists" text for 403 and 404 and a "Try again" button for other errors | 162-182 |
| `Dialog` | native `<dialog>` with `showModal()`: focus trap and Escape close are built in; header has a Close button | 187-208 |
| `Confirm` | `Dialog` with Cancel and a confirm button (`danger` makes it red) | 210-220 |
| `Field` | label plus input wired by `useId`, optional hint | 224-234 |
| `OneTimeSecret` | shows a secret in `<code>` with a Copy button (clipboard API) | 237-247 |
| `Tabs` | row of `<a href>` links, current one has `aria-current="page"` | 249-258 |

---

## 2. Navigation map

Sidebar links are built in `Shell` (`frontend/src/App.jsx:102-112`):

| Sidebar link | Shown when | Goes to |
|---|---|---|
| Overview, Chargers, Alerts, Homes | `operations.view` (superadmin, staff, technician, viewer) | `#/`, `#/chargers`, `#/alerts`, `#/homes` |
| "Fleet" or "My home" | no `operations.view` (homeowner) | `#/` |
| Users | `managesUsers` (superadmin, staff) | `#/users` |
| Activity | `audit.view` (superadmin, staff, technician, viewer) | `#/activity` |
| Setup | `setup.manage` (superadmin) | `#/setup` |

```mermaid
flowchart TD
  SI["Sign-in screen<br/>(no session)"] -->|"login ok"| SH["Shell: sidebar + page"]
  SH --> OV["#/ Operations overview<br/>operations.view"]
  SH --> OC["#/chargers All chargers<br/>operations.view"]
  SH --> OA["#/alerts Alerts<br/>operations.view"]
  SH --> FL["#/homes or fallback: Fleet (Homes list)<br/>everyone"]
  SH --> US["#/users Users<br/>superadmin, staff"]
  SH --> AC["#/activity Activity<br/>audit.view"]
  SH --> SE["#/setup Setup<br/>superadmin"]
  SH --> CP["Change password dialog<br/>person accounts"]
  OV -->|"KPI tile"| OC
  OV -->|"KPI tile, View all alerts"| OA
  OV -->|"home name"| HM
  OV -->|"charger ID"| CH
  OC -->|"charger or home link"| CH
  OC --> HM
  OA --> CH
  OA -->|"Site meter link"| HL
  FL -->|"home name"| HM["#/homes/n Home page"]
  FL -->|"charger tile"| CH["#/chargers/id Charger page"]
  FL -->|"Add home dialog saved"| HM
  FL -->|"Approve pending charger"| PD["Pending chargers panel<br/>chargers.manage"]
  HM --> T1["tab chargers (default)"]
  HM --> T2["tab sessions"]
  HM --> T3["tab energy"]
  HM -->|"staff roles"| T4["tab cards"]
  HM -->|"staff roles"| T5["tab profiles"]
  HM -->|"load.view"| HL["tab load (Site limit)"]
  HM -->|"load.view"| T7["tab commissioning"]
  HM -->|"staff roles"| T8["tab activity"]
  T1 -->|"charger ID link (not homeowners)"| CH
  CH -->|"breadcrumb"| HM
  CH -->|"Remove charger ok"| HM
  CH -->|"homeowner"| HM
  FL -->|"homeowner with one home: auto redirect"| HM
```

Role summary of what each can open: superadmin all pages. Staff all but Setup. Technician Operations, Homes (assigned only), Charger, Activity, Home tabs including Commissioning, no Users, no Setup. Viewer the same view pages but no change controls. Homeowner (driver): Fleet (auto-redirect to the single home), Home tabs `chargers`, `sessions`, `energy` only (`frontend/src/pages/Home.jsx:27-37`), and the Charger page redirects them back to the home (`frontend/src/pages/Charger.jsx:264-266`).

---

## 3. Page by page

Common failure behaviour (not repeated in every row): a data load that fails with no data shows `ErrorBox` with a "Try again" button (403 and 404 show "You do not have access to this, or it no longer exists." instead, `ui.jsx:169`). A button handler that uses `useAction` shows a red toast with the server message and leaves the screen as it was.

### 3.1 Sign-in screen (`frontend/src/App.jsx:14-56`)

![sign-in](../images/web/sign-in.png)

Shown when there is no valid session (`App.jsx:174`). No API call on mount.

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Username input (autofocus, `autoComplete=username`) | `setUsername` (`App.jsx:43`) | none | text kept in state | none |
| Password input | `setPassword` (`App.jsx:46`) | none | text kept in state | none |
| Sign in button (form submit; disabled while busy, label "Signing in…") | `submit` (`App.jsx:20-31`) -> `signIn` (`api.js:51`) | `POST /api/login` `{username, password}` | token stored, `onSignedIn(session)` shows the shell | inline red `<p role="alert">` with the server message (`App.jsx:48`), for example "wrong username or password" (401) or "too many attempts, try again in 15 minutes" (429) |

### 3.2 Shell: sidebar, live indicator, change password (`frontend/src/App.jsx:59-139`)

On mount of a session: `GET /api/me` (`App.jsx:171`), opens the socket (`hooks.js:10`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Sidebar links and brand link | plain `<a href>` (`App.jsx:117-122`) | none | hash changes, `Router` swaps page | unknown targets show Fleet |
| Live indicator (`role=status`) | none (display of `liveState`) | none | "Live" (green) or "Connecting"/"Reconnecting" (amber) | no sign-out if the socket cannot authenticate; it stays "Reconnecting" |
| Change password button (hidden for API-key accounts) | `setChanging(true)` (`App.jsx:131`) | none | opens dialog | none |
| Sign out button | `signOut().then(setSession(null))` (`App.jsx:132,178`) | `POST /api/logout` | session cleared, sign-in screen | errors ignored (`api.js:69`) |
| Dialog: Current password, New password (min 10), New password again | state setters (`App.jsx:77,80,83`) | none | | mismatch shows inline alert "The two new passwords are different." (`App.jsx:85`) and disables the button |
| Dialog: Change password (submit) | `submit` (`App.jsx:66-71`) | `POST /api/me/password` `{current, password}` | toast ok "Password changed. Other sign-ins have ended."; fields cleared, dialog closed | toast error, for example "your current password is not right" (400, `backend/api/account.js:164-168`); dialog stays open |
| Dialog: Cancel and Close | `onClose` (`App.jsx:87`) | none | dialog closes (fields not cleared) | none |

### 3.3 Operations overview (`#/`, `frontend/src/pages/Operations.jsx:230-266`)

![overview](../images/web/overview.png)

**Changed 1 Dec 2026:** the charger picker, "Measured charger power", "Energy over seven days" and "Meter readings" are no longer on the overview. The power graph and meter moved to each home's Energy tab (`frontend/src/pages/home/ChargerPower.jsx`, shown to accounts with `operations.view`); the seven-day fleet chart was dropped because the Energy tab already charts that home's energy per day. The rows below about those parts now describe the Energy tab.

Needs `operations.view`. Data loaded:

| API call | When | Backend |
|---|---|---|
| `GET /api/operations` | on mount, every 15 s (`Operations.jsx:231,238`), on Refresh, after an alert change | `backend/api/operations.js:17-37`, permission `operations.view`; tables `homes`, `operations_alerts`, `sessions`, `users` (assignee list, only with `alerts.manage`); chargers and load state from memory |
| `GET /api/operations/power?chargerId=&hours=` | when the chart mounts, when the period changes, and on every 15 s refresh (`Operations.jsx:92-93`) | `backend/api/operations.js:39-47`; table `charger_meter_samples` (`backend/db/operations.js:59`) |

Components: page head, compact `Alerts`, "Needs attention" tiles, `HomesNow` list, totals strip, charger picker, `PowerChart`, `EnergyChart`, `Meter`.

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Refresh operations button (disabled while loading) | `operations.reload` (`Operations.jsx:246`) | `GET /api/operations` | data replaced, "updated just now" | `ErrorBox` above the old data with Try again (`Operations.jsx:247`) |
| First-load ErrorBox "Try again" | `operations.reload` (`Operations.jsx:240`) | same | page renders | same box stays |
| "Faulted / Offline / Turned off" tiles (links) | hash link `#/chargers?state=<state>` (`Operations.jsx:254`) | none | opens All chargers filtered by state (read at `Operations.jsx:233-239`) | none |
| "Open alerts" tile (link) | `#/alerts` (`Operations.jsx:255`) | none | opens Alerts | none |
| Compact alerts: "View all alerts" and "N more open alerts" links | `#/alerts` (`Operations.jsx:207,217`) | none | opens Alerts | none |
| Homes right now: "All homes" link | `#/homes` (`Operations.jsx:47`) | none | opens Fleet | none |
| Homes right now: state filter buttons "All N / Charging / Paused / Plugged in / Available" (toggle, `aria-pressed`) | `setOnly` (`Operations.jsx:49-50`) | none (filters in browser) | list filtered; empty text "No home is <state> right now" | none |
| Homes right now: "Show all N homes" / "Show fewer" (only when more than 12) | `setAll` (`Operations.jsx:68`) | none | list expands | none |
| Homes right now: home name link, address, charger ID link | `#/homes/<id>`, `#/chargers/<id>` (`Operations.jsx:61`) | none | opens page | none |
| Charger for graph and meter (select) | `setSelected` (`Operations.jsx:261`) | refetches `GET /api/operations/power` (new `charger.id`) | chart and meter switch charger | `ErrorBox` inside chart panel (`Operations.jsx:109`) |
| Power graph period buttons 1 h / 6 h / 24 h | `setHours` (`Operations.jsx:107`) | `GET /api/operations/power?...&hours=` | chart redraws | `ErrorBox` in panel; backend rejects other values with 400 (`operations.js:45`) |
| "View power readings" (`<details>`) and "View daily energy" (`<details>`) | native disclosure (`Operations.jsx:118,141`) | none | table or list of the same numbers | none |
| Meter: "Open <charger>" link and "View site sharing and its accepted limits" link | `#/chargers/<id>`, `#/homes/<id>/load` (`Operations.jsx:153,166`) | none | opens page | none |
| Compact alerts: Acknowledge, Assign select | see 3.5, hidden here (only shown when not `compact`, `Operations.jsx:213`) | | | |

### 3.4 Operations: All chargers (`#/chargers`, `Operations.jsx:170-197`)

![chargers](../images/web/chargers.png)

Same `GET /api/operations` load as 3.3 (one shared component). Filtering is done in the browser.

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Find charger (text) | `setSearch` (`Operations.jsx:176`) | none | rows filtered on id, name, vendor, model, firmware, home name | "No chargers match these filters" |
| Charger state (select, 7 states) | `setFilter` (`Operations.jsx:177`) | none | rows filtered | same |
| Home (select) | `setHomeId` (`Operations.jsx:178`) | none | rows filtered | same |
| Charger name link, home link, "Site sharing" link | hash links (`Operations.jsx:188,191`) | none | opens page | none |
| Refresh operations | as in 3.3 | | | |

The count "N of M chargers" is at `Operations.jsx:180`. If a charger's home is missing from `data.homes`, `h.load` throws (`Operations.jsx:185`; see issue 5.13).

### 3.5 Operations: Alerts (`#/alerts`, `Operations.jsx:199-220`)

![alerts](../images/web/alerts.png)

Same `GET /api/operations` load. Alerts come from table `operations_alerts` (recovered ones stay 7 days, max 500: `backend/db/operations.js:20-22`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Alert status (select: Open, Recovered, Open and recovered) | `setShow` (`Operations.jsx:208`) | none | list filtered | "No alerts match this view" |
| Severity (select: All, Critical, Warning) | `setSeverity` (`Operations.jsx:208`) | none | list filtered | same |
| Alert's charger link or "Site meter" link | `#/chargers/<id>` or `#/homes/<id>/load` (`Operations.jsx:211`) | none | opens page | none |
| Acknowledge button (needs `alerts.manage`, alert open and not yet acknowledged) | `change(a.id, {acknowledge:true})` (`Operations.jsx:205,213`) | `POST /api/operations/alerts/<id>` | toast ok "Alert updated", list reloaded, line reads "Acknowledged by <user>" | toast error: 404 "alert not found", 409 "this alert has already recovered; refresh the list" (`operations.js:52,64`) |
| Assign select (same conditions; lists only staff and technicians who can see that home) | `change(a.id, {assignedTo: value or null})` (`Operations.jsx:214`) | `POST /api/operations/alerts/<id>` | toast ok, list reloaded, "Assigned to <user>" | toast error, for example 400 "assign a staff member or technician with access to this home" (`operations.js:59`) |
| Refresh operations | as in 3.3 | | | |

Controls are disabled while any alert action is running because one `useAction` is shared by the whole list (`Operations.jsx:202`).

### 3.6 Fleet: the Homes list (`#/homes` and fallback, `frontend/src/pages/Fleet.jsx:94-171`)

![homes](../images/web/homes.png)

| API call | When | Backend |
|---|---|---|
| `GET /api/fleet` | on mount, and after approving a pending charger (`Fleet.jsx:96,140`) | `backend/api/homes.js:145-164`; table `homes`, last session per charger from `sessions` (`sessionsDb.lastPerCharger`); chargers from memory |
| `GET /api/pending-chargers` | on mount and on every `pending` socket event (`PendingChargers.jsx:9,13`), only if `chargers.manage` | `backend/api/homes.js:187-189`, `chargers.manage` plus "sees all homes"; table `pending_chargers` |
| Socket `charger` | live | patches the charger inside its home (`Fleet.jsx:100-105`) |

A homeowner with exactly one home is redirected to it with `window.location.replace` (`Fleet.jsx:108-110`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Find a home or charger (search; only shown when more than 6 homes) | `setFilter` (`Fleet.jsx:131-133`) | none | homes filtered by name, address or charger id | "Nothing matches <text>" (`Fleet.jsx:147`) |
| Add home button (needs `homes.manage`) | `setAdding(true)` (`Fleet.jsx:134`) | none | opens `HomeForm` (see 3.7) | none |
| Home name link | `#/homes/<id>` (`Fleet.jsx:61`) | none | opens Home | none |
| Charger tile or chip (link) | `#/chargers/<id>` (`Fleet.jsx:37,77`) | none | opens Charger | none |
| Summary tiles (Homes needing attention, Chargers online, Charging now, Homes) | display only (`Fleet.jsx:16-30`) | none | numbers from the loaded list | none |
| First-load ErrorBox "Try again" | `fleet.reload` (`Fleet.jsx:112`) | `GET /api/fleet` | page renders | same box |

Pending chargers panel (`frontend/src/pages/PendingChargers.jsx`), shown only if `chargers.manage` and at least one charger waits:

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Approve button (disabled when the charger sent no password) | `setApproving(p)` (`PendingChargers.jsx:35`) | none | opens the Approve dialog | none |
| Reject button | `setRejecting(p)` (`PendingChargers.jsx:36`) | none | opens confirm | none |
| Reject confirm button | `onConfirm` (`PendingChargers.jsx:47`) | `POST /api/pending-chargers/<id>/reject` (`homes.js:204`; table `pending_chargers`, sets status `rejected`) | toast ok "Charger rejected", list reloaded | toast error (404 "no charger waiting with this ID"); confirm closes either way |
| Approve dialog: Home select (choose a home or "New home…") | `setHomeId` (`PendingChargers.jsx:78`) | none | with "new", name and Lee number fields appear | form validation (`required`) |
| Approve dialog: Home name, Lee number | `setNewHome` (`PendingChargers.jsx:87-88`) | none | | |
| Approve dialog: Max kW (optional, 1 to 350) and Wired for (1 or 3 phases) | `setMaxKw`, `setPhases` (`PendingChargers.jsx:92,94`) | none | | browser range check |
| Approve dialog: Approve (submit) | `submit` (`PendingChargers.jsx:61-72`) | optional `POST /api/homes` for "new" (`homes.js:102`), then `POST /api/pending-chargers/<id>/approve` `{homeId, phases, maxKw?}` (`homes.js:192-202`) | toast ok "<id> approved: it connects again in a moment"; dialog closes; fleet and pending list reload | toast error, for example 409 "this charger sent no password..." or "this ID has connected with different passwords..." (`backend/ocpp/pending.js:137-142`); a newly created home stays (issue 5.6) |

The only visible warning for a password conflict is the inline text at `PendingChargers.jsx:32`. The Approve button stays enabled and the server refuses.

### 3.7 Add or edit home dialog (`frontend/src/pages/HomeForm.jsx`)

![edit-home](../images/web/edit-home.png)

Opened from Fleet (Add home) and Home page (Edit home).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Station: Find the station input (Enter key searches) and Search button | `find` (`HomeForm.jsx:42,75,77`) | `GET /api/api-solar/stations?search=` (`homes.js:490-499`, `load.manage`, person only, 503 if api_solar is not connected) | list of stations; "Use" per row; "No station matches" text | toast error (for example 503 "api_solar is not connected on this server" or 502) |
| Station row "Use" (disabled when the station already belongs to another home) | `pick` (`HomeForm.jsx:43-49,88`) | none | station code stored; name and address are filled in if empty (`HomeForm.jsx:119`) | none |
| Linked station: Change and Remove | `setChanging(true)`, `onClear` (`HomeForm.jsx:65-66`) | none | edit or clear code | none |
| Linked station lookup (automatic, when a code exists) | effect (`HomeForm.jsx:27-40`) | `GET /api/api-solar/stations?search=<code>` | shows station name and address | inline "could not look up its name (...)" or red "api_solar has no station with this code" (`HomeForm.jsx:61-63`) |
| Keep the current station | `setChanging(false)` (`HomeForm.jsx:78`) | none | | |
| Name, Address, Electricity rate (RM per kWh, 0 to 99), Time zone (datalist, custom validity check) | `set(k)` (`HomeForm.jsx:107,124-142`) | none | | invalid zone blocks submit with a message (`HomeForm.jsx:14,142`) |
| "Any card can start charging" checkbox | `set('openAuth')` (`HomeForm.jsx:148`) | none | | |
| Add home / Save home (submit) | `submit` (`HomeForm.jsx:109-115`) | `POST /api/homes` (`homes.js:102`) or `PATCH /api/homes/<id>` (`homes.js:111`); tables `homes`; audit `audit_log` | toast ok "Home "<name>" added" or "Home saved"; Fleet goes to the new home (`Fleet.jsx:168`); Home page reloads | toast error, for example 409 "station ... already belongs to home ..." (`homes.js:93`) or 400 "name is required" |
| Cancel and Close | `onClose` (`HomeForm.jsx:152`) | none | closes | none |

The form has no Lee number field (issue 5.12).

### 3.8 Home page shell (`#/homes/<id>[/<tab>]`, `frontend/src/pages/Home.jsx`)

| API call | When | Backend |
|---|---|---|
| `GET /api/homes/<id>` | on mount and when the id changes (`Home.jsx:18`) | `backend/api/homes.js:84-86`; table `homes`; not visible gives 404 |
| `GET /api/homes/<id>/join-code` (inside `JoinCode`) | on mount, only if `homes.join_code` (`Home.jsx:50`, `JoinCode.jsx:10`) | `homes.js:122-125` |

Tabs (`Home.jsx:27-37`): Chargers, Sessions ("My sessions" for homeowners), Energy for everyone. Staff roles (not homeowners) also get Cards, Car profiles, Activity; with `load.view` also Site limit and Commissioning.

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Breadcrumb "Homes" (staff only) | link `#/homes` (`Home.jsx:44`) | none | | |
| Edit home button (needs `homes.manage`) | `setEditing(true)` (`Home.jsx:52`) | none | opens `HomeForm` (3.7); on save `home.reload()` (`Home.jsx:65`) | |
| Tab links | `Tabs` anchors (`ui.jsx:253`) | none | hash changes, tab swaps | invalid tab falls back to Chargers |
| Join code line: Copy | `copy` (`JoinCode.jsx:26,35`) | none (clipboard) | toast ok "Join code copied" | toast error "Copy failed: select the text instead" |
| Join code: New code (needs `homes.manage`) -> Confirm "Make new code" | `setAsking('new')` then `change(false)` (`JoinCode.jsx:36,20`) | `POST /api/homes/<id>/join-code` `{}` (`homes.js:128-134`, person only; table `homes`) | toast ok "New join code made", code reloaded | toast error; dialog closes |
| Join code: Turn off -> Confirm "Turn off" | `change(true)` (`JoinCode.jsx:37,50`) | `POST /api/homes/<id>/join-code` `{off:true}` | toast ok "Sign-up turned off" | toast error |
| Join code: Turn on (when off) | `change(false)` (`JoinCode.jsx:42`) | same POST `{}` | toast ok "New join code made" | toast error |

If the join-code load fails and there is no data, `JoinCode` shows an `ErrorBox` (`JoinCode.jsx:17`). Otherwise nothing shows while loading.

### 3.9 Home tab: Chargers (`frontend/src/pages/home/Chargers.jsx`)

![home-chargers](../images/web/home-chargers.png)

| API call | When | Backend |
|---|---|---|
| `GET /api/chargers?homeId=` | on mount (`Chargers.jsx:100`) | `homes.js:168-176`; chargers from memory |
| `GET /api/sessions?homeId=&limit=50` (then filtered to `charging`) | on mount and after a stop (`Chargers.jsx:101,128`) | `homes.js:303-323`; table `sessions` |
| Socket `charger`, `session` | live (`Chargers.jsx:104-108`) | |
| Every 15 s `useTick` | re-render only, no request (`Chargers.jsx:99`) | |

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Charger ID link in card header and "Charger details and log" (not shown to homeowners) | hash link (`Chargers.jsx:21,49`) | none | opens Charger | none |
| Start charging (shown when online and not charging or faulted; needs `chargers.control` or homeowner) | `start` (`Chargers.jsx:15,40`) | `POST /api/sites/<home.code>/commands` `{cmd:'ocpp.start'}` for staff or `{cmd:'driver.start'}` for homeowners, plus `charge_point` | toast ok with the charger's message ("... accepted the start on connector 1...") | toast error from `ok:false`, for example "refused to start (is a car plugged in and the connector free?)" |
| Stop charging (shown when charging and (`chargers.control` or it is the homeowner's own session)) | `stop` (`Chargers.jsx:16,41`) | same route with `ocpp.stop` or `driver.stop` | toast ok "<id> is stopping the session"; active sessions reload (`.then(onChanged)`) | toast error, for example "has no active charging session" |
| Add charger (needs `chargers.manage`) | `setAdding(true)` (`Chargers.jsx:118`) | none | opens dialog | none |
| Add dialog: Charge point ID (pattern `[A-Za-z0-9._-]{1,48}`), Maximum power kW (default 7.4), Wired for (default 1 phase) | `set(k)` (`Chargers.jsx:60,81-86`) | none | | browser validation |
| Add dialog: Add charger (submit) | `submit` (`Chargers.jsx:63-67`) | `POST /api/chargers` `{id, maxKw, phases, homeId}` (`homes.js:211-227`; tables `chargers`, `pending_chargers`, `audit_log`) | dialog switches to "Set up the charger" showing server address, ID and one-time password with Copy buttons; list reloads | toast error, for example 400 "charger id: 1-48 letters..." or 409 "that already exists" |
| One-time secret Copy buttons | `copy` (`ui.jsx:239`) | none | toast ok "Copied" | toast error "Copy failed..." |
| Done / Close | `close` (`Chargers.jsx:61`) | none | resets form | none |

### 3.10 Home tab: Sessions (`frontend/src/pages/home/Sessions.jsx`)

![home-sessions](../images/web/home-sessions.png)

| API call | When | Backend |
|---|---|---|
| `GET /api/sessions?homeId=&limit=<n>` | on mount, when `limit` grows, after a forced close (`Sessions.jsx:11,26`) | `homes.js:303-323` (homeowners see only their own card); table `sessions` |
| Socket `session` | live: updates a row or inserts a new one at the top (`Sessions.jsx:17-21`) | |

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Mark finished (row button; needs `sessions.fix` and the session still charging) | `setClosing(s)` (`Sessions.jsx:62`) | none | opens confirm | none |
| Confirm "Mark finished" | `forceClose` (`Sessions.jsx:23-27`) | `POST /api/sessions/<id>/force-close` (`homes.js:325-332`; `hub.forceClose` writes table `sessions`; audit) | toast ok "Session marked as finished", list reloaded | toast error (400 "session is not active"); dialog closes either way |
| Show older sessions (shown when the list is full) | `setLimit(l => l + 100)` (`Sessions.jsx:69`) | `GET /api/sessions?...&limit=<n+100>` | longer list | `ErrorBox` only if no data |

### 3.11 Home tab: Energy (`frontend/src/pages/home/Energy.jsx`)

![home-energy](../images/web/home-energy.png)

| API call | When | Backend |
|---|---|---|
| `GET /api/homes/<id>/stats` | on mount (`Energy.jsx:47`) | `homes.js:334-364`; table `sessions` |
| `GET /api/homes/<id>/energy?days=<7 or 30 or 90>` | on mount and when the period changes (`Energy.jsx:48`) | `homes.js:366-371`; `sessionsDb.daily` in the home's time zone |

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Period buttons 7 / 30 / 90 days (`aria-pressed`) | `setSpan` (`Energy.jsx:74`) | `GET .../energy?days=` | chart and "Last N days" figure update | `ErrorBox` in the chart area and "not available" in the figure (`Energy.jsx:64,78`) |
| "Each day" (`<details>`) | native (`Energy.jsx:33`) | none | list of days with energy | none |
| First-load ErrorBox "Try again" | `stats.reload` (`Energy.jsx:50`) | `GET .../stats` | | |

### 3.12 Home tab: Cards (`frontend/src/pages/home/Cards.jsx`)

![home-cards](../images/web/home-cards.png)

Visible to non-homeowners. `GET /api/homes/<id>/id-tags` on mount (`Cards.jsx:48`; backend `homes.js:375`, permission `cards.view`, table `id_tags`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Add card (needs `cards.manage`) | `setEditing({})` (`Cards.jsx:71`) | none | opens form | none |
| Edit (row) | `setEditing(c)` (`Cards.jsx:88`) | none | opens form, card ID locked | none |
| Form: Card ID (max 20), Status (Allowed, Blocked, Expired, Invalid), Valid until (date), Note (max 200) | `set(k)` (`Cards.jsx:13,29-37`) | none | | browser validation |
| Form: Save card (submit) | `submit` (`Cards.jsx:16-23`) | `PUT /api/homes/<id>/id-tags/<tag>` `{status, note, expiryDate}` (`homes.js:379-393`; table `id_tags`; then card list is synced to the chargers) | toast ok "Card <tag> saved", list reloads | toast error |
| Remove (row) -> Confirm "Remove card" | `setRemoving(c)`, `remove` (`Cards.jsx:89,54-58`) | `DELETE /api/homes/<id>/id-tags/<tag>` (`homes.js:395-401`) | toast ok "Card <tag> removed", list reloads | toast error (404 "card not found"); dialog closes |
| Cancel and Close | `close` (`Cards.jsx:14,39`) | none | | |

### 3.13 Home tab: Car profiles (`frontend/src/pages/home/CarProfiles.jsx`)

![home-profiles](../images/web/home-profiles.png)

Loads `GET /api/homes/<id>/car-profiles` (`homes.js:422`, `profiles.view`, table `car_profiles`) and `GET /api/chargers?homeId=` on mount (`CarProfiles.jsx:78-79`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Add profile (`profiles.manage`) | `setEditing({})` (`CarProfiles.jsx:110`) | none | opens form | none |
| Edit (row) | `setEditing(p)` (`CarProfiles.jsx:133`) | none | opens form | none |
| Form: Name, Charging power kW (1 to 350), Phases, When (Any time, Every day between two times, Once between two dates), time or datetime inputs | `set(k)` (`CarProfiles.jsx:25,42-65`) | none | | browser validation |
| Form: Save profile (submit) | `submit` (`CarProfiles.jsx:28-37`) | `POST /api/homes/<id>/car-profiles` (`homes.js:426`) or `PUT .../car-profiles/<id>` (`homes.js:433`) | toast ok "Profile "<name>" saved", list reloads | toast error |
| Charger select (only when home has more than one charger and `profiles.apply`) | `setTarget` (`CarProfiles.jsx:128`) | none | | |
| Apply (row; `profiles.apply`) | `apply(p)` (`CarProfiles.jsx:90-96,132`) | `POST /api/homes/<id>/car-profiles/<id>/apply` `{chargerId}` (`homes.js:447-461`; sends OCPP limit, audit) | toast ok "Charger <id> now uses "<name>"" plus a note about the running session; or "Charger <id> answered <status>" if not Accepted | toast error, for example 400 from `carProfileProblem` |
| Remove (row) -> Confirm "Remove profile" | `setRemoving(p)`, `remove` (`CarProfiles.jsx:134,97-101`) | `DELETE .../car-profiles/<id>` (`homes.js:439`) | toast ok "Profile removed", list reloads | toast error |

When no charger loads, an `ErrorBox` or a hint explains why Apply is unavailable (`CarProfiles.jsx:112-114`).

### 3.14 Home tab: Site limit (`frontend/src/pages/home/Load.jsx`)

![home-site-limit](../images/web/home-site-limit.png)

![home-control-history](../images/web/home-control-history.png)

"Show control history" opens a graph of each charger's accepted limit (pink, a step per control round) against its measured power (blue), drawn from the rounds `GET /api/homes/:id/load/history?limit=240` already returns (`LimitChart`, `frontend/src/pages/home/Load.jsx`). Hover shows one round's numbers; "View the numbers" lists them. Blue above pink means the charger or car did not follow. The example above is the simulator, which ignores limits.

Needs `load.view`. Editing needs `load.manage`.

| API call | When | Backend |
|---|---|---|
| `GET /api/homes/<id>/load` | on mount, every 10 s (`Load.jsx:286,296`) | `homes.js:465-468`; reads `LoadManager` memory plus FusionSolar feed status and setting `meter_test_tools` (table `settings`) |
| `GET /api/homes/<id>/load/history?limit=100` | when the history panel is opened, and on its Refresh | `homes.js:470-481`; table `load_history` |
| `GET /api/homes/<id>/load/keys` | when `MeterKeys` renders (needs `meterTestTools` on) | `homes.js:530`; `load.manage`, person only |

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| "Keep this home under its limit" checkbox | `set('enabled')` (`Load.jsx:334`) | none until saved | | |
| Site limit, Safe fallback, Smallest safety cushion, Meter reading too old after (min) | `set(k)` (`Load.jsx:339-348`) | none until saved | | browser min/max |
| Advanced `<details>`: charger reading expiry (30 to 600 s), Sharing turn (1 to 60 min), "Reserve extra power" checkbox, "Limit each supply phase" checkbox, L1/L2/L3 limits, per-charger phase select | `set(k)`, `setF` (`Load.jsx:356-372`) | none until saved | | browser min/max |
| Save limits (submit) | `save` (`Load.jsx:306-315`) | `POST /api/homes/<id>/load` (full config) (`homes.js:501-506`) | toast ok "Site limit saved and on" or "Site limit saved"; form state cleared; data replaced by the reply | toast error, for example 400 "site limit: more than 0 and at most 10000 kW" (`loadManager.js:251`). Reply lacks `feed` and `meterTestTools` (issue 5.1) |
| Smart meter: Grid meter select and Save meter (only if station has several meters) | `setF`, `save` via `onSave` (`Load.jsx:254,260`) | same `POST /load` (saves the whole form) | as above | as above |
| Show / Hide control history | `setShowHistory` (`Load.jsx:390`) | opens `History` | | |
| History: Refresh history | `history.reload` (`Load.jsx:168`) | `GET .../load/history?limit=100` | table of rounds | `ErrorBox` (`Load.jsx:170`) |
| Make a meter key (only with test tools on) | inline (`Load.jsx:198`) | `POST /api/homes/<id>/load/keys` `{}` (`homes.js:534-544`; creates a scope-`meter` API key; audit) | toast ok "Meter key made"; key and a `curl` example shown once; Copy key and Done buttons | toast error |
| Copy key / Done | `Load.jsx:209-210` | none | toast ok "Key copied" / hides key | toast error "Copy failed..." |
| Revoke (per key) | inline (`Load.jsx:222`) | `DELETE /api/homes/<id>/load/keys/<id>` (`homes.js:546`) | toast ok "Meter key revoked", list reloads | toast error; no confirm dialog |
| Typed in (for testing): Meter now kW, Taken minutes ago, L1/L2/L3 | `setReading`, `setPhaseReading` (`Load.jsx:404-412`) | none until Add reading | | |
| Add reading (submit; only with test tools on and limit enabled) | `sendReading` (`Load.jsx:317-323`) | `POST /api/homes/<id>/load/reading` `{kw, minutesAgo, phaseKw?}` (`homes.js:511-523`) | toast ok "Meter reading N kW added"; data replaced | toast error (400 "reading time: within the last hour..."). Reply lacks `feed` and `meterTestTools` (issue 5.1) |
| First-load ErrorBox "Try again" | `load.reload` (`Load.jsx:300`) | | | |

Read-only roles (no `load.manage`) see only the status panel and three read-only numbers (`Load.jsx:379-388`).

### 3.15 Home tab: Commissioning (`frontend/src/pages/home/Commissioning.jsx`)

![commissioning](../images/web/commissioning.png)

Needs `load.view`. Loads `GET /api/chargers?homeId=` (`Commissioning.jsx:190`) and `GET /api/homes/<id>/load/check` every 10 s (`Commissioning.jsx:80,83`; backend `homes.js:484-487`, memory only).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Run OCPP checks / Run again (per charger; needs `chargers.maintain`; disabled when offline) | `start` (`Commissioning.jsx:29-33,38`) | `POST /api/chargers/<id>/commissioning` (`homes.js:283-287`; sends every OCPP command, audit) | table of commands, verdicts and timings | toast error; a `report.error` is shown as inline red text (`Commissioning.jsx:42`) |
| Reply `<details>` per row | native (`Commissioning.jsx:56`) | none | raw reply JSON | none |
| Download rounds CSV | `download` (`Commissioning.jsx:87-97,123`) | `GET /api/homes/<id>/load/history?format=csv&limit=1000` (raw `fetch`, not `api()`) | file `load-rounds-home-<id>.csv` saved; toast ok "Rounds CSV downloaded" | toast error "Download failed (<status>)"; a 401 does not sign the user out |
| ErrorBoxes "Try again" | `reload` (`Commissioning.jsx:191,98`) | | | |

### 3.16 Home tab: Activity

![home-activity](../images/web/home-activity.png)

Uses the Activity component with `homeId` and `embedded` (`Home.jsx:63`). See 3.19. The only difference: the request includes `homeId` and no page title is drawn (`Activity.jsx:235-236`).

### 3.17 Charger page (`#/chargers/<id>`, `frontend/src/pages/Charger.jsx`)

![charger](../images/web/charger.png)

![charger-offline](../images/web/charger-offline.png)

| API call | When | Backend |
|---|---|---|
| `GET /api/chargers/<id>` | on mount and id change (`Charger.jsx:256`) | `homes.js:178-180`; memory |
| `GET /api/homes/<homeId>` | after the charger loads (`Charger.jsx:257`) | `homes.js:84` |
| `GET /api/sessions?chargerId=&limit=1` | on mount (`Charger.jsx:258`) | `homes.js:303` |
| `GET /api/chargers/<id>/messages?limit=60` | on mount, needs `ocpp.log` (`Charger.jsx:213`) | `homes.js:294-299`; table `ocpp_messages` |
| `POST /api/sites/<code>/commands` `{cmd:'ocpp.get_config'}` | on mount of the settings panel, every visit, if connected and `chargers.view` (`ChargerConfig.jsx:126,132`) | `commands.js:131-141` (GetConfiguration to the charger) |
| Socket `charger`, `session`, `message`; emit `watch <id>` / `unwatch` | live (`Charger.jsx:220-225,260-261`) | `backend/live.js:40-48` |

Homeowners are redirected to their home (`Charger.jsx:264-266`).

Controls panel (needs `chargers.control`; only rendered when the charger is online, `Charger.jsx:26`):

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Start charging (disabled if fault) / Stop charging (when the latest session is `charging`) | `send({cmd:'ocpp.start'})` / `send({cmd:'ocpp.stop'})` (`Charger.jsx:19,33-34`) | `POST /api/sites/<code>/commands` | toast ok with the charger's message | toast error from `ok:false` |
| Limit (kW) input and Set limit | `send({cmd:'ocpp.set_limit', kw, phases})` (`Charger.jsx:40`) | same | toast ok "<id> now limits charging to N kW (A per phase...)" | toast error, for example "lowest limit is X kW" (`commands.js:227-230`) |
| Check current limit | `checkLimit` (`Charger.jsx:21-24,47`) | `ocpp.schedule` | text "Limited to N kW right now." or "No limit..." (`Charger.jsx:50-56`) | toast error |
| Remove limit | `send({cmd:'ocpp.clear_limit', which:'session'})` (`Charger.jsx:48`) | same | toast ok "<id> cleared its session limit" | toast error |
| Restart charger (needs `chargers.maintain`) -> Confirm "Restart" | `setRestarting(true)`, `send({cmd:'ocpp.reset', type:'Soft', confirm:true})` (`Charger.jsx:62,68-70`) | same | toast ok "<id> is restarting (soft)..."; dialog closes | toast error; dialog closes too |

Setup panel (needs `chargers.manage`):

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Edit | `setEditing(true)` (`Charger.jsx:95`) | none | opens dialog | none |
| Dialog: Maximum power (1 to 350), Wired for; Save | `save` (`Charger.jsx:85-89`) | `PATCH /api/chargers/<id>` `{maxKw, phases}` (`homes.js:229-248`; table `chargers`; also re-sends the safety maximum to the charger) | toast ok "Charger saved"; page data replaced | toast error |
| New charger password -> Confirm "Make new password" | `setAskPassword(true)` then inline `onConfirm` (`Charger.jsx:105,125-129`) | `POST /api/chargers/<id>/password` (`homes.js:250-258`, person only; disconnects the charger) | dialog shows server address and password once (Copy buttons) | toast error |
| Remove charger -> Confirm "Remove charger" | `setRemoving(true)`, inline `onConfirm` (`Charger.jsx:106,146-149`) | `DELETE /api/chargers/<id>` (`homes.js:260-266`) | toast ok "Charger removed", navigates to the home | toast error, dialog stays open |

Settings on the charger (`frontend/src/pages/ChargerConfig.jsx`, not for homeowners, only when connected):

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Read again | `read` (`ChargerConfig.jsx:123-131,143`) | `ocpp.get_config` | list refreshed | `ErrorBox` with Try again (`ChargerConfig.jsx:146`) |
| Per setting: checkbox (for `true`/`false` values) or text input (disabled when read-only or no `chargers.maintain`) | `setV` (`ChargerConfig.jsx:106,110`) | none until Save | Save button appears when changed (`ChargerConfig.jsx:112`) | |
| Save (per setting) | `save` (`ChargerConfig.jsx:134-137`) | `ocpp.set_config` `{key, value}` (`commands.js:183-189`; audit stores key and value) | toast ok "<id> saved <key>" (or "applies after a restart"); local value updated | toast error ("rejected the value", "does not know the key") |
| "All settings" `<details>` | native (`ChargerConfig.jsx:161`) | none | every key listed | none |

OCPP messages panel (needs `ocpp.log`):

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Show all N / Show the latest 15 | `setAll` (`Charger.jsx:231`) | none | | |
| Message row button (expand payload) | `setOpen` (`Charger.jsx:240`) | none | shows JSON | none |
| Retry on first-load error | `log.reload` (`Charger.jsx:233`) | `GET .../messages?limit=60` | | |

### 3.18 Users page (`#/users`, `frontend/src/pages/Users.jsx`)

![users](../images/web/users.png)

Needs `managesUsers`. Loads three lists on mount: `GET /api/users` (`backend/api/admin.js:60`, table `users` plus `user_homes`), `GET /api/homes` (`homes.js:80`), `GET /api/roles` (`admin.js:56-58`). Any one failing shows its `ErrorBox` (`Users.jsx:81`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Add user (shown if any role is manageable) | `setEditing({})` (`Users.jsx:90`) | none | opens form | none |
| Edit (row, only for roles the person manages) | `setEditing(u)` (`Users.jsx:107`) | none | opens form | none |
| Form: Username (pattern 2 to 32), Email, Role select (disabled options for roles not manageable), Homes checkboxes (only for roles limited to some homes) | `set(k)`, `toggleHome` (`Users.jsx:23-24,39-56`) | none | | browser validation |
| Form: Add user / Save user (submit) | `submit` (`Users.jsx:26-34`) | `POST /api/users` (`admin.js:62-80`) or `PATCH /api/users/<name>` (`admin.js:82-98`); tables `users`, `user_homes`, `audit_log` | create: password dialog with one-time password and email status; edit: toast ok "User saved"; list reloads | toast error, for example 400 "link the homeowner to at least one home" or 403 "your account cannot manage ... accounts" |
| New password (row) -> Confirm "Make new password" | `setResetting(u)`, inline `onConfirm` (`Users.jsx:108,136-140`) | `POST /api/users/<name>/password` (`admin.js:100-109`; signs that user out everywhere) | password dialog (one time) | toast error; confirm closes |
| Remove (row, not for yourself) -> Confirm "Remove user" | `setRemoving(u)`, inline `onConfirm` (`Users.jsx:109,145`) | `DELETE /api/users/<name>` (`admin.js:111-121`) | toast ok "User removed", list reloads | toast error; confirm closes |
| Password dialog: Copy and Done | `OneTimeSecret.copy` (`ui.jsx:239`), `setPassword(null)` (`Users.jsx:129-130`) | none | | |
| Cancel and Close | `onClose` (`Users.jsx:62`) | none | | |

### 3.19 Activity page (`#/activity`, `frontend/src/pages/Activity.jsx`)

![activity](../images/web/activity.png)

Needs `audit.view`. Also embedded in the Home Activity tab.

| API call | When | Backend |
|---|---|---|
| `GET /api/audit?<filters>&limit=50&offset=<page-1>*50` | on mount and whenever filters or page change (`Activity.jsx:170`) | `backend/api/admin.js:193-197`; table `audit_log` (`backend/db/misc.js:36-45`) |
| `GET /api/audit/count?<filters>` | on mount and when filters change (`Activity.jsx:171`) | `admin.js:198-200` |

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| Type (select: Everything, Charger commands, Chargers and sessions, Site limit, Cards, Car profiles, Homes, Accounts, Sign-ins and passwords, Setup) | `set('kind')` (`Activity.jsx:186`) | refetch with `kind=` | rows filtered by server | `ErrorBox` (`Activity.jsx:204`) |
| Who (text with suggestions from loaded rows) | `set('actor')` (`Activity.jsx:191`) | refetch with `actor=` on every keystroke | | |
| From and To (dates; whole days in the viewer's time zone) | `set('from')`, `set('to')` (`Activity.jsx:196-197,131-133`) | refetch with `from=`, `to=` | | |
| Search (text, debounced 400 ms) | `setSearch` then effect (`Activity.jsx:161-164,198`) | refetch with `q=` | | |
| Clear filters (shown when any filter is set) | `Activity.jsx:199` | refetch | | |
| Pager: Previous, page numbers, Next | `go(n)` (`Activity.jsx:147-154,175`) | refetch with `offset=` | table moves, scrolls to top of table | |
| Retry on error | `rows.reload` (`Activity.jsx:204,230`) | | | |

Each row is turned into a sentence by `SENTENCES`/`fallback` (`Activity.jsx:25-115`). Unknown actions get a generated sentence.

### 3.20 Setup page (`#/setup`, `frontend/src/pages/Setup.jsx`)

![setup](../images/web/setup.png)

Needs `setup.manage` (superadmin only). `GET /api/setup` on mount (`Setup.jsx:7`; backend `admin.js:124-132`, tables `settings`).

| Control | Handler | API call | Success | Failure |
|---|---|---|---|---|
| "Show meter keys and typed-in meter readings" checkbox | inline `onChange` (`Setup.jsx:32`) | `PATCH /api/setup` `{meterTestTools}` (`admin.js:134-141`; table `settings`, audit) | toast ok "Meter testing tools shown" or "...hidden"; local data merged | toast error; checkbox disabled while saving |
| Send a test email to (email input; defaults to own email) and Send test (only if mail is configured) | inline `onSubmit` (`Setup.jsx:43`) | `POST /api/setup/test-email` `{to}` (`admin.js:143-150`) | toast ok "Test email sent to <to>" | toast error with the mail error |
| First-load ErrorBox "Try again" | `setup.reload` (`Setup.jsx:11`) | | | |

---

## 4. End-to-end flows

### 4.1 Sign-in

```mermaid
sequenceDiagram
  actor U as Person
  participant SI as SignIn App.jsx:20
  participant API as api.js
  participant BE as auth.js:16
  participant SE as sessions.js:16
  participant DB as Postgres
  participant LS as localStorage
  U->>SI: click Sign in
  SI->>API: signIn(username, password)
  API->>BE: POST /api/login
  BE->>SE: login(username, password, ip)
  SE->>DB: SELECT users and user_homes (getWithHash)
  alt wrong password
    SE-->>BE: throw 401 wrong username or password
    BE->>DB: INSERT audit_log login.failed
    BE-->>API: 401 error JSON
    API-->>SI: ApiError (no sign-out event for /login)
    SI-->>U: red alert text under the form
  else correct
    SE->>DB: INSERT auth_sessions (hashed token, expiry)
    BE->>DB: INSERT audit_log login
    BE-->>API: token, expires_at, user
    API->>LS: store cpms-session
    API-->>SI: session
    SI-->>U: App renders Shell, opens socket, calls GET /me
  end
```

| Step | Reference |
|---|---|
| Submit handler, error text | `frontend/src/App.jsx:20-31,48` |
| Request and storage | `frontend/src/api.js:51-56`, `api.js:14` |
| Route, failed-login audit, success audit | `backend/api/auth.js:16-25` |
| Password check, 5 failures lock for 15 min, token insert | `backend/auth/sessions.js:12-13,16-43` |
| Socket authenticates with the same token | `frontend/src/hooks.js:15`, `backend/live.js:16-26` |

#### Code walkthrough: what runs when you press Sign in

![sign-in](../images/web/sign-in.png)

**1. Browser: the form handler** (`frontend/src/App.jsx:20-31`). The button is a form submit; `preventDefault` stops a page reload.

```jsx
async function submit(e) {
  e.preventDefault();
  setBusy(true);            // button shows "Signing in…" and is disabled
  setError('');
  try {
    onSignedIn(await signIn(username.trim(), password));
  } catch (err) {
    setError(err.message);  // shown in <p role="alert"> under the form
  } finally {
    setBusy(false);
  }
}
```

**2. Browser: `signIn` and the shared `api` helper** (`frontend/src/api.js:25-56`). Every REST call in the dashboard goes through `api()`. It adds the bearer token when there is one, turns network failures into a readable message, and on any 401 (except the login itself) wipes the session so the sign-in screen comes back.

```js
export async function signIn(username, password) {
  const r = await api('/login', { method: 'POST', body: { username, password } });
  const s = { token: r.token, expiresAt: r.expires_at, user: r.user };
  setSession(s);            // localStorage['cpms-session'] = JSON
  return s;
}

export async function api(path, { method = 'GET', body } = {}) {
  const session = getSession();
  res = await fetch(`/api${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(session ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  ...
  if (res.status === 401 && path !== '/login') { setSession(null); ... }
  if (!res.ok) throw new ApiError(res.status, data?.error || `Server error ${res.status}`);
  return data;
}
```

The HTTP request on the wire:

```http
POST /api/login HTTP/1.1
Content-Type: application/json

{"username":"boss","password":"••••••••••"}
```

**3. Server: the route** (`backend/api/auth.js:16-25`). Every attempt is written to `audit_log`, failed ones as `login.failed` with the IP.

```js
r.post('/login', wrap(async (req, res) => {
  const username = String(req.body?.username || '');
  const { token, expires, user } = await sessions.login(username, String(req.body?.password || ''), req.ip)
    .catch(err => {
      if (err.status === 401) audit(username, 'login.failed', { ip: req.ip }).catch(() => {});
      throw err;
    });
  audit(username, 'login', { ip: req.ip }).catch(() => {});
  res.json({ token, expires_at: expires.toISOString(), installer: user.username, role: user.role, user });
}));
```

**4. Server: password check, lockout and token** (`backend/auth/sessions.js:16-43`). Five wrong passwords for one IP and username inside 15 minutes lock that pair for 15 minutes (HTTP 429). The token is a random string; only its SHA-256 hash is stored, so a copy of the database cannot be used to sign in.

```js
async function login(username, password, ip) {
  const key = `${ip}|${username}`;
  const f = failures.get(key);
  if (f && f.until > now) throw httpError(429, 'too many attempts, try again in 15 minutes');
  const user = await users.getWithHash(username);
  if (!user || !checkPassword(password, user.passwordHash)) {
    const count = (f && now - f.first < LOCK_MS ? f.count : 0) + 1;
    failures.set(key, { count, first, until: count >= LOCK_AFTER ? now + LOCK_MS : 0 });
    throw httpError(401, 'wrong username or password');
  }
  failures.delete(key);
  return { ...(await start(username)), user };
}

async function start(username) {
  const token = randomToken();
  const expires = new Date(Date.now() + config.sessionHours * 3600e3);
  await pool.query('INSERT INTO auth_sessions (token_hash, username, expires_at) VALUES ($1, $2, $3)',
    [sha256(token), username, expires]);
  return { token, expires };
}
```

**5. Every later request: `requireUser`** (`backend/auth/access.js:37-45`, `backend/auth/sessions.js:75-81`). The server hashes the bearer token again and looks it up; no row, or an expired one, means 401 and the browser goes back to the sign-in screen (step 2).

```js
async function userForToken(token) {
  if (token.startsWith(API_KEY_PREFIX)) return callerForApiKey(token);
  const { rows } = await pool.query(
    'SELECT username FROM auth_sessions WHERE token_hash = $1 AND expires_at > now()', [sha256(token)]);
  return rows[0] ? users.get(rows[0].username) : null;
}

function requireUser(req, res, next) {
  userForToken(bearer(req)).then(user => {
    if (!user) return res.status(401).json({ error: 'sign in again' });
    req.user = user;        // routes after this read req.user.permissions
    next();
  }).catch(next);
}
```

Database rows touched: one `INSERT` into `auth_sessions`, one `INSERT` into `audit_log`.

### 4.2 Approve a pending charger

```mermaid
sequenceDiagram
  actor U as Staff
  participant AP as Approve dialog PendingChargers.jsx:61
  participant API as api.js
  participant RT as homes.js:192
  participant PD as pending.js:133
  participant DB as Postgres
  participant HUB as hub and socket
  participant FL as Fleet.jsx
  U->>AP: choose home, click Approve
  opt Home is New home
    AP->>API: POST /api/homes
    API->>RT: homes.js:102
    RT->>DB: INSERT homes
    RT-->>AP: new home id
  end
  AP->>API: POST /api/pending-chargers/id/approve
  API->>RT: requirePermission chargers.manage, assertHome
  RT->>PD: pending.approve(id, homeId, maxKw, phases)
  PD->>DB: SELECT pending_chargers, must be waiting with a password
  PD->>DB: INSERT chargers (reuses the charger's own password hash)
  PD->>DB: DELETE pending_chargers
  PD->>HUB: hub.reload, close socket 4002, emit changed
  RT->>DB: INSERT audit_log charger.approved
  RT-->>AP: 201 charger view
  AP-->>U: toast ok, dialog closes
  AP->>FL: onDone then fleet.reload and list.reload
  HUB-->>FL: socket event pending, then charger when it reconnects
```

| Step | Reference |
|---|---|
| Form submit and both calls | `frontend/src/pages/PendingChargers.jsx:61-72` |
| Approve route (permission, home check, max kW check) | `backend/api/homes.js:192-202` |
| Approval logic and DB writes | `backend/ocpp/pending.js:133-149`, `backend/db/chargers.js:44` |
| Failures returned | `pending.js:135-141` (404, 409 no password, 409 password conflict) |
| `pending` event to staff room | `backend/server.js:141` |
| Fleet and list reload | `frontend/src/pages/PendingChargers.jsx:44`, `frontend/src/pages/Fleet.jsx:140` |

#### Code walkthrough: from an unknown charger to Approve

![homes](../images/web/homes.png)

**1. Charger: it connects with an ID the server does not know** (`backend/server.js:151-175`). Every OCPP connection is a WebSocket upgrade on `/ocpp/<chargerId>` with HTTP Basic Auth. `hub.authenticate` looks the ID up. An unknown ID fails with 404, and `pending.admit` decides whether to let it in on hold instead of refusing it.

```js
server.on('upgrade', (request, socket, head) => {
  hub.authenticate(request, pathname)
    .then(charger => ocppServer.handleUpgrade(request, socket, head, ws => hub.attach(ws, charger, request)))
    .catch(async err => {
      // An unknown ID waits on hold for staff to approve it (ocpp/pending.js)
      const id = chargerIdFromPath(pathname);
      if (err.status === 404 && id && await pending.admit(request, id).catch(() => false)) {
        return ocppServer.handleUpgrade(request, socket, head, ws => pending.attach(ws, id, request));
      }
      socket.end(`HTTP/1.1 ${status}\r\n...`);   // 401 wrong password, 404 rejected ID
    });
});
```

`admit` stores the hash of the first Basic Auth password the charger sends ("trust on first use"). On approval that hash becomes the charger's real password, so nobody has to type a new one into the charger. If a later connection arrives with a different password, the ID is flagged and cannot be approved (`backend/ocpp/pending.js:1-11`).

**2. Server: the charger is held, not operated** (`backend/ocpp/pending.js:88-117`). `BootNotification` is answered `Pending`. In OCPP 1.6 that means "stay connected, send Boot again in 60 s, do nothing else". The vendor, model, serial and firmware are saved so staff can see what it is. Anything except Boot, Heartbeat and Status gets a `SecurityError`.

```js
if (action === 'BootNotification') {
  await pendingDb.saveBoot(id, { vendor: p.chargePointVendor, model: p.chargePointModel,
    serialNumber: p.chargePointSerialNumber || p.chargeBoxSerialNumber, firmware: p.firmwareVersion });
  this._changed();                    // socket event 'pending' -> the Homes page shows the card
  ws.send(JSON.stringify([3, uniqueId, { status: 'Pending', currentTime: now, interval: BOOT_INTERVAL_S }]));
} else if (action === 'Heartbeat') {
  ws.send(JSON.stringify([3, uniqueId, { currentTime: now }]));
} else if (action === 'StatusNotification') {
  ws.send(JSON.stringify([3, uniqueId, {}]));
} else {
  ws.send(JSON.stringify([4, uniqueId, 'SecurityError', 'this charger is not approved yet', {}]));
}
```

On the wire:

```json
[2, "b01", "BootNotification", {"chargePointVendor": "SimVendor", "chargePointModel": "SIM-100", "chargePointSerialNumber": "E1W125K100099"}]
[3, "b01", {"status": "Pending", "currentTime": "2026-12-01T08:16:00.000Z", "interval": 60}]
```

This is the "New chargers waiting (1)" card in the screenshot.

**3. Browser: the Approve dialog** (`frontend/src/pages/PendingChargers.jsx:61-72`). Staff pick a home, or "New home", and optionally the charger's maximum kW and its phases. For a new home, the home is created first and its new id is used.

```jsx
async function submit(e) {
  e.preventDefault();
  const r = await run(async () => {
    let target = Number(homeId);
    if (homeId === 'new') target = (await api('/homes', { method: 'POST', body: newHome })).id;
    return api(`/pending-chargers/${encodeURIComponent(charger.id)}/approve`, {
      method: 'POST', body: { homeId: target, phases: Number(phases), ...(maxKw ? { maxKw: Number(maxKw) } : {}) },
    });
  }, `${charger.id} approved: it connects again in a moment`);
  if (r) { ...; onDone(r); }   // Fleet and the pending list reload
}
```

```http
POST /api/pending-chargers/E1W125K100099/approve
Authorization: Bearer <token>

{"homeId":3,"phases":3,"maxKw":22}
```

**4. Server: the route** (`backend/api/homes.js:192-202`). It needs `chargers.manage`. `assertHome` stops a user scoped to some homes from approving into a home they cannot see. The maximum kW must be between 0 and 350.

```js
r.post('/pending-chargers/:chargerId/approve', requirePermission('chargers.manage'), wrap(async (req, res) => {
  const homeId = intParam(b.homeId, 'homeId');
  assertHome(req.user, homeId);
  if (!(await homes.get(homeId))) throw httpError(400, 'unknown home');
  const maxKw = b.maxKw === undefined ? ctx.defaultMaxKw : Number(b.maxKw);
  if (!(maxKw > 0 && maxKw <= 350)) throw httpError(400, 'max kW must be between 0 and 350');
  const charger = await ctx.pending.approve(req.params.chargerId, homeId, { name, maxKw, phases: phasesParam(b.phases) ?? 3 });
  await audit(req.user.username, 'charger.approved', { id: charger.id }, homeId);
  res.status(201).json(charger);
}));
```

**5. Server: approve** (`backend/ocpp/pending.js:133-149`). The three refusals map to messages staff can act on. On success the charger row is created with the password hash it already uses. The held socket is then closed with code 4002, so the charger reconnects at once and this time `hub.authenticate` finds it (step 1, first branch).

```js
async approve(id, homeId, { name, maxKw, phases = 3 } = {}) {
  const p = await pendingDb.get(id);
  if (!p || p.status !== 'waiting') throw httpError(404, 'no charger waiting with this ID');
  if (this.hub.get(id)) throw httpError(409, 'a charger with this ID already exists');
  if (!p.passwordHash) throw httpError(409, 'this charger sent no password: set an OCPP password on the charger ...');
  if (p.passwordConflict) throw httpError(409, 'this ID has connected with different passwords ...');
  await chargersDb.create({ id, homeId, name: name || id, maxKw, phases, passwordHash: p.passwordHash });
  await pendingDb.remove(id);
  await this.hub.reload(id);                              // the hub now knows it
  this.sockets.get(id)?.close(4002, 'approved: connect again');
  this._changed();
  return this.hub.view(this.hub.get(id));
}
```

**6. After that.** The charger reconnects and sends `BootNotification` again, which is now answered `Accepted`. It then sends `StatusNotification`. The hub emits a `charger` socket event, and the card moves from "New chargers waiting" into its home.

Database rows touched: `pending_chargers` (insert on first connect, update on each Boot, delete on approve), `homes` (insert, only for "New home"), `chargers` (insert), `audit_log` (`charger.approved`).

### 4.3 Remote start and stop (Charger page)

```mermaid
sequenceDiagram
  actor U as Technician
  participant CT as Controls Charger.jsx:19
  participant API as api.js siteCommand
  participant ST as sites.js:33
  participant CM as commands.js run
  participant HUB as hub.js request
  participant CP as Charger
  participant DB as Postgres
  participant UI as Live events
  U->>CT: click Start charging
  CT->>API: siteCommand(home, charge_point, cmd ocpp.start)
  API->>ST: POST /api/sites/code/commands
  ST->>DB: SELECT homes by code, canSeeHome check
  ST->>CM: commands.run(user, home, body)
  CM->>CM: permission chargers.control
  CM->>HUB: RemoteStartTransaction, idTag GUEST
  HUB->>DB: INSERT ocpp_commands
  HUB->>CP: OCPP message over WebSocket
  CP-->>HUB: Accepted or Rejected
  alt Accepted
    CM->>DB: INSERT audit_log ocpp.start
    CM-->>ST: ok true, msg accepted the start
    ST-->>API: HTTP 200
    API-->>CT: reply
    CT-->>U: toast ok with the message
  else Rejected or offline or timeout
    CM-->>ST: ok false, msg refused to start
    ST-->>API: HTTP 200 with ok false
    API-->>CT: throw ApiError
    CT-->>U: red toast with the message
  end
  CP->>HUB: StartTransaction, StatusNotification
  HUB->>DB: INSERT and UPDATE sessions, chargers
  HUB-->>UI: socket events session and charger
  UI-->>U: Charger.jsx:260-261 updates the page, Stop button appears
```

Stop: the same path with `cmd:'ocpp.stop'`. `stop()` finds the active session in memory and sends `RemoteStopTransaction` (`backend/sites/commands.js:158-164`). It fails with "has no active charging session" if none is found.

| Step | Reference |
|---|---|
| Buttons and `send` | `frontend/src/pages/Charger.jsx:19,33-34` |
| `siteCommand`, `ok:false` becomes an error | `frontend/src/api.js:74-78` |
| Route: code check, access check | `backend/api/sites.js:33-47` |
| Dispatch: permission, audit, always HTTP 200 | `backend/sites/commands.js:551-577` |
| Start and stop messages | `commands.js:152-164,166-167` |
| Wait for the charger's reply, command row | `backend/ocpp/hub.js:488-497`, `backend/db/ocpp.js:36` |
| Live events to rooms | `backend/live.js:51-52` |
| Note under the button: start uses card GUEST | `Charger.jsx:35`, `commands.js:35` |

#### Code walkthrough: what runs when you press Start charging

![charger](../images/web/charger.png)

**1. Browser: the button** (`frontend/src/pages/Charger.jsx:19,33-34`). The Controls panel renders only while the charger is connected. Start and Stop both call `send`, which wraps `siteCommand` in `run` from `useAction`: busy state, then a green or red toast.

```jsx
const send = (body, done) => run(() => siteCommand(home, { charge_point: c.id, ...body }), r => r.msg || done);

{session
  ? <button className="btn" disabled={busy} onClick={() => send({ cmd: 'ocpp.stop' })}>Stop charging</button>
  : <button className="btn btn-primary" disabled={busy || c.status === 'fault'} onClick={() => send({ cmd: 'ocpp.start' })}>Start charging</button>}
```

**2. Browser: `siteCommand`** (`frontend/src/api.js:74-78`). The dashboard uses the same command channel as the phone apps. The server always answers HTTP 200 with `{ ok, msg }`, so `ok:false` is turned into an error here.

```js
export async function siteCommand(home, body) {
  const r = await api(`/sites/${encodeURIComponent(home.code)}/commands`, { method: 'POST', body });
  if (r && r.ok === false) throw new ApiError(400, r.msg || 'The command failed');
  return r;
}
```

```http
POST /api/sites/C8A2P6GE/commands
Authorization: Bearer <token>

{"charge_point":"E1W125K100042","cmd":"ocpp.start"}
```

**3. Server: the route** (`backend/api/sites.js:33-47`). It checks the site code format, then whether this user may see the home. "Not found" and "not yours" give the same 403, so nobody can probe for other homes.

```js
r.post('/sites/:serial/commands', wrap(async (req, res) => {
  const serial = req.params.serial;
  if (!/^[0-9A-Za-z]{4,32}$/.test(serial)) throw httpError(400, 'bad site id');
  const home = await homes.getByCode(serial);
  if (!home || !canSeeHome(req.user, home.id)) throw httpError(403, 'you have no access to this site');
  ...
  const { status, body: reply } = await commands.run({ user: req.user, home, hub: ctx.hub, ... }, body);
  res.status(status).json(reply);
}));
```

**4. Server: the command table and `run`** (`backend/sites/commands.js:152-166,551-577`). Each command is registered with the permission it needs. `run` looks it up, checks the permission, calls it, and writes `audit_log` for anything that changes state.

```js
command('ocpp.start', 'chargers.control', async (ctx, req) =>
  [await start(ctx, cpArg(req), intArg(req, 'connector', 1), String(req.id_tag ?? '').trim()), null]);

async function start(ctx, id, connector, idTag) {
  const r = await send(ctx, id, 'RemoteStartTransaction', { connectorId: connector, idTag: idTag || DEFAULT_ID_TAG });
  return expect(r, { Accepted: `{cp} accepted the start on connector ${connector}. Charging begins once a car is plugged in.` },
    { Rejected: 'refused to start (is a car plugged in and the connector free?)' });
}

async function run(ctx, req) {
  const entry = COMMANDS[name];
  if (!entry) throw new CommandError(`unknown cmd '${name}'`);
  if (!can(ctx.user, entry.permission)) throw new CommandError(`your account is not allowed to use ${name}`);
  [result.msg, data] = await entry.fn(ctx, req);
  result.ok = true;
  audit(ctx.user.username, name, { charge_point: req.charge_point || null, ...detail }, ctx.home.id);
  ...
  return { status: 200, body: { ...result, data } };
}
```

**5. Server: the OCPP hub** (`backend/ocpp/hub.js:464-497`). `request` refuses straight away if the charger is offline, so a start cannot fire hours later on reconnect. `send` gives the command an id, stores it in `ocpp_commands`, puts it in the charger's outbox and parks a promise that resolves when the charger answers (or times out).

```js
request(chargerId, action, payload = {}, { requestedBy = '', timeoutS = config.commandReplyTimeoutS } = {}) {
  const charger = this.chargers.get(chargerId);
  if (charger.connectionState !== 'connected') {
    return Promise.reject(httpError(409, `${chargerId} is offline, so nothing was sent`));
  }
  return new Promise((resolve, reject) => {
    this.send(chargerId, action, payload, { requestedBy, waiter: { resolve, reject, timeoutS } });
  });
}

send(chargerId, action, payload, { waiter }) {
  const command = { id: `cmd-${...}`, ocppMessageId: crypto.randomUUID(), action, payload, status: 'pending', ... };
  charger.outbox.push(command);
  if (waiter) this.waiters.set(command.id, { ...waiter, action, timer: queued });
  ocppDb.insertCommand(command);
  this.emit('command', publicCommand(command));   // shows up live in the charger's message log
  this._pump(charger);                            // writes it to the WebSocket when nothing else is in flight
}
```

**6. On the wire to the charger (OCPP 1.6J).** A CALL (type 2), then the charger's CALLRESULT (type 3) with the same message id:

```json
[2, "8f1c…", "RemoteStartTransaction", {"connectorId": 1, "idTag": "GUEST"}]
[3, "8f1c…", {"status": "Accepted"}]
```

**7. After that.** The charger sends `StartTransaction` and `StatusNotification`. The hub writes `sessions` and `chargers`, then emits socket events. `Charger.jsx` listens for them and re-renders, so the button changes to Stop charging without a reload.

Database rows touched: `ocpp_commands` (insert, then update with the reply), `audit_log`, then `sessions` and `chargers` from the charger's own messages.

### 4.4 Save site-limit settings (Site limit tab)

```mermaid
sequenceDiagram
  actor U as Staff
  participant LD as Load.jsx:306 save
  participant API as api.js
  participant RT as homes.js:501
  participant LM as loadManager.js:225
  participant DB as Postgres
  participant CP as Chargers
  U->>LD: edit fields, click Save limits
  LD->>LD: convert fields to numbers
  LD->>API: POST /api/homes/id/load with full config
  API->>RT: requirePermission load.manage, loadHome
  RT->>LM: load.update(homeId, body)
  LM->>LM: validate ranges, throw 400 if bad
  LM->>DB: INSERT or UPDATE load_config
  LM->>LM: tick(homeId) works out new limits
  LM->>CP: SetChargingProfile to each charger
  LM->>DB: UPDATE load_runtime, INSERT load_history
  RT->>DB: INSERT audit_log load.updated
  RT-->>API: config and status (no feed, no meterTestTools)
  API-->>LD: reply
  LD-->>U: toast ok, form state cleared, setData(reply)
  Note over LD: next 10 s poll restores feed and meterTestTools
```

| Step | Reference |
|---|---|
| Save handler and body | `frontend/src/pages/home/Load.jsx:306-315` |
| Route | `backend/api/homes.js:501-506` |
| Validation (limit, fallback, cushion, ages, rotation) | `backend/ocpp/loadManager.js:226-258` |
| Config saved | `loadManager.js:260-265`, `backend/db/profiles.js:74-78` |
| Runtime and history rows | `backend/db/load.js:10-14` |
| Reply shape vs. GET shape | `backend/ocpp/loadManager.js:198-206`, `homes.js:467` |
| The follow-up poll | `frontend/src/pages/home/Load.jsx:295-298` |

#### Code walkthrough: what runs when you press Save limits

![home-site-limit](../images/web/home-site-limit.png)

**1. Browser: the form** (`frontend/src/pages/home/Load.jsx:306-315`). Inputs hold strings; `save` turns them into numbers and posts the whole config. The reply is the new load status, so the panel updates without another fetch.

```jsx
async function save(e) {
  e.preventDefault();
  const body = {
    ...v, siteLimitKw: Number(v.siteLimitKw), fallbackKw: Number(v.fallbackKw),
    minCushionKw: Number(v.minCushionKw), staleAfterMin: Number(v.staleAfterMin), ...
  };
  const r = await run(() => api(`/homes/${home.id}/load`, { method: 'POST', body }),
                      body.enabled ? 'Site limit saved and on' : 'Site limit saved');
  if (r) { setF(null); load.setData(r); }
}
```

```http
POST /api/homes/1/load
Authorization: Bearer <token>

{"enabled":true,"siteLimitKw":20,"fallbackKw":6,"minCushionKw":2,"staleAfterMin":15, ...}
```

**2. Server: the route** (`backend/api/homes.js:501-506`). `requirePermission('load.manage')` returns 403 for roles without it, and `loadHome` returns 403 or 404 for a home the user cannot see.

```js
r.post('/homes/:homeId/load', requirePermission('load.manage'), wrap(async (req, res) => {
  const home = await loadHome(req);
  const result = await ctx.load.update(home.id, req.body || {});
  await audit(req.user.username, 'load.updated', req.body || {}, home.id);
  res.json(result);
}));
```

**3. Server: validate and store** (`backend/ocpp/loadManager.js:225-268`). Each field is coerced to its default's type and range-checked. Any failure is a 400 with a plain message, and the red toast shows that message. After saving, it runs a control round at once (`tick`), so the new limit reaches the chargers within seconds.

```js
async update(homeId, partial) {
  const next = { ...h.cfg };
  for (const k of FIELDS) { ... next[k] = Number(partial[k]); if (!Number.isFinite(next[k])) throw httpError(400, `${k} must be a number`); }
  if (next.enabled && !(next.siteLimitKw > 0 && next.siteLimitKw <= 10000)) throw httpError(400, 'site limit: more than 0 and at most 10000 kW');
  if (!(next.fallbackKw >= 0 && next.fallbackKw <= cap)) throw httpError(400, 'fallback: 0 up to the site limit');
  if (!(next.staleAfterMin >= 5 && next.staleAfterMin <= 60)) throw httpError(400, 'reading too old after: 5 to 60 minutes');
  ...
  await profilesDb.saveLoad(homeId, next);   // load_config row (JSON)
  h.cfg = next;
  h.revision++;                              // a round already running sees this and starts again
  h.floored.clear();                         // the floor may have changed: resend it
  await this.tick(homeId);
  return this.get(homeId);
}
```

**4. Server: how a meter reading becomes "building load"** (`backend/ocpp/loadManager.js:272-300`). The meter measures the whole house, chargers included. The server subtracts what the chargers drew at that moment, so the cars' own power is not counted twice.

```js
addReading(homeId, totalKw, at = Date.now(), phaseKw = null) {
  const evKw = this._powerAt(homeId, at);            // chargers' MeterValues at that time
  const building = evKw == null ? null : kw - evKw;  // house without the cars
  h.readings.push({ at, kw: building, totalKw: kw, phaseKw });
  if (h.cfg.enabled) this.tick(homeId);              // a jump in house load cuts the cars at once
}
```

**5. Server: the budget** (`backend/ocpp/loadManager.js:73-85`). With no reading, or one older than `staleAfterMin`, the cars get only the safe fallback.

```js
function spareFor(cfg, readings, now = Date.now()) {
  const last = readings[readings.length - 1];
  if (!last) return { mode: 'no reading', spareKw: cfg.fallbackKw, ... };
  if (now - last.at > cfg.staleAfterMin * 60_000) return { mode: 'stale', spareKw: cfg.fallbackKw, ... };
  const cushionKw = Math.max(cfg.minCushionKw, worstRise(known, ...));   // biggest 5-min jump seen
  const buildingKw = last.kw + forecastKw;
  return { mode: 'active', spareKw: Math.max(0, cfg.siteLimitKw - buildingKw - cushionKw), ... };
}
```

With the numbers in the screenshot: 20 kW limit − 2.5 kW building − 2.0 kW cushion = **15.5 kW** spare. The panel shows 12.7 kW for the cars because a charger drawing above its accepted limit is subtracted as well (see step 6).

**6. Server: the control round** (`backend/ocpp/loadManager.js:419-538`, shortened). Every `LOAD_CONTROL_S` seconds, and after each save or reading:

```js
async _tick(homeId) {
  // a. Floor: every online charger gets fallbackKw / number of chargers as a long-lived
  //    profile (id 30). It stays on the charger if the server goes away.
  const floorKw = all.length ? h.cfg.fallbackKw / all.length : 0;
  await this._request(c.id, 'SetChargingProfile', maxPayload(FLOOR_PROFILE_ID, 1, floorKw, phases), alerts);

  // b. Budget, minus chargers that are offline (their last limit is reserved) and
  //    minus power a charger draws above its accepted limit (30 s grace).
  let { mode, spareKw } = spareFor(h.cfg, h.readings);
  spareKw = Math.max(0, spareKw - reserveKw - online.reduce((sum, c) => sum + overKw(c), 0));

  // c. Share: cars in waiting order; each gets its minimum (6 A) while it fits,
  //    then the rest is spread evenly up to each car's maximum.
  let plan = share(spareKw, cars);

  // d. Send: decreases first. Increases wait until measured power has actually
  //    fallen, so the site is never over the limit while cars swap power.
  await Promise.all(chargers.filter(c => c.requestedKw <= c.oldKw).map(apply));
  await Promise.all(chargers.filter(c => c.requestedKw > c.oldKw).map(apply));

  // e. Status for the panel, alerts (e.g. 'not following'), saved to load_runtime and load_history.
}
```

**7. On the wire: the live share** (`maxPayload`, `backend/ocpp/loadManager.js:119-132`). kW becomes amps per phase at 230 V. Under 6 A a car cannot charge, so 0 is sent to pause it rather than a value it would ignore. The profile lasts 3 control rounds, so if the server stops sending, the charger drops back to the floor.

```js
const amps = Math.floor((kw * 1000 / (230 * phases)) * 10) / 10;   // 4.1 kW, 3 phases -> 5.9 A
chargingSchedulePeriod: [{ startPeriod: 0, limit: amps >= 6 ? amps : 0, numberPhases: phases }]
```

```json
[2, "a71e…", "SetChargingProfile", {
  "connectorId": 0,
  "csChargingProfiles": {
    "chargingProfileId": 31, "stackLevel": 2,
    "chargingProfilePurpose": "ChargePointMaxProfile", "chargingProfileKind": "Absolute",
    "chargingSchedule": { "startSchedule": "2026-12-01T08:18:00.000Z", "duration": 90, "chargingRateUnit": "A",
      "chargingSchedulePeriod": [{ "startPeriod": 0, "limit": 8.6, "numberPhases": 3 }] } } }]
[3, "a71e…", {"status": "Accepted"}]
```

Database rows touched: `load_config` (the settings), `audit_log` (`load.updated`), `ocpp_commands` (one per profile sent), `load_runtime` (current state) and `load_history` (each round's status).

### 4.5 Acknowledge or assign an alert (Operations)

```mermaid
sequenceDiagram
  actor U as Technician
  participant AL as Alerts Operations.jsx:205
  participant API as api.js
  participant RT as operations.js:49
  participant DB as Postgres
  participant OP as GET operations
  U->>AL: click Acknowledge or pick an assignee
  AL->>API: POST /api/operations/alerts/id, body acknowledge true or assignedTo
  API->>RT: requirePermission alerts.manage, requirePerson
  RT->>DB: SELECT operations_alerts by id
  RT->>RT: assertHome, check body, check assignee role and home
  RT->>DB: UPDATE operations_alerts WHERE resolved_at IS NULL
  alt alert still open
    RT->>DB: INSERT audit_log operations.alert_updated
    RT-->>API: updated alert
    API-->>AL: reply
    AL-->>U: toast ok Alert updated
    AL->>OP: reload
    OP->>DB: SELECT operations_alerts
    OP-->>AL: fresh list, shows Acknowledged by
  else already recovered
    RT-->>API: 409 this alert has already recovered
    API-->>AL: ApiError
    AL-->>U: red toast, list not reloaded
  end
```

| Step | Reference |
|---|---|
| Handler and buttons | `frontend/src/pages/Operations.jsx:205,213-214` |
| Route checks | `backend/api/operations.js:49-67` |
| SQL update | `backend/db/operations.js:34-40` |
| Reload after success | `Operations.jsx:205` (`.then(r => { if (r) reload(); })`) |
| Activity text for this audit action | not in `SENTENCES`, so the fallback text "Alert updated" is used (`frontend/src/pages/Activity.jsx:102-106`) |

#### Code walkthrough: how an alert is raised, acknowledged and recovered

![alerts](../images/web/alerts.png)

**1. Server: alerts are made by a scan, not by a click** (`backend/db/operations.js:5-16`). Every 30 seconds the operations scan works out the list of current problems, for example charger offline, faulted, or a site limit "not following". Each problem has a `fingerprint` (home + charger + code). `reconcile` writes the list in one transaction:

- A problem that is new becomes a new row.
- A problem that is still there updates `last_seen`.
- An open row whose problem is gone gets `resolved_at = now()` (shown as "Recovered").

```js
async function reconcile(alerts, samples) {
  await transaction(async c => {
    await c.query('SELECT pg_advisory_xact_lock(4242002)');   // two scans cannot write at the same time
    for (const a of alerts) await c.query(`INSERT INTO operations_alerts
      (fingerprint, home_id, charger_id, code, severity, message) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (fingerprint) WHERE resolved_at IS NULL DO UPDATE SET last_seen=now(), severity=EXCLUDED.severity,
        message=EXCLUDED.message`, [a.fingerprint, a.homeId, a.chargerId || null, a.code, a.severity, a.message]);
    await c.query('UPDATE operations_alerts SET resolved_at=now() WHERE resolved_at IS NULL AND NOT (fingerprint = ANY($1::text[]))',
      [alerts.map(a => a.fingerprint)]);
  });
}
```

Nobody has to close an alert by hand: it recovers on its own once the problem is gone. Acknowledge and Assign only record who is dealing with it.

**2. Browser: the buttons** (`frontend/src/pages/Operations.jsx:205,213-214`). They appear only on the Alerts page (not the compact list on the Overview), only for open alerts, and only for users with `alerts.manage`. The assignee list shows only people who can see that alert's home.

```jsx
const change = (id, body) =>
  run(() => api(`/operations/alerts/${id}`, { method: 'POST', body }), 'Alert updated')
    .then(r => { if (r) reload(); });

{!a.acknowledged_by && <button className="btn" disabled={busy}
   onClick={() => change(a.id, { acknowledge: true })}>Acknowledge</button>}
<select value={a.assigned_to || ''} disabled={busy}
   onChange={e => change(a.id, { assignedTo: e.target.value || null })}>
  <option value="">Unassigned</option>
  {data.assignees.filter(p => p.homes.includes(a.home_id)).map(p => <option key={p.username}>{p.username}</option>)}
</select>
```

```http
POST /api/operations/alerts/17
Authorization: Bearer <token>

{"acknowledge":true}          or          {"assignedTo":"tech1"}   /   {"assignedTo":null}
```

**3. Server: the route** (`backend/api/operations.js:49-67`). `requirePerson` refuses API keys, because an acknowledgement must name a person. The assignee is checked again on the server: the role must be technician, staff or super admin, and the person must have access to that home. Hiding names in the browser is not trusted.

```js
r.post('/operations/alerts/:id', requirePermission('alerts.manage'), requirePerson, wrap(async (req, res) => {
  const alert = await store.getAlert(id);
  if (!alert) throw httpError(404, 'alert not found');
  assertHome(req.user, alert.home_id);
  if (b.acknowledge !== undefined && b.acknowledge !== true) throw httpError(400, 'acknowledge must be true');
  if (b.assignedTo) {
    const person = await users.get(b.assignedTo);
    if (!person || !['technician', 'staff', 'superadmin'].includes(person.role) || !canSeeHome(person, alert.home_id)) {
      throw httpError(400, 'assign a staff member or technician with access to this home');
    }
  }
  const updated = await store.updateAlert(id, req.user.username, b);
  if (!updated) throw httpError(409, 'this alert has already recovered; refresh the list');
  await audit(req.user.username, 'operations.alert_updated', { id, acknowledge: b.acknowledge, assignedTo: b.assignedTo }, alert.home_id);
  res.json(updated);
}));
```

**4. Server: one SQL update** (`backend/db/operations.js:34-40`). The `CASE` expressions change only the fields that were sent. `WHERE resolved_at IS NULL` covers the race where the scan resolves the alert while someone is clicking: no row comes back, and the route answers 409.

```sql
UPDATE operations_alerts SET
  acknowledged_by = CASE WHEN $3::boolean IS TRUE THEN $2 ELSE acknowledged_by END,
  acknowledged_at = CASE WHEN $3::boolean IS TRUE THEN now() ELSE acknowledged_at END,
  assigned_to     = CASE WHEN $4::boolean THEN $5 ELSE assigned_to END
WHERE id = $1 AND resolved_at IS NULL
RETURNING *;
```

**5. After that.** On success the browser reloads `GET /api/operations`. The alert then shows "Acknowledged by boss just now" or "Assigned to tech1", and the Acknowledge button disappears.

Database rows touched: `operations_alerts` (insert and update by the scan, update by the click), `audit_log` (`operations.alert_updated`).

---

## 5. Issues and limitations

Severity: **bug** = wrong behaviour now; **risk** = can go wrong under realistic conditions; **limitation** = fixed value or missing feature. I checked every API path the frontend calls against `backend/api/*.js`: all of them exist (no call to a missing route, no button without a handler).

| # | Where | Case | Severity |
|---|---|---|---|
| 5.1 | `frontend/src/pages/home/Load.jsx:314`, `:322` | After Save limits or Add reading, `load.setData(r)` replaces the data with the POST reply. That reply is `loadManager.get()` (`backend/ocpp/loadManager.js:198-206`, returned by `backend/api/homes.js:505`, `:522`), which has no `feed` and no `meterTestTools`, unlike the GET (`homes.js:467`). Until the next 10 s poll the Smart meter box says "Not connected on this server", and the test tools (keys, typed-in readings, including the form just used) disappear. | bug |
| 5.2 | `frontend/src/pages/home/Energy.jsx:7-15` | Bars are placed by the browser's local date, but the server groups days by the home's time zone (`backend/api/homes.js:370`). If the browser zone differs from the home zone, a day can be shifted or missing from the chart. | bug |
| 5.3 | `frontend/src/pages/home/Load.jsx:295-301`, `frontend/src/pages/home/Commissioning.jsx:83,98` | Poll failures are silent once data exists: `useResource` keeps the old data and sets `error`, but these pages only show the error when there is no data. A dead server leaves the old limit numbers on screen with no stale warning. (Operations does show its error, `Operations.jsx:247`.) | risk |
| 5.4 | `frontend/src/hooks.js:17-19`, `frontend/src/pages/Fleet.jsx:100`, `frontend/src/pages/home/Chargers.jsx:104-108`, `frontend/src/pages/home/Sessions.jsx:17` | After the socket reconnects, no page re-fetches. Charger, session and pending changes sent while disconnected are lost until the person navigates. Only `OcppLog` re-joins its room on `connect` (`Charger.jsx:222`). | risk |
| 5.5 | `frontend/src/pages/ChargerConfig.jsx:132`, `frontend/src/pages/Charger.jsx:310` | Opening any connected charger page sends a `GetConfiguration` to the real charger for every viewer with `chargers.view` (viewers included). `ocpp.get_config` needs only `chargers.view`, so it is not audited (`backend/sites/commands.js:131,564`). | risk |
| 5.6 | `frontend/src/pages/PendingChargers.jsx:65-66` | "New home" approve makes the home first, then approves. If approve fails (for example password conflict, `backend/ocpp/pending.js:140`), the new home stays with no charger. The `address` field in `newHome` (`:56`) is never shown, so it is always empty. | risk |
| 5.7 | `frontend/src/pages/home/Commissioning.jsx:87-97` | CSV download uses raw `fetch`, not `api()`: no 401 sign-out, and the header is `Bearer undefined` if the session is gone. | limitation |
| 5.8 | `frontend/src/api.js:25-49` | No request timeout or abort. A hung server leaves buttons busy until the browser gives up. A 2xx with a non-JSON body returns `null`, and callers that read `r.msg` (for example `Charger.jsx:19`) then show a "Cannot read properties of null" style toast. | limitation |
| 5.9 | `frontend/src/hooks.js:19`, `frontend/src/App.jsx:163-167` | If the token is revoked while the page is open, the socket just shows "Reconnecting" forever (`connect_error` handler). Sign-out only happens on the next REST call (a 401). | limitation |
| 5.10 | `frontend/src/pages/Operations.jsx:238`, `frontend/src/pages/home/Load.jsx:296`, `frontend/src/pages/home/Commissioning.jsx:83` | Hardcoded poll intervals (15 s, 10 s, 10 s) that keep running in hidden tabs (no visibility check). Other hardcoded values: 12-home list cap (`Operations.jsx:24`), search shown only above 6 homes (`Fleet.jsx:131`), 50/100 session page sizes (`Sessions.jsx:10,69`), "latest 15" OCPP messages (`Charger.jsx:231`), toast times 4 s/7 s (`ui.jsx:129`). | limitation |
| 5.11 | `frontend/src/pages/Operations.jsx:125`, `frontend/src/pages/HomeForm.jsx:5`, `frontend/src/ui.jsx:7`, `frontend/src/pages/Activity.jsx:214` | Malaysia is hardcoded: `Asia/Kuala_Lumpur` in the weekly chart (matches the backend query, `backend/db/operations.js:43`) and as default home zone, `RM` currency in `fmtRm` and many labels, `en-MY` number format. | limitation |
| 5.12 | `frontend/src/pages/HomeForm.jsx:111` | The Edit home form has no Lee number field, though the Lee number is shown (`PendingChargers.jsx:81`) and audited. It can only be entered when creating a home through the Approve dialog (`PendingChargers.jsx:88`). | limitation |
| 5.13 | `frontend/src/pages/Operations.jsx:185` vs `:55` | `ChargerList` reads `h.load` without checking that `h` exists; `HomesNow` does check. A charger whose home is not in the list would crash the All chargers view. | limitation |
| 5.14 | `frontend/src/pages/home/Cards.jsx:20` | Saving a card from the dashboard sends only status, note and expiry. The server stores `parentIdTag` as `null` when it is not sent (`backend/api/homes.js:388`), so an edit would clear a parent card. Not verifiable from code: whether any card uses a parent card in practice. | risk |
| 5.15 | `frontend/src/pages/Operations.jsx:92-93` | `PowerChart` reloads in an effect on mount as well as through `useResource`, so each mount (and each charger switch after the first refresh) can send a duplicate `GET /operations/power`. | limitation |
| 5.16 | `frontend/src/pages/Charger.jsx:42` vs `backend/sites/commands.js:227-230` | The limit input allows 1 kW, but the server refuses limits below the 6 A minimum (3.7 kW on one phase at 230 V); the person only learns from the error toast. | limitation |
| 5.17 | `frontend/src/pages/Activity.jsx:25-99` | Audit actions `operations.alert_updated` and `ocpp.commissioning` have no sentence. They show as "Alert updated" and "Commissioning" with no detail of who or what changed. The Who filter refetches on every keystroke (no debounce, `Activity.jsx:191`, unlike Search at `:162`). | limitation |
| 5.18 | `frontend/src/hooks.js:73`, `frontend/src/main.jsx:3-7`, `frontend/vite.config.js:14-15` | Dead code: `go` is exported but never imported (grep). `@fontsource/roboto` and `@fontsource/space-grotesk` are imported, but `styles.css` uses only `Inter` (`styles.css:8-10,50-51`), so about 60 unused font files ship in `dist/assets`. The `/labels` and `/vendor` proxy paths are never requested by `src`. `GROUPS` in Operations has one entry (`Operations.jsx:18-20,251,255`). The socket `command` event has no listener. `fleet` response fields `online`, `faults`, `charging` per home (`homes.js:158-160`) are not used by the frontend. | limitation |
| 5.19 | `frontend/src/pages/home/Load.jsx:260,397` | "Save meter" posts the entire Limits form (`save`), including any unsaved edits to the limits above it. | limitation |
| 5.20 | `frontend/src/App.jsx:150-152,156` | A page the person may not open (or an unknown hash) renders Fleet with no message. | limitation |

Accessibility gaps seen in code (not verifiable from code: colour contrast and screen reader output, since they depend on the rendered CSS and assistive software):

| # | Where | Case | Severity |
|---|---|---|---|
| A1 | `frontend/src/pages/ChargerConfig.jsx:105-108` | The On/Off checkbox for each setting is named only by its "On" or "Off" text, not by the setting's name (the name sits in a sibling `<span>`, not a label for the input). | risk |
| A2 | `frontend/src/pages/home/Cards.jsx:88-89`, `frontend/src/pages/Users.jsx:107-109`, `frontend/src/pages/home/Sessions.jsx:62`, `frontend/src/pages/Operations.jsx:213`, `frontend/src/pages/home/Load.jsx:222` | Row buttons ("Edit", "Remove", "New password", "Mark finished", "Acknowledge", "Revoke") repeat the same name in every row, with no `aria-label` naming the item. | limitation |
| A3 | `frontend/src/ui.jsx:134` | Error toasts use the same `aria-live="polite"` region as success toasts, and disappear after 7 s with no way to keep them. | limitation |
| A4 | `frontend/src/ui.jsx:196` | `Dialog` sets both `onClose` and `onCancel` to the same handler, so Escape calls it twice. Harmless in the current dialogs (they only set state) but a trap for a handler with side effects. | limitation |
| A5 | `frontend/src/pages/Fleet.jsx:131-133` | The search box is hidden at 6 homes or fewer, so keyboard users get no filter for small lists (by design, but fixed at 6). | limitation |

Good practice also present (for balance): native `<dialog>` with focus handling (`ui.jsx:187-208`), `aria-pressed` on toggle buttons (`Operations.jsx:49-50`, `Energy.jsx:74`), `sr-only` captions on tables (`Operations.jsx:181`), table equivalents for every chart (`Operations.jsx:118,141`, `Energy.jsx:33`), visible `:focus-visible` outline (`frontend/src/styles.css:81`), `prefers-reduced-motion` rule (`styles.css:463`), 44 px touch targets for coarse pointers (`styles.css:183`).

Not verifiable from code: how the pages look or feel at runtime, animation timing, real-world latency of the 10 and 15 s polls, and whether the socket reconnect delay hides data gaps (depends on socket.io defaults and network).
