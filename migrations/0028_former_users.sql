-- Former users: accounts that once had protected repos and now have none,
-- because they took them off the app or removed it. left_at is when Guardian
-- noticed; it clears if they come back. 65 days after leaving, their alert
-- addresses are deleted from Cloudflare (freeing slots) and kept here for the
-- record in repos.past_alerts.
ALTER TABLE installations ADD COLUMN left_at INTEGER;
ALTER TABLE installations ADD COLUMN addresses_cleared_at INTEGER;
ALTER TABLE repos ADD COLUMN past_alerts TEXT;
