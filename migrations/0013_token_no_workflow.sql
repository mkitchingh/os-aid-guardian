-- Set when the fork's last build log says its GH_PAT has repo but not workflow
-- permission, so the app can't update the fork from upstream on its own.
ALTER TABLE repos ADD COLUMN token_no_workflow INTEGER NOT NULL DEFAULT 0;
