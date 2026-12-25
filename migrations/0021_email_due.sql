-- A repo protected from now on needs an alert address by email_due_at, or
-- Guardian pauses it (email_paused = 1) until one is added. Repos protected
-- before this change have no date.
ALTER TABLE repos ADD COLUMN email_due_at INTEGER;
ALTER TABLE repos ADD COLUMN email_paused INTEGER;
