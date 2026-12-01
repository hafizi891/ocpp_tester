CREATE TABLE charger_plans (
  charger_id TEXT PRIMARY KEY REFERENCES chargers(id) ON DELETE CASCADE,
  profile_id BIGINT REFERENCES car_profiles(id) ON DELETE SET NULL,
  snapshot JSONB NOT NULL,
  payload JSONB NOT NULL,
  enabled BOOLEAN NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','unknown')),
  running TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ,
  requested_by TEXT NOT NULL
);
CREATE TABLE homeowner_notifications (
  id BIGSERIAL PRIMARY KEY,
  home_id BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('charging','fault','plan')),
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ,
  UNIQUE(username,home_id,fingerprint)
);
CREATE INDEX homeowner_notifications_user ON homeowner_notifications(username,home_id,id DESC);
CREATE TABLE homeowner_notification_preferences (
  username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
  charging BOOLEAN NOT NULL DEFAULT true,
  fault BOOLEAN NOT NULL DEFAULT true,
  plan BOOLEAN NOT NULL DEFAULT true
);
