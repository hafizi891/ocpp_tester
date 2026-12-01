# SolGrid system architecture

SolGrid is a charge point management system (CPMS) for home EV chargers. One Node.js server runs the OCPP 1.6J central system, the REST API, live updates and the admin dashboard. A separate small web app, the SolGrid PWA, gives homeowners and technicians a phone app that talks to the same server. Chargers connect straight to the server; there is no Raspberry Pi at the house in this design.

Date: 2026-12-01. Source: working tree of `solgrid_standalone` (commit d387fe1 plus uncommitted changes) and `solgrid_pwa` in RaspberryPi_AllScript (commit ac9d8bf plus uncommitted changes).

## Components

```mermaid
flowchart LR
  subgraph House
    CH[EV charger<br/>OCPP 1.6J]
    MT[Huawei smart meter]
  end
  subgraph Phone_or_PC[Browser]
    ADM[Admin dashboard<br/>React SPA]
    PWA[SolGrid PWA<br/>plain JS + service worker]
  end
  subgraph Server[ocpp-prod: nginx + Docker]
    NG[nginx<br/>HTTPS / WSS]
    CPMS[CPMS container<br/>Node 22, Express,<br/>socket.io, ws]
    GW[PWA gateway container<br/>Node 22, Express, web-push]
    PG[(PostgreSQL 16)]
    BK[backup container<br/>nightly pg_dump]
  end
  API_SOLAR[api_solar service]
  FUSION[Huawei FusionSolar]
  PUSHSVC[Browser push services]
  SMTP[SMTP server]

  CH -- WSS /ocpp/&lt;id&gt; --> NG
  ADM -- HTTPS /api, socket.io --> NG
  PWA -- HTTPS --> NG
  NG --> CPMS
  NG --> GW
  GW -- HTTPS /api --> NG
  CPMS --> PG
  BK --> PG
  MT --> FUSION --> API_SOLAR
  CPMS -- polls readings --> API_SOLAR
  CPMS -- email codes, resets --> SMTP
  GW -- Web Push --> PUSHSVC --> PWA
```

| Part | Code | Technology | Runs as |
| --- | --- | --- | --- |
| CPMS backend | `backend/` | Node 22, Express 4, `ws` (OCPP), socket.io 4 (live updates), `pg`, nodemailer | Container `cpms`, image `solgrid-cpms:latest`, on 127.0.0.1:3001 (`deploy/docker-compose.yml:10-17`) |
| Admin dashboard | `frontend/` | React 18, Vite 5, socket.io-client | Built into `frontend/dist`, served by the CPMS (`backend/server.js:121`) |
| Database | `backend/db/migrations/*.sql` (17 files) | PostgreSQL 16 | Container `postgres` (`deploy/docker-compose.yml:40`) |
| Backups | `deploy/backup.sh` | pg_dump | Container `backup` (`deploy/docker-compose.yml:56`) |
| PWA | `solgrid_pwa/` (other repo) | Vanilla JS + Vite, Express gateway, `web-push` | Container `deploy-pwa-1`, image `solgrid-pwa:latest`, on 127.0.0.1:4173 |
| Reverse proxy | `deploy/nginx/cpms.conf`, `solgrid_pwa/deploy/nginx-pwa.conf` | nginx + certbot | On the host |

## How the parts talk

| From → to | Channel | Where in code |
| --- | --- | --- |
| Charger → CPMS | WebSocket upgrade on `/ocpp/<chargerId>` with HTTP Basic Auth; unknown IDs go to the pending handler | `backend/server.js:144-175` (upgrade, `hub.authenticate`, `pending.attach`) |
| Dashboard → CPMS | REST under `/api`, JSON bodies up to 64 KB | `backend/server.js:98-117` |
| Dashboard ← CPMS | socket.io live events | `backend/server.js:139`, `backend/live.js` |
| PWA → CPMS | Through the PWA gateway, which keeps the CPMS token server-side and forwards allowlisted paths | see `solgrid_pwa/docs/codebase/PWA_CODEBASE.md` |
| CPMS → api_solar | HTTP polling of meter readings | `backend/ocpp/apiSolar.js` |
| Gateway / meter script → CPMS | `POST /api/homes/:id/load/reading` with a meter key; a meter key may call nothing else | `backend/server.js:109` |
| CPMS → SMTP | Sign-up codes, password reset | `backend/mail.js` |

## Request pipeline in the CPMS

Every `/api` request passes these steps in order (`backend/server.js:97-131`):

1. Security headers, then the JSON body parser (64 KB limit).
2. `Cache-Control: no-store` on all API answers.
3. Public routes: sign-in and account routes (`api/auth.js`, `api/account.js`).
4. `requireUser`: everything after this needs a valid login token or API key.
5. Meter keys are refused on any path except their own home's reading route.
6. Feature routers: sites (app commands), homes, homeowner, operations, charging goals, admin.
7. Unknown `/api` paths return `404 {"error":"not found"}`.
8. Static dashboard files, then the shared error handler.

## Document map

| File | Covers |
| --- | --- |
| [02-backend-api.md](02-backend-api.md) | Server bootstrap, auth and permissions, every REST endpoint, app commands, error handling |
| [03-ocpp-and-services.md](03-ocpp-and-services.md) | OCPP hub, load manager, background services |
| [04-database.md](04-database.md) | Tables, relationships, CRUD matrix, retention |
| [05-admin-dashboard.md](05-admin-dashboard.md) | Every dashboard page, control, handler and API call |
| `solgrid_pwa/docs/codebase/PWA_CODEBASE.md` | The PWA and its gateway |
| [99-issues.md](99-issues.md) | All issues and limitations found, in one list |

## Not verifiable from code

- Server sizing, the nginx sites actually installed and DNS: these live on the server, not in the repo.
- Charger firmware behaviour (whether it obeys charging profiles, offline behaviour): needs hardware tests.
- api_solar and FusionSolar timing: external services.
