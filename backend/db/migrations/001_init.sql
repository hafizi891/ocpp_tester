-- Server CPMS: many homes on one server.
-- Every charger, card, session, profile and setting belongs to a home.

CREATE TABLE homes (
  id              BIGSERIAL PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,            -- site id the apps use when the home has no Pi
  name            TEXT NOT NULL,
  address         TEXT NOT NULL DEFAULT '',
  timezone        TEXT NOT NULL DEFAULT 'Asia/Kuala_Lumpur',
  tariff_per_kwh  NUMERIC(10,4) NOT NULL DEFAULT 0, -- RM per kWh, for estimates only
  open_auth       BOOLEAN NOT NULL DEFAULT TRUE,    -- accept cards that are not in the list
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- admin: everything. read: every home, no changes. driver: only linked homes, own card.
CREATE TABLE users (
  username       TEXT PRIMARY KEY,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'read', 'driver')),
  password_hash  TEXT NOT NULL,
  id_tag         TEXT CHECK (id_tag IS NULL OR length(id_tag) BETWEEN 1 AND 20),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_homes (
  username  TEXT   NOT NULL REFERENCES users(username) ON DELETE CASCADE ON UPDATE CASCADE,
  home_id   BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  PRIMARY KEY (username, home_id)
);

-- Login tokens, stored hashed so a database leak does not hand out sessions
CREATE TABLE auth_sessions (
  token_hash  TEXT PRIMARY KEY,
  username    TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE ON UPDATE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX auth_sessions_expires ON auth_sessions (expires_at);

CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  JSONB NOT NULL
);

-- Raspberry Pis: register themselves on first boot, an admin approves and assigns a home
CREATE TABLE devices (
  serial         TEXT PRIMARY KEY,
  home_id        BIGINT REFERENCES homes(id) ON DELETE SET NULL,
  name           TEXT NOT NULL DEFAULT '',
  public_key     TEXT NOT NULL,
  fingerprint    TEXT NOT NULL,
  model          TEXT NOT NULL DEFAULT '',
  hostname       TEXT NOT NULL DEFAULT '',
  app_version    TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved')),
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX devices_home ON devices (home_id);

-- id is the OCPP identity in the connection URL (/ocpp/<id>)
CREATE TABLE chargers (
  id             TEXT PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9._-]{1,48}$'),
  home_id        BIGINT NOT NULL REFERENCES homes(id) ON DELETE RESTRICT,
  name           TEXT NOT NULL DEFAULT '',
  max_kw         NUMERIC(8,2) NOT NULL DEFAULT 22,
  password_hash  TEXT,                              -- OCPP Basic Auth; NULL = cannot connect yet
  status         TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'active', 'fault')),
  kw             NUMERIC(8,2) NOT NULL DEFAULT 0,
  vendor         TEXT NOT NULL DEFAULT '',
  model          TEXT NOT NULL DEFAULT '',
  serial_number  TEXT NOT NULL DEFAULT '',
  firmware       TEXT NOT NULL DEFAULT '',
  last_boot_at   TIMESTAMPTZ,
  last_seen_at   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX chargers_home ON chargers (home_id);

CREATE TABLE id_tags (
  home_id        BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  id_tag         TEXT   NOT NULL CHECK (length(id_tag) BETWEEN 1 AND 20),
  status         TEXT   NOT NULL DEFAULT 'Accepted'
                        CHECK (status IN ('Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx')),
  expiry_date    TIMESTAMPTZ,
  parent_id_tag  TEXT,
  note           TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (home_id, id_tag)
);

-- OCPP 1.6 transaction ids are 32-bit signed integers
CREATE SEQUENCE ocpp_transaction_seq AS INTEGER MINVALUE 1 MAXVALUE 2147483647 CYCLE;
CREATE SEQUENCE ocpp_reservation_seq AS INTEGER MINVALUE 1 MAXVALUE 2147483647 CYCLE;

-- charger_id has no foreign key, so a home keeps its history after a charger is removed
CREATE TABLE sessions (
  id              BIGSERIAL PRIMARY KEY,
  home_id         BIGINT  NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  charger_id      TEXT    NOT NULL,
  connector_id    INTEGER NOT NULL DEFAULT 1,
  transaction_id  INTEGER NOT NULL,
  id_tag          TEXT    NOT NULL DEFAULT '',
  started_at      TIMESTAMPTZ NOT NULL,
  stopped_at      TIMESTAMPTZ,
  meter_start     NUMERIC(14,1) NOT NULL DEFAULT 0,   -- Wh
  meter_stop      NUMERIC(14,1),
  energy_kwh      NUMERIC(12,3) NOT NULL DEFAULT 0,
  amount          NUMERIC(12,2) NOT NULL DEFAULT 0,    -- estimate at the home's tariff
  status          TEXT NOT NULL DEFAULT 'charging' CHECK (status IN ('charging', 'completed')),
  stop_reason     TEXT
);
CREATE INDEX sessions_home_started ON sessions (home_id, started_at DESC);
CREATE INDEX sessions_charger_status ON sessions (charger_id, status);
CREATE INDEX sessions_transaction ON sessions (transaction_id);

CREATE TABLE reservations (
  reservation_id  INTEGER PRIMARY KEY,
  home_id         BIGINT  NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  charger_id      TEXT    NOT NULL,
  connector_id    INTEGER NOT NULL DEFAULT 1,
  id_tag          TEXT    NOT NULL,
  expiry_date     TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'used')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX reservations_charger ON reservations (charger_id, status);

-- Limits a user set, re-sent after the charger reboots (many chargers keep profiles in RAM)
CREATE TABLE saved_profiles (
  charger_id  TEXT NOT NULL REFERENCES chargers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  purpose     TEXT NOT NULL,
  payload     JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (charger_id, purpose)
);

CREATE TABLE car_profiles (
  id          BIGSERIAL PRIMARY KEY,
  home_id     BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  max_kw      NUMERIC(8,2) NOT NULL,
  phases      INTEGER NOT NULL DEFAULT 3 CHECK (phases IN (1, 3)),
  color       TEXT,
  schedule    JSONB NOT NULL DEFAULT '{"type":"always"}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX car_profiles_home ON car_profiles (home_id);

CREATE TABLE solar_config (
  home_id  BIGINT PRIMARY KEY REFERENCES homes(id) ON DELETE CASCADE,
  config   JSONB NOT NULL
);

CREATE TABLE ocpp_commands (
  id               TEXT PRIMARY KEY,
  ocpp_message_id  TEXT NOT NULL,
  charger_id       TEXT NOT NULL,
  action           TEXT NOT NULL,
  payload          JSONB NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'accepted', 'failed')),
  requested_by     TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at          TIMESTAMPTZ,
  response_at      TIMESTAMPTZ,
  response         JSONB
);
CREATE INDEX ocpp_commands_charger ON ocpp_commands (charger_id, created_at DESC);

CREATE TABLE ocpp_messages (
  id          BIGSERIAL PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
  charger_id  TEXT NOT NULL,
  direction   TEXT NOT NULL,
  action      TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX ocpp_messages_charger_ts ON ocpp_messages (charger_id, ts DESC);
CREATE INDEX ocpp_messages_ts ON ocpp_messages (ts);

CREATE TABLE audit_log (
  id       BIGSERIAL PRIMARY KEY,
  ts       TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor    TEXT NOT NULL DEFAULT '',
  home_id  BIGINT,
  action   TEXT NOT NULL,
  detail   JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_ts ON audit_log (ts DESC);
