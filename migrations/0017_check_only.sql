-- Repos signed up through "Check why my build failed": looked at, not acted on,
-- until the person turns on protection. failure_fix holds the fix steps (JSON
-- array) for the last failed build, so the page can show them.
ALTER TABLE repos ADD COLUMN check_only INTEGER;
ALTER TABLE repos ADD COLUMN failure_fix TEXT;
ALTER TABLE repos ADD COLUMN last_no_mac INTEGER;
