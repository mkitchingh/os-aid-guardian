-- For the admin Activity page, which reads events across all repos by time.
CREATE INDEX IF NOT EXISTS events_at ON events (at);
