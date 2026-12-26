-- The Help page counts recent build failures by kind.
CREATE INDEX IF NOT EXISTS events_kind_at ON events (kind, at);
