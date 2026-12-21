-- A copy of each email Guardian sends, for the admin's Sent emails page.
-- Rows older than 90 days are removed by the hourly sweep.
CREATE TABLE IF NOT EXISTS sent_emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER,
  at INTEGER NOT NULL,
  to_addr TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  html TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS sent_emails_at ON sent_emails (at);
CREATE INDEX IF NOT EXISTS sent_emails_repo ON sent_emails (repo_id, at);
