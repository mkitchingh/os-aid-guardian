-- The welcome email now waits a little after an address is confirmed, and
-- retries if Cloudflare refuses it. Rows already here were handled.
ALTER TABLE welcomed ADD COLUMN due_at INTEGER;
ALTER TABLE welcomed ADD COLUMN sent INTEGER NOT NULL DEFAULT 1;
ALTER TABLE welcomed ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
-- Anyone who confirmed an address since the welcome went live never got it
-- (the first sends were refused), so queue theirs now.
INSERT OR IGNORE INTO welcomed (email, at, due_at, sent, tries)
  SELECT DISTINCT lower(notify_email), CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000, 0, 0
  FROM repos
  WHERE notify_email IS NOT NULL AND status != 'removed' AND mode = 'live' AND COALESCE(check_only, 0) = 0
    AND enrolled_at >= (CAST(strftime('%s', 'now') AS INTEGER) - 14 * 86400) * 1000;
