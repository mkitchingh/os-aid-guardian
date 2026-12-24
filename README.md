# OS-AID Guardian

OS-AID Guardian builds your DIY diabetes app every week when a build is due, so you get a new TestFlight build before the old one expires.

It works with your own fork of **Trio**, **Loop**, **LoopFollow** or **LoopCaregiver** that you build with GitHub Actions (Browser Build). It's free.

**Website:** [guardian.mkitchin.com](https://guardian.mkitchin.com)

<p align="center"><img src="docs/images/apps.png" alt="The Your apps page, with a card for each app showing its status, the last TestFlight build, when the app expires, and buttons to check now, pause, or build as soon as possible." width="800"></p>

## Why it exists

As of Trio 1.1.0, automatic builds have been removed, so the app only gets built when someone starts the build by hand.

In older versions of Trio and in Loop, LoopFollow and LoopCaregiver the build workflow is supposed to run every week, pull in updates, and build once a month so the app doesn't expire. But GitHub often:

- turns the workflow off,
- skips the scheduled run, or
- can't find a Mac to build on.

Nothing tells you when a build didn't happen. You find out when the app stops opening. Guardian checks every week and starts the build when one is due.

## Getting started

1. Go to [guardian.mkitchin.com](https://guardian.mkitchin.com) and press **Protect my app**. (To only see why a build failed first, press **Check why my build failed**. Guardian changes nothing until you turn on protection.)
2. On GitHub, choose **Only select repositories** and pick your Trio, Loop, LoopFollow or LoopCaregiver fork. Guardian only sees the repos you pick.
3. GitHub sends you back to your Guardian page. Your fork is protected right away, and Guardian checks it once a week from then on.
4. Add an alert email on that page. Cloudflare, which runs Guardian, will email you a link to confirm the address.

Right after you add a repo, Guardian looks at its recent builds. If the last one failed, your page says why, and you get the failure email once your alert address is confirmed. If a build is running, Guardian follows it. This first look only reads your builds. It doesn't start anything.

Guardian looks again the same way each time you sign in, so your page shows your latest build, including one you started yourself, and a problem a later build already fixed is cleared.

Forks of other apps have to be reviewed before Guardian does anything with them.

You don't need a terminal or anything installed. It all happens on GitHub and the Guardian website.

<p align="center"><img src="docs/images/home.png" alt="The Guardian home page with Check why my build failed and Protect my app buttons." width="800"></p>

## What Guardian does every week

Every Sunday morning, a few minutes after the app's usual build time, Guardian checks your fork:

1. **If a build already ran**, Guardian follows it until it finishes and does nothing else.
2. **If a build is due**, Guardian starts one, turning the workflow back on first if GitHub turned it off. A build is due when:
   - it's the monthly build week (the 8th to the 14th), or
   - the main project has updates your fork doesn't have yet, or
   - your last successful build is more than 35 days old.
3. **If GitHub couldn't find a Mac**, Guardian tries again. Overnight US time (about 10 PM to 7 AM US Central), when GitHub most often has a Mac free, the next try starts about 8 to 12 minutes later, all night, for every build. In the day it tries again after 30 minutes, then 1 hour, then 2 hours, and emails you if all of them fail. A build you asked for, or one for an app that expires within 10 days, gets up to 9 tries in the day. An app that expires within 10 days also gets a new round within a few hours, aimed at the hours when builds have most often gotten a Mac lately, until one lands.
4. **If the build itself fails** (an expired certificate, for example), Guardian doesn't retry. Someone has to fix it, so it emails you. A build that was cancelled on GitHub, by you or by a newer run, isn't a failure: Guardian doesn't email about it or restart it.

If your app expires within 10 days, or expired in the last two weeks, Guardian doesn't wait for Sunday. It starts a build as soon as it sees that, when you sign up or sign in, or at its next look, unless a build is already running or the last build failed for a reason someone has to fix.

### If your build workflow has no schedule

As of Trio 1.1.0, the build workflow has no schedule. Guardian reads your build workflow each week, and when it has no schedule, Guardian starts the build itself when one is due. If you already built that week by hand, it skips the monthly build.

### If your fork still has its own schedule

Older versions of Trio, and Loop, LoopFollow and LoopCaregiver for now, have a weekly schedule in their build workflow. If that workflow is on and its run hasn't started yet, Guardian waits up to two hours for it, because GitHub sometimes starts scheduled runs late, and only steps in if it doesn't run.

Your apps page says when this applies, with a **Turn off** link. With it off, Guardian doesn't start builds for that app but still emails you before the app expires.

## Your apps page

Sign in with GitHub at [guardian.mkitchin.com](https://guardian.mkitchin.com) to see the apps Guardian is looking after for you. Each app has a card with:

- **Its status**: protected, building now, needs a look, or paused. If something needs you, the card tells you what.
- **Three dates**: your last TestFlight build, about when that build expires (TestFlight builds last 90 days), and your next monthly build.
- **Check now**, which runs Guardian's check immediately. After a failed build, this button says **I fixed it, try again** and starts a new build. When GitHub had no Mac or the app is close to expiring, it says **Build now** and starts a build. While a build is running, this button isn't shown, because Guardian's next try picks up any fix by itself.
- **Pause**, which stops Guardian for that app until you press **Resume**.
- **Build as soon as possible**, for when you need a build (see below).

### Build as soon as possible

Manual builds often fail because GitHub can't find a free Mac. Press **Build as soon as possible** and Guardian takes it from there:

- Guardian tries when GitHub is most likely to have a Mac free: overnight US time, from about 10 PM to 7 AM US Central. If you press it during those hours, the first try starts right away. Otherwise it starts that night.
- Tries run one after another. When a try doesn't get a Mac, the next one starts about 8 to 12 minutes later, all night. If Guardian was already retrying a build when you pressed it, that build becomes your first try once the overnight window opens.
- If the build doesn't land by morning, you get one email saying so, and Guardian tries again the next night, every night, until it lands.
- It stops when a build reaches TestFlight (even one you started yourself), when a build gets a Mac and fails for a real reason (the alert email tells you what to fix), when you press **Stop trying**, or after 14 nights.

Guardian also records how long each build waited for a Mac. It keeps only the hour, the weekday and the wait time, not which repo it was.

## Email alerts

Guardian emails you when you need to do something:

- a build failed,
- GitHub could not find a Mac after all retries,
- a build has been stuck for more than 10 hours,
- Guardian started a build but could not confirm it began,
- Guardian lost access to your repo, or the repo was renamed, archived or disabled,
- your TestFlight build is 30 days from expiring with no new build, and again at 20 and 10 days.

You get **one** email per problem, saying what happened and what to do, and never two about the same failed build. There are no repeat reminders.

If you'd like, you can also get a short note every Sunday saying all is well. It's off unless you turn it on from your apps page.

When a build fails, the email gives the most likely cause and how to fix it, lists any other problems found in the same build, and names the secret to fix when the log points to one. Each email also explains the words it uses, with the full list at guardian.mkitchin.com/words.

When Guardian had to start a build itself and it reached TestFlight, you also get one email saying what Guardian did. Builds your fork runs on its own don't send email.

If Guardian started a build to pull in your app's updates and the build worked but your fork still doesn't have them, that email says so. This usually means your GH_PAT secret is missing the workflow permission. Until you fix it and press **Check now**, Guardian won't rebuild every week just for those updates.

If a build's log shows your GH_PAT secret has the repo permission but not workflow, the success or failure email adds a short note on how to fix it, and your page shows it too. Without workflow, your fork won't pick up new versions of your app on its own.

Emails come from `guardian@notify.mkitchin.com`.

### Your alert address

Set it on your Guardian page. It's used for all your apps. Guardian runs on Cloudflare's free plan, which can only send to addresses that have been confirmed with Cloudflare, so Cloudflare will email a confirmation link to any new address. After you click it, press **I've verified it**, or wait and Guardian will pick it up within the hour. If something went wrong before your address was set up, Guardian sends that email once it is. You can change the address or turn alerts off on the same page. When no app uses an address any more, Guardian removes it from Cloudflare.

### When a build fails

If the build itself fails, Guardian reads the end of the run's log. The email tells you which step failed, the most likely reason, the error line from the log, how to fix it, and links to the run. Your Guardian page shows the reason too.

It recognizes the errors listed in [TrioDocs](https://triodocs.org/install/build/browser/browser-build-errors/), [LoopDocs](https://loopkit.github.io/loopdocs/browser/bb-errors/) and the [LoopFollow docs](https://loopfollowdocs.org/build/lf-browser-build), plus the App Group step in the [Trio 1.1.0 release notes](https://github.com/nightscout/Trio/releases/tag/v1.1.0). The causes and fixes come from those pages.

| What the log shows | Most likely reason | From |
|---|---|---|
| `usernotifications.time-sensitive` entitlement | Time Sensitive Notifications is off for the Trio identifier (needed from Trio 0.8.4.3) | TrioDocs |
| The Trio App Group is missing from the watch identifiers | Trio 1.1.0's watch app needs the App Group on Trio Watch App and Trio Watch Complication | Trio 1.1.0 release notes |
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
| Accept the latest developer program license agreement | Apple has a new agreement waiting to be accepted; the secrets are fine | Validate Secrets step |
| A `FASTLANE_*` secret reported as wrong | Often an unsigned Apple agreement or expired card, otherwise the secret | LoopDocs |
| A Validate secrets job failed | A secret is wrong; the run's annotation names it | LoopDocs |
| The build ran past GitHub's time limit | A slow GitHub Mac; nothing to fix, try again | GitHub |
| The run was cancelled before it finished | Cancelled by a person or a newer run | GitHub |

If GitHub never gives the build a Mac, Guardian doesn't count that as a failed build. It retries (see Decision rules) and only emails you if all the retries fail.

If Guardian doesn't recognize the error, the email still names the failed step, quotes the last error line, and links to the LoopDocs errors page. GitHub replaces secret values in logs with `***`, so they can't end up in an email.

## Your fork's own settings still apply

If you've turned off automatic updates or monthly builds in your fork, Guardian follows that:

| Variable in your fork | Value | What Guardian does |
|---|---|---|
| `SCHEDULED_BUILD` | `false` | Does not start the monthly build. |
| `SCHEDULED_SYNC` | `false` | Does not build just because the main project has updates. |

If they aren't set (the normal setup), Guardian works as described above. A build you start yourself, on GitHub or with **Build as soon as possible**, always runs regardless of these.

## Privacy and access

### What Guardian never does

- It never changes your code, files, branches or secrets.
- It never sees your Apple keys or your GitHub token. They stay in your fork's secrets.
- It doesn't poll GitHub constantly. Each repo gets one check a week, plus a few more while a build is running.

### What Guardian can access

Guardian is a GitHub App. You choose which repos it can see, and you can remove it at any time on GitHub under **Settings › Applications › Installed GitHub Apps**. It needs these permissions:

| Permission | Why |
|---|---|
| Actions: read and write | See your build runs, turn the build workflow back on, start a build, and retry a build that never got a Mac. |
| Variables: read | Read `SCHEDULED_BUILD` and `SCHEDULED_SYNC` so Guardian follows your choices. |
| Metadata: read | Required by GitHub for every App. Lets Guardian see the repo's name and that it is a fork. |

Guardian works with forks of Trio, Loop, LoopFollow and LoopCaregiver. LoopCaregiver builds from its dev branch, which is the default branch of its forks. Forks of other apps have to be reviewed first, and repos that aren't forks are ignored.

### Signing in

Signing in only tells Guardian who you are and which repos you have access to through it. Guardian then discards GitHub's sign-in token and keeps only a signed cookie that expires after 12 hours. You only ever see repos you have access to yourself.

## Questions and problems

Guardian is a free community project.

- **For questions or help,** tag [Matthew Kitchin](https://www.facebook.com/matthewkitchin) in any OS-AID Facebook group (Trio, Loop and others), or tag [@mk_3000_](https://discord.com/users/294478657194295298) in the app's Discord.
- **If something looks wrong with Guardian,** [open an issue](https://github.com/mkitchingh/os-aid-guardian/issues).
- **To stop using Guardian,** uninstall the app on GitHub. It loses access immediately.

---

## Technical details

The rest of this page covers how Guardian works and how to run your own copy. Notes on running the hosted service are in [docs/OPERATIONS.md](docs/OPERATIONS.md).

### How it is built

Guardian runs entirely on the Cloudflare Workers free plan.

- **One Durable Object per repo** (`RepoGuardian`, named by GitHub repo ID) holds that repo's state and wakes itself with an alarm for its weekly check, the next try of a build someone asked for, or a follow-up while a build runs. There's no central loop that can fall behind.
- **D1** keeps a directory of repos, an event log, and the runner wait times.
- **Enrollment follows GitHub's install events.** The App's webhook tells Guardian when someone installs it or adds or removes a repo. Each new repo is checked once: a Trio, Loop, LoopFollow or LoopCaregiver fork is protected right away, a fork of something else that has one of their build workflows (a variant of one of the apps) waits for the operator to approve it, and anything else is ignored. Large installs are processed a few repos at a time so no single request runs long. The operator gets an email for each new protected repo and each repo waiting for approval.
- **An hourly cron sweep** is a backup. It finishes any repos still waiting to be checked, goes through a couple of installations each hour to catch missed webhooks or removed repos, and wakes any repo whose alarm is overdue. Normally each repo runs on its own timer.
- **Email** goes out through the Workers `send_email` binding from a Cloudflare sending domain.
- **A GitHub Actions watchdog** checks `/status` every hour from outside Cloudflare. It fails, and GitHub emails the repo owner, if the sweep stops or falls behind, or if sign-in or email isn't configured. Repos that need attention are only noted, because their owners get their own email.

Apps are recognized by the upstream repo ID of the fork, not its name:

| App | Upstream | Workflow | Fork's scheduled time (UTC) | Guardian checks |
|---|---|---|---|---|
| Trio | `nightscout/Trio` | `build_trio.yml` | Sunday 06:43 | Sunday 06:48 |
| Loop | `LoopKit/LoopWorkspace` | `build_loop.yml` | Sunday 07:33 | Sunday 07:38 |
| LoopFollow | `loopandlearn/LoopFollow` | `build_LoopFollow.yml` | Sunday 10:17 | Sunday 10:22 |

Each repo's check is offset by 0 to 10 minutes (always the same for that repo) so checks are spread out. The check time is tied to the fork's own schedule on purpose. If the workflow is off, the fork's own run can't start, so Guardian goes ahead. If the workflow is on, Guardian waits until two hours after the fork's time before starting anything, so it never starts a duplicate of a late scheduled run. If the workflow file has no schedule (read from the public copy of the file on the default branch, so no extra permission is needed), there is no run to wait for, and Guardian goes ahead at its check time.

### Decision rules

- A run created in the last 6 hours on the default branch is followed, not duplicated.
- For a fork with no schedule, the monthly build is skipped if a build reached TestFlight in the last 6 days.
- A run counts as built only when its `Build` job succeeded. To find the last build that reached TestFlight, Guardian reads the successful runs of the build workflow on any branch (for Loop, also the older `build_loop_auto.yml` some forks have), newest first, and dates the build by when its `Build` job finished. A run's last-updated time isn't used, because GitHub changes it long after the run.
- When a build fails, Guardian downloads the end of the failed job's log (up to the last 4 MB) to find the reason. Nothing from the log is stored except the one error line.
- "Never got a runner" means every failed job is a macOS job with no runner and no steps. The "Explain a missing runner" job in newer Trio and Loop versions is ignored here, since it fails on purpose when the build gets no Mac. Only that is retried, with `rerun-failed-jobs`: every 8 to 12 minutes overnight for every build; in the day 3 times for the weekly check, and 8 times for a build someone asked for or an app close to expiring.
- A run that was cancelled with no job failing on its own (stopped by a person, or replaced by a newer run) isn't a failure and isn't restarted.
- A run deleted on GitHub while Guardian follows it is dropped, and Guardian picks up any build that landed since.
- A dispatch is sent once. If the new run cannot be found afterwards, Guardian raises an alert instead of sending a second one.
- A run still going after 10 hours is flagged as stuck.
- Lost access (401, 403, 404) is flagged and rechecked every 6 hours.
- An alert email is keyed by the problem. The same key is never sent twice in a row, and it resets once the repo is healthy again. A failed build is never emailed about twice, even after a healthy spell.

Every action is logged as an event with a link to the run.

### Pages and endpoints

- `/` is the home page. The **Check why my build failed** and **Protect my app** buttons appear only when `SIGNUP_OPEN` is `true`. `/check` and `/start` are where they lead.
- `/apps` is the signed-in **Your apps** page. Sign-in uses the GitHub App's own user sign-in. The session is an HMAC-signed cookie whose key is derived from the App private key, and it lists only enrolled repos the person can reach through the App. GitHub's user token is revoked right after sign-in. Every form post checks the request's origin.
- `/admin` is the operator page, behind Cloudflare Access, with the Access token verified again in the Worker. It shows totals, the approval queue, and a searchable, paged table of every repo. Each repo has its own page with its events, where the operator can set its alert address, send a test email or a one-off message, and run a check. `/admin/setup` shows the webhook URL and secret, the Setup URL, and how many of Cloudflare's 200 alert addresses are used.
- `/setup` is the GitHub App's Setup URL. After installing, people are signed in and land on a welcome screen that waits for their repos to appear.
- `POST /github/webhook` receives the GitHub App's events. Each delivery's signature is checked against a secret derived from the App private key.
- `GET /health` returns `ok`.
- `GET /status` returns service health and counts only: no repo names or owners. It also reports whether sign-in and email are configured.

### Modes

`MODE` in `wrangler.toml` is `live` (the hosted service) or `dry`, which logs what would happen without changing anything or sending email. Dry mode is useful for testing your own copy.

### Code layout

| Path | What it is |
|---|---|
| `src/engine.ts` | The per-repo decision engine: weekly check, builds someone asked for, following runs, retries. No I/O of its own. |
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

[MIT](LICENSE)
