-- Who has had Guardian's one-time welcome email, by address.
-- Everyone with a confirmed address today already heard from Guardian,
-- so they're marked as welcomed and won't get it.
CREATE TABLE welcomed (
  email TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
INSERT OR IGNORE INTO welcomed (email, at)
  SELECT DISTINCT lower(notify_email), CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM repos WHERE notify_email IS NOT NULL;
