-- Extra alert addresses for a repo, set only from the admin pages.
-- Comma separated. People never see or change these.
ALTER TABLE repos ADD COLUMN notify_cc TEXT;
