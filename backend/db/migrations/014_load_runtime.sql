CREATE TABLE load_runtime (
  home_id BIGINT PRIMARY KEY REFERENCES homes(id) ON DELETE CASCADE,
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE load_history (
  id BIGSERIAL PRIMARY KEY,
  home_id BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status JSONB NOT NULL
);
CREATE INDEX load_history_home_at ON load_history(home_id, at DESC);
