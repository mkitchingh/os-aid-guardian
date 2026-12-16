-- Why the last build failed, in plain words, for the person's Guardian page.
ALTER TABLE repos ADD COLUMN failure_cause TEXT;
