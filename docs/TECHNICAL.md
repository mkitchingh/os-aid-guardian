# OS-AID Guardian: technical details

How Guardian is built and how it decides what to do. For what it does and how to use it, see the [README](../README.md). Notes on running the hosted service are in [OPERATIONS.md](OPERATIONS.md).

## How it is built

Guardian runs entirely on the Cloudflare Workers free plan.

- **One Durable Object per repo** (`RepoGuardian`, named by GitHub repo ID) holds that repo's state and wakes itself with an alarm for its weekly check, the next try of a build, or a follow-up while a build runs. There's no central loop that can fall behind.
- **D1** keeps a directory of repos, an event log, and how long builds waited for a Mac. Only the hour, the weekday and the wait are kept, not which repo it was.
- **Enrollment follows GitHub's install events.** The App's webhook tells Guardian when someone installs it or adds or removes a repo. A Trio, Loop, LoopFollow or LoopCaregiver fork is protected right away. A fork of something else with one of their build workflows waits for the operator to approve it, and anything else is ignored. Apps are recognized by the upstream repo ID of the fork, not its name.
- **An hourly sweep** is a backup. It finishes any repos still waiting to be looked at, catches missed webhooks or removed repos, and wakes any repo whose alarm is overdue.
- **Email** goes out through the Workers `send_email` binding. On the free plan it can only go to addresses verified in Cloudflare, so a new alert address gets a confirmation link from Cloudflare first.
- **A GitHub Actions watchdog** checks `/status` every hour from outside Cloudflare and fails if the sweep stops or falls behind, or if sign-in or email isn't configured.

## When Guardian checks

| App | Upstream | Workflow | Fork's scheduled time (UTC) | Guardian checks |
|---|---|---|---|---|
| Trio | `nightscout/Trio` | `build_trio.yml` | Sunday 06:43 | Sunday 06:48 |
| Loop | `LoopKit/LoopWorkspace` | `build_loop.yml` | Sunday 07:33 | Sunday 07:38 |
| LoopFollow | `loopandlearn/LoopFollow` | `build_LoopFollow.yml` | Sunday 10:17 | Sunday 10:22 |
| LoopCaregiver | `LoopKit/LoopCaregiver` | `build_loopcaregiver.yml` | Sunday 13:33 | Sunday 13:38 |

Each repo's check is offset by a few minutes, always the same for that repo, so checks are spread out. If the fork's workflow is on and has a schedule, Guardian waits a while for the fork's own run before starting anything, so it never starts a duplicate of a late scheduled run. If the workflow is off, or the file has no schedule (read from the public copy on the default branch), there's no run to wait for.

## Decision rules

- A recent run on the default branch is followed, not duplicated.
- A build is due in the monthly build week (the 8th to the 14th), when upstream has commits the fork doesn't, or when the last build is more than 35 days old. `SCHEDULED_BUILD` and `SCHEDULED_SYNC` set to `false` in the fork are honored.
- A run counts as built only when its `Build` job succeeded. To find the last build that reached TestFlight, Guardian reads the successful runs of the build workflow on any branch (for Loop, also the older `build_loop_auto.yml`), and dates the build by when its `Build` job finished. A run's last-updated time isn't used, because GitHub changes it long after the run.
- "Never got a Mac" means every failed job is a macOS job with no runner and no steps. The "Explain a missing runner" job in newer Trio and Loop versions is ignored, since it fails on purpose when the build gets no Mac. Only these runs are retried, with `rerun-failed-jobs`: a few minutes apart overnight US time, and a few times, spread out, in the day. Builds someone asked for and apps close to expiring get more tries. Restarts are spaced at random and limited per day, so Guardian never hammers GitHub.
- Before each retry, Guardian checks whether a newer build already reached TestFlight, and stops if one did.
- When a build fails for a real reason, Guardian reads the end of the failed job's log to find why. Only the error line is stored. A failed build isn't retried. A new one starts when the person says they fixed it, or at a later weekly check when a build is due.
- A run cancelled with no job failing on its own isn't a failure and isn't restarted. A run deleted on GitHub is dropped.
- A build is started once. If the new run can't be found afterwards, Guardian raises an alert instead of starting a second one.
- A run still going after 10 hours is flagged as stuck. Lost access is flagged and checked again every few hours.
- One email per problem, never twice about the same failed build. An app nearing expiry gets a note at 30, 20 and 10 days.

Every action is logged as an event with a link to the run.

## Pages and endpoints

- `/` is the home page. `/check` and `/start` are where its two buttons lead.
- `/apps` is the signed-in page. Sign-in uses the GitHub App's own user sign-in. The session is a signed cookie that expires after 12 hours and lists only enrolled repos the person can reach through the App. GitHub's user token is revoked right after sign-in. Every form post checks the request's origin.
- `/admin` is the operator page, behind Cloudflare Access, with the Access token verified again in the Worker.
- `/setup` is the GitHub App's Setup URL.
- `POST /github/webhook` receives the GitHub App's events. Each delivery's signature is checked.
- `GET /health` returns `ok`. `GET /status` returns service health and counts only, no repo names or owners.

## Code layout

| Path | What it is |
|---|---|
| `src/engine.ts` | The per-repo engine: the weekly check, following runs, retries, and the read-only looks. |
| `src/rules.ts` | The timing and retry rules, as plain functions of a repo's state and the time. |
| `src/state.ts` | The shape of a repo's state and the GitHub calls the engine makes. |
| `src/outcomes.ts` | Every outcome a repo can have, and what each one means to the rest of Guardian. |
| `src/decide.ts` | Classifying a run, and whether a build is due. |
| `src/failure.ts` | Works out why a build failed from its log. |
| `src/guardian.ts` | The `RepoGuardian` Durable Object: timers, storage, alert emails. |
| `src/index.ts` | The Worker: pages, sign-in, admin, status, the webhook and the hourly sweep. |
| `src/enroll.ts` | Who gets in: install events, the approval queue, and the hourly catch-up. |
| `src/github.ts` | The GitHub App client. |
| `src/notify.ts` | When to email and what the emails say. |
| `src/alerts.ts` | Self-service alert addresses, verified through Cloudflare. |
| `src/pages.ts`, `src/admin.ts` | The public, signed-in and admin pages. |
| `src/auth.ts`, `src/session.ts`, `src/access.ts` | Sign in with GitHub, signed cookies, and the Cloudflare Access check. |
| `migrations/` | D1 schema. |
| `test/` | Tests for all of the above. |

## Development

```
npm ci
npm test
npm run typecheck
```

## License

[MIT](../LICENSE)
