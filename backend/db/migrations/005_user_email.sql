-- Optional email per account: sign-in details are sent here when SMTP is set up.
-- Not unique: a family may share one address.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
