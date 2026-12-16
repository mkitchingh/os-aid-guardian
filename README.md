# OS-AID Guardian

OS-AID Guardian keeps the automatic build of your DIY diabetes app running, so a new TestFlight build arrives before the old one expires.

It works with your own fork of **Trio**, **Loop** or **LoopFollow**, built with GitHub Actions ("Browser Build"). It is free.

**Website:** [guardian.mkitchin.com](https://guardian.mkitchin.com)

<p align="center"><img src="docs/images/apps.png" alt="The Your apps page: one card per app, each with a headline, one plain sentence, the last TestFlight build date, how long the app keeps working, and buttons to check now, pause, or schedule a build." width="800"></p>

## Why it exists

Your fork has a build workflow that is supposed to run every week, pull in any updates, and build once a month so your app never expires. In practice, GitHub sometimes:

- turns the workflow off on its own,
- skips the scheduled run, or
- fails to find a Mac to build on.

When that happens nothing tells you, and you find out when the app stops opening. Guardian watches for these problems and fixes them.

## Getting started

1. Go to [guardian.mkitchin.com](https://guardian.mkitchin.com) and press **Set up with GitHub**.
2. On GitHub, choose your Trio, Loop or LoopFollow fork. You pick the repos, not Guardian.
3. GitHub sends you back to your Guardian page. Trio, Loop and LoopFollow forks are protected straight away, and Guardian checks them once a week from then on.
4. Add an alert email on that page. Cloudflare, which runs Guardian, emails you a one-time link to confirm it. Click it, and you're done.

Forks of any other app are held for a person to review before Guardian touches them.

You never need Python, a terminal or any other tool. Everything happens on GitHub and on the Guardian website.

## What Guardian does every week

About two hours after your fork's normal build time, Guardian checks your fork:

1. **If your fork's own build already ran**, Guardian watches it to the end and does nothing else.
2. **If it did not run and a build is due**, Guardian turns the workflow back on if needed and starts it. A build is due when:
   - it is the monthly build week (the 8th to the 14th of the month), or
   - the app's main project has updates your fork does not have yet, or
   - your last successful build is more than 35 days old.
3. **If GitHub could not find a Mac**, Guardian tries again after 30 minutes, then 1 hour, then 2 hours. After three tries it stops and emails you.
4. **If the build itself fails** (for example an expired certificate), Guardian does not retry. That needs a person, so it emails you.

## Your apps page

Sign in with GitHub at [guardian.mkitchin.com](https://guardian.mkitchin.com) to see every app Guardian protects for you. Each app gets one card:

- **A headline and one plain sentence**: protected, building now, needs a look, or paused. When something needs you, it says what in plain words.
- **Three dates**: your last TestFlight build, roughly when that build stops working (TestFlight builds last 90 days), and your next monthly build.
- **Check now** runs Guardian's check straight away. When a build failed and you have fixed the cause, the same button reads **I fixed it, try again**.
- **Pause** stops Guardian for that app until you press **Resume**.
- **Schedule a build** starts a build at a time you pick (below).

### Schedule a build

Manual builds often fail because GitHub can't find a free Mac. **Schedule a build** lets you pick a time, and Guardian starts the build then and keeps at it:

- It is pre-filled with the next quiet window. GitHub's Macs are usually least busy early morning UTC (about 10 PM to 6 AM US Eastern) and on weekends.
- If no Mac picks the build up, Guardian retries 8 times over about 4 hours (after 10, 15, 20, 30, 30, 45, 60 and 60 minutes). That is more than for the weekly check, because you asked for this one.
- Times on the hour or half hour move 7 minutes later, away from everyone else's scheduled jobs.
- One scheduled build per app, up to two weeks ahead. You can cancel it. If a build already reached TestFlight in the 6 hours before, Guardian skips it.

Guardian records how long each build waited for a Mac: only the hour, the weekday and the wait, never which repo. Over time that shows which hours really are quietest, and the suggested time will use it.

## Email alerts

Guardian emails you only when something needs a person:

- a build failed,
- GitHub could not find a Mac after all retries,
- a build has been stuck for more than 10 hours,
- Guardian started a build but could not confirm it began,
- Guardian lost access to your repo, or the repo was renamed, archived or disabled,
- your TestFlight build is 20 days from expiring with no new build, and again at 10 days.

Each problem gets **one** email, with what happened and what to do. There are no reminders for the same problem, and no email for builds that simply work. Emails come from `guardian@notify.mkitchin.com`.

### Your alert address

Set it on your Guardian page. It applies to all your apps there. Because Guardian runs on Cloudflare's free plan, it can only email addresses that have been confirmed with Cloudflare, so a new address gets a one-time link from Cloudflare. Once you click it, press **I've verified it** (Guardian also notices on its own within the hour). You can change the address or turn alert emails off at any time on the same page. Turning them off removes the address from Cloudflare once no app uses it.

### When a build fails

If the build itself fails, Guardian reads the end of the failed run's log and tells you why in the email: which step failed, the most likely reason in plain words, the exact error line from the log, the steps to fix it, and a link to the run. Your Guardian page shows the same reason.

It recognizes the failures described in the apps' own docs: [TrioDocs](https://triodocs.org/install/build/browser/browser-build-errors/), [LoopDocs](https://loopkit.github.io/loopdocs/browser/bb-errors/) and the [LoopFollow docs](https://loopfollowdocs.org/build/lf-browser-build). The causes and fixes in the email follow those pages.

| What the log shows | Most likely reason | From |
|---|---|---|
| `usernotifications.time-sensitive` entitlement | Time Sensitive Notifications is off for the Trio identifier (needed from Trio 0.8.4.3) | TrioDocs |
| The Apple Watch app identifiers are not set up yet | The LoopFollow App Group is missing from the Watch identifiers | LoopFollow docs |
| The Notification Service identifier is not set up yet | The LoopFollow App Group is missing from the Notification Service identifier | LoopFollow docs |
| Reached the maximum number of available Distribution certificates | Apple's certificate limit is reached; revoke the Distribution certificates | LoopDocs |
| Couldn't decrypt the repo | `MATCH_PASSWORD` is wrong | LoopDocs |
| Error cloning certificates | `GH_PAT` needs the `workflow` scope | LoopDocs |
| `ENABLE_NUKE_CERTS` is not set to 'true' | The certificate expired and automatic renewal is off | LoopDocs |
| Fastlane Match could not use the Distribution certificate | The stored certificate is unusable; delete Match-Secrets | LoopDocs |
| No code signing identity found, `readonly` | The Distribution certificate expired or is invalid | LoopDocs |
| No profile for team ... matching 'match AppStore | `TEAMID` is wrong | LoopDocs |
| Could not find an app on App Store Connect | The app wasn't created, or `TEAMID` is wrong | LoopDocs |
| Provisioning profile "match AppStore ..." | The App Group is misspelled or missing from an identifier | LoopDocs |
| A new one cannot be created because you enabled `readonly` | The bundle ID was made with the wrong Team ID | LoopDocs |
| Asset validation failed, or could not download/upload from App Store Connect | The fork is out of date | LoopDocs |
| The bundle version must be higher | An intermittent TestFlight build number clash | LoopDocs |
| Could not install WWDR certificate | Apple timed out, or the developer account isn't in good standing | LoopDocs |
| A `FASTLANE_*` secret reported as wrong | Often an unsigned Apple agreement or expired card, otherwise the secret | LoopDocs |
| A Validate secrets job failed | A secret is wrong; the run's annotation names it | LoopDocs |
| The build ran past GitHub's time limit | A slow GitHub Mac; nothing to fix, try again | GitHub |
| The run was cancelled before it finished | Cancelled by a person or a newer run | GitHub |

When GitHub never gives the build a Mac to run on, that isn't treated as a failure: Guardian retries it on its own (see Decision rules) and only emails if every retry comes up empty.

For anything it doesn't recognize, the email still names the failed step, quotes the last error line, and points to the LoopDocs errors page. GitHub hides secret values in logs as `***`, so they never appear in an email.

## Your fork's own settings still apply

If you have turned off automatic updates or monthly builds in your fork, Guardian respects that:

| Variable in your fork | Value | What Guardian does |
|---|---|---|
| `SCHEDULED_BUILD` | `false` | Does not start the monthly build. |
| `SCHEDULED_SYNC` | `false` | Does not build just because the main project has updates. |

Leave these unset (the normal setup) and Guardian behaves as described above. A build you start yourself, from GitHub or with **Schedule a build**, always runs, whatever these say.

## Privacy and access

### What Guardian never does

- It never changes your code, files, branches or secrets.
- It never sees your Apple keys or your GitHub token. They stay in your fork's secrets.
- It never runs on a loop or hammers GitHub. Each repo gets one check a week, plus a few follow-up checks while a build is running.

### What Guardian can access

Guardian is a GitHub App. You choose which repos it can see, and you can remove it at any time from GitHub under **Settings › Applications › Installed GitHub Apps**. It asks for:

| Permission | Why |
|---|---|
| Actions: read and write | See your build runs, turn the build workflow back on, start a build, and retry a build that never got a Mac. |
| Variables: read | Read `SCHEDULED_BUILD` and `SCHEDULED_SYNC` so Guardian follows your choices. |
| Metadata: read | Required by GitHub for every App. Lets Guardian see the repo's name and that it is a fork. |

Guardian acts on forks of Trio, Loop and LoopFollow. A fork of any other app waits for a person to review it first, and a repo that isn't a fork is ignored.

### Signing in

Signing in tells Guardian only who you are and which repos you can reach through it. Guardian then throws GitHub's sign-in token away. It keeps nothing but a signed cookie that expires after 12 hours, and you only ever see repos you can reach yourself.

<p align="center"><img src="docs/images/home.png" alt="The Guardian home page with a Set up with GitHub button." width="800"></p>

## Questions and problems

Guardian is a free community project, run by one volunteer. It is not affiliated with Trio, Loop, LoopFollow, Apple or GitHub, so please don't ask those projects about it.

- **Something looks wrong with Guardian:** [open an issue](https://github.com/mkitchingh/os-aid-guardian/issues). Include your repo's name and what your Guardian page says. Never paste secrets, tokens or certificates.
- **Your build itself fails:** the alert email says why and how to fix it. For anything beyond that, the app's own community (Trio, Loop or LoopFollow) is the best place to ask.
- **To stop using Guardian:** uninstall the app on GitHub. It loses access straight away.

---

## Technical details

The rest of this page is for people who want to know how it works or run their own copy. Day-to-day running of the hosted service is in [docs/OPERATIONS.md](docs/OPERATIONS.md).

### How it is built

Guardian runs entirely on the Cloudflare Workers free plan.

- **One Durable Object per repo** (`RepoGuardian`, named by GitHub repo ID) holds that repo's state and wakes itself with an alarm, for its weekly check, a scheduled build, or a follow-up while a build runs. There is no central loop to fall behind.
- **D1** keeps a directory of repos, an event log, and the runner wait times.
- **Enrollment follows GitHub's install events.** The App's webhook tells Guardian the moment someone installs it or adds or removes a repo. Each new repo is looked at once: a Trio, Loop or LoopFollow fork is protected straight away, any other fork waits for the operator to approve it, and anything else is ignored. A large install is worked through a few repos at a time so no single request runs long. The operator gets one email per new protected repo and one per repo waiting for approval.
- **An hourly cron sweep** is the safety net. It finishes any repos still waiting to be looked at, walks a couple of installations each hour to catch a missed webhook or a removed repo, and wakes any repo whose alarm is overdue. Each repo normally runs on its own timer.
- **Email** goes out through the Workers `send_email` binding from a Cloudflare sending domain.
- **A GitHub Actions watchdog** checks `/status` every hour from outside Cloudflare. It fails, which emails the repo owner, if the sweep stops or falls behind, a repo needs attention, or sign-in or email is not configured.

Apps are recognized by the upstream repo ID of the fork, not its name:

| App | Upstream | Workflow | Fork's scheduled time (UTC) | Guardian checks |
|---|---|---|---|---|
| Trio | `nightscout/Trio` | `build_trio.yml` | Sunday 06:43 | Sunday 08:43 |
| Loop | `LoopKit/LoopWorkspace` | `build_loop.yml` | Sunday 07:33 | Sunday 09:33 |
| LoopFollow | `loopandlearn/LoopFollow` | `build_LoopFollow.yml` | Sunday 10:17 | Sunday 12:17 |

Each repo's check is shifted by a stable 0 to 30 minutes so checks spread out. The check time is fixed relative to the fork's own schedule on purpose: it has to come after the fork's run, within the 6-hour lookback, or Guardian could start a duplicate build.

### Decision rules

- A run created in the last 6 hours on the default branch is followed, not duplicated.
- A run counts as built only when its `Build` job succeeded.
- When a build fails, Guardian downloads only the last 256 KB of the failed job's log to find the reason. Nothing from the log is stored except the one error line.
- "Never got a runner" means every failed job is a macOS job with no runner and no steps. Only that is retried, with `rerun-failed-jobs`: 3 times for the weekly check, 8 times for a scheduled build.
- A dispatch is sent once. If the new run cannot be found afterwards, Guardian raises an alert instead of sending a second one.
- A run still going after 10 hours is flagged as stuck.
- Lost access (401, 403, 404) is flagged and rechecked every 6 hours.
- An alert email is keyed by the problem. The same key is never sent twice in a row, and it resets once the repo is healthy again.

Every action is logged as an event with a link to the run.

### Pages and endpoints

- `/` is the home page. The **Set up with GitHub** button appears only when `SIGNUP_OPEN` is `true`.
- `/apps` is the signed-in **Your apps** page. Sign-in uses the GitHub App's own user sign-in. The session is an HMAC-signed cookie whose key is derived from the App private key, and it lists only enrolled repos the person can reach through the App. GitHub's user token is revoked straight after sign-in. Every form post checks the request's origin.
- `/admin` is the operator page, behind Cloudflare Access, with the Access token verified again in the Worker. It shows totals, the approval queue, and a searchable, paged table of every repo. Each repo has its own page with its events, where the operator can set its alert address, send a test email and run a check. `/admin/setup` shows the webhook URL and secret, the Setup URL, and how many of Cloudflare's 200 alert addresses are used.
- `/setup` is the GitHub App's Setup URL. After installing, people are signed in and land on a welcome screen that waits for their repos to appear.
- `POST /github/webhook` receives the GitHub App's events. Each delivery's signature is checked against a secret derived from the App private key.
- `GET /health` returns `ok`.
- `GET /status` returns service health and counts only: no repo names or owners. It also reports whether sign-in and email are configured.

### Modes

`MODE` in `wrangler.toml` is `live` (the hosted service) or `dry` (log what would happen, change nothing, send no email). Dry is useful when testing a copy of your own.

### Code layout

| Path | What it is |
|---|---|
| `src/engine.ts` | The per-repo decision engine: weekly check, scheduled builds, following runs, retries. No I/O of its own. |
| `src/decide.ts` | Pure rules: classifying a run, whether a build is due, retry timings. |
| `src/guardian.ts` | The `RepoGuardian` Durable Object: timers, storage, alert emails. |
| `src/index.ts` | The Worker: pages, sign-in, admin, status, the webhook and the hourly sweep. |
| `src/enroll.ts` | Who gets in: install events, the approval queue, and the hourly catch-up. |
| `src/github.ts` | The GitHub App client: JWT, installation tokens, the API calls Guardian uses. |
| `src/pages.ts`, `src/admin.ts` | The public, signed-in and admin pages. |
| `src/auth.ts`, `src/session.ts`, `src/access.ts` | Sign in with GitHub, signed cookies, and the Cloudflare Access check. |
| `src/notify.ts` | When to email and what the emails say. |
| `src/alerts.ts` | Self-service alert addresses, verified through Cloudflare. |
| `src/failure.ts` | Works out why a build failed from its log. |
| `migrations/` | D1 schema. |
| `test/` | Unit tests for all of the above. |

### Running your own copy

1. Create a GitHub App with the permissions above. Set its callback URL to `https://<your host>/auth/callback` and its Setup URL to `https://<your host>/setup` (tick Redirect on update), generate a private key, and install it on your fork. Once deployed, open `/admin/setup` and copy the webhook URL and secret into the App's webhook settings, and subscribe it to installation events (they are sent by default).
2. Put the App ID and client ID in `wrangler.toml`, and your host in its `routes`.
3. Add repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` and an Actions environment named `production`. The token needs Workers (Admin), D1 (Edit) and Workers Observability (Edit) on the account, plus Workers Routes (Edit), DNS (Edit) and Zone (Read) on your zone.
4. Set the Worker secrets with `npx wrangler secret put NAME`: `GITHUB_APP_PRIVATE_KEY`, `GITHUB_CLIENT_SECRET`, and `ENROLL_ALLOWLIST` (comma-separated `owner/repo` names) until you open signup. Add them as secrets, never as plain variables: plain variables that are not in `wrangler.toml` are removed on every deploy.
5. For email, onboard a sending domain in Cloudflare Email Service and change the sender in `wrangler.toml` and `src/notify.ts`. On the Workers free plan, alerts can only go to verified destination addresses in your account. To let people add and verify their own address, create an API token with **Account, Email Routing Addresses, Edit** and add the Worker secrets `CF_EMAIL_TOKEN` and `CF_ACCOUNT_ID`.
6. For the admin page, protect `/admin` with a Cloudflare Access application and set the secrets `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ADMIN_EMAILS`.
7. Merge to `main`. The deploy workflow creates the database, applies migrations and deploys.
8. Set the repository variable `GUARDIAN_STATUS_URL` to your `/status` URL to turn on the watchdog.

### Development

```
npm ci
npm test
npm run typecheck
npx wrangler deploy --dry-run --outdir dist
```

## License

MIT
