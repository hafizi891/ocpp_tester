-- The Lee number: the house's ID in the company's customer system (which is not connected to SolGrid).
-- The technician enters it when setting up the home's Pi in the EV Charging app, and staff find
-- the home by it. Stored upper case and trimmed (homes.normalLeeNumber), unique when set.
ALTER TABLE homes ADD COLUMN IF NOT EXISTS lee_number TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS homes_lee_number_key ON homes (lee_number) WHERE lee_number IS NOT NULL;
