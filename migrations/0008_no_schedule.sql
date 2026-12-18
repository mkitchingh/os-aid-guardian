-- Forks whose build workflow has no schedule of its own. Guardian starts their
-- builds when one is due, unless the person turned that off.
ALTER TABLE repos ADD COLUMN no_schedule INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repos ADD COLUMN auto_builds INTEGER NOT NULL DEFAULT 1;
