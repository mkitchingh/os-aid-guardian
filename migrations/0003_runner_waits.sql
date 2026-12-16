-- How long builds waited for a GitHub Mac runner, by hour and weekday (UTC).
-- Used to suggest the quietest times to schedule a build. No repo names.
CREATE TABLE runner_waits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  queued_at INTEGER NOT NULL,
  hour_utc INTEGER NOT NULL,
  dow_utc INTEGER NOT NULL,
  wait_s INTEGER NOT NULL
);

CREATE INDEX runner_waits_when ON runner_waits (queued_at);

ALTER TABLE repos ADD COLUMN scheduled_at INTEGER;
