-- Phases each charger is wired for: with max_kw, the safety maximum in amps sent at every boot
ALTER TABLE chargers ADD COLUMN IF NOT EXISTS phases INTEGER NOT NULL DEFAULT 3 CHECK (phases IN (1, 3));
