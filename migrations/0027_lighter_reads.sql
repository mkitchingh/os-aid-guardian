-- When someone who can see this repo last signed in. Kept up to date at
-- sign-in, so the admin list no longer works it out for every repo on every load.
ALTER TABLE repos ADD COLUMN last_signin INTEGER;

UPDATE repos SET last_signin = (
  SELECT MAX(t) FROM (
    SELECT u.last_signin AS t FROM users u JOIN installations i ON lower(u.login) = lower(i.account_login) WHERE i.installation_id = repos.installation_id
    UNION ALL SELECT ur.seen_at FROM user_repos ur WHERE ur.repo_id = repos.repo_id
  )
);

-- Lookups by installation (sibling repos, accounts with nothing protected).
CREATE INDEX IF NOT EXISTS repos_installation ON repos (installation_id);

-- Welcome emails look repos up by address.
CREATE INDEX IF NOT EXISTS repos_notify_email ON repos (lower(notify_email));

-- The hourly sweep's checks for addresses still waiting to be verified, and for paused alerts.
CREATE INDEX IF NOT EXISTS repos_notify_pending ON repos (notify_pending) WHERE notify_pending IS NOT NULL;
CREATE INDEX IF NOT EXISTS repos_email_paused ON repos (repo_id) WHERE email_paused = 1;

-- The welcome email check every 10 minutes.
CREATE INDEX IF NOT EXISTS welcomed_due ON welcomed (sent, due_at);
