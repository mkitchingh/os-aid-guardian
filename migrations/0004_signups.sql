-- Who installed Guardian, every repo it has been given, and who signs in.

CREATE TABLE installations (
  installation_id INTEGER PRIMARY KEY,
  account_login TEXT NOT NULL,
  account_type TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  removed_at INTEGER
);

-- Every repo the App can see. state: new (not looked at yet), enrolled,
-- pending (waiting for the operator), denied, ignored (not a fork), removed.
CREATE TABLE candidates (
  repo_id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  app TEXT,
  upstream TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX candidates_state ON candidates (state, created_at);
CREATE INDEX candidates_installation ON candidates (installation_id);

CREATE TABLE users (
  github_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_signin INTEGER NOT NULL
);

ALTER TABLE repos ADD COLUMN enrolled_at INTEGER;

-- Repos protected before this table existed.
INSERT OR IGNORE INTO candidates (repo_id, full_name, installation_id, state, app, reason, created_at, updated_at)
  SELECT repo_id, full_name, installation_id, 'enrolled', app, NULL, updated_at, updated_at FROM repos WHERE status != 'removed';
UPDATE repos SET enrolled_at = updated_at WHERE enrolled_at IS NULL;
