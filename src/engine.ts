// The per-repo state machine: one wake of a repo's timer, the read-only
// looks, and the GitHub actions they lead to. Pure logic over a small client
// interface (see state.ts), so it can be tested without Cloudflare or GitHub.
// The timing and retry rules it applies are in rules.ts.

import { appByKey, type AppConfig } from "./apps";
import { SETUP_STEPS } from "./setup";
import { buildDue, classifyRun, daysLeft, expiryWords, gotMac, hasSchedule, recentRun, runStartedAt, uploadTime, type DueReason, type ForkSettings } from "./decide";
import { explainFailure, failedStep, failureSummary, RULES_VERSION, withoutScripts } from "./failure";
import { GitHubError, type Job, type Run, type Workflow } from "./github";
import { BUILD_ON_CHECK, FIXED_BY_A_BUILD } from "./outcomes";
import {
  adoptForAsap,
  ASAP_MAX_NIGHTS,
  ASAP_TRY_LENGTH,
  capWait,
  DAILY_RESTART_CAP,
  migrateScheduled,
  nearExpiry,
  nextTryAt,
  nextWake,
  nightRush,
  noMacGap,
  planNoMac,
  pushing,
  refreshSchedule,
  retryDelays,
  RUN_ATTEMPT_LIMIT,
  wantsAddIds,
  addIdsAt,
  startExpiringTries,
  holdForCheck,
} from "./rules";
import type { AddIdsResult, Client, Deps, GuardianEvent, OneShot, Phase, RepoState, SetupResult, TrackedRun } from "./state";
import { DAY, FORK_RUN_GRACE, HOUR, inNight, inRegularNight, lastWeekly, MINUTE, nextNightStart, nextWeekly, nightEnd } from "./time";
import { DEFAULTS } from "./settings";

// The app's own explanation is often an error line far above the end of the log
// (Trio 1.1.0 checks the App Group, then runs a certificate check that ends the log).
// Error lines from the whole log come first, then the last part of the log.
export function errorsFirst(log: string): string {
  const lines = withoutScripts(log).split("\n");
  const errors = lines.filter((l) => /##\[error\]|::error|\u274C|\[!\]|CONFLICT \(content\)/.test(l));
  return [...errors, ...lines.slice(-600)].join("\n");
}

export const TOKEN_NO_WORKFLOW = /The GH_PAT secret has repo \(but not workflow\) permissions/;
// 2: the warning only counts when the job printed it, not its script.
export const TOKEN_RULES = 2;

// A try that gets no Mac is cancelled by GitHub within about 15 minutes. Looking
// every few minutes starts the next one sooner, so a night holds more tries.
const ASAP_FOLLOW_EVERY = 5 * MINUTE;
const PUSH_FOLLOW_EVERY = 2 * MINUTE;
export const FOLLOW_EVERY = 15 * MINUTE;
export const takenOffDetail = (what: "repo" | "install") =>
  what === "install"
    ? "The OS-AID Guardian app was removed from this GitHub account, so Guardian stopped protecting this repo."
    : "This repo was taken off the OS-AID Guardian app on GitHub, so Guardian stopped protecting it.";

const NEW_RUN_LAG = 30 * MINUTE; // how long a new run may be missing from GitHub's API before it counts as deleted
// How far back, and how many successful runs, Guardian reads to find the last build that reached TestFlight.
const UPLOAD_LOOKBACK = 100 * DAY;
const UPLOAD_MAX_CHECKS = 15;
// Bump when the way the last upload is found changes, so every repo is looked at again.
export const UPLOAD_RULES = 4;
// A build queued or running longer than this is reported as stuck.
export const STUCK_AFTER = 10 * HOUR;
// A try that gets no Mac ends within about 15 minutes. Sometimes GitHub takes a
// restart but never queues its jobs, and the run then sits "queued" for good.
// Once a restart has shown no jobs for this long, Guardian starts a new run.
export const LOST_AFTER = 30 * MINUTE;
// Helper actions Guardian runs once and restarts until they get a Mac (see
// Engine.followOneShot): how often to look at one, how many tries for a Mac,
// and how long a queued run is followed.
const ONE_SHOT_FOLLOW_EVERY = 5 * MINUTE;
export const ONE_SHOT_TRIES = 12;
// A setup step the person pressed keeps trying this long instead: it has to get
// done, and each try costs little.
export const SETUP_TRY_FOR = DAY;
const ONE_SHOT_STUCK = 6 * HOUR;
// The Add Identifiers action (see Engine.addIdentifiers): its workflow and main job.
export const ADD_IDS_WORKFLOW = SETUP_STEPS.identifiers.workflow;
const ADD_IDS_JOB = "Add Identifiers";
// How long Guardian waits for someone else's next attempt on a run they've
// been restarting, once the last attempt has finished.
export const OTHERS_GRACE = 30 * MINUTE;
// At night every minute counts, so Guardian waits less before taking over.
export const OTHERS_GRACE_NIGHT = 10 * MINUTE;

export class Engine {
  events: GuardianEvent[] = [];

  constructor(private deps: Deps) {}

  private gap(now: number, s?: RepoState): number {
    return noMacGap(now, this.deps.random ?? Math.random, Boolean(s && pushing(s, now)));
  }

  // How soon to look at a run again while it's going.
  private followEvery(s: RepoState, r: TrackedRun, now: number): number {
    if (pushing(s, now)) return PUSH_FOLLOW_EVERY;
    return r.asap || nightRush(s, r, now) ? ASAP_FOLLOW_EVERY : FOLLOW_EVERY;
  }

  // Holds a restart back when this repo already had the daily cap of restarts.
  // Returns true when it was held, after setting when to look again.
  private capped(s: RepoState, now: number, hold: (at: number) => void): boolean {
    const at = capWait(s, now);
    if (at === null) {
      s.restarts!.push(now);
      return false;
    }
    hold(at);
    s.nextAt = at;
    // Said once per hold. The repo's outcome stays what it was: holding back
    // isn't a problem for the person, and the status and emails shouldn't change.
    if (s.capUntil !== at) this.log("daily_cap", `Guardian already restarted this build ${DAILY_RESTART_CAP} times in the last 24 hours, so it waits until ${new Date(at).toISOString()} before trying again, to stay well clear of GitHub's limits.`);
    s.capUntil = at;
    return true;
  }

  private log(kind: string, detail: string, runUrl?: string) {
    this.events.push({ kind, detail, runUrl });
  }

  // One wake of the repo's timer. Returns the updated state, including when to
  // wake next. Never throws for GitHub errors: they become events.
  async wake(input: RepoState, reason: "alarm" | "check_now"): Promise<RepoState> {
    const s: RepoState = structuredClone(input);
    const now = this.deps.now();
    s.justBuilt = undefined;
    s.asapMorning = undefined;
    // headsUp stays until its email goes out (it can wait out the signup grace).
    s.weeklyNoteDue = undefined;
    const app = appByKey(s.appKey);
    if (app) refreshSchedule(s, app, now);
    migrateScheduled(s, now);
    if (!app) {
      this.attention(s, "config", `Unknown app ${s.appKey}.`);
      s.nextAt = nextWeekly(now, s.check, s.offsetMinutes);
      return s;
    }
    // Setup help ends with the first build. A step the person started runs
    // even while protection is paused or only checking, and nothing else runs
    // alongside it.
    if (s.setup && s.lastUploadAt && !s.setup.current) s.setup = undefined;
    if (s.setup?.current) {
      if (now >= s.setup.current.nextAt - MINUTE) await this.setupWake(s);
      return s;
    }
    if (s.paused) {
      s.nextAt = nextWake(s, now);
      return s;
    }
    if (s.checkOnly) return this.checkOnlyLook(s);
    // Asked for a build ASAP while Guardian was already on one (also from before this rule).
    // Only at night: in the day the build's own retries carry on, and the overnight tries take over when the window opens.
    if (s.asap && s.run && !s.run.asap && !s.run.othersRetry && (s.phase === "following" || s.phase === "retry_wait") && inNight(now)) adoptForAsap(s, now);
    try {
      const gh = await this.deps.client(s.installationId);
      await this.fillMissingCause(s, app, gh);
      let acted = true;
      if (s.phase === "following" && s.run) {
        await this.follow(s, app, gh);
      } else if (s.phase === "retry_wait" && s.run) {
        if (now >= (s.run.retryAt ?? 0)) await this.retry(s, app, gh);
        else s.nextAt = s.run.retryAt ?? now + FOLLOW_EVERY;
      } else if (s.asap && now >= s.asap.nextAt - MINUTE && reason !== "check_now") {
        await this.runAsap(s, app, gh);
      } else if (s.scheduled && now >= s.scheduled.at - MINUTE && reason !== "check_now") {
        await this.runScheduled(s, app, gh);
      } else if (wantsAddIds(s) && now >= addIdsAt(s) - MINUTE && reason !== "check_now") {
        await this.addIdentifiers(s, gh);
        this.settle(s);
      } else if (reason === "check_now" || now >= s.nextAt - MINUTE) {
        await this.weeklyCheck(s, app, gh, reason === "check_now" ? now : s.nextAt, reason);
        if (reason === "alarm" && s.weeklyNote) s.weeklyNoteDue = true;
      } else {
        // Woken early (for example by the sweep): keep the existing schedule,
        // but never past the next try of a build the person asked for.
        acted = false;
        if (s.asap && s.phase !== "following" && s.phase !== "retry_wait") s.nextAt = Math.min(s.nextAt, Math.max(s.asap.nextAt, now));
      }
      if (acted) s.refusals = undefined;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404 && s.run && new RegExp(`/actions/runs/${s.run.id}(/|$)`).test(e.path)) {
        await this.runGone(s, app).catch((err) => this.handleError(s, err));
      } else {
        await this.handleError(s, e);
      }
    }
    return s;
  }

  // The run Guardian was following no longer exists on GitHub (someone
  // deleted it). Stop following it, and pick up any build that landed since.
  private async runGone(s: RepoState, app: AppConfig) {
    const tracked = s.run!;
    s.run = undefined;
    s.phase = "idle";
    s.lastOutcome = "not_due";
    this.log("run_gone", "The build Guardian was following was deleted on GitHub, so Guardian stopped following it.", tracked.url);
    const gh = await this.deps.client(s.installationId);
    const { landed } = await this.lookForUpload(s, app, gh, false);
    if (landed !== null && landed > (s.lastUploadAt ?? 0)) {
      s.lastUploadAt = landed;
      s.lastOutcome = "built";
      s.failure = undefined;
      this.log("newer_build", "A newer build reached TestFlight.");
      if (s.scheduled && s.scheduled.setAt < landed) s.scheduled = undefined;
      this.asapDoneIfLanded(s, landed);
    }
    this.expiringTries(s);
    this.settle(s);
  }

  // A build was asked for, but no run showed up on GitHub.
  private unconfirmed(s: RepoState) {
    this.attention(s, "dispatch_unconfirmed", "A build was requested but no new run appeared. Not resending, to avoid a duplicate.");
  }

  private attention(s: RepoState, kind: string, detail: string, runUrl?: string) {
    s.phase = "attention";
    s.lastOutcome = kind;
    this.log(kind, detail, runUrl);
  }

  private async handleError(s: RepoState, e: unknown) {
    const now = this.deps.now();
    if (e instanceof GitHubError && [401, 403, 404].includes(e.status)) {
      // The app was removed from the account: GitHub no longer hands out its token.
      if (e.status === 404 && /^\/app\/installations\/\d+\/access_tokens$/.test(e.path)) return this.takenOff(s, "install");
      const gh = await this.deps.client(s.installationId).catch(() => null);
      // Taken off the app on GitHub, whether or not GitHub's notice reached Guardian.
      if (gh && (await gh.grantsRepo?.(s.repoId).catch(() => null)) === false) return this.takenOff(s, "repo");
      // GitHub also answers 403 when it won't do one thing, such as starting a run
      // again that someone else already restarted. Only call access lost when the
      // repo itself can't be read.
      const canRead = gh ? await gh.getRepo(s.fullName).then(() => true, () => false) : false;
      if (canRead) {
        // Reading a public repo works even where Guardian may not change it, so a
        // readable repo doesn't mean the refusal will clear. Stop asking after a
        // few in a row (an admin setting): retrying every hour only annoys GitHub. The next weekly
        // check tries once more.
        s.refusals = (s.refusals ?? 0) + 1;
        const why = e.reason ? `: ${e.reason}` : "";
        if (s.refusals >= (this.deps.refusalsBeforeStop ?? DEFAULTS.refusalsBeforeStop)) {
          s.run = undefined;
          s.asap = undefined;
          s.scheduled = undefined;
          this.attention(s, "github_refused", `GitHub refused Guardian ${s.refusals === 1 ? "once" : `${s.refusals} times in a row`} (${e.status} on ${e.path})${why}. Guardian stopped retrying and will try once more at the next weekly check.`);
          s.nextAt = nextWeekly(now, s.check, s.offsetMinutes);
          return;
        }
        this.log("error", `GitHub refused one request (${e.status} on ${e.path})${why}. Trying again in an hour.`);
        s.nextAt = now + HOUR;
        return;
      }
      this.attention(s, "access_lost", `GitHub refused access (${e.status}). The App may have been removed from this repo.`);
      s.nextAt = now + 6 * HOUR;
      return;
    }
    this.log("error", e instanceof Error ? e.message : String(e));
    s.nextAt = now + (s.phase === "following" ? FOLLOW_EVERY : HOUR);
  }

  // The person took the repo off the app, or removed the app: nothing to do
  // here any more. The caller drops the repo; no email, they meant it.
  private takenOff(s: RepoState, what: "repo" | "install") {
    s.gone = what;
    s.run = undefined;
    s.asap = undefined;
    s.scheduled = undefined;
    this.log("taken_off", takenOffDetail(what));
  }

  private settle(s: RepoState) {
    s.nextAt = nextWake(s, this.deps.now());
  }

  // The next try of a build the person asked for. Outside the overnight
  // window it waits for tonight's.
  private async runAsap(s: RepoState, app: AppConfig, gh: Client) {
    const now = this.deps.now();
    const a = s.asap!;
    const { repo, wf, landed } = await this.lookForUpload(s, app, gh, true);
    if (landed) s.lastUploadAt = Math.max(s.lastUploadAt ?? 0, landed);
    if (s.lastUploadAt && s.lastUploadAt > a.setAt) {
      s.asap = undefined;
      this.log("asap_done", "A build reached TestFlight since you asked, so Guardian stopped trying.");
      return this.settle(s);
    }
    if (!inNight(now) || now + ASAP_TRY_LENGTH > nightEnd(now)) {
      a.nextAt = nextNightStart(now);
      return this.settle(s);
    }
    if (this.capped(s, now, (at) => { a.nextAt = at; })) return;
    if (a.tonight === 0 && a.tries > 0) this.log("asap_night", inRegularNight(now) ? `Starting tonight's tries for the build you asked for (night ${a.nights + 1}).` : "Trying the build you asked for again today, since GitHub is likely quiet.");
    a.tries += 1;
    a.tonight += 1;
    await this.start(s, gh, wf, repo.default_branch, "you asked for a build", true);
    if (s.run) {
      s.run.asap = true;
      s.nextAt = now + ASAP_FOLLOW_EVERY;
    }
  }

  // The build the person asked for got no Mac, and no try fits before the
  // overnight window ends: wrap up the night, or stop after two weeks.
  private asapNightOver(s: RepoState, runUrl: string) {
    const now = this.deps.now();
    const a = s.asap!;
    s.run = undefined;
    const tries = a.tonight;
    a.nights += 1;
    a.tonight = 0;
    if (a.nights >= ASAP_MAX_NIGHTS) {
      s.asap = undefined;
      this.attention(s, "asap_gave_up", `GitHub didn't give the build a Mac on any of ${ASAP_MAX_NIGHTS} nights (${a.tries} tries). Guardian stopped trying.`, runUrl);
      return this.settle(s);
    }
    a.nextAt = nextNightStart(now);
    s.phase = "idle";
    s.lastOutcome = "asap_waiting";
    s.asapMorning = { at: now, tries, nextAt: a.nextAt };
    this.log("asap_night_over", `No Mac all night (${tries} ${tries === 1 ? "try" : "tries"}). Guardian tries again tonight from ${new Date(a.nextAt).toISOString()}.`, runUrl);
    return this.settle(s);
  }

  // Another try Guardian set for itself (the app expires soon, or a quiet
  // holiday). Builds people scheduled became builds as soon as possible
  // (migrateScheduled runs first), so only Guardian's own tries get here.
  // Skipped if a build already landed in the last 6 hours or since it was set.
  private async runScheduled(s: RepoState, app: AppConfig, gh: Client) {
    const now = this.deps.now();
    const setAt = s.scheduled?.setAt ?? now;
    const autoReason = s.scheduled?.reason ?? "expiring_soon";
    s.scheduled = undefined;
    // A build may have landed since the last check, for example one the person started.
    const { repo, wf, landed } = await this.lookForUpload(s, app, gh, true);
    if (landed) s.lastUploadAt = Math.max(s.lastUploadAt ?? 0, landed);
    if (s.lastUploadAt && (now - s.lastUploadAt < 6 * HOUR || s.lastUploadAt > setAt)) {
      this.log("scheduled_skipped", "Guardian's extra try was skipped: a build already reached TestFlight.");
      return this.settle(s);
    }
    await this.start(s, gh, wf, repo.default_branch, autoReason);
  }

  private async weeklyCheck(s: RepoState, app: AppConfig, gh: Client, slotAt: number, reason: "alarm" | "check_now" = "alarm") {
    const now = this.deps.now();
    s.lastCheckAt = now;
    // "I fixed it, try again" after a failed build: the person wants a new
    // build, not another look at the one that failed.
    // The same goes for any problem a new build clears (no Mac, expiring).
    const fixedRetry = reason === "check_now" && s.phase === "attention" && BUILD_ON_CHECK.has(s.lastOutcome ?? "");
    // Each weekly check starts fresh. Anything still wrong is raised again.
    if (s.phase === "attention") s.phase = "idle";
    const repo = await gh.getRepo(s.fullName);
    if (repo.id !== s.repoId || repo.archived || repo.disabled) {
      this.attention(s, "repo_changed", "The repo was renamed, archived or disabled.");
      return this.settle(s);
    }
    const branch = repo.default_branch;
    await this.noteXcodeCloud(s, gh, branch);
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    await this.detectSchedule(s, app, gh, branch, wf);
    const runs = await gh.listRuns(s.fullName, wf.id, branch, 20);

    // A build may have landed that Guardian didn't follow, for example one the person started.
    const latest = await this.findLastUpload(s, app, gh, runs, wf.id);
    if (latest !== null && latest > (s.lastUploadAt ?? 0)) s.lastUploadAt = latest;

    // A run that failed but was started before the latest build reached
    // TestFlight has nothing left to do: don't follow it and restart it.
    const recent = recentRun(runs, branch, now);
    const superseded = recent?.status === "completed" && recent.conclusion !== "success" && Date.parse(recent.created_at) < (s.lastUploadAt ?? 0);
    if (recent && !superseded && !(fixedRetry && recent.status === "completed")) {
      this.log("found_recent_run", `A run started ${recent.event === "schedule" ? "by the fork's schedule" : "recently"} is being followed.`, recent.html_url);
      s.run = foundRun(recent, now);
      s.phase = "following";
      return this.follow(s, app, gh);
    }

    // While the workflow is on, the fork's own run can still start late, so
    // give it time. When GitHub has turned the workflow off, or the workflow
    // has no schedule, no run of its own is coming, so there is nothing to wait for.
    const forkSlot = lastWeekly(now, app.slot);
    if (reason !== "check_now" && !s.noSchedule && wf.state === "active" && now < forkSlot + FORK_RUN_GRACE) {
      s.nextAt = forkSlot + FORK_RUN_GRACE + s.offsetMinutes * MINUTE;
      this.log("waiting_for_fork", "Your fork's build workflow is on, so its own run may still start. Guardian will look again in a couple of hours.");
      return;
    }

    const settings = await this.readSettings(s, gh);
    let ahead: number | null = null;
    if (settings.scheduledSync !== "false" && !s.notFork) {
      try {
        ahead = await gh.upstreamAhead(s.fullName, branch, app.upstream.split("/")[0]!);
      } catch (e) {
        this.log("compare_failed", `Could not compare with upstream: ${e instanceof Error ? e.message : e}`);
      }
    }

    if (ahead === 0 || settings.scheduledSync === "false") s.syncBlocked = false;
    let due: DueReason | "fixed_retry" | null = buildDue({ slotAt, now, lastUploadAt: s.lastUploadAt, upstreamAhead: ahead, settings });
    // A build won't pull in the updates until the person fixes their token, so
    // don't rebuild every week for nothing. Check now still tries.
    if (due === "upstream_updates" && s.syncBlocked && reason !== "check_now") {
      this.log("sync_blocked", `${app.name} has updates, but your last build couldn't pull them into your fork. Fix your GH_PAT, then press Check now.`);
      due = null;
    }
    // Without a schedule, the monthly build may already have been done by hand.
    if (due === "monthly" && s.noSchedule && s.lastUploadAt !== null && now - s.lastUploadAt < 6 * DAY) {
      this.log("built_recently", "The monthly build is due, but a build reached TestFlight in the last few days.");
      due = null;
    }
    if (!due && fixedRetry) due = "fixed_retry";
    this.checkExpiry(s);
    if (due && due !== "fixed_retry" && s.noSchedule && s.autoBuilds === false) {
      this.log("auto_builds_off", "A build is due, but you turned off the builds Guardian starts for you. Start one on GitHub or schedule one here.");
      if ((s.phase as Phase) !== "attention") s.lastOutcome = "not_due";
      return this.settle(s);
    }
    if (!due) {
      this.log("not_due", ahead === null ? "No build due." : `No build due. Upstream is ${ahead} commits ahead.`);
      if ((s.phase as Phase) !== "attention") s.lastOutcome = "not_due";
      this.expiringTries(s);
      return this.settle(s);
    }
    await this.start(s, gh, wf, branch, due);
    // Started because a person pressed the button: retried at the faster overnight pace.
    if (s.run && reason === "check_now") s.run.asked = true;
  }

  // Notes whether the fork's build workflow still has a schedule of its own.
  // If the file can't be read, the last known answer stands.
  private async detectSchedule(s: RepoState, app: AppConfig, gh: Client, branch: string, wf: Workflow) {
    const src = await gh.workflowSource(s.fullName, branch, wf.path || `.github/workflows/${app.workflowFile}`);
    if (src === null) return;
    const none = !hasSchedule(src);
    if (none && !s.noSchedule) this.log("no_schedule", `Your ${app.name} version has no build schedule of its own. ${s.autoBuilds === false ? "You turned off the builds Guardian starts for you, so Guardian will only warn you before the app expires." : "Guardian will start builds when one is due."}`);
    if (!none && s.noSchedule) this.log("schedule_found", `Your ${app.name} version has a build schedule again. Guardian goes back to stepping in only when it doesn't run.`);
    s.noSchedule = none;
  }

  private async readSettings(s: RepoState, gh: Client): Promise<ForkSettings> {
    const read = async (name: string) => {
      try {
        return await gh.getVariable(s.fullName, name);
      } catch (e) {
        this.log("settings_unreadable", `Could not read ${name}; using the default.`);
        return null;
      }
    };
    return { scheduledSync: await read("SCHEDULED_SYNC"), scheduledBuild: await read("SCHEDULED_BUILD") };
  }

  // The repo, its build workflow, and when a build newer than the one Guardian
  // knows reached TestFlight (null if none). With safe, a failure while
  // reading the runs' jobs counts as none.
  private async lookForUpload(s: RepoState, app: AppConfig, gh: Client, safe: boolean) {
    const repo = await gh.getRepo(s.fullName);
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    const runs = await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10);
    const found = this.findLastUpload(s, app, gh, runs, wf.id);
    const landed = safe ? await found.catch(() => null) : await found;
    return { repo, wf, landed };
  }

  // A build that reached TestFlight after the person asked for one: their
  // request is done.
  private asapDoneIfLanded(s: RepoState, at: number) {
    if (s.asap && s.asap.setAt < at) {
      s.asap = undefined;
      this.log("asap_done", "A build reached TestFlight since you asked, so Guardian stopped trying.");
    }
  }

  // When the newest build that reached TestFlight finished, if it's newer than
  // the one Guardian knows. Looks at every successful run of the build
  // workflow, on any branch, newest first: a run that succeeded without
  // building (nothing to build) doesn't hide an older one that did. Returns
  // null when there's nothing newer.
  private async findLastUpload(s: RepoState, app: AppConfig, gh: Client, runs: Run[], workflowId?: number, opts: { from?: number; max?: number; result?: { complete: boolean } } = {}): Promise<number | null> {
    const now = this.deps.now();
    const known = opts.from ?? s.lastUploadAt ?? 0;
    const seen = new Map<number, Run>();
    for (const r of runs) if (r.status === "completed" && r.conclusion === "success") seen.set(r.id, r);
    let listedAll = false;
    if (workflowId !== undefined && gh.listSuccessfulRuns) {
      const found = await this.successfulRuns(s, app, gh, workflowId, 50);
      for (const r of found.runs) seen.set(r.id, r);
      listedAll = found.listedAll;
    }
    // A build that started before the known one can't be newer (a few hours'
    // slack for a long build).
    const inWindow = [...seen.values()]
      .filter((r) => runStartedAt(r) > known - 6 * HOUR && now - runStartedAt(r) < UPLOAD_LOOKBACK)
      .sort((a, b) => runStartedAt(b) - runStartedAt(a));
    const max = opts.max ?? UPLOAD_MAX_CHECKS;
    const candidates = inWindow.slice(0, max);
    if (opts.result) opts.result.complete = listedAll && inWindow.length <= max;
    for (const r of candidates) {
      const jobs = await gh.listJobs(s.fullName, r.id);
      if (classifyRun(r, jobs, app.buildJob) !== "built") continue;
      const at = uploadTime(r, jobs, app.buildJob);
      if (at > known) return at;
    }
    return null;
  }

  // Successful runs of the build workflow on any branch, and of the older
  // build workflows some forks have (Loop's build_loop_auto.yml), newest first
  // per workflow. listedAll: every successful run of the last 100 days is in
  // the list (each workflow had fewer than a page, or its page reached past that).
  private async successfulRuns(s: RepoState, app: AppConfig, gh: Client, workflowId: number, perPage: number): Promise<{ runs: Run[]; listedAll: boolean }> {
    const now = this.deps.now();
    const ids = [workflowId];
    for (const file of app.otherBuildWorkflows ?? []) {
      // Most forks don't have it: GitHub answers 404.
      const other = await gh.getWorkflow(s.fullName, file).catch(() => null);
      if (other && !ids.includes(other.id)) ids.push(other.id);
    }
    const runs: Run[] = [];
    let listedAll = true;
    for (const id of ids) {
      const listed = await gh.listSuccessfulRuns!(s.fullName, id, perPage);
      runs.push(...listed);
      if (!(listed.length < perPage || listed.some((r) => now - runStartedAt(r) >= UPLOAD_LOOKBACK))) listedAll = false;
    }
    return { runs, listedAll };
  }

  private checkExpiry(s: RepoState) {
    if (s.lastUploadAt === null) return;
    const left = daysLeft(s.lastUploadAt, this.deps.now());
    const level = left <= 10 ? 10 : left <= 20 ? 20 : left <= 30 ? 30 : 0;
    if (level === 0) return;
    const already = s.warned && s.warned.uploadAt === s.lastUploadAt && s.warned.level <= level;
    s.phase = "attention";
    s.lastOutcome = "expiry_warning";
    if (already) return;
    s.warned = { uploadAt: s.lastUploadAt, level };
    this.log("expiry_warning", `The TestFlight build ${expiryWords(left)}.`);
  }

  // An app close to expiry, or just expired, with nothing building: start
  // tries now instead of waiting for the weekly check.
  expiringTries(s: RepoState): boolean {
    const now = this.deps.now();
    if (!startExpiringTries(s, now)) return false;
    this.log("expiring_start", `The app ${expiryWords(daysLeft(s.lastUploadAt!, now))}, so Guardian is starting a build now instead of waiting for the weekly check.`);
    return true;
  }

  // Xcode Cloud builds this fork too. For now this is only noted, once per
  // Xcode Cloud build, so the admin can follow up by hand. Guardian changes
  // nothing because of it, and a failed look never stops a check.
  private lookedForXcodeCloud = false;
  private async noteXcodeCloud(s: RepoState, gh: Client, branch: string) {
    if (!gh.xcodeCloudSuite || this.lookedForXcodeCloud) return;
    this.lookedForXcodeCloud = true;
    for (const ref of new Set([branch, "dev"])) {
      const suite = await gh.xcodeCloudSuite(s.fullName, ref).catch((e) => {
        console.log(JSON.stringify({ msg: "xcode cloud look failed", repo: s.repoId, error: String(e).slice(0, 200) }));
        return null;
      });
      if (!suite) continue;
      if (suite.id !== s.xcodeCloudSuite) {
        s.xcodeCloudSuite = suite.id;
        this.log("xcode_cloud", `Xcode Cloud built this fork (${ref} branch). Noted only. Guardian changed nothing.`, `https://github.com/${s.fullName}/commit/${suite.sha}/checks`);
      }
      return;
    }
  }

  private async start(s: RepoState, gh: Client, wf: Workflow, branch: string, reason: string, manual = false) {
    await this.noteXcodeCloud(s, gh, branch);
    const now = this.deps.now();
    if (s.mode === "dry") {
      if (wf.state !== "active") this.log("would_enable", `Dry run: would enable the workflow (${wf.state}).`);
      this.log("would_dispatch", `Dry run: a build is due (${reason}) and would be started now.`);
      s.lastOutcome = "would_dispatch";
      return this.settle(s);
    }
    // A workflow that's off is always turned back on. GitHub turns build
    // workflows off by itself, and its API can't say who did it.
    const reenabled = wf.state !== "active" ? 1 : 0;
    if (reenabled) {
      await gh.enableWorkflow(s.fullName, wf.id);
      this.log("enabled", `The build workflow was turned off on GitHub${wf.state === "disabled_inactivity" ? " for inactivity" : ""}. Turned it back on.`);
    }
    const run = await this.dispatch(s, gh, wf.id, branch, now);
    if (!run) {
      this.unconfirmed(s);
      return this.settle(s);
    }
    const runId = run.id;
    // A build is starting, so Guardian's own extra try isn't needed any more.
    if (s.scheduled?.auto) s.scheduled = undefined;
    this.log("dispatched", `Started a build (${reason}).`, run.html_url);
    s.run = { id: runId, url: run.html_url, startedBy: "guardian", retries: 0, firstSeenAt: now, mac: false, reason, reenabled, ...(manual ? { manual: true } : {}), ...(run.unread ? { unread: true as const } : {}) };
    s.phase = "following";
    s.lastOutcome = "building";
    s.nextAt = now + FOLLOW_EVERY;
  }

  // Starts a new run of the workflow and returns it, or null when no run shows
  // up. The caller never sends it again then, so there's never a duplicate.
  private async dispatch(s: RepoState, gh: Client, workflowId: number, branch: string, now: number): Promise<(Run & { unread?: true }) | null> {
    let runId = await gh.dispatch(s.fullName, workflowId, branch);
    if (runId === null) runId = await this.findDispatchedRun(s, gh, workflowId, branch, now);
    if (runId === null) return null;
    // GitHub's API can answer 404 for a run it made a moment ago. The run
    // exists, so it's returned either way: an error here once let a build
    // someone asked for be started three times.
    for (let i = 0; i < 3; i++) {
      try {
        return await gh.getRun(s.fullName, runId);
      } catch (e) {
        if (!(e instanceof GitHubError && e.status === 404)) throw e;
      }
      await this.deps.sleep(3000);
    }
    return { id: runId, event: "workflow_dispatch", status: "queued", conclusion: null, head_branch: branch, created_at: new Date(now).toISOString(), html_url: `https://github.com/${s.fullName}/actions/runs/${runId}`, workflow_id: workflowId, unread: true };
  }

  private async findDispatchedRun(s: RepoState, gh: Client, workflowId: number, branch: string, since: number) {
    for (let i = 0; i < 4; i++) {
      await this.deps.sleep(5000);
      const runs = await gh.listRuns(s.fullName, workflowId, branch, 5);
      const hit = runs.find((r) => r.event === "workflow_dispatch" && Date.parse(r.created_at) >= since - MINUTE);
      if (hit) return hit.id;
    }
    return null;
  }

  private async follow(s: RepoState, app: AppConfig, gh: Client) {
    const now = this.deps.now();
    const tracked = s.run!;
    // A run Guardian just started that GitHub couldn't show yet: look again shortly.
    const run = await gh.getRun(s.fullName, tracked.id).catch((e) => {
      if (e instanceof GitHubError && e.status === 404 && tracked.unread && now - tracked.firstSeenAt < NEW_RUN_LAG) return null;
      throw e;
    });
    if (!run) {
      s.nextAt = now + 2 * MINUTE;
      return;
    }
    tracked.unread = undefined;
    const jobs = run.status === "completed" ? await gh.listJobs(s.fullName, tracked.id) : [];
    const verdict = classifyRun(run, jobs, app.buildJob);
    switch (verdict) {
      case "running":
        // Until a Mac picks up the build job, the page says it's waiting for one.
        if (!tracked.mac) tracked.mac = run.status !== "queued" && gotMac(await gh.listJobs(s.fullName, tracked.id), app.buildJob);
        if (await this.restartLost(s, gh, tracked, run, now)) return this.retry(s, app, gh);
        if (now - tracked.firstSeenAt > STUCK_AFTER) {
          this.attention(s, "stuck", "The build has been queued or running for over 10 hours.", tracked.url);
          s.run = undefined;
          if (s.asap) s.asap.nextAt = nextNightStart(now);
          return this.settle(s);
        }
        s.nextAt = now + this.followEvery(s, tracked, now);
        return;
      case "built":
        s.push = undefined;
        await this.checkToken(s, jobs, gh);
        this.recordRunnerWait(run, jobs);
        s.lastUploadAt = uploadTime(run, jobs, app.buildJob);
        s.phase = "idle";
        s.lastOutcome = "built";
        s.failure = undefined;
        if (tracked.startedBy === "guardian" && tracked.reason === "upstream_updates" && run.head_branch) {
          // Did the build actually bring the fork up to date?
          try {
            const left = await gh.upstreamAhead(s.fullName, run.head_branch, app.upstream.split("/")[0]!);
            s.syncBlocked = left > 0;
            if (s.syncBlocked) this.log("sync_blocked", `The build worked, but your fork still doesn't have ${app.name}'s updates. Your GH_PAT probably needs the workflow permission.`, run.html_url);
          } catch {
            // Can't tell; leave it as it was.
          }
        }
        // Guardian started it, or kept restarting the person's own build until it got a Mac.
        if (tracked.startedBy === "guardian" || tracked.retries > 0) {
          s.justBuilt = {
            ...(tracked.startedBy !== "guardian" ? { restarted: true } : {}),
            syncBlocked: s.syncBlocked || undefined,
            at: now,
            runUrl: run.html_url,
            reason: tracked.reason ?? null,
            attempts: tracked.asap && s.asap ? s.asap.tries : tracked.retries + 1,
            reenabled: tracked.reenabled ?? 0,
            manual: Boolean(tracked.manual),
            ...(tracked.asap ? { asap: true } : {}),
          };
        }
        if (tracked.asap) s.asap = undefined;
        s.run = undefined;
        this.log("built", "Build and TestFlight upload succeeded.", run.html_url);
        return this.settle(s);
      case "nothing_due":
        s.phase = "idle";
        s.lastOutcome = "not_due";
        s.run = undefined;
        this.log("not_due", "The fork's own run found nothing to build.", run.html_url);
        return this.settle(s);
      case "runner_start":
        return this.noMac(s, app, gh, tracked, run);
      case "cancelled": {
        // Someone stopped it on GitHub, or a newer run replaced it. Not a problem
        // to fix, and not Guardian's to restart.
        s.run = undefined;
        s.phase = "idle";
        s.lastOutcome = "not_due";
        this.log("run_cancelled", "The build was cancelled on GitHub, so Guardian stopped following it.", run.html_url);
        if (tracked.asap && s.asap) s.asap.nextAt = inNight(now) ? now + this.gap(now) : nextNightStart(now);
        return this.settle(s);
      }
      case "failed": {
        await this.checkToken(s, jobs, gh);
        if (tracked.asap && s.asap) {
          // A real problem: more tries won't help until it's fixed. The failure email says what to do.
          s.asap = undefined;
          this.log("asap_stopped", "Stopped trying the build you asked for: it got a Mac and failed, so it needs a fix first.", run.html_url);
        }
        await this.explainFailed(s, app, gh, run, jobs);
        s.run = undefined;
        if (wantsAddIds(s)) await this.addIdentifiers(s, gh);
        return this.settle(s);
      }
    }
  }

  // A try Guardian started or restarted that is still "queued" with no jobs
  // long after it began: GitHub took the request but never queued the build.
  // It would sit there until it counts as stuck, losing the night. Cancel it
  // (best effort) and mark it, so the next try is a new run.
  private async restartLost(s: RepoState, gh: Client, tracked: TrackedRun, run: Run, now: number): Promise<boolean> {
    if (run.status !== "queued" || tracked.mac || tracked.othersRetry || tracked.stop) return false;
    if (tracked.startedBy !== "guardian" && tracked.retries === 0) return false;
    if (now - tracked.firstSeenAt < LOST_AFTER) return false;
    if ((await gh.listJobs(s.fullName, tracked.id)).length > 0) return false;
    await gh.cancelRun(s.fullName, tracked.id).catch(() => undefined);
    tracked.lost = true;
    tracked.retryAt = now;
    s.phase = "retry_wait";
    this.log("restart_lost", "GitHub took the last try but never queued the build, so Guardian cancelled it and is starting a new run.", tracked.url);
    return true;
  }

  // The build never got a Mac. Depending on who asked for it and when, try
  // again in a few minutes, follow the slower ladder, leave it to whoever
  // is restarting it, or stop and say so.
  private async noMac(s: RepoState, app: AppConfig, gh: Client, tracked: TrackedRun, run: Run) {
    const now = this.deps.now();
    this.recordRunnerMiss(run);
    if (tracked.stop) {
      s.run = undefined;
      s.phase = "idle";
      this.log("asap_cancelled", "This try didn't get a Mac. You stopped the build you asked for, so Guardian isn't trying again.", run.html_url);
      return this.settle(s);
    }
    // Whether a newer build has already been looked for in this wake.
    let looked = false;
    if (tracked.othersRetry) {
      // Someone else is restarting this run. Give them a little while to start
      // their next attempt; after that it isn't running, so stop showing it as building.
      const finishedAt = Date.parse(run.updated_at ?? run.created_at);
      const grace = inNight(now) ? OTHERS_GRACE_NIGHT : OTHERS_GRACE;
      if (now - finishedAt < grace && now - tracked.firstSeenAt < 3 * HOUR) {
        s.nextAt = now + FOLLOW_EVERY;
        return;
      }
      s.run = undefined;
      if (await this.newerBuildLanded(s, app, gh, tracked.id)) return;
      looked = true;
      // Nobody seems to be restarting it any more: Guardian takes over the
      // retries on this same run, never a new one. If the other app restarts
      // it late after all, each sees the other's attempt and stands down,
      // instead of two builds waiting for a Mac at once.
      tracked.othersRetry = undefined;
      tracked.firstSeenAt = now;
      s.run = tracked;
      if (tracked.asap && s.asap) {
        this.log("asap_resumed", "Someone else stopped restarting this build. Guardian carries on with the build you asked for.", run.html_url);
        // Outside the overnight window, its next try waits for tonight, as before.
        if (!inNight(now)) {
          tracked.retryAt = nextNightStart(now);
          s.phase = "retry_wait";
          s.nextAt = tracked.retryAt;
          return;
        }
      } else {
        this.log("took_over", "Someone else was restarting this build, and no new attempt started, so Guardian is retrying it again.", run.html_url);
      }
    }
    const plan = planNoMac(s, tracked, now, this.gap(now, s));
    // Before waiting longer or giving up, see whether a build landed meanwhile.
    if (plan.kind !== "ladder" && !looked && (await this.newerBuildLanded(s, app, gh, tracked.id))) return;
    const waitUntil = (at: number, note: string) => {
      tracked.retryAt = at;
      s.phase = "retry_wait";
      s.nextAt = at;
      this.log("runner_start", `GitHub didn't give the build a Mac. ${note}`, run.html_url);
    };
    const minutes = (at: number) => Math.round((at - now) / MINUTE);
    switch (plan.kind) {
      case "asap_soon":
        return waitUntil(plan.at, `Trying again in about ${minutes(plan.at)} minutes.`);
      case "asap_night_over":
        return this.asapNightOver(s, run.html_url);
      case "soon":
        return waitUntil(plan.at, `Guardian tries again in about ${minutes(plan.at)} minutes${inRegularNight(now) ? ", all night" : ""}.`);
      case "ladder":
        return waitUntil(plan.at, `Trying again in ${plan.minutes} minutes.`);
      case "ladder_done":
        // Close to expiry, Sunday is too late: start another round within a few hours.
        if (nearExpiry(s, now) && s.autoBuilds !== false) return this.newRoundSoon(s, run, `GitHub didn't give the build a Mac after ${tracked.retries + 1} attempts.`);
        this.attention(s, "runner_retries_exhausted", `GitHub didn't give the build a Mac after ${tracked.retries + 1} attempts.`, run.html_url);
        s.run = undefined;
        return this.settle(s);
    }
  }

  // An app close to expiry whose round of tries ran out: another round starts
  // within a few hours, at the hour with the best odds of a Mac lately.
  private async newRoundSoon(s: RepoState, run: Run, why: string) {
    const now = this.deps.now();
    const at = nextTryAt(now, await this.deps.macOdds?.().catch(() => null));
    s.run = undefined;
    this.attention(s, "expiring_retrying", `${why} The app ${expiryWords(daysLeft(s.lastUploadAt!, now))}, so Guardian will start another round of tries within a few hours. Next try ${new Date(at).toISOString()}.`, run.html_url);
    s.scheduled = { at, setAt: now, auto: true };
    this.settle(s);
  }

  // Read-only: fill in a missing failure cause without running a check.
  async fillCause(input: RepoState): Promise<RepoState> {
    const s: RepoState = structuredClone(input);
    const app = appByKey(s.appKey);
    // Reading logs again changes nothing on GitHub, so paused repos get it too:
    // their page still shows what was found.
    if (!app) return s;
    try {
      const gh = await this.deps.client(s.installationId);
      await this.fillMissingCause(s, app, gh);
      await this.recheckToken(s, app, gh);
      await this.recheckUpload(s, app, gh);
    } catch {
      return input;
    }
    return s;
  }

  // Failures recorded while build logs couldn't be read have no cause, and ones
  // read by older rules may have the wrong one. Read the log once more for each
  // RULES_VERSION so the person's page and any email that hasn't gone out yet
  // say what went wrong. Nothing is sent from here.
  private async fillMissingCause(s: RepoState, app: AppConfig, gh: Client) {
    const f = s.failure;
    if (s.phase !== "attention" || s.lastOutcome !== "build_failed" || !f || f.reread === RULES_VERSION) return;
    const id = Number(/\/runs\/(\d+)/.exec(f.runUrl)?.[1]);
    f.reread = RULES_VERSION;
    if (!id) return;
    try {
      const run = await gh.getRun(s.fullName, id);
      const jobs = await gh.listJobs(s.fullName, id);
      // Older rules called a cancelled build a failure. It isn't one.
      if (classifyRun(run, jobs, app.buildJob) === "cancelled") {
        s.phase = "idle";
        s.lastOutcome = "not_due";
        s.failure = undefined;
        this.log("cancel_not_failure", "The last build was cancelled on GitHub, not failed, so there's nothing to fix.", f.runUrl);
        return;
      }
      if (!failedStep(jobs, app.buildJob)) return;
      const { log, failure: next } = await this.readFailure(s, app, gh, jobs, run.conclusion ?? "failure");
      if (!log) return;
      s.failure = { ...next, runUrl: f.runUrl, reread: RULES_VERSION };
      if (next.cause && next.cause !== f.cause) this.log("cause_found", `Found why the last build failed: ${failureSummary(next)}`, f.runUrl);
    } catch {
      // Leave it as it was.
    }
  }

  // The last upload found by older rules may be too old: they only looked at a
  // few recent runs. Look again once per UPLOAD_RULES, and clear an expiry
  // problem the newer build fixes. Nothing is sent from here.
  private async recheckUpload(s: RepoState, app: AppConfig, gh: Client) {
    if (s.uploadReread === UPLOAD_RULES) return;
    try {
      const repo = await gh.getRepo(s.fullName);
      const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
      // From scratch, so a date set wrong by older rules is corrected either way.
      // At most 12 runs read, so the sweep stays inside a Worker's subrequest limit.
      const result = { complete: false };
      const landed = await this.findLastUpload(s, app, gh, await gh.listRuns(s.fullName, wf.id, repo.default_branch, 20), wf.id, { from: 0, max: 12, result });
      s.uploadReread = UPLOAD_RULES;
      const now = this.deps.now();
      // Every successful run of the last 100 days was read and none built, yet
      // Guardian has a date inside that window: the date came from older rules
      // and is wrong. Without a known build the app is treated as not built yet.
      if (landed === null && result.complete && s.lastUploadAt !== null && now - s.lastUploadAt < UPLOAD_LOOKBACK) {
        this.log("upload_found", "No build on TestFlight in the last 100 days, so the date Guardian had was wrong. It has been cleared.");
        s.lastUploadAt = null;
        s.warned = undefined;
        if (s.phase === "attention" && (s.lastOutcome === "expiry_warning" || s.lastOutcome === "expiring_retrying")) {
          s.phase = "idle";
          s.lastOutcome = "not_due";
        }
        if (s.scheduled?.auto) s.scheduled = undefined;
        return;
      }
      if (landed === null || landed === s.lastUploadAt) return;
      const was = s.lastUploadAt;
      s.lastUploadAt = landed;
      this.log("upload_found", `${was !== null && landed < was ? "Corrected the date of the last build on TestFlight" : "Found a newer build on TestFlight"}, from ${new Date(landed).toISOString().slice(0, 10)}. The app ${expiryWords(daysLeft(landed, now))}.`);
      if (s.scheduled?.auto && !nearExpiry(s, now)) s.scheduled = undefined;
      if (s.phase === "attention" && (s.lastOutcome === "expiry_warning" || s.lastOutcome === "expiring_retrying") && daysLeft(landed, now) > 30) {
        s.phase = "idle";
        s.lastOutcome = "built";
        s.warned = undefined;
      }
    } catch {
      // Leave it as it was; the next sweep tries again.
    }
  }

  // A GH_PAT warning set by older rules may be wrong. Read the newest build's
  // Check status log once more. Nothing is sent from here.
  private async recheckToken(s: RepoState, app: AppConfig, gh: Client) {
    if (!s.tokenNoWorkflow || s.tokenReread === TOKEN_RULES) return;
    s.tokenReread = TOKEN_RULES;
    try {
      const repo = await gh.getRepo(s.fullName);
      const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
      for (const run of await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10)) {
        const jobs = await gh.listJobs(s.fullName, run.id);
        if (jobs.some(passedCheckStatus)) {
          await this.checkToken(s, jobs, gh);
          return;
        }
      }
    } catch {
      // Leave it as it was.
    }
  }

  // Why a build failed: the failed step, the error lines from its log, and
  // what they most likely mean. A log that can't be read gives a vaguer answer.
  private async readFailure(s: RepoState, app: AppConfig, gh: Client, jobs: Job[], conclusion: string) {
    const where = failedStep(jobs, app.buildJob);
    const log = where ? await gh.jobLogTail(s.fullName, where.job.id, 4 * 1024 * 1024).then(errorsFirst).catch(() => null) : null;
    return { log, failure: explainFailure(where?.job.name ?? "", pointedStep(log) ?? where?.step ?? null, log, where?.job.conclusion ?? conclusion) };
  }

  private async explainFailed(s: RepoState, app: AppConfig, gh: Client, run: Run, jobs: Job[]) {
    const { failure: f } = await this.readFailure(s, app, gh, jobs, run.conclusion ?? "failure");
    s.failure = { ...f, runUrl: run.html_url };
    this.attention(s, "build_failed", failureSummary(f), run.html_url);
  }

  // Newer LoopFollow versions need identifiers that only the Add Identifiers
  // action creates, and every build fails until they exist. Guardian runs that
  // action for the person, restarting it when GitHub has no Mac, so all that's
  // left for them is adding the App Group, which only they can do. Once per
  // failed build, and not at all when the action already succeeded on the
  // failed build's code or since it: then only the App Group step is missing.
  private async addIdentifiers(s: RepoState, gh: Client) {
    const now = this.deps.now();
    const failed = s.failure!.runUrl;
    if (s.addIds?.forRun !== failed) s.addIds = { forRun: failed, tries: 0, nextAt: now };
    const a = s.addIds!;
    const page = `https://github.com/${s.fullName}/actions/workflows/${ADD_IDS_WORKFLOW}`;
    const finish = (result: AddIdsResult, url: string, kind: string, detail: string) => {
      a.result = result;
      a.waiting = undefined;
      this.log(kind, detail, url);
      // The failure email says where this stands; once it has gone out, a note follows.
      if (s.failEmailed === failed) s.addIdsNote = { at: now, result, runUrl: url };
    };
    const follow = (run: Run) => {
      a.runId = run.id;
      a.url = run.html_url;
      a.nextAt = now + ONE_SHOT_FOLLOW_EVERY;
    };
    const wf = await gh.getWorkflow(s.fullName, ADD_IDS_WORKFLOW);
    if (a.runId === undefined) {
      const repo = await gh.getRepo(s.fullName);
      const runs = await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10);
      const id = Number(/\/runs\/(\d+)/.exec(failed)?.[1]);
      const build = id ? await gh.getRun(s.fullName, id).catch(() => null) : null;
      const ok = build && runs.find((r) => r.status === "completed" && r.conclusion === "success" && ((r.head_sha && r.head_sha === build.head_sha) || runStartedAt(r) > runStartedAt(build)));
      if (ok) return finish("done", ok.html_url, "add_ids_done", "The Add Identifiers action already ran, so the identifiers exist. Only the App Group step is left.");
      const running = runs.find((r) => r.status !== "completed");
      if (running) {
        a.tries = Math.max(a.tries, 1);
        follow(running);
        return this.log("add_ids_started", "The Add Identifiers action is already running. Guardian is following it.", running.html_url);
      }
      if (s.mode === "dry") {
        a.result = "skipped";
        return this.log("would_add_ids", "Dry run: would run the Add Identifiers action.");
      }
      if (this.capped(s, now, (at) => { a.nextAt = at; })) return;
      if (wf.state !== "active") await gh.enableWorkflow(s.fullName, wf.id);
      const run = await this.dispatch(s, gh, wf.id, repo.default_branch, now);
      if (!run) return finish("failed", page, "add_ids_failed", "Guardian asked GitHub to run the Add Identifiers action, but no run appeared.");
      a.tries += 1;
      follow(run);
      a.unreadSince = run.unread ? now : undefined;
      return this.log("add_ids_started", "The build needs identifiers that the Add Identifiers action creates, so Guardian started it.", run.html_url);
    }
    const end = await this.followOneShot(s, gh, wf, a, { label: "the Add Identifiers action", job: ADD_IDS_JOB, rerunKind: "add_ids_rerun" });
    switch (end?.end) {
      case undefined:
        return;
      case "gone":
        return finish("failed", page, "add_ids_failed", "The Add Identifiers run Guardian was following was deleted on GitHub.");
      case "stuck":
        return finish("no_mac", page, "add_ids_no_mac", "The Add Identifiers action has been waiting for a Mac for hours, so Guardian stopped following it.");
      case "no_mac":
        return finish("no_mac", page, "add_ids_no_mac", `GitHub didn't give the Add Identifiers action a Mac in ${a.tries} tries.`);
      case "done":
        return finish("done", end.url, "add_ids_done", "Guardian ran the Add Identifiers action and it worked. Only the App Group step is left.");
      case "failed":
        return finish("failed", end.url, "add_ids_failed", "Guardian ran the Add Identifiers action, but it failed.");
    }
  }

  // Runs the setup step, and keeps a GitHub problem from stopping it for good:
  // it's tried again in 15 minutes.
  private async setupWake(s: RepoState) {
    const now = this.deps.now();
    try {
      await this.setupStep(s, await this.deps.client(s.installationId));
    } catch (e) {
      const cur = s.setup?.current;
      if (!cur) return;
      cur.nextAt = now + 15 * MINUTE;
      this.log("setup_error", `Couldn't reach GitHub for ${SETUP_STEPS[cur.step].label} (${e instanceof GitHubError ? e.status : "error"}). Trying again in 15 minutes.`);
    }
  }

  // A first-time setup step the person pressed on their page (see Setup).
  // Guardian starts the step's action and restarts it when GitHub has no Mac.
  private async setupStep(s: RepoState, gh: Client) {
    const now = this.deps.now();
    const setup = s.setup!;
    const cur = setup.current!;
    const step = SETUP_STEPS[cur.step];
    const page = `https://github.com/${s.fullName}/actions/workflows/${step.workflow}`;
    const finish = (result: SetupResult, url: string, detail: string) => {
      setup.current = undefined;
      if (result === "done") {
        setup.done[cur.step] = now;
        if (setup.last?.step === cur.step) setup.last = undefined;
      } else setup.last = { step: cur.step, result, at: now, url };
      setup.note = { at: now, step: cur.step, result, url };
      this.log(`setup_${result}`, detail, url);
    };
    cur.startedAt ??= now;
    const wf = await gh.getWorkflow(s.fullName, step.workflow);
    if (cur.runId === undefined) {
      if (s.mode === "dry") {
        setup.current = undefined;
        return this.log("would_setup", `Dry run: would run ${step.label}.`);
      }
      if (this.capped(s, now, (at) => { cur.nextAt = at; })) return;
      if (wf.state !== "active") await gh.enableWorkflow(s.fullName, wf.id);
      const run = await this.dispatch(s, gh, wf.id, (await gh.getRepo(s.fullName)).default_branch, now);
      if (!run) return finish("failed", page, `Guardian asked GitHub to run ${step.label}, but no run appeared.`);
      cur.tries = 1;
      cur.runId = run.id;
      cur.url = run.html_url;
      cur.unreadSince = run.unread ? now : undefined;
      cur.nextAt = now + ONE_SHOT_FOLLOW_EVERY;
      return this.log("setup_started", `Started ${step.label} for you.`, run.html_url);
    }
    const end = await this.followOneShot(s, gh, wf, cur, { label: step.label, rerunKind: "setup_rerun", until: (cur.startedAt ?? now) + SETUP_TRY_FOR });
    switch (end?.end) {
      case undefined:
        return;
      case "done":
        return finish("done", end.url, `${capitalize(step.label)} worked.`);
      case "failed":
        return finish("failed", end.url, `${capitalize(step.label)} failed.`);
      case "gone":
        return finish("failed", page, `The run of ${step.label} was deleted on GitHub.`);
      case "stuck":
        return finish("no_mac", page, `${capitalize(step.label)} waited hours for a Mac, so Guardian stopped following it.`);
      case "no_mac":
        return finish("no_mac", page, `GitHub didn't give ${step.label} a Mac in 24 hours of tries (${cur.tries} tries).`);
    }
  }

  // Follows a run of a helper action that Guardian started, restarting it when
  // GitHub gave it no Mac, ONE_SHOT_TRIES times or until `until`. Returns how it
  // ended, or nothing while it's still going. job: the job whose success means
  // it worked; without one, the run's own result counts.
  private async followOneShot(s: RepoState, gh: Client, wf: Workflow, o: OneShot, opts: { label: string; job?: string; rerunKind: string; until?: number }): Promise<{ end: "done" | "failed" | "gone" | "stuck" | "no_mac"; url: string } | undefined> {
    const now = this.deps.now();
    // Deleted on GitHub: there's nothing left to follow. A run Guardian started
    // moments ago may just not be readable yet: look again shortly.
    const run = await gh.getRun(s.fullName, o.runId!).catch((e) => {
      if (e instanceof GitHubError && e.status === 404) return o.unreadSince && now - o.unreadSince < NEW_RUN_LAG ? undefined : null;
      throw e;
    });
    if (run === undefined) {
      o.nextAt = now + 2 * MINUTE;
      return;
    }
    o.unreadSince = undefined;
    if (!run) return { end: "gone", url: o.url ?? "" };
    // Restarted already, by someone else when it isn't finished: then only follow it.
    if (o.waiting && run.status === "completed") {
      if (this.capped(s, now, (at) => { o.nextAt = at; })) return;
      if (wf.state !== "active") await gh.enableWorkflow(s.fullName, wf.id);
      await gh.rerunFailedJobs(s.fullName, o.runId!);
      o.tries += 1;
      o.waiting = undefined;
      o.nextAt = now + ONE_SHOT_FOLLOW_EVERY;
      this.log(opts.rerunKind, `GitHub didn't give ${opts.label} a Mac. Started try ${o.tries}.`, o.url);
      return;
    }
    o.waiting = undefined;
    if (run.status !== "completed") {
      if (now - runStartedAt(run) > ONE_SHOT_STUCK) return { end: "stuck", url: run.html_url };
      o.nextAt = now + ONE_SHOT_FOLLOW_EVERY;
      return;
    }
    const verdict = classifyRun(run, await gh.listJobs(s.fullName, o.runId!), opts.job ?? "");
    if (opts.job ? verdict === "built" : run.conclusion === "success") return { end: "done", url: run.html_url };
    if (verdict === "runner_start") {
      if (opts.until !== undefined ? now >= opts.until : o.tries >= ONE_SHOT_TRIES) return { end: "no_mac", url: run.html_url };
      o.waiting = true;
      o.nextAt = now + this.gap(now, s);
      return;
    }
    return { end: "failed", url: run.html_url };
  }

  // Right after a repo is added: look at what's already on GitHub so the person
  // sees any problem now, not at the first weekly check. Read only: never starts,
  // reruns or turns on anything. A run in progress is followed.
  async firstLook(input: RepoState): Promise<RepoState> {
    return this.look(input, false);
  }

  // A repo that's only being checked: the same read-only look, with nothing
  // left to act on later. Guardian doesn't follow or retry a running build for
  // it, and looks again once a week so the page stays current.
  async checkOnlyLook(input: RepoState): Promise<RepoState> {
    const now = this.deps.now();
    const s = await this.look({ ...input, lookedAt: undefined }, false).catch(() => structuredClone(input));
    return holdForCheck(s, now);
  }

  // When the person signs in: the same read-only look, so their page matches
  // GitHub. A problem that a later build has already fixed is cleared. Problems
  // only the person can fix (access to the repo) are left alone.
  // force: the admin's Refresh, which skips the 10-minute wait between looks.
  async lookNow(input: RepoState, force = false): Promise<RepoState> {
    const now = this.deps.now();
    if (input.paused || (!force && input.lookedAt && now - input.lookedAt < 10 * MINUTE)) return input;
    if (input.phase === "following") return input;
    if (input.phase === "retry_wait" && input.run) {
      const s: RepoState = structuredClone(input);
      s.lookedAt = now;
      const app = appByKey(s.appKey);
      if (app) await this.newerBuildLanded(s, app, await this.deps.client(s.installationId), s.run!.id).catch(() => false);
      return s;
    }
    return this.look(input, true);
  }

  private async look(input: RepoState, clearFixed: boolean): Promise<RepoState> {
    const s: RepoState = structuredClone(input);
    const now = this.deps.now();
    const knownUpload = input.lastUploadAt;
    s.lookedAt = now;
    // Only the weekly check sends the Sunday note, never a look in between.
    s.weeklyNoteDue = undefined;
    const app = appByKey(s.appKey);
    // Reading logs again changes nothing on GitHub, so paused repos get it too:
    // their page still shows what was found.
    if (!app) return s;
    try {
      const gh = await this.deps.client(s.installationId);
      const repo = await gh.getRepo(s.fullName);
      const branch = repo.default_branch;
      const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
      await this.detectSchedule(s, app, gh, branch, wf);
      const runs = await gh.listRuns(s.fullName, wf.id, branch, 20);
      // Keep a date Guardian already knows when the build that set it is too far back to see.
      s.lastUploadAt = (await this.findLastUpload(s, app, gh, runs, wf.id)) ?? s.lastUploadAt;
      const running = runs.find((r) => r.status !== "completed" && r.head_branch === branch);
      if (running) {
        s.run = foundRun(running, now);
        s.phase = "following";
        s.nextAt = now + FOLLOW_EVERY;
        this.log("found_recent_run", "A build is running now. Guardian is following it.", running.html_url);
        // The running build will likely stop on the same problem as the last
        // build that got a Mac. Say so now, not after another wasted try.
        if (!clearFixed) {
          const earlier = await this.lastRealFailure(s, app, gh, runs, branch, running.id);
          if (earlier) {
            const { failure: f } = await this.readFailure(s, app, gh, earlier.jobs, "failure");
            s.failure = { ...f, runUrl: earlier.run.html_url };
            s.headsUp = { at: now };
            this.log("heads_up", `An earlier build got a Mac and failed: ${failureSummary(f)} The running build will likely stop on the same thing.`, earlier.run.html_url);
          }
          // Still check the GH_PAT permission from the last finished build.
          const done = runs.find((r) => r.status === "completed" && r.head_branch === branch);
          if (done) await this.checkToken(s, await gh.listJobs(s.fullName, done.id), gh).catch(() => undefined);
        }
        return s;
      }
      const last = runs.filter((r) => r.status === "completed" && r.head_branch === branch).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (last) {
        const jobs = await gh.listJobs(s.fullName, last.id);
        await this.checkToken(s, jobs, gh);
        const verdict = classifyRun(last, jobs, app.buildJob);
        const newer = !knownUpload || runStartedAt(last) > knownUpload;
        if (verdict === "built" && newer && clearFixed && s.phase === "attention" && FIXED_BY_A_BUILD.has(s.lastOutcome ?? "")) {
          s.phase = "idle";
          s.lastOutcome = "built";
          s.failure = undefined;
          this.log("fixed_by_build", "A build reached TestFlight since this problem was reported, so it's cleared.", last.html_url);
        }
        const keepProblem = s.phase === "attention" && !FIXED_BY_A_BUILD.has(s.lastOutcome ?? "");
        s.lastNoMac = verdict === "runner_start" ? Date.parse(last.created_at) : undefined;
        if (verdict === "failed" && !keepProblem) await this.explainFailed(s, app, gh, last, jobs);
        else if (verdict === "runner_start" || verdict === "cancelled") {
          if (verdict === "runner_start") this.log("first_look_no_mac", "Your last build never got a Mac from GitHub. That's GitHub being busy, not a problem with your setup.", last.html_url);
          else this.log("first_look_cancelled", "Your last build was cancelled on GitHub before it finished. That isn't a problem with your setup.", last.html_url);
          // Builds that never got a Mac say nothing about the setup. Look past
          // them for the last one that did, in case it failed for a real reason.
          if (!clearFixed && !keepProblem) {
            const earlier = await this.lastRealFailure(s, app, gh, runs, branch, last.id);
            if (earlier) await this.explainFailed(s, app, gh, earlier.run, earlier.jobs);
          }
        }
      }
      if (s.phase !== "attention") this.checkExpiry(s);
      this.expiringTries(s);
      if (!clearFixed) this.log("first_look", s.phase === "attention" ? "Looked at your recent builds and found something to fix." : "Looked at your recent builds. Nothing to fix right now.");
    } catch (e) {
      await this.handleError(s, e);
    }
    return s;
  }

  // The most recent finished build that got a Mac and failed for a real reason,
  // newer than the last build that reached TestFlight. Builds that never got a
  // Mac are skipped; a successful build ends the search.
  private async lastRealFailure(s: RepoState, app: AppConfig, gh: Client, runs: Run[], branch: string, skipId: number): Promise<{ run: Run; jobs: Job[] } | null> {
    const candidates = runs
      .filter((r) => r.id !== skipId && r.status === "completed" && r.head_branch === branch && (s.lastUploadAt === null || Date.parse(r.created_at) > s.lastUploadAt))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, 8);
    for (const r of candidates) {
      const jobs = await gh.listJobs(s.fullName, r.id);
      const verdict = classifyRun(r, jobs, app.buildJob);
      if (verdict === "built") return null;
      if (verdict === "failed") return { run: r, jobs };
    }
    return null;
  }

  // Trio, Loop, LoopFollow and LoopCaregiver all test GH_PAT in their "Check status" job and say so
  // in the log when it has repo but not workflow permission. Without workflow the
  // build can't update the fork from upstream.
  private async checkToken(s: RepoState, jobs: Job[], gh: Client) {
    const job = jobs.find(passedCheckStatus);
    if (!job) return;
    try {
      const log = await gh.jobLogTail(s.fullName, job.id);
      const before = Boolean(s.tokenNoWorkflow);
      // The job prints its own script first, and that script contains this
      // sentence as one of its messages. Only what the job printed counts.
      s.tokenNoWorkflow = TOKEN_NO_WORKFLOW.test(withoutScripts(log));
      if (s.tokenNoWorkflow && !before) this.log("token_no_workflow", "The build log says your GH_PAT secret has the repo permission but not workflow, so your fork won't pick up updates on its own.");
    } catch {
      // Can't tell; leave it as it was.
    }
  }

  // While Guardian waits to retry an older run, the person may have built on their
  // own. If a newer build reached TestFlight, stop: retrying would only add noise.
  private async newerBuildLanded(s: RepoState, app: AppConfig, gh: Client, olderRunId: number): Promise<boolean> {
    try {
      const older = await gh.getRun(s.fullName, olderRunId);
      const repo = await gh.getRepo(s.fullName);
      const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
      const since = Date.parse(older.created_at);
      // Any branch counts: a build the person started elsewhere still reached TestFlight.
      const listed = (await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10)).concat(gh.listSuccessfulRuns ? (await this.successfulRuns(s, app, gh, wf.id, 20)).runs : []);
      const runs = [...new Map(listed.map((r) => [r.id, r])).values()]
        .filter((r) => r.id !== older.id && r.status === "completed" && r.conclusion === "success" && Date.parse(r.created_at) > since)
        .sort((a, b) => runStartedAt(b) - runStartedAt(a))
        .slice(0, UPLOAD_MAX_CHECKS);
      for (const r of runs) {
        const jobs = await gh.listJobs(s.fullName, r.id);
        if (classifyRun(r, jobs, app.buildJob) !== "built") continue;
        const at = uploadTime(r, jobs, app.buildJob);
        s.lastUploadAt = Math.max(s.lastUploadAt ?? 0, at);
        s.run = undefined;
        s.phase = "idle";
        s.lastOutcome = "built";
        s.failure = undefined;
        this.log("newer_build", "A newer build reached TestFlight, so Guardian stopped retrying the older one.", r.html_url);
        if (s.scheduled && s.scheduled.setAt < at) {
          s.scheduled = undefined;
          this.log("scheduled_cancelled", "Cancelled your scheduled build, because a newer build already reached TestFlight.");
        }
        this.asapDoneIfLanded(s, at);
        this.settle(s);
        return true;
      }
    } catch {
      // Can't tell; carry on as before.
    }
    return false;
  }

  private async retry(s: RepoState, app: AppConfig, gh: Client) {
    const now = this.deps.now();
    const tracked = s.run!;
    if (s.mode === "dry") {
      this.log("would_rerun", "Dry run: would rerun the failed jobs now.", tracked.url);
      s.phase = "idle";
      s.run = undefined;
      return this.settle(s);
    }
    if (await this.newerBuildLanded(s, app, gh, tracked.id)) return;
    // Another app or the person may have started this run again already. Then
    // Guardian only watches it, so the run isn't restarted twice.
    const current = await gh.getRun(s.fullName, tracked.id);
    const attempt = current.run_attempt ?? 1;
    const earlier = tracked.earlier ?? 0;
    if (!tracked.lost && (current.status !== "completed" || attempt > tracked.retries - earlier + 1)) {
      tracked.retries = Math.max(tracked.retries, earlier + attempt - 1);
      tracked.retryAt = undefined;
      tracked.firstSeenAt = now;
      tracked.othersRetry = true;
      tracked.mac = false;
      s.phase = "following";
      s.nextAt = now + FOLLOW_EVERY;
      this.log("restarted_by_someone_else", "Someone else already started this build again, so Guardian is only watching it.", tracked.url);
      return;
    }
    if (this.capped(s, now, (at) => { tracked.retryAt = at; s.phase = "retry_wait"; })) return;
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    if (wf.state !== "active") {
      await gh.enableWorkflow(s.fullName, wf.id);
      this.log("enabled", "The build workflow was turned off on GitHub. Turned it back on before retrying.");
      tracked.reenabled = (tracked.reenabled ?? 0) + 1;
    }
    // A restart repeats the run exactly as it began. If the fork has newer
    // code since (say a new version with fewer Macs per build), start a new
    // run so the retry uses it.
    const updated = attempt < RUN_ATTEMPT_LIMIT && !tracked.lost && (await this.forkMovedOn(s, gh, current));
    if (attempt < RUN_ATTEMPT_LIMIT && !tracked.lost && !updated) await gh.rerunFailedJobs(s.fullName, tracked.id);
    else {
      // GitHub won't restart this run many more times, or lost the last restart: carry on in a new run.
      const run = await this.dispatch(s, gh, wf.id, current.head_branch ?? (await gh.getRepo(s.fullName)).default_branch, now);
      if (!run) {
        this.unconfirmed(s);
        s.run = undefined;
        return this.settle(s);
      }
      if (updated) this.log("new_run", "Your fork has newer code than this build, so Guardian started a new build with it instead of repeating the old one.", run.html_url);
      else if (!tracked.lost) this.log("new_run", `GitHub limits how many times one run can be restarted, so Guardian started a new run of this build.`, run.html_url);
      tracked.id = run.id;
      tracked.url = run.html_url;
      tracked.earlier = tracked.retries + 1;
      tracked.lost = undefined;
      tracked.unread = run.unread;
    }
    tracked.retries += 1;
    tracked.mac = false;
    tracked.firstSeenAt = now;
    tracked.retryAt = undefined;
    s.phase = "following";
    s.nextAt = now + this.followEvery(s, tracked, now);
    if (tracked.asap && s.asap) {
      s.asap.tries += 1;
      s.asap.tonight += 1;
      this.log("rerun", `Started try ${s.asap.tonight} tonight.`, tracked.url);
      return;
    }
    const total = retryDelays(s, tracked, now).length;
    // Overnight there's no fixed number of tries, and a night can go past the ladder.
    if (nightRush(s, tracked, now) || pushing(s, now) || tracked.retries + 1 > total + 1) this.log("rerun", `Started attempt ${tracked.retries + 1}.`, tracked.url);
    else this.log("rerun", `Started attempt ${tracked.retries + 1} of ${total + 1}.`, tracked.url);
  }

  // Whether the run's branch has commits the run didn't build. Unknown counts as no.
  private async forkMovedOn(s: RepoState, gh: Client, run: Run): Promise<boolean> {
    if (!gh.commitsSince || !run.head_sha || !run.head_branch) return false;
    try {
      return (await gh.commitsSince(s.fullName, run.head_sha, run.head_branch)) > 0;
    } catch {
      return false;
    }
  }

  // A build that never got a Mac, for learning which hours have Macs free (see
  // recordRunnerWait). Not shown as an event.
  private recordRunnerMiss(run: Run) {
    const queued = Date.parse(run.run_started_at ?? run.created_at);
    if (!Number.isFinite(queued)) return;
    const q = new Date(queued);
    this.events.push({ kind: "runner_miss", detail: "", data: { wait_s: -1, hour_utc: q.getUTCHours(), dow_utc: q.getUTCDay(), queued_at: queued } });
  }

  // How long the build waited for a Mac. Collected across all repos to learn
  // which hours are quietest.
  private recordRunnerWait(run: Run, jobs: Job[]) {
    const mac = jobs.filter((j) => j.started_at && j.labels.some((l) => /macos|xcode/i.test(l)));
    if (!mac.length) return;
    const started = Math.min(...mac.map((j) => Date.parse(j.started_at!)));
    const queued = Date.parse(run.run_started_at ?? run.created_at);
    const wait = Math.round((started - queued) / 1000);
    if (!Number.isFinite(wait) || wait < 0 || wait > 12 * 3600) return;
    const q = new Date(queued);
    this.log("runner_wait", `Waited ${Math.round(wait / 60)} minutes for a Mac.`, undefined);
    this.events[this.events.length - 1]!.data = { wait_s: wait, hour_utc: q.getUTCHours(), dow_utc: q.getUTCDay(), queued_at: queued };
  }
}

// Trio's build step keeps going when it fails, so the step after it, which
// checks the certificates, is the one marked failed. When that check's error
// says the real problem is in another step, name that step instead.
export function pointedStep(log: string | null): string | null {
  const m = log?.match(/##\[error\][^\n]*See the "([^"]+)" step/);
  return m ? m[1]! : null;
}

// A run Guardian found on GitHub rather than started. One started with the
// Run workflow button counts as asked for.
function foundRun(run: Run, now: number): TrackedRun {
  return { id: run.id, url: run.html_url, startedBy: "fork", retries: 0, firstSeenAt: now, ...(run.event === "workflow_dispatch" ? { asked: true } : {}) };
}

// The "Check status" job, where every app tests GH_PAT, when it ran to the end.
const passedCheckStatus = (j: Job) => /^check status/i.test(j.name.trim()) && j.conclusion === "success";

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
