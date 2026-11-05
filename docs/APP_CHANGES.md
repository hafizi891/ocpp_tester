# App changes: SolGrid without the Pi

For the developer of the **EV Charging** and **Charger Setup** apps.

Chargers now connect straight to the SolGrid server over OCPP. There is no Raspberry Pi at the house, so there is
no Bluetooth link and no Pi to register or claim. Everything the apps do now goes through the server API
(`https://<server>/api`, Bearer token from `/api/login`).

## Removed endpoints: stop calling them

| Endpoint | Was used for | Now |
|---|---|---|
| `POST /api/pass` | Signed pass for Bluetooth sessions with the Pi | **404.** Remove the Bluetooth path and the pass refresh. If login waits for a pass, it must stop doing that. |
| `POST /api/devices/register` | Pi registering itself | **404.** Pi only. |
| `POST /api/devices/:serial/claim` | Technician setting up a new Pi (Lee number makes the home) | **404.** See "Setting up a new charger" below. |
| `GET /api/devices`, `/api/devices/:serial/*` | Pi list and Pi commands | **404.** |
| `GET /api/pi/auth-list`, `POST /api/pi/vpn-key` | Pi only | **404.** |

## Changed: `GET /api/sites`

- `serial` is now always the **home code** (it used to be the Pi serial when the home had a Pi). Use it as before in
  `POST /api/sites/:serial/commands`.
- Removed fields: `pi`, `pi_online`, `since`, `model`. Treat them as absent.
- The top-level `remote` field is gone; the reply is `{ "sites": [...] }`.
- Unchanged: `name`, `home_id`, `online` (true while any charger of the home is connected), `lee_number`, `address`,
  `chargers: [{ id, name, online }]`.

## Changed: site commands

`POST /api/sites/:serial/commands` keeps its reply shape `{ cmd, ok, msg, data }`.

- **Removed:** every `pi.*`, `wifi.*` and `load.*` command (Pi health, Wi-Fi setup, Bluetooth load status).
  They now answer `ok: false, msg: "unknown cmd '...'"`. Remove those screens or buttons.
- **Unchanged:** all `ocpp.*`, `cpms.*` and `driver.*` commands.
- `ocpp.set_max_current` is refused when it asks for more than the charger's Max kW (its circuit limit). Show `msg` to the user.

## Unchanged

`/api/login`, `/api/logout`, `/api/me`, `/api/me/card`, sign-up, password reset and the sessions and history endpoints.

## Setting up a new charger (replaces claiming a Pi)

1. The installer sets the charger's OCPP settings:
   - **URL:** `wss://<server>/ocpp/<charger-id>`
   - **Username:** the charger ID
   - **Password:** any password they choose
2. The charger connects and waits on hold. On the dashboard it shows under "New chargers waiting".
3. Office staff approve it into a home, or create the home there (name and Lee number). The charger keeps the
   password it already has and starts working when it reconnects.

The technician no longer creates the home from the app. If the app should keep a "set up at the house" screen, it can
show the URL and username to enter in the charger. Approving from the app would need a new permission for
technicians; that is not built yet. Ask before adding it.

## New, optional for the apps

| Feature | Endpoints | Who |
|---|---|---|
| Site limit (load management) | `GET /api/homes/:id/load` | Staff, technicians, viewers |
| New chargers waiting | `GET /api/pending-chargers`, `POST /api/pending-chargers/:id/approve` `{ homeId }`, `POST /api/pending-chargers/:id/reject` | Staff |

## How to test

- Point the app at the test server. Sign in as a homeowner and as a technician.
- Check that nothing calls `/api/pass` or `/api/devices/*`. Watch the server log for 404s.
- **Homeowner:** sees the home, starts and stops charging, sees history.
- **Technician:** sees the assigned homes and runs `ocpp.*` commands.
