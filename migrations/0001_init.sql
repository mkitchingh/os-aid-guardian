-- One row per protected repo. The Repo guardian Durable Object is the source of
-- truth; this table mirrors it for dashboards and the hourly sweep.
CREATE TABLE repos (
  repo_id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  app TEXT NOT NULL,
  status TEXT NOT NULL,          -- protected, building, attention, paused, removed
  mode TEXT NOT NULL,            -- dry or live
  next_check_at INTEGER,         -- epoch ms of the next wake
  last_check_at INTEGER,
  last_upload_at INTEGER,
  last_outcome TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX repos_next_check ON repos (status, next_check_at);

-- What Guardian saw and did, per repo. Outcomes and run links only, never tokens.
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  run_url TEXT
);

CREATE INDEX events_repo_at ON events (repo_id, at);

-- Service-level facts such as when the sweep last ran.
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
