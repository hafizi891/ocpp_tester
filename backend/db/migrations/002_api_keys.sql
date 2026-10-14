-- API keys for other systems (reporting tools, partner apps), separate from user logins.
-- The key itself is shown once; only its SHA-256 is stored.

CREATE TABLE api_keys (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  prefix        TEXT NOT NULL,                       -- first characters, to recognise a key in lists and logs
  key_hash      TEXT NOT NULL UNIQUE,
  scope         TEXT NOT NULL CHECK (scope IN ('read', 'write')),
  home_ids      BIGINT[],                            -- NULL = every home
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ,                         -- NULL = no end date
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);
