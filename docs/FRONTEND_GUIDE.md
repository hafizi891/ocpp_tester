# SolGrid frontend guide

How the SolGrid web app is built and how to work on it. For developers who maintain or extend the dashboard. What each page does for its users is in [WEB_APP_GUIDE.md](WEB_APP_GUIDE.md); the server side is in [BACKEND_GUIDE.md](BACKEND_GUIDE.md).

## At a glance

| Item | Detail |
|---|---|
| Framework | React 18, function components and hooks |
| Build tool | Vite 5 |
| Other dependencies | socket.io-client for live updates; Roboto and Space Grotesk fonts. Nothing else. |
| Routing | Hash routes (`#/homes/1/load`), no router library |
| State | Component state and two small contexts (live socket, toasts). No global store. |
| Styling | One stylesheet, `src/styles.css`, with colour tokens on `:root` |
| Size | About 4,000 lines in 25 files |
| Served by | The backend, from `frontend/dist`, at the same address as the API |

The app never decides what a person may do. The server checks every request. The app only hides the controls a person cannot use, from the permission list sent with their account.

## Folder map

| Path | What it holds |
|---|---|
| `src/main.jsx` | Loads the fonts and the stylesheet, renders `App` |
| `src/App.jsx` | Sign-in page, the shell (sidebar, live indicator, change password, sign out) and the router |
| `src/api.js` | REST client, the stored session, sign in and out, `siteCommand` |
| `src/hooks.js` | Live socket, `useLiveEvent`, `useResource` for loading data, `useRoute` for hash routes, `useTick` |
| `src/perm.js` | `can(user, permission)`, `isHomeowner`, `managesUsers` |
| `src/ui.jsx` | Shared pieces: number and time formats, charger state, logo, icons, toasts, `useAction`, `Loading`, `ErrorBox`, `Empty`, `Dialog`, `Confirm`, `Field`, `OneTimeSecret`, `Tabs`, the charger-and-car picture |
| `src/styles.css` | All styles |
| `src/pages/` | One file per page: Operations, Fleet, Home, Charger, ChargerConfig, HomeForm, PendingChargers, Users, Activity, Setup |
| `src/pages/home/` | The tabs of a home: Chargers, Sessions, Energy, Cards, CarProfiles, Load (Site limit), Commissioning, JoinCode |
| `vite.config.js` | Dev server on port 5173 with `/api` and `/socket.io` sent to the backend |

## Start-up and sign-in

1. `main.jsx` renders `App`.
2. `App` reads the stored session with `getSession()`. The session is kept in `localStorage` under `cpms-session` as `{ token, expiresAt, user }`. An expired or unreadable session counts as none.
3. With no session, the sign-in page shows. `signIn()` posts to `/api/login` and stores the answer.
4. With a session, `App` asks `/api/me` once to pick up any change to the account's role or permissions since it signed in, opens the live socket, and draws the shell and the current page.
5. Any API answer of 401 clears the session and fires the `cpms:signed-out` window event. `App` listens for it and returns to the sign-in page.

Sign out posts to `/api/logout` and clears the stored session. Change password posts to `/api/me/password`; the server ends every other session of that account and keeps this one.

## Routing

Routes are the part of the address after `#`. `useRoute()` splits it into parts; `go(path)` changes it.

| Route | Page | Shown to |
|---|---|---|
| `#/` | Overview (Operations) for staff with `operations.view`; Fleet or My home otherwise | Everyone |
| `#/chargers` | All chargers (Operations) | `operations.view` |
| `#/alerts` | Alerts (Operations) | `operations.view` |
| `#/homes` | Homes list (Fleet) | Staff |
| `#/homes/<id>/<tab>` | A home, on one tab | Anyone who can see that home |
| `#/chargers/<id>` | A charger | Anyone who can see its home |
| `#/users` | Users | Those who manage at least one kind of account |
| `#/activity` | Activity log | `audit.view` |
| `#/setup` | Setup | `setup.manage` |

A route the person may not open falls back to the Fleet page. The router wraps each page in a keyed element, so moving to another home or charger starts that page fresh rather than showing the previous one's data.

The home tabs are built in `pages/Home.jsx`: Chargers, Sessions (My sessions for homeowners), Energy, then for staff Cards, Car profiles, Site limit and Commissioning (both need `load.view`) and Activity.

## Talking to the server

### REST calls

`api(path, { method, body })` is the only way the app calls the server.

- It prefixes `/api`, adds the bearer token, and sends `body` as JSON.
- It returns the parsed JSON answer.
- It throws `ApiError(status, message)` with the server's `error` text on any non-2xx answer, and status 0 when the server cannot be reached.

`siteCommand(home, { cmd, ... })` posts to `/api/sites/<home code>/commands`, the same command bus the phone apps use. It throws when the answer has `ok: false`. The charger page uses it for start, stop, set limit, remove limit, check current limit, restart, and reading and changing the charger's settings.

### Loading data

`useResource(load, deps)` runs an async loader and returns `{ data, error, loading, reload, setData }`.

- When `deps` change it starts empty, so a failed load never leaves another item's data on screen.
- `reload()` keeps the data on screen while it refreshes.
- Only the newest call's answer is kept, so a slow old answer cannot overwrite a newer one.

Pages show `Loading` while `loading` is true with no data, and `ErrorBox` with a retry button on error. A 403 or 404 shows "You do not have access to this, or it no longer exists."

### Actions

`useAction()` returns `[run, busy]`. `run(fn, successMessage)` sets `busy`, runs `fn`, shows the success toast or the error message as an error toast, and returns the result, or `undefined` on failure. Buttons are disabled while `busy` is true, so a double click sends one request.

### Live updates

`useLiveSocket(session)` opens one Socket.IO connection per tab, signed in with the session token. Its state drives the sidebar's Live, Connecting and Reconnecting indicator. `useLiveEvent(name, handler)` subscribes a component to one event while it is on screen.

| Event | Sent when | Used by |
|---|---|---|
| `charger` | A charger connects, disconnects, changes status or reports power | Fleet, a home's Chargers tab, the charger page |
| `session` | A session starts, updates or ends | Chargers tab, Sessions tab, charger page |
| `message` | An OCPP message goes in or out of a watched charger | The OCPP messages list on the charger page |
| `pending` | An unknown charger connects and waits for approval | Pending chargers |

The server decides which events a socket receives from the account's homes (see Live updates in the backend guide). The app does not filter.

Some pages poll instead, because their figures are worked out on the server rather than sent as events:

| Page | Polls | Every |
|---|---|---|
| Overview, All chargers, Alerts | `/operations` | 15 s |
| Site limit tab | `/homes/<id>/load` | 10 s |
| Commissioning tab, step 2 | `/homes/<id>/load/check` | 10 s |

`useTick(ms)` re-renders a page on a timer so "3 min ago" style times stay correct.

## Permissions in the app

`can(user, permission)` checks the list the server sent with the account; `*` means everything. It is used only to show or hide controls. Examples:

| Control | Needs |
|---|---|
| Start and Stop, Set limit, Remove limit | `chargers.control` |
| Restart charger, change charger settings, run commissioning step 1 | `chargers.maintain` |
| Add, edit or remove a charger, new charger password | `chargers.manage` |
| OCPP messages list | `ocpp.log` |
| Site limit and Commissioning tabs | `load.view`; changing settings needs `load.manage` |
| Cards: add, block, remove | `cards.manage` |
| Car profiles: edit / apply | `profiles.manage` / `profiles.apply` |
| Force close a session | `sessions.fix` |
| Acknowledge and assign alerts | `alerts.manage` |
| Edit a home | `homes.manage` |

Homeowners (role `driver`) see My home, their own sessions and the homeowner start and stop (`driver.start`, `driver.stop`), which only work with their own card.

## Pages and the API they use

| Page | File | Reads | Changes |
|---|---|---|---|
| Overview, All chargers, Alerts | `Operations.jsx` | `GET /operations`, `GET /operations/power` | `POST /operations/alerts/<id>` |
| Homes / My home | `Fleet.jsx` | `GET /fleet` | |
| Edit or create a home | `HomeForm.jsx` | `GET /api-solar/stations?search=` | `POST /homes`, `PATCH /homes/<id>` |
| New chargers waiting | `PendingChargers.jsx` | `GET /pending-chargers`, `GET /homes` | `POST /pending-chargers/<id>/approve`, `.../reject` |
| A home | `Home.jsx` | `GET /homes/<id>` | |
| Chargers tab | `home/Chargers.jsx` | `GET /chargers?homeId=`, `GET /sessions?homeId=` | `POST /chargers`; start and stop through the command bus |
| Sessions tab | `home/Sessions.jsx` | `GET /sessions?homeId=` | `POST /sessions/<id>/force-close` |
| Energy tab | `home/Energy.jsx` | `GET /homes/<id>/energy`, `GET /homes/<id>/stats` | |
| Cards tab | `home/Cards.jsx` | `GET /homes/<id>/id-tags` | `PUT`, `DELETE /homes/<id>/id-tags/<card>` |
| Car profiles tab | `home/CarProfiles.jsx` | `GET /homes/<id>/car-profiles`, `GET /chargers?homeId=` | `POST`, `PUT`, `DELETE` profiles, `POST .../apply` |
| Site limit tab | `home/Load.jsx` | `GET /homes/<id>/load`, `GET /homes/<id>/load/history` | `POST /homes/<id>/load`, meter keys, `POST /homes/<id>/load/reading` |
| Commissioning tab | `home/Commissioning.jsx` | `GET /homes/<id>/load/check`, rounds CSV | `POST /chargers/<id>/commissioning` |
| Homeowner sign-up code | `home/JoinCode.jsx` | `GET /homes/<id>/join-code` | `POST /homes/<id>/join-code` |
| A charger | `Charger.jsx` | `GET /chargers/<id>`, `GET /chargers/<id>/messages`, `GET /sessions?chargerId=` | `PATCH`, `DELETE /chargers/<id>`, `POST /chargers/<id>/password`, command bus |
| Settings on the charger | `ChargerConfig.jsx` | `ocpp.get_config` | `ocpp.set_config` |
| Users | `Users.jsx` | `GET /users`, `GET /roles`, `GET /homes` | `POST`, `PATCH`, `DELETE /users/...`, `POST /users/<name>/password` |
| Activity | `Activity.jsx` | `GET /audit` | |
| Setup | `Setup.jsx` | `GET /setup` | `POST /setup/test-email` |

## Shared components

| Component | Use |
|---|---|
| `Dialog` | A native `<dialog>`: focus stays inside, Escape closes it |
| `Confirm` | A dialog with Cancel and one confirm button; `danger` makes the confirm button red |
| `Field` | Label, input and hint, tied together with a generated id |
| `OneTimeSecret` | Shows a password or key once, with a copy button |
| `Tabs` | Tab links that change the route |
| `Loading`, `ErrorBox`, `Empty` | The three states every list and page has besides its data |
| `ToastHost`, `useToast` | Short messages at the bottom; errors stay 7 s, others 4 s |
| `StateMark`, `chargerState` | One charger state (offline, available, plugged in, charging, fault) with its colour and word |
| `ChargeFlow` | The charger, cable and car picture, with motion while charging |
| `fmtKw`, `fmtKwh`, `fmtRm`, `fmtDateTime`, `fmtAgo`, `fmtDuration` | Number and time formats used everywhere |

## Styling

All styles are in `src/styles.css`. Colours are tokens on `:root`:

- Navy is the main action colour and the sidebar.
- TIME red marks the brand and the current page. It is never a button colour, except the confirm button of an action that deletes or cannot be undone.
- Teal means energy flowing into a car, amber means a car is plugged in, green means online.
- Space Grotesk is used for the wordmark, headings and meter readings; Roboto for everything else.

Layout rules:

- Below 900 px the sidebar becomes a top bar; below 720 px tables and graphs stack.
- On touch screens small buttons are at least 44 px high.
- Motion is switched off for people who ask their system for reduced motion.
- The app has a light theme only.

## Building, running and deploying

| Task | Command | Notes |
|---|---|---|
| Develop | `npm run dev` in `frontend/` | Port 5173. `/api` and `/socket.io` go to `BACKEND_URL`, default `http://localhost:3001`. |
| Build | `npm run build` | Writes `frontend/dist`. The backend serves it. |
| Production | Built into the server's Docker image | Hashed assets are cached for good; `index.html` is never cached, so a deploy shows at the next page load. |

There are no frontend unit tests. Behaviour is checked through the backend tests, which cover every API the pages use, and the browser checks in `backend/tools/` (`check-operations-ui.js`, `check-load-ui.js`), which drive the built app with Playwright at 375, 768 and 1440 px.

## Adding a page

1. Create the page in `src/pages/` (or a tab in `src/pages/home/`).
2. Load its data with `useResource` and handle the loading, error and empty states.
3. Use `useAction` for anything that changes data.
4. Add the route in `Page` in `App.jsx`, and a sidebar link in `Shell` or a tab in `Home.jsx`, each behind the same `can()` check the server applies.
5. If the page needs live data, use `useLiveEvent` with an existing event, or add the event in the backend's `live.js`.
6. Add the API route and its permission in the backend first, with a test.
