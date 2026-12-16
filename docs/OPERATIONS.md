# Running the hosted service

How to operate Guardian at [guardian.mkitchin.com](https://guardian.mkitchin.com). For what Guardian does and how it is built, see the [README](../README.md).

## Where everything lives

| Piece | Where |
|---|---|
| Code, deploys, watchdog | This repo. Every merge to `main` deploys. |
| The Worker, its secrets and logs | Cloudflare › Workers & Pages › `os-aid-guardian` |
| The database | Cloudflare › Storage & databases › D1 › `os-aid-guardian` |
| Admin sign-in | Cloudflare › Zero Trust › Access controls › Applications › `OS-AID Guardian admin` |
| Email sending | Cloudflare › Email Service › Email Sending (`notify.mkitchin.com`) |
| Verified alert addresses | Cloudflare › Email Service › Email Routing › Destination addresses |
| The GitHub App | GitHub › Settings › Developer settings › GitHub Apps › `OS-AID Guardian` |

## Daily health

- **Status:** [guardian.mkitchin.com/status](https://guardian.mkitchin.com/status) should say `"ok": true`. It shows counts only.
- **Watchdog:** the hourly Watchdog workflow fails, and GitHub emails you, if the sweep stops, a repo needs attention, or sign-in or email stops working. The run's log names the problem.
- **Admin page:** [guardian.mkitchin.com/admin](https://guardian.mkitchin.com/admin) shows every repo, one sentence each, with its recent events. Sign-in is a one-time code emailed by Cloudflare Access.

## Common tasks

### Switch from dry run to live

1. Change `MODE = "dry"` to `MODE = "live"` in `wrangler.toml`.
2. Merge. From the next wake, Guardian acts and sends real emails.

To stop all action at once, set it back to `dry` and merge. Nothing else changes.

### Set where a repo's alerts go

1. In Cloudflare › Email Service › Email Routing › Destination addresses, add the address. Cloudflare emails it a confirmation link that must be clicked. On the free plan Guardian can only email verified addresses, up to 200 per account.
2. On the admin page, enter the address on that repo's card and press **Save**.
3. Press **Send test email** to confirm it arrives.

### Rotate the GitHub App private key

1. On the App's Key pairs page, press **New key**. A `.pem` file downloads.
2. In the Worker's settings, edit `GITHUB_APP_PRIVATE_KEY` and paste the whole file. Keep it a **Secret**.
3. Check `/status` after the next hourly sweep, then delete the old key on GitHub and the `.pem` file.

### Rotate the sign-in client secret

1. On the App's Client secrets page, press **New secret** and copy it.
2. In the Worker's settings, set `GITHUB_CLIENT_SECRET` and tick **Secret**. A plain variable is wiped on the next deploy.
3. Sign in once to confirm, then delete the old secret on GitHub.

### Pause a repo, or stop entirely

- One repo: **Pause** on its card on the owner's Your apps page.
- Everything: set `MODE = "dry"` (above).
- Emergency: suspend the GitHub App installation. Guardian loses access straight away.

### Look at raw data

In the D1 console, read-only queries are safe:

```sql
SELECT repo_id, full_name, status, mode, datetime(next_check_at/1000, 'unixepoch') AS next_check, last_outcome FROM repos;
SELECT datetime(at/1000, 'unixepoch') AS at, kind, detail FROM events ORDER BY id DESC LIMIT 50;
SELECT hour_utc, COUNT(*) AS builds, ROUND(AVG(wait_s)/60.0, 1) AS avg_wait_min FROM runner_waits GROUP BY hour_utc ORDER BY hour_utc;
```

## Opening signup

Before turning on `SIGNUP_OPEN`:

1. Enrollment must come from GitHub install events rather than `ENROLL_ALLOWLIST`.
2. People need a way to set and verify their own alert address.
3. Turn on the **Set up with GitHub** button by setting `SIGNUP_OPEN = "true"` in `wrangler.toml`.

## Free plan limits

| Limit | Value | Guardian's use |
|---|---|---|
| Worker requests | 100,000 a day | A few hundred a day for one repo. Each repo adds roughly a dozen a week. |
| Verified email destinations | 200 per account | One per person who wants alerts. |
| Observability logs | 0.5 GB a day | Small. |

If Guardian ever outgrows these, the Workers paid plan lifts them, and with it email can go to any address without verification.
