-- The error line from the last failed build's log, shown with the fix steps on
-- the page for a repo that's only being checked.
ALTER TABLE repos ADD COLUMN failure_excerpt TEXT;
