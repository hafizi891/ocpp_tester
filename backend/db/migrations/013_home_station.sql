-- The home's solar station in the company's api_solar (Huawei FusionSolar station code, e.g.
-- NE=103103854). Ties the home, its charger and its smart meter together. One station, one home.
ALTER TABLE homes ADD COLUMN IF NOT EXISTS station_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS homes_station_code ON homes (station_code) WHERE station_code IS NOT NULL;
