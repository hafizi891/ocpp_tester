-- Site load management per home (ocpp/loadManager.js): site limit, fallback floor, cushion
CREATE TABLE IF NOT EXISTS load_config (
  home_id  BIGINT PRIMARY KEY REFERENCES homes(id) ON DELETE CASCADE,
  config   JSONB NOT NULL
);
