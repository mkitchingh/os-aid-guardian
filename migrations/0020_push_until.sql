-- Back-to-back tries you turned on for one repo from the admin page: until when.
ALTER TABLE repos ADD COLUMN push_until INTEGER;
