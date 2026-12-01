-- Chargers that connected with an unknown ID, waiting for staff to approve them into a home
-- (ocpp/pending.js). password_hash: the Basic Auth password the charger sent first (kept on approval).
CREATE TABLE IF NOT EXISTS pending_chargers (
  id               TEXT PRIMARY KEY,
  status           TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'rejected')),
  password_hash    TEXT,
  password_conflict BOOLEAN NOT NULL DEFAULT false,
  vendor           TEXT NOT NULL DEFAULT '',
  model            TEXT NOT NULL DEFAULT '',
  serial_number    TEXT NOT NULL DEFAULT '',
  firmware         TEXT NOT NULL DEFAULT '',
  remote_address   TEXT NOT NULL DEFAULT '',
  first_seen       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen        TIMESTAMPTZ NOT NULL DEFAULT now()
);
