CREATE TABLE charging_goals (
 id BIGSERIAL PRIMARY KEY,
 home_id BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
 charger_id TEXT NOT NULL REFERENCES chargers(id) ON DELETE CASCADE,
 username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
 id_tag TEXT NOT NULL,
 target_kwh NUMERIC NOT NULL CHECK(target_kwh>0 AND target_kwh<=300),
 expected_kw NUMERIC NOT NULL CHECK(expected_kw>0 AND expected_kw<=350),
 start_at TIMESTAMPTZ NOT NULL,
 ready_by TIMESTAMPTZ NOT NULL,
 status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','starting','charging','stopping','completed','cancelled','expired','failed')),
 session_id BIGINT REFERENCES sessions(id),
 baseline_kwh NUMERIC NOT NULL DEFAULT 0,
 delivered_kwh NUMERIC NOT NULL DEFAULT 0,
 last_attempt TIMESTAMPTZ,
 message TEXT NOT NULL DEFAULT '',
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX charging_goals_one_active ON charging_goals(charger_id)
 WHERE status IN ('scheduled','starting','charging','stopping');
CREATE TABLE home_tariffs (
 home_id BIGINT PRIMARY KEY REFERENCES homes(id) ON DELETE CASCADE,
 settings JSONB NOT NULL,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE session_tariffs (
 session_id BIGINT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
 settings JSONB NOT NULL,
 timezone TEXT NOT NULL,
 last_kwh NUMERIC NOT NULL DEFAULT 0,
 last_at TIMESTAMPTZ NOT NULL,
 amount NUMERIC NOT NULL DEFAULT 0
);
CREATE TABLE push_devices (
 token TEXT PRIMARY KEY,
 username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
 platform TEXT NOT NULL CHECK(platform IN ('android','ios')),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE push_deliveries (
 notification_id BIGINT NOT NULL REFERENCES homeowner_notifications(id) ON DELETE CASCADE,
 token TEXT NOT NULL REFERENCES push_devices(token) ON DELETE CASCADE,
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt TIMESTAMPTZ NOT NULL DEFAULT now(),
 delivered_at TIMESTAMPTZ,
 PRIMARY KEY(notification_id,token)
);
