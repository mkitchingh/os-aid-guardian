# OS-AID Guardian

OS-AID Guardian keeps the automatic build of your DIY diabetes app running, so a new TestFlight build arrives before the old one expires.

It works with your own fork of **Trio**, **Loop** or **LoopFollow**, built with GitHub Actions ("Browser Build"). It is free.

**Website:** [guardian.mkitchin.com](https://guardian.mkitchin.com)

> **Status:** Guardian is live and being tested on its first repo. Signup opens in January. This page describes how it works.

<p align="center"><img src="docs/images/apps.png" alt="The Your apps page: one card per app, each with a headline, one plain sentence, the last TestFlight build date, how long the app keeps working, and buttons to check now or pause." width="800"></p>

## Why it exists

Your fork has a build workflow that is supposed to run every week, pull in any updates, and build once a month so your app never expires. In practice, GitHub sometimes:

- turns the workflow off on its own,
- skips the scheduled run, or
- fails to find a Mac to build on.

When that happens nothing tells you, and you find out when the app stops opening. Guardian watches for these problems and fixes them.

## What Guardian does

Once a week, about two hours after your fork's normal build time, Guardian checks your fork:

1. **If your fork's own build already ran**, Guardian watches it to the end and does nothing else.
2. **If it did not run and a build is due**, Guardian turns the workflow back on if needed and starts it. A build is due when:
   - it is the monthly build week (the 8th to the 14th of the month), or
   - the app's main project has updates your fork does not have yet, or
   - your last successful build is more than 35 days old.
3. **If GitHub could not find a Mac**, Guardian tries again after 30 minutes, then 1 hour, then 2 hours. After three tries it stops and tells you.
4. **If the build itself fails** (for example an expired certificate), Guardian does not retry. That needs a person, so it tells you.

Guardian also tells you when your TestFlight build is 20 days and 10 days from expiring with no new build.

## Your apps page

Sign in with GitHub at [guardian.mkitchin.com](https://guardian.mkitchin.com) to see every app Guardian protects for you. Each app gets one card:

- **A headline and one plain sentence**: protected, building now, needs a look, or paused. When something needs you, it says what in plain words.
- **Three dates**: your last TestFlight build, roughly when that build stops working (TestFlight builds last 90 days), and your next monthly build.
- **Buttons**: **Check now** runs Guardian's check straight away. **Pause** stops Guardian until you **Resume**. When a build failed and you have fixed the cause, **I fixed it, try again** runs a fresh check.

### Schedule a build

Manual builds often fail because GitHub can't find a free Mac. Under each app, **Schedule a build** lets you pick a time, and Guardian starts the build then and keeps at it:

- It is pre-filled with the next quiet window. GitHub's Macs are usually least busy early morning UTC (about 10 PM to 6 AM US Eastern) and on weekends.
- If no Mac picks the build up, Guardian retries 8 times over about 4 hours (after 10, 15, 20, 30, 30, 45, 60 and 60 minutes), more than for weekly checks, because you need this one.
- Times on the hour or half hour move 7 minutes later, away from everyone else's scheduled jobs.
- One scheduled build per app, up to two weeks ahead. You can cancel it. If a build already reached TestFlight in the 6 hours before, Guardian skips it.

Guardian also records how long each build waited for a Mac (just the hour and the wait, no repo names). Over time that shows which hours really are quietest, and the suggestion will use it.

Signing in tells Guardian only who you are and which repos you can reach through it. Guardian then throws GitHub's sign-in token away. It keeps nothing but a signed cookie that expires after 12 hours, and you only ever see repos you can reach yourself.

### What Guardian never does

- It never changes your code, files, branches or secrets.
- It never sees your Apple keys or your GitHub token. They stay in your fork's secrets.
- It never runs on a loop or hammers GitHub. Each repo gets one check a week, plus a few follow-up checks while a build is running.

### Your fork's own settings still apply

If you have turned off automatic updates or monthly builds in your fork, Guardian respects that:

| Variable in your fork | Value | What Guardian does |
|---|---|---|
| `SCHEDULED_BUILD` | `false` | Does not start the monthly build. |
| `SCHEDULED_SYNC` | `false` | Does not build just because the main project has updates. |

Leave these unset (the normal setup) and Guardian behaves as described above. A build you start yourself from GitHub always works, whatever these say.

## What Guardian can access

Guardian is a GitHub App. You choose which repos it can see, and you can remove it at any time from GitHub under **Settings → Applications → Installed GitHub Apps**. It asks for:

| Permission | Why |
|---|---|
| Actions: read and write | See your build runs, turn the build workflow back on, start a build, and retry a build that never got a Mac. |
| Variables: read | Read `SCHEDULED_BUILD` and `SCHEDULED_SYNC` so Guardian follows your choices. |
| Metadata: read | Required by GitHub for every App. Lets Guardian see the repo's name and that it is a fork. |

Guardian only acts on forks of Trio, Loop and LoopFollow. Any other repo you give it is ignored.

## Getting started

Signup opens in January. When it does:

1. Go to [guardian.mkitchin.com](https://guardian.mkitchin.com) and press **Set up with GitHub**.
2. On GitHub, choose your Trio, Loop or LoopFollow fork. You pick the repos, not Guardian.
3. That's it. Guardian checks your fork once a week from then on. Sign in any time to see how it's doing.

<p align="center"><img src="docs/images/home.png" alt="The Guardian home page with a Set up with GitHub button." width="800"></p>

---

## Technical details

The rest of this page is for people who want to know how it works or run their own copy.

### How it is built

Guardian runs on the Cloudflare Workers free plan.

- **One Durable Object per repo** (`RepoGuardian`, named by GitHub repo ID) holds that repo's state and wakes itself with an alarm. There is no central loop to fall behind.
- **D1** keeps a directory of repos and an event log for dashboards and the sweep.
- **An hourly cron sweep** enrolls repos, removes ones the App can no longer see, and wakes any repo whose alarm is overdue. It is a safety net; each repo normally runs on its own timer.
- **A GitHub Actions watchdog** checks `/status` every hour from outside Cloudflare and fails (which emails the owner) if the sweep stops, falls behind, or a repo needs attention.

Apps are recognized by the upstream repo ID of the fork, not its name:

| App | Upstream | Workflow | Fork's scheduled time (UTC) | Guardian checks |
|---|---|---|---|---|
| Trio | `nightscout/Trio` | `build_trio.yml` | Sunday 06:43 | Sunday 08:43 |
| Loop | `LoopKit/LoopWorkspace` | `build_loop.yml` | Sunday 07:33 | Sunday 09:33 |
| LoopFollow | `loopandlearn/LoopFollow` | `build_LoopFollow.yml` | Sunday 10:17 | Sunday 12:17 |

Each repo's check is shifted by a stable 0 to 30 minutes so checks spread out.

### Decision rules

- A run created in the last 6 hours on the default branch is followed, not duplicated.
- A run counts as built only when its `Build` job succeeded.
- "Never got a runner" means every failed job is a macOS job with no runner and no steps. Only that is retried, with `rerun-failed-jobs`, at most 3 times.
- A dispatch is sent once. If the new run cannot be found afterwards, Guardian raises an alert instead of sending a second one.
- A run still going after 10 hours is flagged as stuck.
- Lost access (401, 403, 404) is flagged and rechecked every 6 hours.

Every action is logged as an event with a link to the run.

### Pages and endpoints

- `/` is the home page.
- `/apps` is the signed-in **Your apps** page. Sign-in uses the GitHub App's own user sign-in. The session is an HMAC-signed cookie whose key is derived from the App private key, and it lists only enrolled repos the person can reach through the App. GitHub's user token is revoked straight after sign-in.
- `/admin` is the operator page, behind Cloudflare Access, with the Access token verified again in the Worker.
- `GET /health` returns `ok`.
- `GET /status` returns service health and counts only: no repo names or owners. It also reports whether sign-in and email are configured, so the watchdog catches a missing secret.

### Modes

`MODE` in `wrangler.toml` is `dry` (log what would happen, change nothing) or `live`.

### Running your own copy

1. Create a GitHub App with the permissions above, generate a private key, and install it on your fork.
2. Set the App ID in `wrangler.toml`.
3. Add repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and an Actions environment named `production`.
4. Set Worker secrets: `GITHUB_APP_PRIVATE_KEY`, `ENROLL_ALLOWLIST` (comma-separated `owner/repo` names), and `GITHUB_CLIENT_SECRET` for sign-in, with `npx wrangler secret put NAME`. Add them as secrets, never as plain variables: plain variables that are not in `wrangler.toml` are removed on every deploy. Set the App's callback URL to `https://<your host>/auth/callback` and put its client ID in `wrangler.toml`. For the admin page, also set `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ADMIN_EMAILS` and protect `/admin` with Cloudflare Access.
5. Merge to `main`. The deploy workflow creates the database, applies migrations and deploys.
6. Set the repository variable `GUARDIAN_STATUS_URL` to your Worker's `/status` URL to turn on the watchdog.

### Development

```
npm ci
npm test
npm run typecheck
npx wrangler deploy --dry-run --outdir dist
```

## License

MIT
