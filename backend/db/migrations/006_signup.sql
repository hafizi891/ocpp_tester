-- Homeowners sign up in the EV Charging app with their home's join code, verify their email,
-- and reset a forgotten password by email.

-- The code a homeowner types to join this home (from the technician or the Pi label).
-- NULL = sign-up to this home is off. Staff can make a new one at any time.
ALTER TABLE homes ADD COLUMN IF NOT EXISTS join_code TEXT UNIQUE;

-- When the account's email was proven by a code (accounts made by staff start unverified)
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

-- Sign-ups waiting for their email code. The account is only made once the code is right,
-- so an unverified sign-up never signs in and frees its username when it expires.
CREATE TABLE signups (
  username       TEXT PRIMARY KEY,
  email          TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  home_id        BIGINT NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  code_hash      TEXT NOT NULL,
  attempts       INT NOT NULL DEFAULT 0,
  sent_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX signups_expires ON signups (expires_at);

-- One open password-reset code per account
CREATE TABLE password_resets (
  username    TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE ON UPDATE CASCADE,
  code_hash   TEXT NOT NULL,
  attempts    INT NOT NULL DEFAULT 0,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);
