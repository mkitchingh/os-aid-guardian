-- 1 while a build is under way but GitHub hasn't given it a Mac yet (its run
-- is queued, or Guardian is between tries), so the page can say "waiting for
-- a Mac" instead of "building now".
ALTER TABLE repos ADD COLUMN waiting_mac INTEGER;
