// The shape of one repo's state, the GitHub calls the engine makes, and a
// new repo's starting state. No logic lives here.

import type { AppConfig } from "./apps";
import type { Failure } from "./failure";
import type { Job, Repo, Run, Workflow } from "./github";
import type { MacOdds } from "./store";
import { nextWeekly, type WeeklyTime } from "./time";

export type Mode = "dry" | "live";
export type Phase = "idle" | "following" | "retry_wait" | "attention";

export interface TrackedRun {
  id: number;
  url: string;
  startedBy: "guardian" | "fork";
  retries: number; // tries after the first, counted across every run of this build
  earlier?: number; // attempts made in earlier runs, before GitHub's restart limit moved the build to this run
  firstSeenAt: number;
  retryAt?: number;
  othersRetry?: boolean; // another app or the person is restarting this run; Guardian only watches
  manual?: boolean; // a build the person scheduled: retried harder
  asap?: boolean; // part of a build the person asked for as soon as possible
  stop?: boolean; // the person stopped it: watched to the end, not tried again
  reason?: string; // why Guardian started it
  reenabled?: number; // how many times Guardian turned the workflow back on for it
  asked?: boolean; // a person started it: Check now, I fixed it, Build now, or the Run workflow button on GitHub
  mac?: boolean; // GitHub gave the current attempt's build job a Mac (false: not yet; unset: not looked yet)
  lost?: boolean; // GitHub took the last restart but never queued its jobs: the next try is a new run
  unread?: true; // Guardian started it, but GitHub couldn't show it yet: a 404 soon after isn't a deletion
}

// A build Guardian started (or kept restarting) that just reached TestFlight.
// Set for one wake so the owner can be told what Guardian did.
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
  gone?: "repo" | "install"; // taken off the app, or the app was removed: the repo is to be dropped
  refusals?: number; // wakes in a row where GitHub refused Guardian's change (403/404) though the repo can still be read
  restarts?: number[]; // when Guardian restarted or started a no-Mac build in the last 24 hours (for the daily cap)
  capUntil?: number; // the daily cap is holding restarts back until then (so it is logged once)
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
  // You asked, from the admin page, for one build to be tried back to back
  // until this time: restarted a minute or two after each try that got no Mac.
  push?: { until: number };
  // Signed up through "Check why my build failed": Guardian looks but changes
  // nothing on GitHub and sends no alerts until the person turns on protection.
  checkOnly?: boolean;
  emailDueAt?: number; // protected since this change: needs an alert address by then, or Guardian pauses it
  noEmail?: true; // Guardian paused it because no alert address came in time
  protectionChosen?: boolean; // the person pressed Turn on protection: a later check never undoes it
  lastNoMac?: number; // the latest finished build never got a Mac (when it was queued); cleared by one that did
  // Set for one wake when a night of tries ended without a Mac: the morning email.
  asapMorning?: { at: number; tries: number; nextAt: number };
  justBuilt?: JustBuilt;
  // Set by the first look when a build is already running but an earlier build
  // that got a Mac failed for a real reason: one heads-up email with the fix.
  headsUp?: { at: number };
  // Guardian running the Add Identifiers action for the failure above (see Engine.addIdentifiers).
  addIds?: AddIds;
  // Set for one wake when Guardian's own Add Identifiers run finished: the email with the next step.
  addIdsNote?: { at: number; result: AddIdsResult; runUrl: string };
  // Present while the admin has first-time setup help on for this repo.
  setup?: Setup;
  xcodeCloudSuite?: number; // the latest Xcode Cloud check seen on the fork, so each is noted once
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
  weeklyNoteAt?: number; // when the last Sunday note went out: one a week, however many checks run that day
}

export type AddIdsResult = "done" | "failed" | "no_mac";

// One run of a helper action (Add Identifiers, or a setup step) that Guardian
// starts and restarts until GitHub gives it a Mac (see Engine.followOneShot).
export interface OneShot {
  runId?: number; // the run being followed
  url?: string;
  unreadSince?: number; // Guardian started that run, but GitHub couldn't show it yet
  tries: number; // runs started or restarted
  nextAt: number; // when to look again, or restart
  waiting?: boolean; // the last try got no Mac: restart it at nextAt
}

export interface AddIds extends OneShot {
  forRun: string; // the failed build this is for (its URL)
  result?: AddIdsResult | "skipped"; // finished; skipped: dry run, nothing done
}

// First-time setup help, which the admin turns on for someone whose app has
// never been built. They press each step on their page; Guardian runs it,
// restarting it when GitHub has no Mac.
export type SetupStep = "secrets" | "identifiers" | "certs";
export type SetupResult = "done" | "failed" | "no_mac";
export interface Setup {
  done: Partial<Record<SetupStep, number>>; // when each step last worked
  current?: OneShot & { step: SetupStep; startedAt?: number }; // the step running now, pressed at startedAt
  last?: { step: SetupStep; result: Exclude<SetupResult, "done">; at: number; url: string }; // the last step that didn't work
  note?: { at: number; step: SetupStep; result: SetupResult; url: string }; // a step just finished: the email
}

export interface Asap {
  setAt: number; // when the person asked
  nextAt: number; // when to start the next try
  nights: number; // nights that ended without a Mac
  tries: number; // tries in all
  tonight: number; // tries in the current night
}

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
  commitsSince?(full: string, sha: string, branch: string): Promise<number>; // commits on the branch after sha
  xcodeCloudSuite?(full: string, ref: string): Promise<{ id: number; sha: string } | null>; // Xcode Cloud's check on the commit at ref
  grantsRepo?(repoId: number): Promise<boolean | null>; // false: the repo was taken off the app
  enableWorkflow(full: string, workflowId: number): Promise<void>;
  workflowSource(full: string, branch: string, path: string): Promise<string | null>;
  dispatch(full: string, workflowId: number, ref: string): Promise<number | null>;
  rerunFailedJobs(full: string, runId: number): Promise<void>;
  cancelRun(full: string, runId: number): Promise<void>;
  jobLogTail(full: string, jobId: number, bytes?: number): Promise<string>;
}

export interface Deps {
  now(): number;
  client(installationId: number): Promise<Client>;
  sleep(ms: number): Promise<void>;
  random?(): number; // for the random wait between restarts; tests fix it
  macOdds?(): Promise<MacOdds | null>; // how often each hour gets a Mac, learned across all repos
  refusalsBeforeStop?: number; // an admin setting; the default is in settings.ts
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
