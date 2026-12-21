-- Which protected repos each person could reach when they last signed in.
-- Lets the admin page show a last sign-in for org-owned forks, where the
-- person's login differs from the account that owns the repo.
CREATE TABLE IF NOT EXISTS user_repos (
  github_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (github_id, repo_id)
);
CREATE INDEX IF NOT EXISTS user_repos_repo ON user_repos (repo_id);
