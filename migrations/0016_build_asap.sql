-- A build the person asked for as soon as possible: when they asked, when the
-- next try starts, and how many nights have ended without a Mac.
ALTER TABLE repos ADD COLUMN asap_since INTEGER;
ALTER TABLE repos ADD COLUMN asap_next INTEGER;
ALTER TABLE repos ADD COLUMN asap_nights INTEGER;
