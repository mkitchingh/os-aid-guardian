import type { MacOdds } from "./store";
// The per-repo state machine. It is pure logic over a small client interface so
// it can be tested without Cloudflare or GitHub.

import { appByKey, type AppConfig } from "./apps";
import {
  buildDue,
  classifyRun,
  hasSchedule,
  daysLeft,
  expiryWords,
  MANUAL_RETRY_DELAYS_MIN,
  RETRY_DELAYS_MIN,
  recentRun,
  type ForkSettings,
  type DueReason,
  runStartedAt,
  uploadTime,
} from "./decide";
import { GitHubError, type Job, type Repo, type Run, type Workflow } from "./github";
import { explainFailure, failedStep, failureSummary, RULES_VERSION, withoutScripts, type Failure } from "./failure";
import { DAY, defaultCheckTime, FORK_RUN_GRACE, HOUR, inAllDayWindow, inRegularNight, inNight, lastWeekly, MINUTE, nextNightStart, nextWeekly, nightEnd, repoOffsetMinutes, type WeeklyTime } from "./time";

export type Mode = "dry" | "live";
export type Phase = "idle" | "following" | "retry_wait" | "attention";

export interface TrackedRun {
  id: number;
  url: string;
  startedBy: "guardian" | "fork";
  retries: number;
  firstSeenAt: number;
  retryAt?: number;
  othersRetry?: boolean; // another app or the person is restarting this run; Guardian only watches
  manual?: boolean; // a build the person scheduled: retried harder
  asap?: boolean; // part of a build the person asked for as soon as possible
  stop?: boolean; // the person stopped it: watched to the end, not tried again
  reason?: string; // why Guardian started it
  reenabled?: number; // how many times Guardian turned the workflow back on for it
  asked?: boolean; // a person started it: Check now, I fixed it, Build now, or the Run workflow button on GitHub
}

// A build Guardian started that just reached TestFlight. Set for one wake so
// the owner can be told what Guardian did.
// The app's own explanation is often an error line far above the end of the log
// (Trio 1.1.0 checks the App Group, then runs a certificate check that ends the log).
// Error lines from the whole log come first, then the last part of the log.
export function errorsFirst(log: string): string {
  const lines = withoutScripts(log).split("\n");
  const errors = lines.filter((l) => /##\[error\]|::error|\u274C|\[!\]|CONFLICT \(content\)/.test(l));
  return [...errors, ...lines.slice(-600)].join("\n");
}

// Problems a later successful build makes moot.
const FIXED_BY_A_BUILD = new Set(["build_failed", "runner_retries_exhausted", "expiry_warning", "stuck", "dispatch_unconfirmed"]);
// Problems where Check now (I fixed it, try again / Build now) starts a new build.
export const BUILD_ON_CHECK = new Set([...FIXED_BY_A_BUILD, "expiring_retrying"]);

export const TOKEN_NO_WORKFLOW = /The GH_PAT secret has repo \(but not workflow\) permissions/;
// 2: the warning only counts when the job printed it, not its script.
export const TOKEN_RULES = 2;

export interface JustBuilt {
  at: number;
  runUrl: string;
  reason: string | null;
  attempts: number;
  reenabled: number;
  manual: boolean;
  syncBlocked?: boolean; // built, but the fork still didn't have the app's updates
  asap?: boolean; // the build the person asked for as soon as possible
  restarted?: boolean; // the person started it; Guardian restarted it until it got a Mac
}

export interface RepoState {
  notFork?: boolean; // a copy, not a fork: GitHub can't compare it with upstream
  restarts?: number[]; // when Guardian restarted or started a no-Mac build in the last 24 hours (for the daily cap)
  repoId: number;
  fullName: string;
  installationId: number;
  appKey: string;
  check: WeeklyTime;
  offsetMinutes: number;
  mode: Mode;
  paused: boolean;
  phase: Phase;
  run?: TrackedRun;
  lastUploadAt: number | null;
  lastCheckAt: number | null;
  nextAt: number;
  lastOutcome: string;
  warned?: { uploadAt: number; level: number };
  scheduled?: { at: number; setAt: number; auto?: boolean; reason?: string }; // a one-off build the person asked for, or (auto) another try Guardian set because the app expires soon
  // The person asked for a build as soon as possible. Guardian tries back to
  // back overnight, US time, night after night, until one lands.
  asap?: Asap;
  // Signed up through "Check why my build failed": Guardian looks but changes
  // nothing on GitHub and sends no alerts until the person turns on protection.
  checkOnly?: boolean;
  protectionChosen?: boolean; // the person pressed Turn on protection: a later check never undoes it
  lastNoMac?: number; // the latest finished build never got a Mac (when it was queued); cleared by one that did
  // Set for one wake when a night of tries ended without a Mac: the morning email.
  asapMorning?: { at: number; tries: number; nextAt: number };
  justBuilt?: JustBuilt;
  // Set by the first look when a build is already running but an earlier build
  // that got a Mac failed for a real reason: one heads-up email with the fix.
  headsUp?: { at: number };
  failure?: Failure & { runUrl: string; reread?: number | boolean }; // reread: the RULES_VERSION that last read the log // why the last build failed, for the alert email
  noSchedule?: boolean; // the fork's build workflow has no schedule of its own
  autoBuilds?: boolean; // false: the person turned off builds Guardian starts on its own
  syncBlocked?: boolean; // the last update build didn't bring the fork up to date
  failEmailed?: string; // the failed run the last failure email was about
  tokenNoWorkflow?: boolean; // the last build log said GH_PAT has repo but not workflow permission
  tokenReread?: number; // TOKEN_RULES the GH_PAT warning was last re-checked with
  uploadReread?: number; // UPLOAD_RULES the last upload was last looked for with
  lookedAt?: number; // the last read-only look, to limit how often sign-ins trigger one
  weeklyNote?: boolean; // the person asked for a short note every Sunday, even when nothing's wrong
  weeklyNoteDue?: boolean; // this wake was the weekly check, so the note goes out if nothing else did
}

export interface Asap {
  setAt: number; // when the person asked
  nextAt: number; // when to start the next try
  nights: number; // nights that ended without a Mac
  tries: number; // tries in all
  tonight: number; // tries in the current night
}

// Builds a person asks for: the next try after a no-Mac result, and how many
// nights to keep going before asking them.
// How long Guardian waits before restarting a build that got no Mac, in the
// overnight window. A random wait in a range, so restarts across many repos
// don't all land at the same moment and don't look like a bot hammering GitHub.
export const NIGHT_GAP_MIN: [number, number] = [8, 12];
// Daytime inside an all-day holiday window: slower still.
export const HOLIDAY_DAY_GAP_MIN: [number, number] = [15, 25];
// At most this many restarts Guardian makes for one repo in any 24 hours.
export const DAILY_RESTART_CAP = 60;

export function noMacGap(now: number, rand: () => number = Math.random): number {
  const [lo, hi] = inRegularNight(now) ? NIGHT_GAP_MIN : HOLIDAY_DAY_GAP_MIN;
  return Math.round((lo + (hi - lo) * rand()) * MINUTE);
}

// When the repo may be restarted again under the daily cap, or null if now is fine.
export function capWait(s: RepoState, now: number): number | null {
  const recent = (s.restarts ?? []).filter((t) => t > now - DAY);
  s.restarts = recent;
  if (recent.length < DAILY_RESTART_CAP) return null;
  return recent[recent.length - DAILY_RESTART_CAP]! + DAY;
}
export const ASAP_MAX_NIGHTS = 14;
// GitHub gives up on a run that gets no Mac after about 15 minutes. A try that
// can't finish before the window ends waits for the next night.
const ASAP_TRY_LENGTH = 20 * MINUTE;
// A try that gets no Mac is cancelled by GitHub within about 15 minutes. Looking
// every few minutes starts the next one sooner, so a night holds more tries.
const ASAP_FOLLOW_EVERY = 5 * MINUTE;

export interface GuardianEvent {
  kind: string;
  detail: string;
  runUrl?: string;
  data?: Record<string, number>;
}

// The subset of the GitHub client the engine uses.
export interface Client {
  getRepo(full: string): Promise<Repo>;
  getWorkflow(full: string, file: string): Promise<Workflow>;
  listRuns(full: string, workflowId: number, branch: string, perPage?: number): Promise<Run[]>;
  listSuccessfulRuns?(full: string, workflowId: number, perPage?: number): Promise<Run[]>; // any branch
  getRun(full: string, runId: number): Promise<Run>;
  listJobs(full: string, runId: number): Promise<Job[]>;
  getVariable(full: string, name: string): Promise<string | null>;
  upstreamAhead(full: string, branch: string, upstreamOwner: string): Promise<number>;
  enableWorkflow(full: string, workflowId: number): Promise<void>;
  workflowSource(full: string, branch: string, path: string): Promise<string | null>;
  dispatch(full: string, workflowId: number, ref: string): Promise<number | null>;
  rerunFailedJobs(full: string, runId: number): Promise<void>;
  jobLogTail(full: string, jobId: number, bytes?: number): Promise<string>;
}

export interface Deps {
  now(): number;
  client(installationId: number): Promise<Client>;
  sleep(ms: number): Promise<void>;
  random?(): number; // for the random wait between restarts; tests fix it
  macOdds?(): Promise<MacOdds | null>; // how often each hour gets a Mac, learned across all repos
}

export const FOLLOW_EVERY = 15 * MINUTE;
// How far back, and how many successful runs, Guardian reads to find the last build that reached TestFlight.
const UPLOAD_LOOKBACK = 100 * DAY;
const UPLOAD_MAX_CHECKS = 15;
// Bump when the way the last upload is found changes, so every repo is looked at again.
export const UPLOAD_RULES = 4;
export const STUCK_AFTER = 10 * HOUR;

export class Engine {
  events: GuardianEvent[] = [];

  constructor(private deps: Deps) {}

  private gap(now: number): number {
    return noMacGap(now, this.deps.random ?? Math.random);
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
    if (s.lastOutcome !== "daily_cap") this.log("daily_cap", `Guardian already restarted this build ${DAILY_RESTART_CAP} times in the last 24 hours, so it waits until ${new Date(at).toISOString()} before trying again, to stay well clear of GitHub's limits.`);
    s.lastOutcome = "daily_cap";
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
      if (s.phase === "following" && s.run) {
        await this.follow(s, app, gh);
      } else if (s.phase === "retry_wait" && s.run) {
        if (now >= (s.run.retryAt ?? 0)) await this.retry(s, app, gh);
        else s.nextAt = s.run.retryAt ?? now + FOLLOW_EVERY;
      } else if (s.asap && now >= s.asap.nextAt - MINUTE && reason !== "check_now") {
        await this.runAsap(s, app, gh);
      } else if (s.scheduled && now >= s.scheduled.at - MINUTE && reason !== "check_now") {
        await this.runScheduled(s, app, gh);
      } else if (reason === "check_now" || now >= s.nextAt - MINUTE) {
        await this.weeklyCheck(s, app, gh, reason === "check_now" ? now : s.nextAt, reason);
        if (reason === "alarm" && s.weeklyNote) s.weeklyNoteDue = true;
      } else {
        // Woken early (for example by the sweep): keep the existing schedule,
        // but never past the next try of a build the person asked for.
        if (s.asap && s.phase !== "following" && s.phase !== "retry_wait") s.nextAt = Math.min(s.nextAt, Math.max(s.asap.nextAt, now));
      }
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
    const now = this.deps.now();
    const tracked = s.run!;
    s.run = undefined;
    s.phase = "idle";
    s.lastOutcome = "not_due";
    this.log("run_gone", "The build Guardian was following was deleted on GitHub, so Guardian stopped following it.", tracked.url);
    const gh = await this.deps.client(s.installationId);
    const repo = await gh.getRepo(s.fullName);
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    const landed = await this.findLastUpload(s, app, gh, await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10), wf.id);
    if (landed !== null && landed > (s.lastUploadAt ?? 0)) {
      s.lastUploadAt = landed;
      s.lastOutcome = "built";
      s.failure = undefined;
      this.log("newer_build", "A newer build reached TestFlight.");
      if (s.scheduled && s.scheduled.setAt < landed) s.scheduled = undefined;
      if (s.asap && s.asap.setAt < landed) {
        s.asap = undefined;
        this.log("asap_done", "A build reached TestFlight since you asked, so Guardian stopped trying.");
      }
    }
    this.expiringTries(s);
    this.settle(s);
  }

  private attention(s: RepoState, kind: string, detail: string, runUrl?: string) {
    s.phase = "attention";
    s.lastOutcome = kind;
    this.log(kind, detail, runUrl);
  }

  private async handleError(s: RepoState, e: unknown) {
    const now = this.deps.now();
    if (e instanceof GitHubError && [401, 403, 404].includes(e.status)) {
      // GitHub also answers 403 when it won't do one thing, such as starting a run
      // again that someone else already restarted. Only call access lost when the
      // repo itself can't be read.
      const canRead = await this.deps
        .client(s.installationId)
        .then((gh) => gh.getRepo(s.fullName))
        .then(() => true)
        .catch(() => false);
      if (canRead) {
        this.log("error", `GitHub refused one request (${e.status} on ${e.path}), but Guardian can still reach the repo. Trying again later.`);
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

  private settle(s: RepoState) {
    s.nextAt = nextWake(s, this.deps.now());
  }

  // The next try of a build the person asked for. Outside the overnight
  // window it waits for tonight's.
  private async runAsap(s: RepoState, app: AppConfig, gh: Client) {
    const now = this.deps.now();
    const a = s.asap!;
    const repo = await gh.getRepo(s.fullName);
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    const landed = await this.findLastUpload(s, app, gh, await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10), wf.id).catch(() => null);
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
    if (a.tonight === 0 && a.tries > 0) this.log("asap_night", `Starting tonight's tries for the build you asked for (night ${a.nights + 1}).`);
    a.tries += 1;
    a.tonight += 1;
    await this.start(s, gh, wf, repo.default_branch, "you asked for a build", true);
    if (s.run) {
      s.run.asap = true;
      s.nextAt = now + ASAP_FOLLOW_EVERY;
    }
  }

  // A no-Mac result on a build the person asked for: try again in a few
  // minutes while the window lasts, otherwise wrap up the night.
  private asapNoMac(s: RepoState, tracked: TrackedRun, runUrl: string) {
    const now = this.deps.now();
    const a = s.asap!;
    const gap = this.gap(now);
    if (inNight(now) && now + gap + ASAP_TRY_LENGTH <= nightEnd(now)) {
      tracked.retryAt = now + gap;
      s.phase = "retry_wait";
      s.nextAt = tracked.retryAt;
      this.log("runner_start", `GitHub didn't give the build a Mac. Trying again in about ${Math.round(gap / MINUTE)} minutes.`, runUrl);
      return;
    }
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

  // A build the person scheduled. Skipped only if a build already landed in
  // the last 6 hours, so nobody gets two builds for one need.
  private async runScheduled(s: RepoState, app: AppConfig, gh: Client) {
    const now = this.deps.now();
    const setAt = s.scheduled?.setAt ?? now;
    const auto = Boolean(s.scheduled?.auto);
    const autoReason = s.scheduled?.reason ?? "expiring_soon";
    s.scheduled = undefined;
    const repo = await gh.getRepo(s.fullName);
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    // A build may have landed since the last check, for example one the person started.
    const landed = await this.findLastUpload(s, app, gh, await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10), wf.id).catch(() => null);
    if (landed) s.lastUploadAt = Math.max(s.lastUploadAt ?? 0, landed);
    if (s.lastUploadAt && (now - s.lastUploadAt < 6 * HOUR || s.lastUploadAt > setAt)) {
      this.log("scheduled_skipped", auto ? "Guardian's extra try was skipped: a build already reached TestFlight." : "Your scheduled build was skipped: a build already reached TestFlight after you scheduled it.");
      return this.settle(s);
    }
    // Guardian's own tries near expiry aren't a build the person scheduled.
    if (auto) await this.start(s, gh, wf, repo.default_branch, autoReason);
    else await this.start(s, gh, wf, repo.default_branch, "scheduled by you", true);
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
    const wf = await gh.getWorkflow(s.fullName, app.workflowFile);
    await this.detectSchedule(s, app, gh, branch, wf);
    const runs = await gh.listRuns(s.fullName, wf.id, branch, 20);

    // A build may have landed that Guardian didn't follow, for example one the person started.
    const latest = await this.findLastUpload(s, app, gh, runs, wf.id);
    if (latest !== null && latest > (s.lastUploadAt ?? 0)) s.lastUploadAt = latest;

    const recent = recentRun(runs, branch, now);
    if (recent && !(fixedRetry && recent.status === "completed")) {
      this.log("found_recent_run", `A run started ${recent.event === "schedule" ? "by the fork's schedule" : "recently"} is being followed.`, recent.html_url);
      s.run = { id: recent.id, url: recent.html_url, startedBy: "fork", retries: 0, firstSeenAt: now, ...(recent.event === "workflow_dispatch" ? { asked: true } : {}) };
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
      const ids = [workflowId];
      for (const file of app.otherBuildWorkflows ?? []) {
        // Most forks don't have it: GitHub answers 404.
        const other = await gh.getWorkflow(s.fullName, file).catch(() => null);
        if (other && !ids.includes(other.id)) ids.push(other.id);
      }
      listedAll = true;
      for (const id of ids) {
        const listed = await gh.listSuccessfulRuns(s.fullName, id, 50);
        for (const r of listed) seen.set(r.id, r);
        // Every successful run in the window was listed: fewer than a page, or the page reaches past it.
        if (!(listed.length < 50 || listed.some((r) => now - runStartedAt(r) >= UPLOAD_LOOKBACK))) listedAll = false;
      }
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

  private async start(s: RepoState, gh: Client, wf: Workflow, branch: string, reason: string, manual = false) {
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
    let runId = await gh.dispatch(s.fullName, wf.id, branch);
    if (runId === null) runId = await this.findDispatchedRun(s, gh, wf.id, branch, now);
    if (runId === null) {
      this.attention(s, "dispatch_unconfirmed", "A build was requested but no new run appeared. Not resending, to avoid a duplicate.");
      return this.settle(s);
    }
    const run = await gh.getRun(s.fullName, runId);
    // A build is starting, so Guardian's own extra try isn't needed any more.
    if (s.scheduled?.auto) s.scheduled = undefined;
    this.log("dispatched", `Started a build (${reason}).`, run.html_url);
    s.run = { id: runId, url: run.html_url, startedBy: "guardian", retries: 0, firstSeenAt: now, reason, reenabled, ...(manual ? { manual: true } : {}) };
    s.phase = "following";
    s.lastOutcome = "building";
    s.nextAt = now + FOLLOW_EVERY;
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
    const run = await gh.getRun(s.fullName, tracked.id);
    const jobs = run.status === "completed" ? await gh.listJobs(s.fullName, tracked.id) : [];
    const verdict = classifyRun(run, jobs, app.buildJob);
    switch (verdict) {
      case "running":
        if (now - tracked.firstSeenAt > STUCK_AFTER) {
          this.attention(s, "stuck", "The build has been queued or running for over 10 hours.", tracked.url);
          s.run = undefined;
          if (s.asap) s.asap.nextAt = nextNightStart(now);
          return this.settle(s);
        }
        s.nextAt = now + (tracked.asap || nightRush(s, tracked, now) ? ASAP_FOLLOW_EVERY : FOLLOW_EVERY);
        return;
      case "built":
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
      case "runner_start": {
        this.recordRunnerMiss(run);
        if (tracked.stop) {
          s.run = undefined;
          s.phase = "idle";
          this.log("asap_cancelled", "This try didn't get a Mac. You stopped the build you asked for, so Guardian isn't trying again.", run.html_url);
          return this.settle(s);
        }
        if (tracked.asap && s.asap && !tracked.othersRetry) {
          if (await this.newerBuildLanded(s, app, gh, tracked.id)) return;
          return this.asapNoMac(s, tracked, run.html_url);
        }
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
          if (tracked.asap && s.asap) {
            // Nobody is restarting it any more: Guardian carries on with the build the person asked for.
            s.asap.nextAt = inNight(now) ? now + this.gap(now) : nextNightStart(now);
            s.phase = "idle";
            this.log("asap_resumed", "Someone else stopped restarting this build. Guardian carries on with the build you asked for.", run.html_url);
            return this.settle(s);
          }
          // Close to expiry and nobody is trying any more: Guardian takes over.
          if (nearExpiry(s, now) && s.autoBuilds !== false) {
            const at = nextTryAt(now, await this.deps.macOdds?.().catch(() => null));
            const left = daysLeft(s.lastUploadAt!, now);
            this.attention(s, "expiring_retrying", `Someone else was restarting this build, but it still didn't get a Mac and no new attempt started. The app ${expiryWords(left!)}, so Guardian will start another round of tries within a few hours. Next try ${new Date(at).toISOString()}.`, run.html_url);
            s.scheduled = { at, setAt: now, auto: true };
            return this.settle(s);
          }
          // Nobody is restarting it any more: Guardian takes over the retries itself.
          tracked.othersRetry = undefined;
          tracked.firstSeenAt = now;
          s.run = tracked;
          this.log("took_over", "Someone else was restarting this build, and no new attempt started, so Guardian is retrying it again.", run.html_url);
        }
        if (nightRush(s, tracked, now)) {
          if (await this.newerBuildLanded(s, app, gh, tracked.id)) return;
          const gap = this.gap(now);
          tracked.retryAt = now + gap;
          s.phase = "retry_wait";
          s.nextAt = tracked.retryAt;
          this.log("runner_start", `GitHub didn't give the build a Mac. Guardian tries again in about ${Math.round(gap / MINUTE)} minutes, all night.`, run.html_url);
          return;
        }
        const delays = retryDelays(s, tracked, now);
        if (tracked.retries >= delays.length) {
          if (await this.newerBuildLanded(s, app, gh, tracked.id)) return;
          // Close to expiry, Sunday is too late: start another round within a few hours.
          const left = s.lastUploadAt === null ? null : daysLeft(s.lastUploadAt, now);
          if (nearExpiry(s, now) && s.autoBuilds !== false) {
            const at = nextTryAt(now, await this.deps.macOdds?.().catch(() => null));
            s.run = undefined;
            this.attention(s, "expiring_retrying", `GitHub didn't give the build a Mac after ${tracked.retries + 1} attempts. The app ${expiryWords(left!)}, so Guardian will start another round of tries within a few hours. Next try ${new Date(at).toISOString()}.`, run.html_url);
            s.scheduled = { at, setAt: now, auto: true };
            return this.settle(s);
          }
          this.attention(s, "runner_retries_exhausted", `GitHub didn't give the build a Mac after ${tracked.retries + 1} attempts.`, run.html_url);
          s.run = undefined;
          return this.settle(s);
        }
        tracked.retryAt = now + delays[tracked.retries]! * MINUTE;
        s.phase = "retry_wait";
        s.nextAt = tracked.retryAt;
        this.log("runner_start", `GitHub didn't give the build a Mac. Trying again in ${delays[tracked.retries]} minutes.`, run.html_url);
        return;
      }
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
        return this.settle(s);
      }
    }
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
      const where = failedStep(jobs, app.buildJob);
      if (!where) return;
      const log = await gh.jobLogTail(s.fullName, where.job.id, 4 * 1024 * 1024).then(errorsFirst).catch(() => null);
      if (!log) return;
      const next = explainFailure(where.job.name, pointedStep(log) ?? where.step ?? null, log, where.job.conclusion ?? run.conclusion ?? "failure");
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
        if (jobs.some((j) => /^check status/i.test(j.name.trim()) && j.conclusion === "success")) {
          await this.checkToken(s, jobs, gh);
          return;
        }
      }
    } catch {
      // Leave it as it was.
    }
  }

  private async explainFailed(s: RepoState, app: AppConfig, gh: Client, run: Run, jobs: Job[]) {
    const where = failedStep(jobs, app.buildJob);
    let log: string | null = null;
    if (where) log = await gh.jobLogTail(s.fullName, where.job.id, 4 * 1024 * 1024).then(errorsFirst).catch(() => null);
    const f = explainFailure(where?.job.name ?? "", pointedStep(log) ?? where?.step ?? null, log, where?.job.conclusion ?? run.conclusion ?? "failure");
    s.failure = { ...f, runUrl: run.html_url };
    this.attention(s, "build_failed", failureSummary(f), run.html_url);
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
  async lookNow(input: RepoState): Promise<RepoState> {
    const now = this.deps.now();
    if (input.paused || (input.lookedAt && now - input.lookedAt < 10 * MINUTE)) return input;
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
        s.run = { id: running.id, url: running.html_url, startedBy: "fork", retries: 0, firstSeenAt: now, ...(running.event === "workflow_dispatch" ? { asked: true } : {}) };
        s.phase = "following";
        s.nextAt = now + FOLLOW_EVERY;
        this.log("found_recent_run", "A build is running now. Guardian is following it.", running.html_url);
        // The running build will likely stop on the same problem as the last
        // build that got a Mac. Say so now, not after another wasted try.
        if (!clearFixed) {
          const earlier = await this.lastRealFailure(s, app, gh, runs, branch, running.id);
          if (earlier) {
            const where = failedStep(earlier.jobs, app.buildJob);
            const log = where ? await gh.jobLogTail(s.fullName, where.job.id, 4 * 1024 * 1024).then(errorsFirst).catch(() => null) : null;
            const f = explainFailure(where?.job.name ?? "", pointedStep(log) ?? where?.step ?? null, log, where?.job.conclusion ?? "failure");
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
    const job = jobs.find((j) => /^check status/i.test(j.name.trim()) && j.conclusion === "success");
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
      const listed = (await gh.listRuns(s.fullName, wf.id, repo.default_branch, 10)).concat(wf.id !== undefined && gh.listSuccessfulRuns ? await gh.listSuccessfulRuns(s.fullName, wf.id, 20) : []);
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
        if (s.asap && s.asap.setAt < at) {
          s.asap = undefined;
          this.log("asap_done", "A build reached TestFlight since you asked, so Guardian stopped trying.");
        }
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
    if (current.status !== "completed" || (current.run_attempt ?? 1) > tracked.retries + 1) {
      tracked.retries = Math.max(tracked.retries, (current.run_attempt ?? 1) - 1);
      tracked.retryAt = undefined;
      tracked.firstSeenAt = now;
      tracked.othersRetry = true;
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
    await gh.rerunFailedJobs(s.fullName, tracked.id);
    tracked.retries += 1;
    tracked.firstSeenAt = now;
    tracked.retryAt = undefined;
    s.phase = "following";
    s.nextAt = now + (tracked.asap || nightRush(s, tracked, now) ? ASAP_FOLLOW_EVERY : FOLLOW_EVERY);
    if (tracked.asap && s.asap) {
      s.asap.tries += 1;
      s.asap.tonight += 1;
      this.log("rerun", `Started try ${s.asap.tonight} tonight.`, tracked.url);
      return;
    }
    const total = retryDelays(s, tracked, now).length;
    // Overnight there's no fixed number of tries, and a night can go past the ladder.
    if (nightRush(s, tracked, now) || tracked.retries + 1 > total + 1) this.log("rerun", `Started attempt ${tracked.retries + 1}.`, tracked.url);
    else this.log("rerun", `Started attempt ${tracked.retries + 1} of ${total + 1}.`, tracked.url);
  }

  // A build that never got a Mac, for the same learning. Not shown as an event.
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

export function initialState(opts: {
  repoId: number;
  fullName: string;
  installationId: number;
  app: AppConfig;
  check: WeeklyTime;
  offsetMinutes: number;
  mode: Mode;
  now: number;
}): RepoState {
  return {
    repoId: opts.repoId,
    fullName: opts.fullName,
    installationId: opts.installationId,
    appKey: opts.app.key,
    check: opts.check,
    offsetMinutes: opts.offsetMinutes,
    mode: opts.mode,
    paused: false,
    phase: "idle",
    lastUploadAt: null,
    lastCheckAt: null,
    nextAt: nextWeekly(opts.now, opts.check, opts.offsetMinutes),
    lastOutcome: "enrolled",
  };
}

export interface Progress {
  state: "running" | "waiting_retry";
  attempt: number; // 1 for the first try
  attempts: number; // most attempts Guardian will make
  retryAt?: number; // when the next attempt starts
  giveUpBy?: number; // roughly when Guardian stops retrying
}

// Where the current build stands, for the person's page.
export function progressOf(s: RepoState, now = Date.now()): Progress | null {
  const r = s.run;
  if (!r || (s.phase !== "following" && s.phase !== "retry_wait")) return null;
  if (r.asap || nightRush(s, r, now)) return null; // no fixed number of tries overnight
  const delays = retryDelays(s, r, now);
  const attempts = delays.length + 1;
  if (r.retries + 1 > attempts) return null; // past the ladder after a night of 5-minute tries
  if (s.phase === "retry_wait" && r.retryAt) {
    const later = delays.slice(r.retries + 1).reduce((a, b) => a + b, 0);
    return { state: "waiting_retry", attempt: r.retries + 1, attempts, retryAt: r.retryAt, giveUpBy: r.retryAt + later * MINUTE };
  }
  return { state: "running", attempt: r.retries + 1, attempts };
}

export function publicStatus(s: RepoState): "protected" | "building" | "attention" | "paused" {
  if (s.paused) return "paused";
  if (s.phase === "attention") return "attention";
  if (s.phase === "following" || s.phase === "retry_wait") return "building";
  return "protected";
}

// Trio's build step keeps going when it fails, so the step after it, which
// checks the certificates, is the one marked failed. When that check's error
// says the real problem is in another step, name that step instead.
export function pointedStep(log: string | null): string | null {
  const m = log?.match(/##\[error\][^\n]*See the "([^"]+)" step/);
  return m ? m[1]! : null;
}

// The next time this repo needs to wake: its weekly check, or a scheduled
// build if that comes first.
// How close to expiry an app has to be for Guardian to push harder: the longer
// retry ladder for every build, and another round of tries within a few hours
// when a round runs out, instead of waiting for the next weekly check.
export const EXPIRING_SOON_DAYS = 10;

// How long Guardian waits for someone else's next attempt on a run they've
// been restarting, once the last attempt has finished.
export const OTHERS_GRACE = 30 * MINUTE;
// At night every minute counts, so Guardian waits less before taking over.
export const OTHERS_GRACE_NIGHT = 10 * MINUTE;

export function nearExpiry(s: RepoState, now: number): boolean {
  const left = s.lastUploadAt === null ? null : daysLeft(s.lastUploadAt, now);
  return left !== null && left <= EXPIRING_SOON_DAYS && left > -14;
}

// Minutes between attempts. Builds someone scheduled or started with a button,
// and any build for an app close to expiry, get the longer ladder.
export function retryDelays(s: RepoState, r: { manual?: boolean; asked?: boolean }, now: number): number[] {
  return r.manual || r.asked || nearExpiry(s, now) ? MANUAL_RETRY_DELAYS_MIN : RETRY_DELAYS_MIN;
}

// When the next round starts. With enough data, the earliest hour 1 to 4 hours
// from now whose odds of getting a Mac are close to the best in that window.
// Without it, 1 hour from now.
export function nextTryAt(now: number, mac?: MacOdds | null): number {
  if (!mac) return now + HOUR;
  const hours = [1, 2, 3, 4];
  const slot = (t: number) => {
    const d = new Date(t);
    return (d.getUTCDay() === 0 || d.getUTCDay() === 6 ? 24 : 0) + d.getUTCHours();
  };
  const odds = hours.map((h) => mac.odds[slot(now + h * HOUR)] ?? 0);
  const best = Math.max(...odds);
  return now + hours[odds.findIndex((o) => o >= best * 0.85)]! * HOUR;
}

export function nextWake(s: RepoState, now: number): number {
  const weekly = nextWeekly(now, s.check, s.offsetMinutes);
  let at = s.scheduled ? Math.min(weekly, Math.max(s.scheduled.at, now)) : weekly;
  if (s.asap) at = Math.min(at, Math.max(s.asap.nextAt, now));
  return at;
}

// What a build can clear. An app close to expiry with one of these, or
// nothing wrong, gets tries started on its own. Anything else needs a fix
// from the person first, and another build would only fail the same way.
const BUILD_CAN_FIX = new Set(["expiry_warning", "runner_retries_exhausted", "expiring_retrying", "not_due", "built", "building", "enrolled", "asap_waiting"]);

// Sets Guardian's next try to now when the app is close to expiry (or expired
// in the last two weeks) and nothing is building or waiting to.
export function startExpiringTries(s: RepoState, now: number): boolean {
  if (s.paused || s.checkOnly || s.mode === "dry" || s.autoBuilds === false) return false;
  if (!nearExpiry(s, now) || s.run || s.scheduled || s.asap) return false;
  if (s.phase === "following" || s.phase === "retry_wait") return false;
  if (s.phase === "attention" && !BUILD_CAN_FIX.has(s.lastOutcome ?? "")) return false;
  s.scheduled = { at: now, setAt: now, auto: true };
  s.nextAt = Math.min(s.nextAt, now);
  return true;
}

// Leaves nothing for a check-only repo's timer to act on: no build to follow
// or retry, no build it asked for, no extra tries. Only the weekly look.
export function holdForCheck(s: RepoState, now: number): RepoState {
  s.checkOnly = true;
  if (s.run) {
    s.run = undefined;
    if (s.phase === "following" || s.phase === "retry_wait") {
      s.phase = "idle";
      s.lastOutcome = "building";
    }
  }
  s.asap = undefined;
  s.scheduled = undefined;
  s.nextAt = nextWeekly(now, s.check, s.offsetMinutes);
  return s;
}

// A build the person asked for. Starts tonight's tries now if the window is
// open, otherwise waits for it.
export function requestAsap(s: RepoState, now: number): boolean {
  if (s.asap) return false;
  s.asap = { setAt: now, nextAt: firstAsapTry(now), nights: 0, tries: 0, tonight: 0 };
  return true;
}

// Every build Guardian follows gets the overnight pace of Build as soon as
// possible: during the overnight window, when a try gets no Mac, the next
// starts 8 to 12 minutes later instead of following the slower ladder. Overnight,
// US time, is when GitHub most often has a Mac free.
export function nightRush(s: RepoState, r: { asap?: boolean; othersRetry?: boolean }, now: number): boolean {
  return !r.asap && !r.othersRetry && inNight(now) && now + ASAP_TRY_LENGTH <= nightEnd(now);
}

// During an all-day window (a quiet holiday at GitHub), a build that got no
// Mac overnight is tried again now instead of waiting for tonight or Sunday:
// Build as soon as possible's next try moves up, and a repo whose retries ran
// out gets another round. Returns what changed, for the log.
export function holidayRetry(s: RepoState, now: number): string | null {
  if (s.paused || s.checkOnly || s.mode === "dry" || !inAllDayWindow(now)) return null;
  if (s.asap && !s.run && s.asap.nextAt > now) {
    s.asap.nextAt = now;
    s.nextAt = Math.min(s.nextAt, now);
    return "GitHub is likely quiet today, so Guardian keeps trying your build through the day instead of waiting for tonight.";
  }
  if (s.phase === "attention" && (s.lastOutcome === "runner_retries_exhausted" || s.lastOutcome === "expiring_retrying") && !s.run && !s.scheduled && !s.asap) {
    s.scheduled = { at: now, setAt: now, auto: true, reason: "no_mac_overnight" };
    s.nextAt = Math.min(s.nextAt, now);
    return "GitHub is likely quiet today, so Guardian is trying your build again now instead of waiting for the next check.";
  }
  return null;
}

// The person asked for a build ASAP while Guardian was already following or
// retrying one: that build counts as their first try. One waiting to retry
// tries again now if tonight's window is open.
export function adoptForAsap(s: RepoState, now: number): void {
  if (!s.run || !s.asap) return;
  s.run.asap = true;
  s.asap.tries = Math.max(s.asap.tries, 1);
  s.asap.tonight = inNight(now) ? Math.max(s.asap.tonight, 1) : s.asap.tonight;
  if (s.phase === "retry_wait" && inNight(now) && now + ASAP_TRY_LENGTH <= nightEnd(now)) {
    s.run.retryAt = Math.min(s.run.retryAt ?? now, now);
    s.nextAt = s.run.retryAt;
  }
}

// Right away if tonight's window is open and a try still fits, otherwise when it opens.
export function firstAsapTry(now: number): number {
  return inNight(now) && now + ASAP_TRY_LENGTH <= nightEnd(now) ? now : nextNightStart(now);
}

// Builds people scheduled for a time of their choosing become builds as soon
// as possible: Guardian now picks the hours that have a chance.
export function migrateScheduled(s: RepoState, now: number): boolean {
  if (!s.scheduled || s.scheduled.auto) return false;
  if (!s.asap) s.asap = { setAt: s.scheduled.setAt, nextAt: firstAsapTry(now), nights: 0, tries: 0, tonight: 0 };
  s.scheduled = undefined;
  if (s.phase !== "following" && s.phase !== "retry_wait") s.nextAt = Math.min(s.nextAt, s.asap.nextAt);
  return true;
}

// Keeps a repo's weekly check time in step with the current rules, so a
// change to when Guardian checks applies to repos already enrolled. A check
// that is already due is left alone, so it still runs this wake.
export function refreshSchedule(s: RepoState, app: AppConfig, now: number): boolean {
  const check = defaultCheckTime(app.slot);
  const offset = repoOffsetMinutes(s.repoId);
  const same = s.check.weekday === check.weekday && s.check.hour === check.hour && s.check.minute === check.minute && s.offsetMinutes === offset;
  if (same) return false;
  s.check = check;
  s.offsetMinutes = offset;
  if ((s.phase === "idle" || s.phase === "attention") && now < s.nextAt - MINUTE) s.nextAt = nextWake(s, now);
  return true;
}

