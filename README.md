# SolGrid: charge point management and load balancing for home EV chargers

Start with the [detailed system guide](docs/SYSTEM_GUIDE.md) for the backend flow, delayed Huawei readings, load calculations, internet outages, dashboard readings and troubleshooting.

One server for every home's chargers. Each charger connects straight to it over OCPP 1.6J (no Pi at the house);
the team and the owners see and control them from the dashboard and the phone apps.

| Part | What it is |
|---|---|
| `backend/` | Node 22: OCPP central system, REST API, live updates, serves the dashboard |
| `frontend/` | React dashboard (SolGrid design) |
| `deploy/` | Docker Compose for the server (CPMS, PostgreSQL, Mosquitto, backups) and the nginx site for HTTPS |

## Who sees what

| Role | Can |
|---|---|
| admin | Everything: homes, chargers, users, commands |
| read (support) | See every home, charger, session and log; change nothing |
| driver | Only their linked homes; start and stop with their own card; only their own sessions |

Every charger, card, session, car profile and site limit belongs to a home.

## Run the server (production)

nginx on the server handles HTTPS and forwards to the containers, which listen on 127.0.0.1 only.
The same nginx can serve other sites.

1. Point the domain's DNS at the server. Open ports 80 and 443 only.
2. `cd deploy && cp .env.example .env`, then fill in `.env` (long random passwords).
3. `docker compose up -d --build`. On a small server (about 1 GB of RAM) the build can run out of memory.
   Build on a PC instead and copy the image over:
   ```sh
   # on the PC, in the repo folder
   docker build -t solgrid-cpms:latest .
   docker save solgrid-cpms:latest | gzip > solgrid-cpms.tar.gz
   # on the server, after copying the file there
   gunzip -c solgrid-cpms.tar.gz | docker load
   docker compose up -d --no-build
   ```
4. Install nginx and certbot: `sudo apt install nginx certbot python3-certbot-nginx`
5. Get the certificate. A temporary port-80 site lets certbot prove the domain:
   ```sh
   echo 'server { listen 80; server_name <domain>; location / { return 404; } }' | sudo tee /etc/nginx/sites-enabled/cpms
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot certonly --nginx -d <domain> --deploy-hook "systemctl reload nginx"
   ```
6. Install the real site (it replaces the temporary one):
   ```sh
   sudo rm /etc/nginx/sites-enabled/cpms
   sudo cp nginx/cpms.conf /etc/nginx/sites-available/cpms
   sudo sed -i 's/cpms.example.com/<domain>/g' /etc/nginx/sites-available/cpms
   sudo ln -s /etc/nginx/sites-available/cpms /etc/nginx/sites-enabled/cpms
   sudo nginx -t && sudo systemctl reload nginx
   ```
   certbot renews the certificate on its own, and the deploy hook reloads nginx after each renewal.
7. Sign in at `https://<domain>` with `BOOTSTRAP_ADMIN`, then change that password (Users, New password).

| Address | Used by |
|---|---|
| `https://<domain>/` | Dashboard and API |
| `wss://<domain>/ocpp/<charger-id>` | Chargers, with Basic Auth: user = charger ID, password from "Add charger" |

**Data:**
- PostgreSQL in the `pg_data` volume.
- Backups run nightly at 02:30 into `deploy/backups/`: a database dump, kept 14 days. Copy them off the server too.

### Restore from a backup

```sh
cd deploy
docker compose stop cpms
docker compose exec -T postgres psql -U cpms -d postgres -c "DROP DATABASE cpms" -c "CREATE DATABASE cpms"
docker compose exec -T postgres pg_restore -U cpms -d cpms < backups/cpms-YYYYMMDD-HHMM.dump
docker compose start cpms
```

## Chargers and site limits

- **New chargers:** a charger that connects with an unknown ID waits on hold (BootNotification answered Pending) and shows on the Fleet page under "New chargers waiting". Approve it into a home and it keeps the OCPP password it already uses; reject it and the ID stays refused. A charger that sent no password cannot be approved.
- **Safety maximum:** each charger's Max kW and phases are sent as a hard limit (ChargePointMaxProfile, in amps) at every boot and whenever they change. Site limits and manual maximums never go above it.
- **Site limit (load management):** per home, on the Site limit tab. The chargers share what the building leaves under the site limit, minus a cushion sized from the building's worst 5-minute jump; down at once, up 1 kW per 30 s; every limit expires, leaving a safe floor if the server stops. The building meter comes from:
  - **Smart meter through api_solar:** set `API_SOLAR_*` in `.env` (an api_solar service account), then link each home to its FusionSolar station on the Site limit tab. Readings arrive every minute at the meter's own time. SolGrid never logs in to Huawei itself, so it cannot take the Northbound session from api_solar's sync;
  - **a gateway or script:** make a meter key on the tab and `POST /api/homes/<id>/load/reading` with `{"watts": 18500, "at": "<meter time>"}` (grid import, chargers included; negative while exporting). A meter key can do nothing else;
  - **typed in** on the tab, for testing.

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

See [Operations dashboard](docs/OPERATIONS_DASHBOARD.md) for fleet counts, charger filtering, incident handling, measured-power graphs and phase meters.

See [Load management](docs/LOAD_MANAGEMENT.md) for accepted-limit tracking, persisted history, reconnect recovery, sharing turns, optional phase limits and validation results.

- **Solar:** there is no separate solar control. A grid meter reading already includes it (more sun, less grid import, more room for the cars).
- **No internet at the house:** the charger follows its own offline settings and synchronised local card list. With site sharing enabled and the relevant profiles accepted and supported, the live share expires after three control intervals (90 s by default), leaving the installed fallback. Actual expiry, offline charging and profile survival after a reboot require validation on the charger model.
