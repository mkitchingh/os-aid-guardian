import type { Job, Run } from "./github";
import { DAY, inMonthlyWindow } from "./time";

export type RunVerdict =
  | "running" // still queued or in progress
  | "built" // the build job succeeded, so the TestFlight upload step ran
  | "nothing_due" // a scheduled run cancelled itself because nothing needed building
  | "runner_start" // no runner was ever assigned; safe to rerun
  | "cancelled" // stopped on GitHub (by a person, or by a newer run) with nothing failing: not a problem to fix
  | "failed"; // anything else: needs a person

const FAILED = new Set(["failure", "cancelled", "timed_out"]);

// Trio 1.1.0 and Loop dev add a job that fails on purpose to post "GitHub was
// too busy" when another job never got a Mac. It isn't a failure of its own.
export const isHelperJob = (job: Job) => /^explain a missing runner$/i.test(job.name.trim());

function isBuildJob(job: Job, buildJob: string): boolean {
  return job.name.toLowerCase() === buildJob.toLowerCase();
}

// A job that failed without ever getting a hosted macOS runner: no runner name,
// no steps, and it asked for a macOS or Xcode image.
export function neverStarted(job: Job): boolean {
  return (
    FAILED.has(job.conclusion ?? "") &&
    !job.runner_name &&
    (job.steps?.length ?? 0) === 0 &&
    job.labels.some((l) => /macos|xcode/i.test(l))
  );
}

// GitHub gave the build job a Mac: it has a runner, or is running.
export function gotMac(jobs: Job[], buildJob: string): boolean {
  return jobs.some((j) => isBuildJob(j, buildJob) && (Boolean(j.runner_name) || j.status === "in_progress"));
}

// When a run (its latest attempt) started. A run's updated_at is no use for
// this: GitHub changes it long after the run, for example when its logs or
// artifacts expire, so a build from August can look like one from December.
export function runStartedAt(run: Run): number {
  return Date.parse(run.run_started_at ?? run.created_at);
}

// When a build reached TestFlight: when its build job finished, or failing
// that, when the run started.
export function uploadTime(run: Run, jobs: Job[], buildJob: string): number {
  const done = jobs.find((j) => isBuildJob(j, buildJob))?.completed_at;
  if (done) return Date.parse(done);
  // Without the job's time, updated_at only counts when it's within a build's
  // length of the start: later than that, GitHub changed the run afterwards.
  const started = runStartedAt(run);
  const updated = run.updated_at ? Date.parse(run.updated_at) : NaN;
  return updated >= started && updated - started < 6 * 60 * 60_000 ? updated : started;
}

export function classifyRun(run: Run, jobs: Job[], buildJob: string): RunVerdict {
  if (run.status !== "completed") return "running";
  const build = jobs.find((j) => isBuildJob(j, buildJob));
  if (run.conclusion === "success") return build?.conclusion === "success" ? "built" : "nothing_due";
  const failed = jobs.filter((j) => FAILED.has(j.conclusion ?? "") && !isHelperJob(j));
  if (failed.length > 0 && failed.every(neverStarted)) return "runner_start";
  if (run.conclusion === "cancelled" && (!build || build.conclusion === "skipped")) {
    // The fork's own "nothing to build" cancel, or a run stopped before it built anything.
    if (run.event === "schedule" || jobs.some((j) => /nothing to build/i.test(j.name))) return "nothing_due";
  }
  // Cancelled, and no job failed on its own: someone (or a newer run) stopped it.
  if (run.conclusion === "cancelled" && failed.every((j) => j.conclusion === "cancelled")) return "cancelled";
  return "failed";
}

export interface ForkSettings {
  scheduledSync: string | null; // value of SCHEDULED_SYNC, if set
  scheduledBuild: string | null; // value of SCHEDULED_BUILD, if set
}

export interface DueInput {
  slotAt: number; // the scheduled check time this decision is for
  now: number;
  lastUploadAt: number | null;
  upstreamAhead: number | null; // null when not checked
  settings: ForkSettings;
}

export type DueReason = "monthly" | "monthly_overdue" | "upstream_updates";

// Mirrors the fork's own rule ("build if the monthly window or new upstream
// commits"), honoring the fork's opt-outs. A missed monthly build is caught up
// once the last upload is 35 days old.
export function buildDue(i: DueInput): DueReason | null {
  const monthlyOn = i.settings.scheduledBuild !== "false";
  const syncOn = i.settings.scheduledSync !== "false";
  if (monthlyOn && inMonthlyWindow(i.slotAt)) return "monthly";
  if (monthlyOn && i.lastUploadAt !== null && i.now - i.lastUploadAt >= 35 * DAY) return "monthly_overdue";
  if (syncOn && (i.upstreamAhead ?? 0) > 0) return "upstream_updates";
  return null;
}

export const LOOKBACK_MS = 6 * 60 * 60_000;

// The most recent run on the branch inside the lookback window, if any.
export function recentRun(runs: Run[], branch: string, now: number): Run | undefined {
  return runs
    .filter((r) => r.head_branch === branch && now - Date.parse(r.created_at) <= LOOKBACK_MS)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
}

export const RETRY_DELAYS_MIN = [30, 60, 120];
// A build someone scheduled themselves: they need it to happen, and only a
// handful run at once, so retry harder. About 4.5 hours in all.
export const MANUAL_RETRY_DELAYS_MIN = [10, 15, 20, 30, 30, 45, 60, 60];
export const TESTFLIGHT_DAYS = 90;

export function daysLeft(lastUploadAt: number, now: number): number {
  return Math.floor((lastUploadAt + TESTFLIGHT_DAYS * DAY - now) / DAY);
}

// "expires in 5 days", "expires tomorrow", "expires today", "expired 4 days ago".
export function expiryWords(days: number): string {
  if (days < -1) return `expired ${-days} days ago`;
  if (days === -1) return "expired yesterday";
  if (days === 0) return "expires today";
  if (days === 1) return "expires tomorrow";
  return `expires in ${days} days`;
}

// Whether a workflow file starts itself on a schedule. Comments are ignored,
// so a schedule that has been commented out counts as none.
export function hasSchedule(source: string): boolean {
  const lines = source.split("\n").map((l) => l.replace(/(^|\s)#.*$/, ""));
  return lines.some((l) => /^\s*schedule\s*:/.test(l)) && lines.some((l) => /^\s*-?\s*cron\s*:/.test(l));
}
