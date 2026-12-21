-- Set when a build Guardian started for upstream updates finished but the
-- fork still didn't have them (usually GH_PAT without the workflow scope).
ALTER TABLE repos ADD COLUMN sync_blocked INTEGER NOT NULL DEFAULT 0;
