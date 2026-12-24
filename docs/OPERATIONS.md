# Running the hosted service

How to operate Guardian at [guardian.mkitchin.com](https://guardian.mkitchin.com). For what Guardian does, see the [README](../README.md). For how it is built, see [TECHNICAL.md](TECHNICAL.md).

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
- **Watchdog:** the hourly Watchdog workflow fails, and GitHub emails you, if the sweep stops or falls behind, or sign-in or email stops working. The run's log names the problem. Repos that need attention don't fail it; they show as a note in the run and on the admin page.
- **Admin page:** [guardian.mkitchin.com/admin](https://guardian.mkitchin.com/admin) shows totals, anything waiting for your approval, and a searchable table of everyone. Click a repo for its own page and events. Sign-in is a one-time code emailed by Cloudflare Access.
- **Signup emails:** you get one email for each newly protected repo and one for each repo waiting for your approval.

- **Morning review:** a scheduled task reviews the previous night every morning at 8:40 AM US Central and reports anything that went wrong, with proposed fixes. It changes nothing on its own.

## When a rule changes

Some changes need every repo looked at again, not just repos as they next wake. Bump the matching number in the same change:

| Number | Where | Bump it when |
|---|---|---|
| `SCHEDULE_VERSION` | `src/index.ts` | Any change below, or any change that should reach every repo on the next hourly sweep. The sweep walks every repo once per new value. |
| `RULES_VERSION` | `src/failure.ts` | The rules or fix text for failed builds change. Recorded failures are read again; nothing is emailed. |
| `TOKEN_RULES` | `src/engine.ts` | The GH_PAT warning rule changes. |
| `UPLOAD_RULES` | `src/engine.ts` | The way the last TestFlight build is found changes. Every repo's date is worked out again from scratch; nothing is emailed. |

The sweep's look at each repo has to stay inside the Workers Free limit of 50 outside requests per call, so it reads at most 12 runs' jobs per repo.

## Common tasks

### Approve or deny a fork of another app

Forks of anything other than Trio, Loop, LoopFollow or LoopCaregiver wait at the top of the admin page. Pick which app it should be treated as and press **Approve**, or press **Deny**. Only approve a fork whose build workflow works like one of those four.

### Stop all action at once (dry run)

Guardian is live: it starts builds, retries and sends emails. To stop every action at once, change `MODE = "live"` to `MODE = "dry"` in `wrangler.toml` and merge. Guardian keeps checking and logging what it would do, but changes nothing and sends no email. Set it back to `live` to resume.

### Set where a repo's alerts go

People normally do this themselves on their Guardian page. To set one yourself:

1. In Cloudflare › Email Service › Email Routing › Destination addresses, add the address. Cloudflare emails it a confirmation link that must be clicked. On the free plan Guardian can only email verified addresses, up to 200 per account.
2. On the admin page, open the repo and enter the address, then press **Save**.
3. Press **Send test email** to confirm it arrives.

To send a repo's alerts to more people, fill in **Also send to** on that repo's admin page (comma separated) and press **Save**. Only the admin page shows these. Guardian asks Cloudflare to send each new address its confirmation link, and alerts reach that address once the link is clicked. **Send test email** goes to every address.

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
- Emergency: suspend the GitHub App installation. Guardian loses access immediately.

### Look at raw data

In the D1 console, read-only queries are safe:

```sql
SELECT repo_id, full_name, status, mode, datetime(next_check_at/1000, 'unixepoch') AS next_check, last_outcome FROM repos;
SELECT datetime(at/1000, 'unixepoch') AS at, kind, detail FROM events ORDER BY id DESC LIMIT 50;
SELECT hour_utc, COUNT(*) AS builds, ROUND(AVG(wait_s)/60.0, 1) AS avg_wait_min FROM runner_waits GROUP BY hour_utc ORDER BY hour_utc;
```

## Signup

Signup is open: the home page shows **Check why my build failed** and **Protect my app**. Trio, Loop, LoopFollow and LoopCaregiver forks are protected as soon as they're installed (or only checked, for someone who came through Check why my build failed). Forks of something else wait in the approval queue only if they have one of those apps' build workflows. Other repos are skipped. To close signup, set `SIGNUP_OPEN = "false"` in `wrangler.toml` and merge. The button then reads "Signup opening soon", people already set up keep their protection, and new recognized forks wait for approval unless they're on `ENROLL_ALLOWLIST`.

What signup depends on, all in place now (for reference if any is ever reset):

1. The webhook must be set up: in the GitHub App's settings, paste the URL and secret from [/admin/setup](https://guardian.mkitchin.com/admin/setup) and tick **Active**.
2. Turn on self-service alert addresses. In Cloudflare, under My Profile › API Tokens, create a custom token with one permission: **Account › Email Routing Addresses › Edit**, for this account only. Then add two Worker secrets in Workers › os-aid-guardian › Settings › Variables and Secrets, as type **Secret**: `CF_EMAIL_TOKEN` (the token) and `CF_ACCOUNT_ID` (the account ID from the account's overview page). [/admin/setup](https://guardian.mkitchin.com/admin/setup) confirms it works and shows how many of the 200 addresses are used.
3. In the GitHub App's settings, set the Setup URL to `https://guardian.mkitchin.com/setup` and tick **Redirect on update**, so people land on their Guardian page after installing.
4. `SIGNUP_OPEN = "true"` in `wrangler.toml`.

## Free plan limits

| Limit | Value | Guardian's use |
|---|---|---|
| Worker requests | 100,000 a day | A few hundred a day for one repo. Each repo adds roughly a dozen a week. |
| Verified email destinations | 200 per account | One per person who wants alerts. |
| Observability logs | 0.5 GB a day | Small. |

If Guardian ever outgrows these, the Workers paid plan raises the limits.
