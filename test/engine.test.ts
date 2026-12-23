import { planEmail, renderEmail } from "../src/notify";
import { beforeEach, describe, expect, it } from "vitest";
import { APPS } from "../src/apps";
import { Engine, initialState, nextTryAt, retryDelays, publicStatus, type Client, type RepoState, progressOf, refreshSchedule } from "../src/engine";
import { GitHubError, type Job, type Repo, type Run, type Workflow } from "../src/github";
import { DAY, MINUTE } from "../src/time";
import { job, run } from "./decide.test";
import { MANUAL_RETRY_DELAYS_MIN, RETRY_DELAYS_MIN } from "../src/decide";
import { RULES_VERSION } from "../src/failure";

const utc = (s: string) => Date.parse(s + "Z");
const trio = APPS.find((a) => a.key === "trio")!;
const FULL = "family-org/Trio";

class FakeGitHub implements Client {
  repo: Repo = { id: 16, full_name: FULL, default_branch: "main", archived: false, disabled: false, fork: true, owner: { login: "family-org" }, source: { id: 766196692, full_name: "nightscout/Trio" } };
  workflow: Workflow = { id: 9, path: ".github/workflows/build_trio.yml", state: "disabled_manually" };
  runs: Run[] = [];
  jobs = new Map<number, Job[]>();
  vars: Record<string, string> = {};
  varsError: Error | null = null;
  ahead = 0;
  dispatchReturns: number | null = 500;
  dispatchCreatesRun = true;
  repoError: Error | null = null;
  calls: string[] = [];
  clock: () => number = () => 0;

  async getRepo() {
    this.calls.push("getRepo");
    if (this.repoError) throw this.repoError;
    return this.repo;
  }
  async getWorkflow() {
    this.calls.push("getWorkflow");
    return this.workflow;
  }
  async listRuns() {
    this.calls.push("listRuns");
    return [...this.runs];
  }
  async getRun(_f: string, id: number) {
    this.calls.push(`getRun ${id}`);
    const r = this.runs.find((x) => x.id === id);
    if (!r) throw new GitHubError(404, "run", "nope");
    return r;
  }
  async listJobs(_f: string, id: number) {
    this.calls.push(`listJobs ${id}`);
    return this.jobs.get(id) ?? [];
  }
  async getVariable(_f: string, name: string) {
    if (this.varsError) throw this.varsError;
    return this.vars[name] ?? null;
  }
  async upstreamAhead() {
    this.calls.push("compare");
    return this.ahead;
  }
  source: string | null = "on:\n  workflow_dispatch:\n  schedule:\n    - cron: \"43 6 * * 0\"\n";
  async workflowSource() {
    return this.source;
  }
  async enableWorkflow() {
    this.calls.push("enable");
    this.workflow = { ...this.workflow, state: "active" };
  }
  async dispatch() {
    this.calls.push("dispatch");
    if (this.dispatchCreatesRun) {
      const id = this.dispatchReturns ?? 501;
      this.runs.unshift(run({ id, status: "queued", conclusion: null, created_at: new Date(this.clock()).toISOString(), html_url: `https://gh/runs/${id}` }));
    }
    return this.dispatchReturns;
  }
  async rerunFailedJobs(_f: string, id: number) {
    this.calls.push(`rerun ${id}`);
    const r = this.runs.find((x) => x.id === id)!;
    r.status = "queued";
    r.conclusion = null;
  }
  logs = new Map<number, string>();
  async jobLogTail(_f: string, jobId: number) {
    const l = this.logs.get(jobId);
    if (l === undefined) throw new GitHubError(404, "log", "gone");
    return l;
  }
  mutations() {
    return this.calls.filter((c) => c === "enable" || c === "dispatch" || c.startsWith("rerun"));
  }
}

let now: number;
let gh: FakeGitHub;
const engine = () => {
  const e = new Engine({ now: () => now, client: async () => gh, sleep: async () => {} });
  return e;
};
function state(mode: "dry" | "live" = "live", over: Partial<RepoState> = {}): RepoState {
  return { ...initialState({ repoId: 16, fullName: FULL, installationId: 1, app: trio, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode, now: now - DAY }), ...over };
}
const kinds = (e: Engine) => e.events.map((x) => x.kind).filter((k) => k !== "runner_miss");

beforeEach(() => {
  gh = new FakeGitHub();
  gh.clock = () => now;
});

describe("weekly check", () => {
  it("does nothing on a week with nothing due", async () => {
    now = utc("2026-12-20T08:43:00");
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["not_due"]);
    expect(gh.mutations()).toEqual([]);
    expect(s.nextAt).toBe(utc("2026-12-27T06:48:00"));
    expect(publicStatus(s)).toBe("protected");
  });

  it("on the monthly Sunday enables the disabled workflow, starts the build, and follows it to TestFlight", async () => {
    now = utc("2027-01-10T08:43:00");
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(kinds(e)).toEqual(["enabled", "dispatched"]);
    expect(s.phase).toBe("following");
    expect(s.nextAt).toBe(now + 15 * MINUTE);

    // Still running 15 minutes later.
    now += 15 * MINUTE;
    gh.runs[0]!.status = "in_progress";
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.phase).toBe("following");

    // Finished.
    now += 60 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job()]);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["built"]);
    expect(s.lastUploadAt).toBe(now);
    expect(s.phase).toBe("idle");
    expect(s.nextAt).toBe(utc("2027-01-17T06:48:00"));
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    // Guardian turned the workflow on and started the build, so the owner is told.
    expect(s.justBuilt).toMatchObject({ attempts: 1, reenabled: 1, manual: false });
  });

  it("checks 5 minutes after the fork's slot and starts at once when GitHub turned the workflow off", async () => {
    now = utc("2027-01-10T06:48:00");
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.phase).toBe("following");
  });

  it("waits for the fork's own run while its workflow is on, then acts", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.workflow.state = "active";
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["waiting_for_fork"]);
    expect(gh.mutations()).toEqual([]);
    expect(s.nextAt).toBe(utc("2027-01-10T08:43:00"));
    // Two hours after the slot the fork's run still hasn't appeared.
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(s.phase).toBe("following");
  });

  it("moves an old check time to the new rules without skipping a due check", () => {
    now = utc("2026-12-17T12:00:00");
    const old = state("live", { check: { weekday: 0, hour: 8, minute: 43 }, offsetMinutes: 28, nextAt: utc("2026-12-20T09:11:00") });
    expect(refreshSchedule(old, trio, now)).toBe(true);
    expect(old.check).toEqual({ weekday: 0, hour: 6, minute: 48 });
    expect(old.nextAt).toBe(utc("2026-12-20T06:48:00"));
    expect(refreshSchedule(old, trio, now)).toBe(false);
    // Already due: left alone so this wake still runs the check.
    const due = state("live", { check: { weekday: 0, hour: 8, minute: 43 }, nextAt: utc("2026-12-20T08:43:00") });
    refreshSchedule(due, trio, utc("2026-12-20T08:43:00"));
    expect(due.nextAt).toBe(utc("2026-12-20T08:43:00"));
  });

  it("builds when upstream has new commits", async () => {
    now = utc("2026-12-20T08:43:00");
    gh.ahead = 2;
    gh.workflow.state = "active";
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(s.phase).toBe("following");
  });

  it("doesn't compare a copy with upstream, and still builds when one is due", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.workflow.state = "active";
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-01T20:00:00"), nextAt: now, notFork: true }), "alarm");
    expect(gh.calls).not.toContain("compare");
    expect(kinds(e)).not.toContain("compare_failed");
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(s.phase).toBe("following");
  });

  it("in dry-run mode only says what it would do", async () => {
    now = utc("2027-01-10T08:43:00");
    const e = engine();
    const s = await e.wake(state("dry", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["would_enable", "would_dispatch"]);
    expect(gh.mutations()).toEqual([]);
    expect(s.phase).toBe("idle");
  });

  it("honors SCHEDULED_BUILD=false set in the fork", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.vars.SCHEDULED_BUILD = "false";
    const e = engine();
    await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toEqual(["not_due"]);
  });

  it("does not compare with upstream when SCHEDULED_SYNC=false", async () => {
    now = utc("2026-12-20T08:43:00");
    gh.vars.SCHEDULED_SYNC = "false";
    gh.ahead = 9;
    const e = engine();
    await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.calls).not.toContain("compare");
    expect(gh.mutations()).toEqual([]);
  });

  it("uses defaults and says so when the fork's settings cannot be read", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.varsError = new GitHubError(403, "vars", "Resource not accessible by integration");
    const e = engine();
    await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toContain("settings_unreadable");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
  });

  it("follows a run the fork's own schedule started instead of starting another", async () => {
    now = utc("2027-01-10T08:50:00");
    gh.runs = [run({ id: 42, event: "schedule", status: "in_progress", conclusion: null, created_at: "2027-01-10T06:43:30Z" })];
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(s.phase).toBe("following");
    expect(s.run?.id).toBe(42);
    expect(s.run?.startedBy).toBe("fork");
  });

  it("learns the last upload date from history on its first check", async () => {
    now = utc("2026-12-20T08:43:00");
    gh.runs = [run({ id: 40, created_at: "2026-12-13T16:32:00Z", updated_at: "2026-12-14T00:54:00Z" })];
    gh.jobs.set(40, [job()]);
    const e = engine();
    const s = await e.wake(state("live", { nextAt: now }), "alarm");
    expect(s.lastUploadAt).toBe(utc("2026-12-14T00:54:00"));
  });

  it("catches up a missed monthly build", async () => {
    now = utc("2027-01-24T08:43:00");
    gh.workflow.state = "active";
    const e = engine();
    await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(e.events.find((x) => x.kind === "dispatched")?.detail).toContain("monthly_overdue");
  });
});

describe("runner recovery", () => {
  async function startedBuild(): Promise<RepoState> {
    now = utc("2027-01-10T08:43:00");
    return engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
  }
  function failNoRunner() {
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ name: "Check certificates / Create Certificates", conclusion: "cancelled", runner_name: null, steps: [] })]);
  }

  it("waits 30 minutes, re-enables if GitHub disabled it again, and reruns only the failed jobs", async () => {
    let s = await startedBuild();
    now += 20 * MINUTE;
    failNoRunner();
    let e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["runner_start"]);
    expect(s.phase).toBe("retry_wait");
    expect(s.nextAt).toBe(now + 30 * MINUTE);

    gh.workflow.state = "disabled_inactivity"; // GitHub disabled it again meanwhile
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch", "enable", "rerun 500"]);
    expect(s.phase).toBe("following");
    expect(s.run?.retries).toBe(1);
  });

  it("stops after 3 reruns and asks for attention", async () => {
    let s = await startedBuild();
    for (const delay of [30, 60, 120]) {
      now += 20 * MINUTE;
      failNoRunner();
      s = await engine().wake(s, "alarm");
      expect(s.nextAt - now).toBe(delay * MINUTE);
      now = s.nextAt;
      s = await engine().wake(s, "alarm");
    }
    now += 20 * MINUTE;
    failNoRunner();
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["runner_retries_exhausted"]);
    expect(publicStatus(s)).toBe("attention");
    expect(gh.mutations().filter((m) => m.startsWith("rerun"))).toHaveLength(3);
  });

  it("never retries a real build failure", async () => {
    let s = await startedBuild();
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ conclusion: "failure", steps: [{ name: "Fastlane Build & Archive", conclusion: "failure" }] })]);
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["build_failed"]);
    expect(publicStatus(s)).toBe("attention");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    // No log available: the step is still named.
    expect(s.failure).toMatchObject({ step: "Fastlane Build & Archive", cause: null });
  });

  it("explains a failure from the build log", async () => {
    let s = await startedBuild();
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    const j = job({ conclusion: "failure", steps: [{ name: "Fastlane Build & Archive", conclusion: "failure" }] });
    gh.jobs.set(500, [j]);
    gh.logs.set(j.id, "2026-12-13T07:02:11.0000000Z [!] Could not create another Distribution certificate, reached the maximum number of available Distribution certificates.\n##[error]Process completed with exit code 1.");
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(s.failure?.cause).toContain("most Distribution certificates");
    expect(s.failure?.runUrl).toBe("https://gh/runs/500");
    expect(e.events.at(-1)?.detail).toContain('at "Fastlane Build & Archive"');
  });

  it("flags a build stuck for more than 10 hours", async () => {
    let s = await startedBuild();
    now += 11 * 60 * MINUTE;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["stuck"]);
    expect(publicStatus(s)).toBe("attention");
  });
});

describe("safety", () => {
  it("never sends a second dispatch when the first run cannot be confirmed", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.dispatchReturns = null;
    gh.dispatchCreatesRun = false;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(kinds(e)).toContain("dispatch_unconfirmed");
    expect(publicStatus(s)).toBe("attention");
  });

  it("finds the run when GitHub does not return its ID", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.dispatchReturns = null;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(s.run?.id).toBe(501);
    expect(s.phase).toBe("following");
  });

  it("reports lost access instead of crashing", async () => {
    now = utc("2026-12-20T08:43:00");
    gh.repoError = new GitHubError(404, "/repos/x", "Not Found");
    const e = engine();
    const s = await e.wake(state("live", { nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["access_lost"]);
    expect(publicStatus(s)).toBe("attention");
  });

  it("keeps the schedule when woken early", async () => {
    now = utc("2026-12-16T10:00:00");
    const s0 = state("live", { nextAt: utc("2026-12-20T08:43:00") });
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(gh.calls).toEqual([]);
    expect(s.nextAt).toBe(s0.nextAt);
  });

  it("does nothing while paused", async () => {
    now = utc("2027-01-10T08:43:00");
    const s = await engine().wake(state("live", { paused: true, nextAt: now }), "alarm");
    expect(gh.calls).toEqual([]);
    expect(publicStatus(s)).toBe("paused");
  });

  it("warns 20 days before the TestFlight build expires, once", async () => {
    now = utc("2027-02-21T08:43:00");
    const up = now - 71 * DAY;
    gh.workflow.state = "active";
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: up, nextAt: now }), "alarm");
    // 71 days old is also past the 35-day catch-up, so it starts a build too.
    expect(kinds(e)).toContain("expiry_warning");
    expect(gh.mutations()).toEqual(["dispatch"]);
  });
});

import { defaultScheduleTime, nextWake, scheduleTime } from "../src/engine";

describe("scheduled builds", () => {
  it("defaults to the start of the quiet window, 03:07 UTC", () => {
    expect(new Date(defaultScheduleTime(utc("2026-12-15T22:00:00"))).toISOString()).toBe("2026-12-16T03:07:00.000Z");
    // Too close to 03:07 already: the next day.
    expect(new Date(defaultScheduleTime(utc("2026-12-16T03:00:00"))).toISOString()).toBe("2026-12-17T03:07:00.000Z");
  });

  it("nudges round times and rejects bad ones", () => {
    const n = utc("2026-12-15T22:00:00");
    expect(scheduleTime(utc("2026-12-16T04:00:00"), n)).toEqual({ at: utc("2026-12-16T04:07:00") });
    expect(scheduleTime(utc("2026-12-16T04:30:00"), n)).toEqual({ at: utc("2026-12-16T04:37:00") });
    expect(scheduleTime(utc("2026-12-16T04:12:00"), n)).toEqual({ at: utc("2026-12-16T04:12:00") });
    expect(scheduleTime(n + MINUTE, n)).toHaveProperty("error");
    expect(scheduleTime(n + 15 * DAY, n)).toHaveProperty("error");
    expect(scheduleTime(NaN, n)).toHaveProperty("error");
  });

  it("wakes for a scheduled build before the weekly check", () => {
    now = utc("2026-12-15T22:00:00");
    const s = state("live", { scheduled: { at: utc("2026-12-16T03:07:00"), setAt: now } });
    expect(nextWake(s, now)).toBe(utc("2026-12-16T03:07:00"));
    expect(nextWake({ ...s, scheduled: undefined }, now)).toBe(utc("2026-12-20T06:48:00"));
  });

  it("starts the build at the chosen time, even outside the monthly window", async () => {
    now = utc("2026-12-16T03:07:00");
    gh.workflow.state = "disabled_manually";
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), scheduled: { at: now, setAt: now - DAY }, nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.scheduled).toBeUndefined();
    expect(s.run?.manual).toBe(true);
    expect(e.events.find((x) => x.kind === "dispatched")?.detail).toContain("scheduled by you");
  });

  it("only logs in dry-run mode", async () => {
    now = utc("2026-12-16T03:07:00");
    const e = engine();
    const s = await e.wake(state("dry", { lastUploadAt: utc("2026-12-13T20:00:00"), scheduled: { at: now, setAt: now - DAY }, nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toContain("would_dispatch");
    expect(s.scheduled).toBeUndefined();
  });

  it("skips when a build just reached TestFlight", async () => {
    now = utc("2026-12-16T03:07:00");
    const e = engine();
    await e.wake(state("live", { lastUploadAt: now - 2 * 60 * MINUTE, scheduled: { at: now, setAt: now - DAY }, nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toEqual(["scheduled_skipped"]);
  });

  it("retries a scheduled build harder: 8 reruns, starting at 10 minutes", async () => {
    now = utc("2026-12-16T03:07:00");
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), scheduled: { at: now, setAt: now - DAY }, nextAt: now }), "alarm");
    const delays: number[] = [];
    for (let i = 0; i < 9; i++) {
      now += 20 * MINUTE;
      Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
      gh.jobs.set(500, [job({ name: "Build", conclusion: "cancelled", runner_name: null, steps: [] })]);
      const e = engine();
      s = await e.wake(s, "alarm");
      if (s.phase !== "retry_wait") {
        expect(kinds(e)).toEqual(["runner_retries_exhausted"]);
        break;
      }
      delays.push((s.nextAt - now) / MINUTE);
      now = s.nextAt;
      s = await engine().wake(s, "alarm");
    }
    expect(delays).toEqual([10, 15, 20, 30, 30, 45, 60, 60]);
  });

  it("reports where a scheduled build stands while it retries", async () => {
    now = utc("2026-12-16T15:50:00");
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), scheduled: { at: now, setAt: now - DAY }, nextAt: now }), "alarm");
    expect(progressOf(s)).toEqual({ state: "running", attempt: 1, attempts: 9 });
    now += 16 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ name: "Build", conclusion: "cancelled", runner_name: null, steps: [] })]);
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(e.events.at(-1)?.detail).toBe("GitHub didn't give the build a Mac. Trying again in 10 minutes.");
    // Retries after this one: 15+20+30+30+45+60+60 = 260 minutes.
    expect(progressOf(s)).toEqual({ state: "waiting_retry", attempt: 1, attempts: 9, retryAt: now + 10 * MINUTE, giveUpBy: now + 270 * MINUTE });
    now = s.nextAt;
    const e2 = engine();
    s = await e2.wake(s, "alarm");
    expect(e2.events.at(-1)?.detail).toBe("Started attempt 2 of 9.");
    expect(progressOf(s)).toEqual({ state: "running", attempt: 2, attempts: 9 });
  });

  it("records how long a build waited for a Mac", async () => {
    now = utc("2026-12-16T03:07:00");
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), scheduled: { at: now, setAt: now - DAY }, nextAt: now }), "alarm");
    now += 70 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", run_started_at: "2026-12-16T03:07:05Z", updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job({ started_at: "2026-12-16T03:19:05Z", labels: ["macos-26"] })]);
    const e = engine();
    s = await e.wake(s, "alarm");
    const w = e.events.find((x) => x.kind === "runner_wait");
    expect(w?.data).toMatchObject({ wait_s: 720, hour_utc: 3, dow_utc: 3 });
    expect(s.lastOutcome).toBe("built");
  });
});

describe("forks with no build schedule", () => {
  const NO_SCHEDULE = "on:\n  workflow_dispatch:\n  # schedule:\n  #   - cron: \"43 6 * * 0\"\njobs: {}\n";

  it("starts a due build right away instead of waiting for a run that won't come", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.workflow.state = "active";
    gh.source = NO_SCHEDULE;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["no_schedule", "dispatched"]);
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(s.noSchedule).toBe(true);
    expect(s.phase).toBe("following");
  });

  it("does nothing when no build is due, and only notes the missing schedule once", async () => {
    now = utc("2026-12-20T06:48:00");
    gh.workflow.state = "active";
    gh.source = NO_SCHEDULE;
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["no_schedule", "not_due"]);
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["not_due"]);
    expect(gh.mutations()).toEqual([]);
  });

  it("doesn't start a build when the person turned automatic builds off", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.source = NO_SCHEDULE;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, autoBuilds: false }), "alarm");
    expect(kinds(e)).toEqual(["no_schedule", "auto_builds_off"]);
    expect(gh.mutations()).toEqual([]);
    expect(publicStatus(s)).toBe("protected");
  });

  it("still warns before the app expires when automatic builds are off", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.source = NO_SCHEDULE;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: now - 75 * DAY, nextAt: now, autoBuilds: false, noSchedule: true }), "alarm");
    expect(kinds(e)).toEqual(["expiry_warning", "auto_builds_off"]);
    expect(s.lastOutcome).toBe("expiry_warning");
    expect(gh.mutations()).toEqual([]);
  });

  it("skips the monthly build when one was done by hand a few days earlier", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.source = NO_SCHEDULE;
    gh.runs = [run({ id: 77, event: "workflow_dispatch", created_at: "2027-01-08T01:00:00Z", updated_at: "2027-01-08T01:35:00Z" })];
    gh.jobs.set(77, [job({ name: "Build", conclusion: "success" })]);
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, noSchedule: true }), "alarm");
    expect(kinds(e)).toEqual(["built_recently", "not_due"]);
    expect(s.lastUploadAt).toBe(utc("2027-01-08T01:35:00"));
    expect(gh.mutations()).toEqual([]);
  });

  it("keeps the last known answer when the workflow file can't be read", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.workflow.state = "active";
    gh.source = null;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, noSchedule: true }), "alarm");
    expect(kinds(e)).toEqual(["dispatched"]);
    expect(s.noSchedule).toBe(true);
  });

  it("goes back to waiting for the fork's run when a schedule returns", async () => {
    now = utc("2027-01-10T06:48:00");
    gh.workflow.state = "active";
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, noSchedule: true }), "alarm");
    expect(kinds(e)).toEqual(["schedule_found", "waiting_for_fork"]);
    expect(s.noSchedule).toBe(false);
  });
});

describe("builds that don't bring the fork up to date", () => {
  async function updateBuild(stillBehind: number) {
    now = utc("2026-12-20T06:48:00");
    gh.source = "on:\n  workflow_dispatch:\n";
    gh.ahead = 2;
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, noSchedule: true }), "alarm");
    expect(gh.mutations()).toContain("dispatch");
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job()]);
    gh.ahead = stillBehind;
    e = engine();
    s = await e.wake(s, "alarm");
    return { s, e };
  }

  it("notices when an update build didn't pull in the updates, and says so in the email", async () => {
    const { s, e } = await updateBuild(2);
    expect(kinds(e)).toEqual(["sync_blocked", "built"]);
    expect(s.syncBlocked).toBe(true);
    expect(s.justBuilt?.syncBlocked).toBe(true);
    const mail = renderEmail("built_by_guardian", s, now);
    expect(mail.subject).toBe("Trio built, but it didn't get the update");
    expect(mail.text).toContain("workflow permission");
  });

  it("doesn't rebuild every week for the same updates, but Check now still tries", async () => {
    let { s } = await updateBuild(2);
    now = s.nextAt;
    let e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["sync_blocked", "not_due"]);
    const before = gh.mutations().filter((m) => m === "dispatch").length;
    e = engine();
    s = await e.wake(s, "check_now");
    expect(gh.mutations().filter((m) => m === "dispatch").length).toBe(before + 1);
  });

  it("stays quiet when the update build caught the fork up", async () => {
    const { s, e } = await updateBuild(0);
    expect(kinds(e)).toEqual(["built"]);
    expect(s.syncBlocked).toBe(false);
    expect(renderEmail("built_by_guardian", s, now).subject).toBe("Trio: Guardian started your build and it reached TestFlight");
  });
});

describe("a GH_PAT without the workflow permission", () => {
  async function guardianBuild(checkLog: string, outcome: "success" | "failure") {
    now = utc("2026-12-20T06:48:00");
    gh.source = "on:\n  workflow_dispatch:\n";
    gh.ahead = 2;
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, noSchedule: true }), "alarm");
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: outcome, updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [
      job({ id: 71, name: "Check status to decide whether to build", conclusion: "success", labels: ["ubuntu-latest"] }),
      job({ id: 72, conclusion: outcome }),
    ]);
    gh.logs.set(71, checkLog);
    gh.logs.set(72, "error: something else");
    gh.ahead = 0;
    e = engine();
    s = await e.wake(s, "alarm");
    return { s, e };
  }
  const NO_WF = "2026-12-20T06:50:01.1Z The GH_PAT secret has repo (but not workflow) permissions.";

  it("adds a note to the success email", async () => {
    const { s, e } = await guardianBuild(NO_WF, "success");
    expect(kinds(e)).toContain("token_no_workflow");
    expect(s.tokenNoWorkflow).toBe(true);
    const mail = renderEmail("built_by_guardian", s, now);
    expect(mail.subject).toBe("Trio: Guardian started your build and it reached TestFlight");
    expect(mail.text).toContain("One more thing to fix:");
    expect(mail.html).toContain("Tick the workflow box");
  });

  it("adds it after the main problem in a failure email", async () => {
    const { s } = await guardianBuild(NO_WF, "failure");
    const mail = renderEmail("build_failed", s, now);
    expect(mail.text.indexOf("What to do:")).toBeLessThan(mail.text.indexOf("One more thing to fix:"));
  });

  it("leaves it out when the token is fine", async () => {
    const { s } = await guardianBuild("The GH_PAT secret has repo and workflow permissions.", "success");
    expect(s.tokenNoWorkflow).toBe(false);
    expect(renderEmail("built_by_guardian", s, now).text).not.toContain("One more thing");
  });
});

describe("the first look when a repo is added", () => {
  it("explains the last failed build right away, and changes nothing on GitHub", async () => {
    now = utc("2026-12-21T23:10:00");
    gh.runs = [run({ id: 610, status: "completed", conclusion: "failure", created_at: "2026-12-21T20:00:00Z", html_url: "https://gh/runs/610" })];
    gh.jobs.set(610, [
      job({ id: 81, name: "Check status to decide whether to build", conclusion: "success", labels: ["ubuntu-latest"] }),
      job({ id: 82, name: "Check certificates / Validate / Fastlane", conclusion: "failure", steps: [{ name: "Validate Fastlane Secrets", conclusion: "failure" }] as any }),
    ]);
    gh.logs.set(81, "The GH_PAT secret has repo (but not workflow) permissions.");
    gh.logs.set(82, "::error::Verify that the latest developer program license agreement has been accepted at https://developer.apple.com/account");
    const e = engine();
    const s = await e.firstLook(state("live", { lastUploadAt: null }));
    expect(s.phase).toBe("attention");
    expect(s.lastOutcome).toBe("build_failed");
    expect(s.failure?.cause).toContain("License Agreement");
    expect(s.tokenNoWorkflow).toBe(true);
    expect(gh.mutations()).toEqual([]);
  });

  const appGroupFailure = (id: number, at: string) => {
    gh.jobs.set(id, [
      job({ id: id * 10, name: "Build", conclusion: "failure", steps: [{ name: "Fastlane Build & Archive", conclusion: "success" }, { name: "Check certificates after a failed build", conclusion: "failure" }] as any }),
    ]);
    gh.logs.set(
      id * 10,
      `${at} ##[error]\u274C Assign the Trio App Group (group.org.nightscout.***.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch Complication (org.nightscout.***.trio.watchkitapp.TrioWatchComplication). You only need to do this once.\n${at} ##[error]\u274C The build failed, and the Distribution certificate is valid. See the "Fastlane Build & Archive" step for details.`,
    );
    return run({ id, status: "completed", conclusion: "failure", created_at: at, html_url: `https://gh/runs/${id}` });
  };
  const noMac = (id: number, at: string) => {
    gh.jobs.set(id, [job({ id: id * 10, conclusion: "cancelled", runner_name: null, steps: [] as any })]);
    return run({ id, status: "completed", conclusion: "failure", created_at: at });
  };

  it("looks past builds that never got a Mac to the last one that failed for real", async () => {
    now = utc("2026-12-22T22:30:00");
    gh.runs = [noMac(701, "2026-12-22T21:28:00Z"), noMac(702, "2026-12-22T19:00:00Z"), appGroupFailure(703, "2026-12-20T00:45:00Z")];
    const e = engine();
    const s = await e.firstLook(state("live", { lastUploadAt: utc("2026-12-05T21:35:00") }));
    expect(s.phase).toBe("attention");
    expect(s.lastOutcome).toBe("build_failed");
    expect(s.failure?.cause).toMatch(/App Group/);
    expect(s.failure?.step).toBe("Fastlane Build & Archive");
    expect(s.failure?.runUrl).toBe("https://gh/runs/703");
    expect(gh.mutations()).toEqual([]);
  });

  it("doesn't dig up a failure from before the last build that worked", async () => {
    now = utc("2026-12-22T22:30:00");
    gh.runs = [noMac(701, "2026-12-22T21:28:00Z"), run({ id: 702, status: "completed", conclusion: "success", created_at: "2026-12-05T21:00:00Z", updated_at: "2026-12-05T21:35:00Z" }), appGroupFailure(703, "2026-12-01T00:45:00Z")];
    gh.jobs.set(702, [job({ id: 7020, name: "Build", conclusion: "success", steps: [{ name: "Fastlane upload to TestFlight", conclusion: "success" }] as any })]);
    const s = await engine().firstLook(state("live", { lastUploadAt: null }));
    expect(s.lastUploadAt).toBe(utc("2026-12-05T21:35:00"));
    expect(s.phase).not.toBe("attention");
  });

  it("sends a heads-up when a build is running but the last real build failed", async () => {
    now = utc("2026-12-22T22:30:00");
    gh.runs = [run({ id: 700, status: "queued", conclusion: null, created_at: "2026-12-22T22:25:00Z" }), appGroupFailure(703, "2026-12-20T00:45:00Z")];
    const e = engine();
    const s = await e.firstLook(state("live", { lastUploadAt: utc("2026-12-05T21:35:00") }));
    expect(s.phase).toBe("following");
    expect(s.run?.id).toBe(700);
    expect(s.headsUp).toBeDefined();
    expect(s.failure?.cause).toMatch(/App Group/);
    const plan = planEmail(s, null, now);
    expect(plan.send?.kind).toBe("heads_up");
    expect(planEmail(s, plan.emailed, now).send).toBeNull(); // only once
    const mail = renderEmail("heads_up", s, now);
    expect(mail.subject).toBe("Trio: fix this before your build finishes");
    expect(mail.text).toContain("App Group");
    expect(mail.text).not.toMatch(/\u2014/);
  });

  it("reads the log again for a failure that was recorded without a cause", async () => {
    now = utc("2026-12-23T01:00:00");
    gh.runs = [appGroupFailure(703, "2026-12-20T00:45:00Z")];
    const before = state("live", {
      phase: "attention",
      lastOutcome: "build_failed",
      nextAt: now + DAY,
      failure: { job: "Build", step: "Check certificates after a failed build", cause: null, fix: [], excerpt: null, runUrl: "https://gh/runs/703" },
    });
    let e = engine();
    let s = await e.wake(before, "alarm");
    expect(s.failure?.cause).toMatch(/App Group/);
    expect(s.failure?.step).toBe("Fastlane Build & Archive");
    expect(kinds(e)).toEqual(["cause_found"]);
    expect(gh.mutations()).toEqual([]);
    expect(planEmail(s, null, now).send?.kind).toBe("build_failed");
    expect(renderEmail("build_failed", s, now).text).toContain("App Group");

    // Only tried once, even if the log can't be read.
    gh.logs.clear();
    const again = { ...before, failure: { ...before.failure!, reread: RULES_VERSION } };
    e = engine();
    s = await e.wake(again, "alarm");
    expect(s.failure?.cause).toBeNull();
    expect(e.events).toEqual([]);
  });

  it("checks the GH_PAT permission even when a build is running at sign-up", async () => {
    now = utc("2026-12-22T22:30:00");
    gh.runs = [run({ id: 700, status: "queued", conclusion: null, created_at: "2026-12-22T22:25:00Z" }), appGroupFailure(703, "2026-12-20T00:45:00Z")];
    gh.jobs.set(703, [job({ id: 7031, name: "Check status to decide whether to build", conclusion: "success", labels: ["ubuntu-latest"] }), ...gh.jobs.get(703)!]);
    gh.logs.set(7031, "The GH_PAT secret has repo (but not workflow) permissions.");
    const s = await engine().firstLook(state("live", { lastUploadAt: utc("2026-12-05T21:35:00") }));
    expect(s.phase).toBe("following");
    expect(s.tokenNoWorkflow).toBe(true);
    expect(gh.mutations()).toEqual([]);
  });

  it("reads a failure again when newer rules might explain it, but only once per rules version", async () => {
    now = utc("2026-12-23T05:00:00");
    gh.runs = [appGroupFailure(703, "2026-12-20T00:45:00Z")];
    const old = state("live", {
      phase: "attention",
      lastOutcome: "build_failed",
      nextAt: now + 3 * DAY,
      // Read tonight under the earlier rules: an excerpt but no cause.
      failure: { job: "Build", step: "Fastlane Build & Archive", cause: null, fix: [], excerpt: "ERROR:  exit 1", runUrl: "https://gh/runs/703", reread: true },
    });
    let e = engine();
    const s = await e.fillCause(old);
    expect(s.failure?.cause).toMatch(/App Group/);
    expect(s.failure?.reread).toBe(RULES_VERSION);
    // Already read under the current rules: left alone.
    const current = { ...old, failure: { ...old.failure!, reread: RULES_VERSION } };
    e = engine();
    expect(await e.fillCause(current)).toEqual(current);
    expect(e.events).toEqual([]);
  });

  it("fills in a missing cause without running a check or changing anything on GitHub", async () => {
    now = utc("2026-12-23T04:00:00");
    gh.runs = [appGroupFailure(703, "2026-12-20T00:45:00Z")];
    const before = state("live", {
      phase: "attention",
      lastOutcome: "build_failed",
      nextAt: now + 3 * DAY,
      failure: { job: "Build", step: "Check certificates after a failed build", cause: null, fix: [], excerpt: null, runUrl: "https://gh/runs/703" },
    });
    const e = engine();
    const s = await e.fillCause(before);
    expect(s.failure?.cause).toMatch(/App Group/);
    expect(s.phase).toBe("attention");
    expect(s.nextAt).toBe(before.nextAt);
    expect(kinds(e)).toEqual(["cause_found"]);
    expect(gh.mutations()).toEqual([]);
    expect(gh.calls.filter((c) => c === "getRepo" || c === "listRuns")).toEqual([]); // not a check
    // A repo with nothing missing is left alone.
    const e2 = engine();
    expect(await e2.fillCause(s)).toEqual(s);
    expect(e2.events).toEqual([]);
  });

  it("follows a build that is running when the repo is added", async () => {
    now = utc("2026-12-21T23:10:00");
    gh.runs = [run({ id: 611, status: "queued", conclusion: null, created_at: "2026-12-21T23:05:00Z" })];
    const e = engine();
    const s = await e.firstLook(state("live", { lastUploadAt: null }));
    expect(s.phase).toBe("following");
    expect(s.run?.id).toBe(611);
    expect(gh.mutations()).toEqual([]);
  });

  it("says a missed Mac isn't their fault and raises nothing", async () => {
    now = utc("2026-12-21T23:10:00");
    gh.runs = [run({ id: 612, status: "completed", conclusion: "failure", created_at: "2026-12-21T22:15:00Z" })];
    gh.jobs.set(612, [
      job({ id: 91, conclusion: "cancelled", runner_name: null, steps: [] as any }),
      job({ id: 92, name: "Explain a missing runner", conclusion: "failure", labels: ["ubuntu-latest"] }),
    ]);
    const e = engine();
    const s = await e.firstLook(state("live", { lastUploadAt: null }));
    expect(kinds(e)).toContain("first_look_no_mac");
    expect(s.phase).not.toBe("attention");
  });
});


describe("overnight fixes", () => {
  async function waitingToRetry(): Promise<RepoState> {
    now = utc("2027-01-10T08:43:00");
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    now += 20 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    return s;
  }

  it("turns a workflow back on when it's off before a retry, and never blames a person", async () => {
    let s = await waitingToRetry();
    gh.workflow.state = "disabled_manually";
    now = s.nextAt;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch", "enable", "rerun 500"]);
    expect(s.phase).toBe("following");
    expect(e.events.map((x) => x.detail).join(" ")).not.toMatch(/by hand|someone with access/);
  });

  it("still turns on a fork's workflow Guardian has never seen on", async () => {
    now = utc("2027-01-10T08:43:00");
    await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
  });

  it("stops retrying when a newer build already reached TestFlight, and drops the scheduled build", async () => {
    let s = await waitingToRetry();
    s.scheduled = { at: now + 600 * MINUTE, setAt: now - 60 * MINUTE };
    const newer = run({ id: 777, status: "completed", conclusion: "success", created_at: new Date(now + 5 * MINUTE).toISOString(), updated_at: new Date(now + 40 * MINUTE).toISOString(), html_url: "https://gh/runs/777" });
    gh.runs.unshift(newer);
    gh.jobs.set(777, [job({ id: 7770, conclusion: "success" })]);
    now = s.nextAt;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["newer_build", "scheduled_cancelled"]);
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.phase).toBe("idle");
    expect(s.scheduled).toBeUndefined();
    expect(s.lastUploadAt).toBe(Date.parse(newer.updated_at!));
  });
});

describe("a scheduled build after the person built on their own", () => {
  it("is skipped when a build reached TestFlight after it was scheduled", async () => {
    now = utc("2026-12-23T00:07:00");
    gh.workflow.state = "disabled_manually";
    gh.runs = [run({ id: 900, status: "completed", conclusion: "success", created_at: "2026-12-22T08:29:23Z", updated_at: "2026-12-22T09:01:40Z" })];
    gh.jobs.set(900, [job({ id: 9001, conclusion: "success" })]);
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-09-22T14:30:00"), nextAt: now + 7 * DAY, scheduled: { at: now, setAt: utc("2026-12-21T22:09:00") } }), "alarm");
    expect(kinds(e)).toEqual(["scheduled_skipped"]);
    expect(gh.mutations()).toEqual([]);
    expect(s.lastUploadAt).toBe(Date.parse("2026-12-22T09:01:40Z"));
  });
});

describe("the look when someone signs in", () => {
  it("clears a problem that a later build fixed, without touching GitHub", async () => {
    now = utc("2026-12-22T14:00:00");
    gh.workflow.state = "disabled_manually";
    gh.runs = [run({ id: 900, status: "completed", conclusion: "success", created_at: "2026-12-22T08:29:23Z", updated_at: "2026-12-22T09:01:40Z" })];
    gh.jobs.set(900, [job({ id: 9001, conclusion: "success" })]);
    const e = engine();
    const s = await e.lookNow(state("live", { phase: "attention", lastOutcome: "runner_retries_exhausted", lastUploadAt: utc("2026-09-22T14:30:00"), nextAt: now + 7 * DAY }));
    expect(s.phase).toBe("idle");
    expect(s.lastOutcome).toBe("built");
    expect(s.lastUploadAt).toBe(Date.parse("2026-12-22T09:01:40Z"));
    expect(kinds(e)).toContain("fixed_by_build");
    expect(gh.mutations()).toEqual([]);
  });

  it("leaves an access problem alone and doesn't look twice in 10 minutes", async () => {
    now = utc("2026-12-22T14:00:00");
    gh.runs = [run({ id: 901, status: "completed", conclusion: "failure", created_at: "2026-12-22T08:29:23Z" })];
    gh.jobs.set(901, [job({ id: 9011, conclusion: "failure", steps: [{ name: "Build", conclusion: "failure" }] as any })]);
    const e = engine();
    const s = await e.lookNow(state("live", { phase: "attention", lastOutcome: "access_lost", nextAt: now + 7 * DAY }));
    expect(s.lastOutcome).toBe("access_lost");
    const again = await engine().lookNow(s);
    expect(again).toBe(s);
  });
});

describe("living alongside other helpers", () => {
  async function waiting(): Promise<RepoState> {
    now = utc("2027-01-10T08:43:00");
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    now += 20 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure", run_attempt: 1 });
    gh.jobs.set(500, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    return s;
  }

  it("only watches when someone else already restarted the run", async () => {
    let s = await waiting();
    Object.assign(gh.runs[0]!, { status: "queued", conclusion: null, run_attempt: 2 });
    now = s.nextAt;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["restarted_by_someone_else"]);
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.phase).toBe("following");
    expect(s.run?.othersRetry).toBe(true);
  });

  async function othersAttemptGotNoMac(lastUploadAt: number): Promise<RepoState> {
    now = utc("2027-01-10T08:43:00");
    let s = await engine().wake(state("live", { lastUploadAt, nextAt: now }), "alarm");
    now += 20 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure", run_attempt: 1 });
    gh.jobs.set(500, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    // Someone else restarts it before Guardian's retry, and their attempt gets no Mac either.
    Object.assign(gh.runs[0]!, { status: "queued", conclusion: null, run_attempt: 2 });
    now = s.nextAt;
    s = await engine().wake(s, "alarm");
    expect(s.run?.othersRetry).toBe(true);
    now += 20 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure", run_attempt: 2, updated_at: new Date(now).toISOString() });
    return s;
  }

  it("stops showing building soon after someone else's attempt ends with no new one", async () => {
    let s = await othersAttemptGotNoMac(utc("2026-12-13T20:00:00"));
    s = await engine().wake({ ...s, nextAt: now }, "alarm");
    expect(s.phase).toBe("following"); // still waiting for their next attempt
    now += 31 * MINUTE;
    const e = engine();
    s = await e.wake({ ...s, nextAt: now }, "alarm");
    expect(kinds(e)).toContain("left_to_others");
    expect(publicStatus(s)).toBe("protected");
    expect(s.run).toBeUndefined();
  });

  it("takes over the retries when someone else stops and the app expires soon", async () => {
    let s = await othersAttemptGotNoMac(utc("2026-10-15T20:00:00")); // about 2 days left
    now += 31 * MINUTE;
    const e = engine();
    s = await e.wake({ ...s, nextAt: now }, "alarm");
    expect(kinds(e)).toContain("expiring_retrying");
    expect(s.scheduled?.auto).toBe(true);
    expect(s.run).toBeUndefined();
  });

  it("doesn't call a single refused request lost access when the repo is still readable", async () => {
    let s = await waiting();
    const original = gh.rerunFailedJobs.bind(gh);
    gh.rerunFailedJobs = async () => {
      throw new GitHubError(403, "/repos/x/actions/runs/500/rerun-failed-jobs", "refused");
    };
    now = s.nextAt;
    const e = engine();
    s = await e.wake(s, "alarm");
    gh.rerunFailedJobs = original;
    expect(kinds(e)).not.toContain("access_lost");
    expect(s.lastOutcome).not.toBe("access_lost");
  });

  it("doesn't clear an expiry warning on sign-in with a build that's already known", async () => {
    now = utc("2026-12-22T15:00:00");
    gh.runs = [run({ id: 950, status: "completed", conclusion: "success", created_at: "2026-09-27T14:00:00Z", updated_at: "2026-09-27T15:21:00Z" })];
    gh.jobs.set(950, [job({ id: 9501, conclusion: "success" })]);
    const e = engine();
    const s = await e.lookNow(state("live", { phase: "attention", lastOutcome: "expiry_warning", lastUploadAt: Date.parse("2026-09-27T15:21:00Z"), nextAt: now + DAY }));
    expect(s.lastOutcome).toBe("expiry_warning");
    expect(kinds(e)).not.toContain("fixed_by_build");
  });
});

describe("an app about to expire", () => {
  function failNoRunner() {
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(gh.runs[0]!.id, [job({ name: "Build", conclusion: "cancelled", runner_name: null, steps: [] })]);
  }

  it("keeps trying after the retries run out, with one email", async () => {
    now = utc("2027-01-10T08:43:00"); // a Sunday
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-10-17T20:00:00"), nextAt: now }), "alarm");
    // About 5 days left, so the longer ladder.
    for (let i = 0; i < MANUAL_RETRY_DELAYS_MIN.length; i++) {
      now += 20 * MINUTE;
      failNoRunner();
      s = await engine().wake(s, "alarm");
      now = s.nextAt;
      s = await engine().wake(s, "alarm");
    }
    now += 20 * MINUTE;
    failNoRunner();
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["expiring_retrying"]);
    expect(s.scheduled?.auto).toBe(true);
    expect(s.nextAt).toBe(s.scheduled!.at);
    const first = planEmail(s, null, now);
    expect(first.send?.kind).toBe("expiring_retrying");

    // The next try starts a fresh build, and doesn't send a second email.
    now = s.nextAt;
    gh.runs.unshift(run({ id: 501, status: "queued", conclusion: null, created_at: new Date(now).toISOString() }));
    const e2 = engine();
    s = await e2.wake(s, "alarm");
    expect(kinds(e2)).toContain("dispatched");
    expect(e2.events.find((x) => x.kind === "dispatched")?.detail).toContain("another try, because the app expires soon");
    expect(planEmail(s, first.emailed, now).send).toBeNull();
  });

  it("starts the next round an hour later without data", () => {
    expect(nextTryAt(utc("2026-12-22T15:00:00"))).toBe(utc("2026-12-22T16:00:00"));
  });

  it("uses the longer ladder for any build within 10 days of expiry", () => {
    const base = state("live", { lastUploadAt: utc("2026-10-01T12:00:00") });
    // Expires around Dec 30.
    expect(retryDelays(base, {}, utc("2026-12-21T12:00:00"))).toEqual(MANUAL_RETRY_DELAYS_MIN);
    expect(retryDelays(base, {}, utc("2026-12-15T12:00:00"))).toEqual(RETRY_DELAYS_MIN);
    expect(retryDelays(base, { manual: true }, utc("2026-12-15T12:00:00"))).toEqual(MANUAL_RETRY_DELAYS_MIN);
  });
});

describe("learned Mac odds and the Sunday note", () => {
  it("picks the earliest hour with close to the best odds", () => {
    const odds = Array<number>(48).fill(0.2);
    const now = utc("2026-12-22T15:00:00"); // Tuesday
    odds[17] = 0.6; // weekdays 17:00 UTC
    odds[18] = 0.9;
    odds[22] = 1; // too far out
    expect(new Date(nextTryAt(now, { odds, samples: 100 })).getUTCHours()).toBe(18);
    // No data yet: an hour from now.
    expect(nextTryAt(now, null)).toBe(utc("2026-12-22T16:00:00"));
  });

  it("sends the Sunday note only after the weekly check, and only to people who asked", async () => {
    now = utc("2026-12-20T08:43:00");
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, weeklyNote: true }), "alarm");
    const plan = planEmail(s, null, now);
    expect(plan.send?.kind).toBe("weekly_note");
    expect(renderEmail("weekly_note", s, now).text).toContain("nothing needs you");
    e = engine();
    s = await e.wake(s, "check_now");
    expect(planEmail(s, null, now).send).toBeNull();
    e = engine();
    const off = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(planEmail(off, null, now).send).toBeNull();
  });
});
