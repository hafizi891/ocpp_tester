-- Version of the home's card list (listed cards plus homeowners' own cards). Raised on every
-- change; the home's chargers get the list again when their local list version differs
-- (ocpp/cardSync.js), so they can check cards themselves while the Pi or the internet is down.
ALTER TABLE homes ADD COLUMN IF NOT EXISTS card_list_version INTEGER NOT NULL DEFAULT 1;
