# SolGrid: solar-aware charge point management for home EV chargers

One server for every home's chargers. Chargers (or each home's Pi) connect over OCPP 1.6J;
the team and the owners see and control them from the dashboard and the phone apps.

| Part | What it is |
|---|---|
| `backend/` | Node 22: OCPP central system, REST API, live updates, serves the dashboard |
| `frontend/` | React dashboard (SolGrid design) |
| `deploy/` | Docker Compose for the server: Caddy (HTTPS), CPMS, PostgreSQL, Mosquitto, backups |

## Who sees what

| Role | Can |
|---|---|
| admin | Everything: homes, chargers, Pis, users, commands |
| read (support) | See every home, charger, session and log; change nothing |
| driver | Only their linked homes; start and stop with their own card; only their own sessions |

Every charger, card, session, car profile and solar setting belongs to a home.

## Run the server (production)

1. Point the domain's DNS at the server. Open ports 80 and 443 only.
2. `cd deploy && cp .env.example .env`, then fill in `.env` (long random passwords).
3. `docker compose up -d --build`
4. Sign in at `https://<domain>` with `BOOTSTRAP_ADMIN`, then change that password (Users, New password).

| Address | Used by |
|---|---|
| `https://<domain>/` | Dashboard and API |
| `wss://<domain>/ocpp/<charger-id>` | Chargers, with Basic Auth: user = charger ID, password from "Add charger" |
| `wss://<domain>/mqtt` | Pis' remote link (account `pi`) |

**Data:**
- PostgreSQL in the `pg_data` volume.
- The signing key that every Pi trusts is in the `cpms_data` volume (`/data/signing-key.pem`).
- Backups run nightly at 02:30 into `deploy/backups/`: a database dump plus a copy of the key, kept 14 days. Copy them off the server too.

### Restore from a backup

```sh
cd deploy
docker compose stop cpms
docker compose exec -T postgres psql -U cpms -d postgres -c "DROP DATABASE cpms" -c "CREATE DATABASE cpms"
docker compose exec -T postgres pg_restore -U cpms -d cpms < backups/cpms-YYYYMMDD-HHMM.dump
# Only if the key was lost too:
docker compose cp backups/signing-key-YYYYMMDD-HHMM.pem cpms:/data/signing-key.pem
docker compose start cpms
```

### Secrets

- **Registration token:** rotate it in the dashboard (Setup, New registration token) after each batch of SD cards. Pis already registered keep working.
- **MQTT passwords:** change them in `.env`, run `docker compose up -d`, and put the new `MQTT_PI_PASSWORD` into the golden image's `backend.env`.
- **Signing key:** never rotate it casually. Every Pi in the field would then need a new image.

### Move from the stand-in charger backend

```sh
docker compose cp ../../RaspberryPi_AllScript/ble_backend/data cpms:/tmp/ble-data
docker compose exec cpms node scripts/import-backend.js /tmp/ble-data
```

This copies the signing key, Pis (one home each), users and the registration token. Run it before any Pi registers with the new server.

## Develop

```sh
docker run -d --name cpms-pg-dev -e POSTGRES_DB=cpms -e POSTGRES_USER=cpms -e POSTGRES_PASSWORD=cpms -p 127.0.0.1:5433:5432 postgres:16-alpine
cd backend && npm install
DATABASE_URL=postgres://cpms:cpms@127.0.0.1:5433/cpms BOOTSTRAP_ADMIN=admin BOOTSTRAP_ADMIN_PASSWORD=dev-password-1 npm run dev
cd frontend && npm install && BACKEND_URL=http://localhost:3001 npm run dev   # http://localhost:5173
```

- **Simulated charger:** `node simulate-charger.js <id> <password> ws://localhost:3001/ocpp`. Keys: s start, e end, m meter values.
- **Tests:** `npm test` in `backend/`. It runs the real server on a throwaway database (needs the Postgres above).
- **Accounts from the shell:** `node scripts/user.js add|password|list`.

## Known limits

- **Shared Pi MQTT account:** all Pis share one MQTT account. A Pi still runs only commands signed for its own serial, but it could read other sites' signed traffic. One account per Pi is the next step.
- **Solar from a URL:** the server can read only public URLs. Inverters on a home network will be read by the Pi proxy (planned).
- **No offline charging control yet:** with no internet, a charger follows its own offline settings. The Pi OCPP proxy will keep Bluetooth control and local start/stop working.
