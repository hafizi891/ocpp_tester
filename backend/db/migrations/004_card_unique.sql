-- People add their own charging card in the EV Charging app. A card can belong to one account
-- only, so nobody can claim a card that is already someone else's.
CREATE UNIQUE INDEX IF NOT EXISTS users_id_tag_unique ON users (id_tag) WHERE id_tag IS NOT NULL;
