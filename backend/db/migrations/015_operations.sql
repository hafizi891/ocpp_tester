CREATE TABLE operations_alerts (
  id BIGSERIAL PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  home_id BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  charger_id TEXT,
  code TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  message TEXT NOT NULL,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  acknowledged_by TEXT,
  acknowledged_at TIMESTAMPTZ,
  assigned_to TEXT
);
CREATE INDEX operations_alerts_home ON operations_alerts(home_id, resolved_at);
CREATE UNIQUE INDEX operations_alerts_open_fingerprint ON operations_alerts(fingerprint) WHERE resolved_at IS NULL;

CREATE TABLE charger_meter_samples (
  id BIGSERIAL PRIMARY KEY,
  home_id BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  charger_id TEXT NOT NULL,
  measured_at TIMESTAMPTZ NOT NULL,
  kw NUMERIC(12,3) NOT NULL,
  UNIQUE(charger_id, measured_at)
);
CREATE INDEX charger_meter_samples_home_time ON charger_meter_samples(home_id, measured_at DESC);
