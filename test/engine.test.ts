import { planEmail, renderEmail } from "../src/notify";
import { beforeEach, describe, expect, it } from "vitest";
import { APPS } from "../src/apps";
import { ONE_SHOT_TRIES, Engine, TOKEN_RULES, UPLOAD_RULES } from "../src/engine";
import { adoptForAsap, addIdsAt, wantsAddIds, capWait, holdForCheck, holidayRetry, noMacGap, startExpiringTries, migrateScheduled, nextTryAt, nextWake, requestAsap, retryDelays, publicStatus, progressOf, refreshSchedule } from "../src/rules";
import { initialState, type Client, type RepoState } from "../src/state";
import { GitHubError, type Job, type Repo, type Run, type Workflow } from "../src/github";
import { DAY, HOUR, inNight, MINUTE, nextNightStart, nextWeekly, nightEnd } from "../src/time";
import { job, run } from "./decide.test";
import { MANUAL_RETRY_DELAYS_MIN, RETRY_DELAYS_MIN } from "../src/decide";
import { RULES_VERSION, RUN_ADD_IDS } from "../src/failure";

const utc = (s: string) => Date.parse(s + "Z");
const trio = APPS.find((a) => a.key === "trio")!;
const FULL = "family-org/Trio";

class FakeGitHub implements Client {
  repo: Repo = { id: 16, full_name: FULL, default_branch: "main", archived: false, disabled: false, fork: true, owner: { login: "family-org" }, source: { id: 766196692, full_name: "nightscout/Trio" } };
  workflow: Workflow = { id: 9, path: ".github/workflows/build_trio.yml", state: "disabled_manually" };
  addIdsWorkflow: Workflow = { id: 20, path: ".github/workflows/add_identifiers.yml", state: "active" };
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
  async getWorkflow(_f: string, file: string) {
    this.calls.push("getWorkflow");
    return file === "add_identifiers.yml" ? this.addIdsWorkflow : this.workflow;
  }
  // Runs of the Add Identifiers workflow are kept apart from the build's.
  private of(workflowId: number, runs: Run[]) {
    return runs.filter((r) => (r.workflow_id === this.addIdsWorkflow.id) === (workflowId === this.addIdsWorkflow.id));
  }
  async listRuns(_f: string, workflowId: number) {
    this.calls.push("listRuns");
    return this.of(workflowId, this.runs);
  }
  async listSuccessfulRuns(_f: string, workflowId: number) {
    this.calls.push("listSuccessfulRuns");
    return this.of(workflowId, [...this.runs, ...this.olderRuns]).filter((r) => r.status === "completed" && r.conclusion === "success");
  }
  olderRuns: Run[] = []; // runs too far back for listRuns to show
  unreadable = new Map<number, number>(); // run id -> reads that still answer 404, as for a run GitHub just made
  async getRun(_f: string, id: number) {
    this.calls.push(`getRun ${id}`);
    const lag = this.unreadable.get(id) ?? 0;
    if (lag > 0) {
      this.unreadable.set(id, lag - 1);
      throw new GitHubError(404, `/repos/${_f}/actions/runs/${id}`, "Not Found");
    }
    const r = this.runs.find((x) => x.id === id);
    if (!r) throw new GitHubError(404, `/repos/${_f}/actions/runs/${id}`, "nope");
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
  xcodeCloudSuite?: Client["xcodeCloudSuite"]; // set by the Xcode Cloud tests only
  grantsRepo?: Client["grantsRepo"]; // set by the taken-off-the-app tests only
  newerCommits = 0; // commits on the branch after a run's commit
  async commitsSince() {
    this.calls.push("commitsSince");
    return this.newerCommits;
  }
  source: string | null = "on:\n  workflow_dispatch:\n  schedule:\n    - cron: \"43 6 * * 0\"\n";
  async workflowSource() {
    return this.source;
  }
  async enableWorkflow(_f: string, workflowId: number) {
    if (workflowId === this.addIdsWorkflow.id) {
      this.calls.push("enable add_ids");
      this.addIdsWorkflow = { ...this.addIdsWorkflow, state: "active" };
      return;
    }
    this.calls.push("enable");
    this.workflow = { ...this.workflow, state: "active" };
  }
  addIdsDispatch = 700; // the run id the next Add Identifiers dispatch creates
  async dispatch(_f: string, workflowId: number) {
    const at = new Date(this.clock()).toISOString();
    if (workflowId === this.addIdsWorkflow.id) {
      this.calls.push("dispatch add_ids");
      const id = this.addIdsDispatch;
      this.runs.unshift(run({ id, workflow_id: workflowId, status: "queued", conclusion: null, created_at: at, run_started_at: at, html_url: `https://gh/runs/${id}` }));
      return id;
    }
    this.calls.push("dispatch");
    if (this.dispatchCreatesRun) {
      const id = this.dispatchReturns ?? 501;
      this.runs.unshift(run({ id, status: "queued", conclusion: null, created_at: at, html_url: `https://gh/runs/${id}` }));
    }
    return this.dispatchReturns;
  }
  async rerunFailedJobs(_f: string, id: number) {
    this.calls.push(`rerun ${id}`);
    const r = this.runs.find((x) => x.id === id)!;
    r.status = "queued";
    r.conclusion = null;
    r.run_attempt = (r.run_attempt ?? 1) + 1;
  }
  cancelError: Error | null = null;
  async cancelRun(_f: string, id: number) {
    this.calls.push(`cancel ${id}`);
    if (this.cancelError) throw this.cancelError;
    const r = this.runs.find((x) => x.id === id);
    if (r) Object.assign(r, { status: "completed", conclusion: "cancelled" });
  }
  logs = new Map<number, string>();
  async jobLogTail(_f: string, jobId: number) {
    const l = this.logs.get(jobId);
    if (l === undefined) throw new GitHubError(404, "log", "gone");
    return l;
  }
  mutations() {
    return this.calls.filter((c) => c.startsWith("enable") || c.startsWith("dispatch") || c.startsWith("rerun") || c.startsWith("cancel"));
  }
}

let now: number;
let gh: FakeGitHub;
const engine = () => {
  const e = new Engine({ now: () => now, client: async () => gh, sleep: async () => {}, random: () => 0.5 }); // the middle of each random range: 10 minutes overnight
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
    gh.jobs.set(40, [job({ completed_at: "2026-12-14T00:54:00Z" })]);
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
    now = utc("2027-01-10T14:43:00"); // in the day: overnight every build retries every 5 minutes instead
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
    // Its build job is queued, waiting for a Mac.
    gh.jobs.set(500, [job({ status: "queued", conclusion: null, runner_name: null, steps: [] })]);
    now += 11 * 60 * MINUTE;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["stuck"]);
    expect(publicStatus(s)).toBe("attention");
  });

  it("starts a new run when GitHub takes a restart but never queues its jobs", async () => {
    let s = await startedBuild();
    now += 20 * MINUTE;
    failNoRunner();
    s = await engine().wake(s, "alarm"); // no Mac
    now = s.nextAt;
    s = await engine().wake(s, "alarm"); // restarted
    expect(gh.mutations()).toContain("rerun 500");
    // GitHub shows the run as queued again, but with no jobs at all.
    gh.jobs.set(500, []);
    gh.calls = [];
    gh.dispatchReturns = 700;
    now += 20 * MINUTE;
    let e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual([]); // too soon to tell
    expect(gh.mutations()).toEqual([]);
    now += 15 * MINUTE;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["cancel 500", "dispatch"]);
    expect(kinds(e)).toEqual(["restart_lost", "rerun"]);
    expect(e.events.find((x) => x.kind === "rerun")!.detail).toBe("Started attempt 3 of 4.");
    expect(s.run).toMatchObject({ id: 700, earlier: 2, retries: 2, mac: false });
    expect(s.run!.lost).toBeUndefined();
    expect(s.phase).toBe("following");
    expect(publicStatus(s)).not.toBe("attention");
    // The new run gets no Mac: restarted as usual, not mistaken for someone else's restart.
    now += 15 * MINUTE;
    Object.assign(gh.runs.find((r) => r.id === 700)!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(700, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    now = s.nextAt;
    gh.calls = [];
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["rerun 700"]);
    expect(e.events.find((x) => x.kind === "rerun")!.detail).toBe("Started attempt 4 of 4.");
  });

  it("still starts a new run when cancelling the lost restart fails", async () => {
    let s = await startedBuild();
    now += 20 * MINUTE;
    failNoRunner();
    s = await engine().wake(s, "alarm");
    now = s.nextAt;
    s = await engine().wake(s, "alarm");
    gh.jobs.set(500, []);
    gh.cancelError = new GitHubError(409, "/repos/x/actions/runs/500/cancel", "conflict");
    gh.calls = [];
    gh.dispatchReturns = 701;
    now += 40 * MINUTE;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["cancel 500", "dispatch"]);
    expect(kinds(e)).toEqual(["restart_lost", "rerun"]);
    expect(s.run!.id).toBe(701);
  });

  it("leaves a queued run with no jobs alone when it is the fork's own, not yet restarted", async () => {
    now = utc("2027-01-10T14:43:00");
    gh.runs = [run({ id: 800, status: "queued", conclusion: null, html_url: "https://gh/runs/800" })];
    let s = state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), phase: "following", nextAt: now, run: { id: 800, url: "https://gh/runs/800", startedBy: "fork", retries: 0, firstSeenAt: now - 2 * HOUR } });
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toEqual([]);
    expect(s.run!.id).toBe(800);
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

  it("tracks a new run GitHub can't read back yet, and never starts a second one", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.unreadable.set(500, 2); // read back on the third try
    const e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.run?.id).toBe(500);
    expect(kinds(e)).not.toContain("error");

    // Still unreadable after three tries: tracked anyway, looked at again shortly, never sent again.
    gh.runs = [];
    gh.workflow = { ...gh.workflow, state: "active" };
    gh.unreadable.set(500, 5);
    const e2 = engine();
    s = await e2.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(s.run).toMatchObject({ id: 500, url: `https://github.com/${FULL}/actions/runs/500`, unread: true });
    expect(s.phase).toBe("following");
    now += 15 * MINUTE;
    const e3 = engine();
    s = await e3.wake(s, "alarm");
    expect(s.run?.id).toBe(500);
    expect(s.nextAt).toBe(now + 2 * MINUTE);
    expect(kinds(e3)).not.toContain("error");
    expect(gh.mutations().filter((m) => m === "dispatch")).toHaveLength(2); // one per scenario
  });

  it("starts a build someone asked for only once, even when GitHub can't read the new run back at first", async () => {
    now = utc("2026-12-26T15:17:00");
    gh.workflow = { ...gh.workflow, state: "active" };
    gh.unreadable.set(500, 3);
    let s = state("live", { lastUploadAt: now - 80 * DAY, nextAt: now, asap: { setAt: now - HOUR, nextAt: now, nights: 0, tries: 0, tonight: 0 } });
    for (let i = 0; i < 3; i++) s = await engine().wake({ ...s, nextAt: Math.min(s.nextAt, now) }, "alarm");
    expect(gh.mutations().filter((m) => m === "dispatch")).toHaveLength(1);
    expect(s.run?.id).toBe(500);
  });

  it("finds the run when GitHub does not return its ID", async () => {
    now = utc("2027-01-10T08:43:00");
    gh.dispatchReturns = null;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(s.run?.id).toBe(501);
    expect(s.phase).toBe("following");
  });

  describe("when GitHub keeps refusing a change to a readable repo", () => {
    const refuse = () => {
      gh.enableWorkflow = async () => {
        throw new GitHubError(403, "/repos/x/actions/workflows/9/enable", '{"message":"Resource not accessible by integration","documentation_url":"https://docs.github.com"}');
      };
    };
    const wakeAt = async (s: RepoState) => {
      now = s.nextAt;
      const e = engine();
      return { s: await e.wake(s, "alarm"), e };
    };

    it("keeps GitHub's reason, retries an hour later, and stops after three in a row", async () => {
      now = utc("2026-12-20T08:43:00");
      refuse();
      let r = await wakeAt(state("live", { lastUploadAt: utc("2026-11-01T20:00:00"), nextAt: now }));
      expect(r.e.events.find((x) => x.kind === "error")?.detail).toBe("GitHub refused one request (403 on /repos/x/actions/workflows/9/enable): Resource not accessible by integration. Trying again in an hour.");
      expect(r.s.nextAt).toBe(now + HOUR);
      expect(r.s.refusals).toBe(1);
      r = await wakeAt(r.s);
      expect(r.s.refusals).toBe(2);
      expect(r.s.phase).not.toBe("attention");
      r = await wakeAt({ ...r.s, asap: { setAt: now, nextAt: now + HOUR, tries: 0 } as RepoState["asap"] });
      expect(kinds(r.e)).toEqual(expect.arrayContaining(["github_refused"]));
      expect(r.s.phase).toBe("attention");
      expect(r.s.lastOutcome).toBe("github_refused");
      expect(r.e.events.find((x) => x.kind === "github_refused")?.detail).toContain(": Resource not accessible by integration. Guardian stopped retrying");
      // No more hourly tries: nothing pending, and the next wake is the weekly check.
      expect(r.s.asap).toBeUndefined();
      expect(r.s.scheduled).toBeUndefined();
      expect(r.s.nextAt).toBe(nextWeekly(now, r.s.check, r.s.offsetMinutes));
    });

    it("stops after the number of refusals set on the admin page", async () => {
      now = utc("2026-12-20T08:43:00");
      refuse();
      const e = new Engine({ now: () => now, client: async () => gh, sleep: async () => {}, random: () => 0.5, refusalsBeforeStop: 1 });
      const s = await e.wake(state("live", { lastUploadAt: utc("2026-11-01T20:00:00"), nextAt: now }), "alarm");
      expect(s.lastOutcome).toBe("github_refused");
      expect(e.events.find((x) => x.kind === "github_refused")?.detail).toContain("GitHub refused Guardian once (403");
    });

    it("starts counting again after a wake that works", async () => {
      now = utc("2026-12-20T08:43:00");
      refuse();
      let r = await wakeAt(state("live", { lastUploadAt: utc("2026-11-01T20:00:00"), nextAt: now }));
      r = await wakeAt(r.s);
      expect(r.s.refusals).toBe(2);
      gh = new FakeGitHub();
      gh.clock = () => now;
      r = await wakeAt(r.s);
      expect(r.s.refusals).toBeUndefined();
      expect(kinds(r.e)).not.toContain("github_refused");
    });

    it("lets the repo go, with no email, when it was taken off the app", async () => {
      now = utc("2026-12-20T08:43:00");
      refuse();
      gh.grantsRepo = async () => false;
      const r = await wakeAt(state("live", { lastUploadAt: utc("2026-11-01T20:00:00"), nextAt: now }));
      expect(r.s.gone).toBe("repo");
      expect(kinds(r.e)).toEqual(["taken_off"]);
      expect(r.s.phase).not.toBe("attention");
      expect(planEmail(r.s, null, now).send).toBeNull();
    });

    it("keeps counting refusals when the repo is still part of the install", async () => {
      now = utc("2026-12-20T08:43:00");
      refuse();
      gh.grantsRepo = async () => true;
      const r = await wakeAt(state("live", { lastUploadAt: utc("2026-11-01T20:00:00"), nextAt: now }));
      expect(r.s.gone).toBeUndefined();
      expect(r.s.refusals).toBe(1);
    });

    it("lets every repo go when the app was removed from the account", async () => {
      now = utc("2026-12-20T08:43:00");
      const e = new Engine({
        now: () => now,
        client: async () => {
          throw new GitHubError(404, "/app/installations/1/access_tokens", '{"message":"Not Found"}');
        },
        sleep: async () => {},
        random: () => 0.5,
      });
      const s = await e.wake(state("live", { nextAt: now }), "alarm");
      expect(s.gone).toBe("install");
      expect(kinds(e)).toEqual(["taken_off"]);
    });

    it("doesn't email the person about it", async () => {
      const s = state("live", { phase: "attention", lastOutcome: "github_refused" });
      expect(planEmail(s, null, now).send).toBeNull();
    });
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


describe("check only", () => {
  const appGroupFailure = (id: number, at: string) => {
    gh.jobs.set(id, [
      job({ id: id * 10, name: "Build", conclusion: "failure", steps: [{ name: "Fastlane Build & Archive", conclusion: "success" }, { name: "Check certificates after a failed build", conclusion: "failure" }] as never }),
    ]);
    gh.logs.set(id * 10, `${at} ##[error]\u274C Assign the Trio App Group (group.org.nightscout.x.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch Complication (org.nightscout.x.trio.watchkitapp.TrioWatchComplication). You only need to do this once.\n${at} ##[error]\u274C The build failed. See the "Fastlane Build & Archive" step for details.`);
    return run({ id, status: "completed", conclusion: "failure", created_at: at, html_url: `https://gh/runs/${id}` });
  };
  it("looks but never touches GitHub: a running build isn't followed, a due build isn't started", async () => {
    now = utc("2027-01-10T06:48:00"); // monthly Sunday: a protected repo would build now
    gh.workflow.state = "disabled_inactivity";
    gh.runs = [run({ id: 610, status: "queued", conclusion: null, created_at: "2027-01-10T06:40:00Z" })];
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now, checkOnly: true }), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(s.run).toBeUndefined();
    expect(s.phase).toBe("idle");
    expect(s.checkOnly).toBe(true);
    expect(s.nextAt).toBe(utc("2027-01-17T06:48:00")); // just next week's look
  });

  it("finds why the last build failed, with the fix", async () => {
    now = utc("2026-12-23T15:00:00");
    gh.runs = [appGroupFailure(703, "2026-12-22T00:45:00Z")];
    const s = await engine().wake(state("live", { lastUploadAt: utc("2026-11-25T20:00:00"), nextAt: now, checkOnly: true }), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(s.lastOutcome).toBe("build_failed");
    expect(s.failure?.cause).toMatch(/App Group/);
    expect(s.failure?.fix.length).toBeGreaterThan(0);
  });

  it("notes when the last build just didn't get a Mac", async () => {
    now = utc("2026-12-23T15:00:00");
    gh.runs = [run({ id: 620, status: "completed", conclusion: "failure", created_at: "2026-12-23T14:00:00Z" })];
    gh.jobs.set(620, [job({ name: "Build", conclusion: "cancelled", runner_name: null, steps: [] })]);
    const s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-01T20:00:00"), nextAt: now, checkOnly: true }), "alarm");
    expect(s.lastNoMac).toBe(utc("2026-12-23T14:00:00"));
    expect(gh.mutations()).toEqual([]);
  });

  it("holdForCheck leaves nothing for the timer to act on", () => {
    now = utc("2026-12-23T15:00:00");
    const s = state("live", { phase: "retry_wait", run: { id: 1, url: "u", startedBy: "guardian", retries: 1, firstSeenAt: now, retryAt: now + 60_000 }, asap: { setAt: now, nextAt: now, nights: 0, tries: 0, tonight: 0 } });
    holdForCheck(s, now);
    expect(s).toMatchObject({ checkOnly: true, phase: "idle", run: undefined, asap: undefined });
    expect(s.nextAt).toBe(utc("2026-12-27T06:48:00"));
  });
});

describe("LoopCaregiver", () => {
  it("on its monthly Sunday, after its own 13:33 UTC slot, turns the workflow back on and builds from dev", async () => {
    const lc = APPS.find((x) => x.key === "loopcaregiver")!;
    gh.repo = { ...gh.repo, id: 30, full_name: "fam/LoopCaregiver", default_branch: "dev", source: { id: 593427042, full_name: "LoopKit/LoopCaregiver" } };
    gh.workflow = { id: 11, path: ".github/workflows/build_loopcaregiver.yml", state: "disabled_inactivity" };
    const branches: string[] = [];
    const dispatch = gh.dispatch.bind(gh);
    (gh as unknown as { dispatch: (f: string, id: number, b: string) => Promise<number | null> }).dispatch = async (_f, _id, branch) => {
      branches.push(branch);
      return dispatch(_f, _id);
    };
    now = utc("2027-01-10T13:38:00"); // second Sunday of the month, 5 minutes after the slot
    const s0 = { ...initialState({ repoId: 30, fullName: "fam/LoopCaregiver", installationId: 1, app: lc, check: { weekday: 0, hour: 13, minute: 38 }, offsetMinutes: 0, mode: "live", now: now - DAY }), lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now };
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(branches).toEqual(["dev"]);
    expect(s.phase).toBe("following");
  });
});

describe("builds the person asked for as soon as possible", () => {
  const NOT_BUILT = utc("2026-12-13T20:00:00");
  // The tracked run finished without ever getting a Mac.
  const noMac = (id: number) => {
    Object.assign(gh.runs.find((r) => r.id === id)!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(id, [job({ name: "Build", conclusion: "cancelled", runner_name: null, steps: [] })]);
  };
  const asking = (over: Partial<RepoState> = {}) => {
    const s = state("live", { lastUploadAt: NOT_BUILT, nextAt: now + 4 * DAY, ...over });
    requestAsap(s, now);
    return s;
  };

  it("asked at night while Guardian waits to retry its own build: that build is tried again now, then every 10 minutes or so", async () => {
    now = utc("2026-12-24T04:46:00");
    gh.runs = [run({ id: 880, status: "completed", conclusion: "failure", created_at: "2026-12-24T04:12:00Z" })];
    noMac(880);
    const s0 = state("live", { lastUploadAt: NOT_BUILT, phase: "retry_wait", nextAt: now + 26 * MINUTE, run: { id: 880, url: "https://gh/runs/880", startedBy: "guardian", retries: 1, firstSeenAt: now - 34 * MINUTE, retryAt: now + 26 * MINUTE } });
    requestAsap(s0, now);
    adoptForAsap(s0, now);
    expect(s0.run?.asap).toBe(true);
    expect(s0.nextAt).toBe(now);
    let e = engine();
    let s = await e.wake(s0, "alarm");
    expect(gh.mutations()).toContain("rerun 880");
    now += 20 * MINUTE;
    noMac(880);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(e.events.find((x) => x.kind === "runner_start")?.detail).toContain("about 10 minutes");
  });

  it("knows the overnight window: about 10 PM to 7 AM Central, 04:00 to 13:00 UTC", () => {
    expect(inNight(utc("2026-12-23T03:59:00"))).toBe(false);
    expect(inNight(utc("2026-12-23T04:00:00"))).toBe(true);
    expect(inNight(utc("2026-12-23T12:59:00"))).toBe(true);
    expect(inNight(utc("2026-12-23T13:00:00"))).toBe(false);
    expect(new Date(nextNightStart(utc("2026-12-23T13:40:00"))).toISOString()).toBe("2026-12-24T04:00:00.000Z");
    expect(new Date(nextNightStart(utc("2026-12-23T02:00:00"))).toISOString()).toBe("2026-12-23T04:00:00.000Z");
    expect(new Date(nextNightStart(utc("2026-12-23T05:00:00"))).toISOString()).toBe("2026-12-24T04:00:00.000Z");
    expect(new Date(nightEnd(utc("2026-12-23T05:00:00"))).toISOString()).toBe("2026-12-23T13:00:00.000Z");
  });

  it("asked during the day: the first try is set for tonight, and an early wake keeps it", async () => {
    now = utc("2026-12-23T13:40:00"); // 7:40 AM Central
    const asked = asking();
    expect(asked.asap?.nextAt).toBe(utc("2026-12-24T04:00:00")); // not "now": the page and admin show the real time
    const e = engine();
    const s = await e.wake(asked, "alarm"); // woken early, as by the sweep
    expect(gh.mutations()).toEqual([]);
    expect(s.asap?.nextAt).toBe(utc("2026-12-24T04:00:00"));
    expect(s.nextAt).toBe(utc("2026-12-24T04:00:00"));
    expect(nextWake(s, now)).toBe(utc("2026-12-24T04:00:00"));
  });

  it("asked at night: turns the workflow back on and starts right away", async () => {
    now = utc("2026-12-23T08:00:00");
    const e = engine();
    const s = await e.wake(asking(), "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.run?.asap).toBe(true);
    expect(s.run?.manual).toBe(true);
    expect(s.asap).toMatchObject({ tries: 1, tonight: 1, nights: 0 });
    expect(e.events.find((x) => x.kind === "dispatched")?.detail).toBe("Started a build (you asked for a build).");
    expect(progressOf(s)).toBeNull(); // no "attempt 1 of 9": the page explains the overnight tries
  });

  it("only logs in dry-run mode", async () => {
    now = utc("2026-12-23T08:00:00");
    const s0 = asking();
    s0.mode = "dry";
    const e = engine();
    await e.wake(s0, "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toContain("would_dispatch");
  });

  it("stops if a build reached TestFlight after the person asked", async () => {
    now = utc("2026-12-23T08:00:00");
    gh.runs = [run({ id: 900, status: "completed", conclusion: "success", created_at: "2026-12-23T07:00:00Z", updated_at: "2026-12-23T07:40:00Z" })];
    gh.jobs.set(900, [job({ id: 9001, conclusion: "success" })]);
    const s0 = state("live", { lastUploadAt: NOT_BUILT, nextAt: now + 4 * DAY });
    s0.asap = { setAt: utc("2026-12-23T06:00:00"), nextAt: now, nights: 0, tries: 0, tonight: 0 };
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(kinds(e)).toEqual(["asap_done"]);
    expect(gh.mutations()).toEqual([]);
    expect(s.asap).toBeUndefined();
    expect(s.lastUploadAt).toBe(utc("2026-12-23T07:40:00"));
  });

  it("tries back to back all night, about 10 minutes after each miss, then wraps up with one morning email", async () => {
    now = utc("2026-12-23T04:00:00");
    let s = await engine().wake(asking(), "alarm");
    let starts = 1;
    let morning: Engine | null = null;
    for (let i = 0; i < 100; i++) {
      now += 15 * MINUTE; // GitHub gives up on a run with no Mac after about 15 minutes
      noMac(500);
      const e = engine();
      s = await e.wake(s, "alarm");
      if (s.phase !== "retry_wait") {
        morning = e;
        break;
      }
      expect(s.nextAt - now).toBe(10 * MINUTE);
      now = s.nextAt;
      const e2 = engine();
      s = await e2.wake(s, "alarm");
      starts++;
      expect(e2.events.at(-1)?.detail).toBe(`Started try ${starts} tonight.`);
    }
    // 04:00 to 13:00 UTC with a try every 25 minutes, none starting less than 20 minutes before the end.
    expect(starts).toBe(21);
    expect(s.asap).toMatchObject({ tries: 21, tonight: 0, nights: 1, nextAt: utc("2026-12-24T04:00:00") });
    expect(now).toBeLessThanOrEqual(utc("2026-12-23T13:00:00"));
    expect(kinds(morning!)).toEqual(["asap_night_over"]);
    expect(s.phase).toBe("idle");
    expect(s.nextAt).toBe(utc("2026-12-24T04:00:00"));
    // The morning email, once.
    const plan = planEmail(s, null, now);
    expect(plan.send?.kind).toBe("asap_morning");
    expect(planEmail(s, plan.emailed, now).send).toBeNull();
    const mail = renderEmail("asap_morning", s, now);
    expect(mail.subject).toBe("Trio: no Mac last night, trying again tonight");
    expect(mail.text).toContain("tried your Trio build 21 times overnight");
    expect(mail.text).toContain("That's GitHub being busy, not a problem with your setup. Guardian tries again tonight, or sooner on a day GitHub is usually quiet, like a holiday. It keeps trying each night for up to two weeks.");
    expect(mail.text).not.toMatch(/\d+ (AM|PM)|Central/);
    expect(mail.text).not.toMatch(/\u2014/);
    // The flag lasts one wake only.
    const later = await engine().wake({ ...s }, "alarm");
    expect(later.asapMorning).toBeUndefined();
  });

  it("overnight, a try GitHub never queued is replaced by a new run and counted as tonight's next try", async () => {
    now = utc("2026-12-23T04:00:00");
    let s = await engine().wake(asking(), "alarm");
    now += 15 * MINUTE;
    noMac(500);
    s = await engine().wake(s, "alarm");
    now = s.nextAt;
    s = await engine().wake(s, "alarm"); // try 2: a restart
    gh.jobs.set(500, []); // queued, but no jobs ever appear
    gh.calls = [];
    gh.dispatchReturns = 650;
    for (let i = 0; i < 5; i++) {
      now += 5 * MINUTE;
      s = await engine().wake(s, "alarm");
    }
    expect(gh.mutations()).toEqual([]);
    now += 5 * MINUTE; // 30 minutes after the restart
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["cancel 500", "dispatch"]);
    expect(kinds(e)).toEqual(["restart_lost", "rerun"]);
    expect(e.events.at(-1)?.detail).toBe("Started try 3 tonight.");
    expect(s.asap).toMatchObject({ tries: 3, tonight: 3 });
    expect(s.run).toMatchObject({ id: 650, asap: true });
  });

  it("carries on the next night, and the built email counts every try", async () => {
    now = utc("2026-12-24T04:00:00");
    const s0 = asking();
    s0.asap = { setAt: now - DAY, nextAt: now, nights: 1, tries: 27, tonight: 0 };
    const e = engine();
    let s = await e.wake(s0, "alarm");
    expect(kinds(e)).toEqual(["asap_night", "enabled", "dispatched"]);
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job({ conclusion: "success" })]);
    s = await engine().wake(s, "alarm");
    expect(s.asap).toBeUndefined();
    expect(s.justBuilt).toMatchObject({ asap: true, attempts: 28 });
    const mail = renderEmail("built_by_guardian", s, now);
    expect(mail.text).toContain("Guardian started the build you asked for");
    expect(mail.text).toContain("It took 28 tries");
  });

  it("stops on a real failure and sends the failure email instead", async () => {
    now = utc("2026-12-23T05:00:00");
    let s = await engine().wake(asking(), "alarm");
    now += 30 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ id: 5001, conclusion: "failure", steps: [{ name: "Fastlane Build & Archive", conclusion: "failure" }] })]);
    gh.logs.set(5001, "[!] You have to accept the new Program License Agreement");
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(s.asap).toBeUndefined();
    expect(kinds(e)).toContain("asap_stopped");
    expect(s.lastOutcome).toBe("build_failed");
    expect(planEmail(s, null, now).send?.kind).toBe("build_failed");
  });

  it("gives up after 14 nights and says so", async () => {
    now = utc("2026-12-23T12:40:00");
    const s0 = asking();
    s0.asap = { setAt: NOT_BUILT + HOUR, nextAt: now, nights: 13, tries: 300, tonight: 0 };
    let s = await engine().wake(s0, "alarm");
    s = await engine().wake(s, "alarm");
    now += 15 * MINUTE;
    noMac(500);
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["asap_gave_up"]);
    expect(s.asap).toBeUndefined();
    expect(planEmail(s, null, now).send?.kind).toBe("asap_gave_up");
  });

  it("a try that won't finish before the window ends waits for the next night", async () => {
    now = utc("2026-12-23T12:45:00");
    const s = await engine().wake(asking(), "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(s.asap?.nextAt).toBe(utc("2026-12-24T04:00:00"));
  });

  it("when the person stops it, the running try is watched to the end but not tried again", async () => {
    now = utc("2026-12-23T05:00:00");
    let s = await engine().wake(asking(), "alarm");
    s.asap = undefined;
    s.run!.stop = true;
    now += 15 * MINUTE;
    noMac(500);
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["asap_cancelled"]);
    expect(s.phase).toBe("idle");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
  });

  it("turns a build someone scheduled for a time into an ASAP build; Guardian's own extra tries stay as they are", () => {
    now = utc("2026-12-23T13:40:00");
    const s = state("live", { scheduled: { at: utc("2026-12-26T03:07:00"), setAt: now - DAY }, nextAt: now + 4 * DAY });
    expect(migrateScheduled(s, now)).toBe(true);
    expect(s.scheduled).toBeUndefined();
    // 7:40 AM Central: the first try is tonight, and the timer says so.
    expect(s.asap).toMatchObject({ setAt: now - DAY, nextAt: utc("2026-12-24T04:00:00"), nights: 0 });
    expect(s.nextAt).toBe(utc("2026-12-24T04:00:00"));
    const auto = state("live", { scheduled: { at: now + HOUR, setAt: now, auto: true } });
    expect(migrateScheduled(auto, now)).toBe(false);
    expect(auto.scheduled?.auto).toBe(true);
  });

  it("records how long a build waited for a Mac", async () => {
    now = utc("2026-12-16T05:07:00");
    let s = await engine().wake(asking(), "alarm");
    now += 70 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", run_started_at: "2026-12-16T05:07:05Z", updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job({ started_at: "2026-12-16T05:19:05Z", labels: ["macos-26"] })]);
    const e = engine();
    s = await e.wake(s, "alarm");
    const w = e.events.find((x) => x.kind === "runner_wait");
    expect(w?.data).toMatchObject({ wait_s: 720, hour_utc: 5, dow_utc: 3 });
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

  // Real Check status logs print the job's script first, and the script holds
  // the "repo (but not workflow)" sentence as one of its messages.
  const FINE_WITH_SCRIPT = [
    "2026-12-22T06:50:00.1Z ##[group]Run # Validate Access Token (GH_PAT)",
    "2026-12-22T06:50:00.1Z \u001b[36;1m  elif [[ $scopes =~ repo ]]; then\u001b[0m",
    '2026-12-22T06:50:00.1Z \u001b[36;1m    echo "The GH_PAT secret has repo (but not workflow) permissions."\u001b[0m',
    "2026-12-22T06:50:00.1Z ##[endgroup]",
    "2026-12-22T06:50:01.1Z The GH_PAT secret is a structurally valid classic token.",
    "2026-12-22T06:50:01.1Z The GH_PAT secret has repo and workflow permissions.",
  ].join("\n");

  it("leaves it out when the token is fine, even though the job's script names the problem", async () => {
    const { s, e } = await guardianBuild(FINE_WITH_SCRIPT, "success");
    expect(s.tokenNoWorkflow).toBe(false);
    expect(kinds(e)).not.toContain("token_no_workflow");
  });

  it("clears a warning set by older rules on the next hourly pass, and sends nothing", async () => {
    now = utc("2026-12-23T21:00:00");
    gh.runs = [run({ id: 700, status: "completed", conclusion: "failure", created_at: "2026-12-23T07:38:00Z" })];
    gh.jobs.set(700, [job({ id: 701, name: "Check status to decide whether to build", conclusion: "success", labels: ["ubuntu-latest"] }), job({ id: 702, conclusion: "cancelled" })]);
    gh.logs.set(701, FINE_WITH_SCRIPT);
    let e = engine();
    const s = await e.fillCause(state("live", { tokenNoWorkflow: true, nextAt: now + DAY }));
    expect(s.tokenNoWorkflow).toBe(false);
    expect(s.tokenReread).toBe(TOKEN_RULES);
    expect(gh.mutations()).toEqual([]);
    e = engine();
    expect(await e.fillCause(s)).toEqual(s);
  });

  it("clears it for a paused repo too, without touching GitHub", async () => {
    now = utc("2026-12-23T21:00:00");
    gh.runs = [run({ id: 710, status: "completed", conclusion: "success", created_at: "2026-12-23T14:18:00Z" })];
    gh.jobs.set(710, [job({ id: 711, name: "Check status to decide whether to build", conclusion: "success", labels: ["ubuntu-latest"] })]);
    gh.logs.set(711, FINE_WITH_SCRIPT);
    const s = await engine().fillCause(state("live", { tokenNoWorkflow: true, paused: true, nextAt: now + DAY }));
    expect(s.tokenNoWorkflow).toBe(false);
    expect(s.paused).toBe(true);
    expect(gh.mutations()).toEqual([]);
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
      uploadReread: UPLOAD_RULES,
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

  it("corrects a cause read by older rules, once, and sends nothing", async () => {
    now = utc("2026-12-23T05:00:00");
    gh.runs = [appGroupFailure(703, "2026-12-20T00:45:00Z")];
    const old = state("live", {
      phase: "attention",
      lastOutcome: "build_failed",
      nextAt: now + 3 * DAY,
      failure: { job: "Build", step: "Fastlane Build & Archive", cause: "Your Distribution certificate expired, and automatic renewal is off because the ENABLE_NUKE_CERTS variable isn't set to true.", fix: [], excerpt: null, runUrl: "https://gh/runs/703", reread: RULES_VERSION - 1 },
    });
    let e = engine();
    const s = await e.fillCause(old);
    expect(s.failure?.cause).toMatch(/App Group/);
    expect(s.failure?.reread).toBe(RULES_VERSION);
    expect(kinds(e)).toEqual(["cause_found"]);
    expect(gh.mutations()).toEqual([]);
    e = engine();
    expect(await e.fillCause(s)).toEqual(s);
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
      uploadReread: UPLOAD_RULES,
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
    s.asap = { setAt: now - 60 * MINUTE, nextAt: now + 600 * MINUTE, nights: 0, tries: 0, tonight: 0 };
    const newer = run({ id: 777, status: "completed", conclusion: "success", created_at: new Date(now + 5 * MINUTE).toISOString(), updated_at: new Date(now + 40 * MINUTE).toISOString(), html_url: "https://gh/runs/777" });
    gh.runs.unshift(newer);
    gh.jobs.set(777, [job({ id: 7770, conclusion: "success" })]);
    now = s.nextAt;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["newer_build", "asap_done"]);
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(s.phase).toBe("idle");
    expect(s.asap).toBeUndefined();
    expect(s.lastUploadAt).toBe(Date.parse(newer.updated_at!));
  });
});

describe("a build the person asked for, after they built on their own", () => {
  it("is dropped when a build reached TestFlight after they asked", async () => {
    now = utc("2026-12-23T05:07:00");
    gh.workflow.state = "disabled_manually";
    gh.runs = [run({ id: 900, status: "completed", conclusion: "success", created_at: "2026-12-22T08:29:23Z", updated_at: "2026-12-22T09:01:40Z" })];
    gh.jobs.set(900, [job({ id: 9001, conclusion: "success" })]);
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-09-22T14:30:00"), nextAt: now + 7 * DAY, scheduled: { at: now, setAt: utc("2026-12-21T22:09:00") } }), "alarm");
    expect(kinds(e)).toEqual(["asap_done"]);
    expect(s.asap).toBeUndefined();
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
    // The admin's Refresh skips the wait, and still starts nothing.
    const forced = await engine().lookNow(s, true);
    expect(forced).not.toBe(s);
    expect(forced.lastOutcome).toBe("access_lost");
    expect(gh.mutations()).toEqual([]);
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

  it("takes over the retries soon after someone else's attempt ends with no new one", async () => {
    let s = await othersAttemptGotNoMac(utc("2026-12-13T20:00:00"));
    s = await engine().wake({ ...s, nextAt: now }, "alarm");
    expect(s.phase).toBe("following"); // still waiting for their next attempt
    now += 31 * MINUTE;
    const e = engine();
    const c0 = gh.calls.length;
    s = await e.wake({ ...s, nextAt: now }, "alarm");
    expect(kinds(e)).toContain("took_over");
    expect(kinds(e)).not.toContain("left_to_others");
    expect(s.run?.othersRetry).toBeFalsy();
    expect(s.phase).toBe("retry_wait");
    // Looked for a newer build once, not twice: GitHub calls are limited per wake.
    expect(gh.calls.slice(c0).filter((c) => c === "listSuccessfulRuns").length).toBe(1);
    const before = gh.mutations().length;
    now = s.nextAt;
    s = await engine().wake(s, "alarm");
    expect(gh.mutations().slice(before)).toEqual(["rerun 500"]);
    expect(s.run?.othersRetry).toBeFalsy();
  });

  it("at night, takes over 10 minutes after someone else's attempt ends and retries about every 10 minutes", async () => {
    now = utc("2027-01-10T05:00:00");
    let s = await engine().wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    s.run = { ...s.run!, othersRetry: true, firstSeenAt: now };
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure", run_attempt: 2, updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    now += 11 * MINUTE;
    const e = engine();
    s = await e.wake({ ...s, nextAt: now }, "alarm");
    expect(kinds(e)).toContain("took_over");
    expect(s.phase).toBe("retry_wait");
    expect(s.nextAt).toBe(now + 10 * MINUTE);
  });

  it("takes over the retries when someone else stops and the app expires soon", async () => {
    let s = await othersAttemptGotNoMac(utc("2026-10-15T20:00:00")); // about 2 days left
    now += 31 * MINUTE;
    const e = engine();
    s = await e.wake({ ...s, nextAt: now }, "alarm");
    expect(kinds(e)).toContain("took_over");
    expect(s.run?.id).toBe(500); // the same run, not a new round
    expect(s.phase).toBe("retry_wait");
    const c0 = gh.calls.length;
    now = s.nextAt;
    s = await engine().wake(s, "alarm");
    expect(gh.calls.slice(c0).some((c) => c.startsWith("rerun"))).toBe(true);
    expect(gh.calls.slice(c0).some((c) => c.startsWith("dispatch"))).toBe(false);
  });

  it("carries on with the build someone asked for on the same run, so a late restart from the other app can't make two builds", async () => {
    let s = await othersAttemptGotNoMac(utc("2026-12-13T20:00:00"));
    s.asap = { setAt: now - HOUR, nextAt: now - HOUR, nights: 0, tries: 1, tonight: 1 };
    s.run!.asap = true;
    now += 31 * MINUTE;
    const e = engine();
    s = await e.wake({ ...s, nextAt: now }, "alarm");
    expect(kinds(e)).toContain("asap_resumed");
    expect(s.run?.id).toBe(500);
    expect(s.run?.othersRetry).toBeUndefined();
    const c0 = gh.calls.length;
    now = s.nextAt;
    s = await engine().wake(s, "alarm");
    expect(gh.calls.slice(c0).some((c) => c.startsWith("rerun"))).toBe(true);
    expect(gh.calls.slice(c0).some((c) => c.startsWith("dispatch"))).toBe(false);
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

describe("finding the last build that reached TestFlight", () => {
  function setup() {
    now = utc("2026-12-23T20:00:00");
    // Newest first: three runs that succeeded without building, then, too far
    // back for the short list, a build that reached TestFlight on another branch.
    gh.runs = [
      run({ id: 903, status: "completed", conclusion: "success", event: "schedule", created_at: "2026-12-20T10:00:00Z", updated_at: "2026-12-20T10:02:00Z" }),
      run({ id: 902, status: "completed", conclusion: "success", event: "schedule", created_at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T10:02:00Z" }),
      run({ id: 901, status: "completed", conclusion: "success", event: "schedule", created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-06T10:02:00Z" }),
    ];
    for (const id of [901, 902, 903]) gh.jobs.set(id, [job({ id: id * 10, name: "Build", conclusion: "skipped" })]);
    gh.olderRuns = [run({ id: 850, status: "completed", conclusion: "success", head_branch: "dev", created_at: "2026-11-09T16:38:00Z", updated_at: "2026-11-09T17:10:00Z" })];
    gh.jobs.set(850, [job({ id: 8500, conclusion: "success" })]);
  }

  it("looks past runs that built nothing, on any branch, when someone signs in", async () => {
    setup();
    const e = engine();
    const s = await e.lookNow(state("live", { phase: "attention", lastOutcome: "expiry_warning", lastUploadAt: utc("2026-09-21T12:34:00"), nextAt: now + DAY }));
    expect(s.lastUploadAt).toBe(Date.parse("2026-11-09T17:10:00Z"));
    expect(kinds(e)).not.toContain("expiring_start");
  });

  it("finds it at the weekly check too, on a fork with its own schedule", async () => {
    setup();
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-09-21T12:34:00"), nextAt: now }), "check_now");
    expect(s.lastUploadAt).toBe(Date.parse("2026-11-09T17:10:00Z"));
  });

  it("doesn't read runs that can't be newer than the one it knows", async () => {
    setup();
    const e = engine();
    await e.lookNow(state("live", { lastUploadAt: Date.parse("2026-12-21T00:00:00Z"), nextAt: now + DAY }));
    expect(gh.calls.filter((c) => /^listJobs (90[12]|850)$/.test(c))).toEqual([]);
  });
});

describe("when a build reached TestFlight", () => {
  it("goes by the build job's finish, not the run's updated_at, which GitHub changes months later", async () => {
    now = utc("2026-12-23T20:00:00");
    // Built on Aug 30; GitHub touched the run on Dec 21.
    gh.runs = [run({ id: 860, status: "completed", conclusion: "success", created_at: "2026-08-30T11:00:00Z", updated_at: "2026-12-21T21:12:00Z" })];
    gh.jobs.set(860, [job({ id: 8600, conclusion: "success", completed_at: "2026-08-30T11:40:00Z" })]);
    const e = engine();
    const s = await e.lookNow(state("live", { lastUploadAt: utc("2026-10-13T22:02:00"), nextAt: now + DAY }));
    expect(s.lastUploadAt).toBe(utc("2026-10-13T22:02:00"));
    gh.runs = [run({ id: 862, status: "completed", conclusion: "success", created_at: "2026-10-01T11:00:00Z", updated_at: "2026-12-21T21:12:00Z" })];
    gh.jobs.set(862, [job({ id: 8620, conclusion: "success", completed_at: "2026-10-01T11:40:00Z" })]);
    const fresh = await engine().lookNow(state("live", { lastUploadAt: null, nextAt: now + DAY }));
    expect(fresh.lastUploadAt).toBe(utc("2026-10-01T11:40:00"));
  });

  it("without the job's finish, doesn't trust an updated_at long after the start", async () => {
    now = utc("2026-12-23T20:00:00");
    gh.runs = [run({ id: 861, status: "completed", conclusion: "success", created_at: "2026-06-26T05:31:00Z", updated_at: "2026-12-07T01:25:00Z" })];
    gh.jobs.set(861, [job({ id: 8610, conclusion: "success" })]);
    const s = await engine().lookNow(state("live", { lastUploadAt: utc("2026-09-24T06:35:00"), nextAt: now + DAY }));
    expect(s.lastUploadAt).toBe(utc("2026-09-24T06:35:00"));
  });
});

describe("a Loop fork that built with the old Build Loop Auto workflow", () => {
  it("counts that build too", async () => {
    now = utc("2026-12-23T20:00:00");
    gh.runs = [];
    const auto = run({ id: 870, status: "completed", conclusion: "success", created_at: "2026-11-09T16:38:00Z", updated_at: "2026-11-09T17:10:00Z" });
    gh.jobs.set(870, [job({ id: 8700, conclusion: "success", completed_at: "2026-11-09T17:05:00Z" })]);
    const main = gh.workflow;
    const g = gh as unknown as { getWorkflow: (f: string, file: string) => Promise<Workflow>; listSuccessfulRuns: (f: string, id: number) => Promise<Run[]> };
    g.getWorkflow = async (_f, file) => (file === "build_loop_auto.yml" ? { ...main, id: 2 } : main);
    g.listSuccessfulRuns = async (_f, id) => (id === 2 ? [auto] : []);
    const loop = APPS.find((a) => a.key === "loop")!;
    const before = { ...state("live", { lastUploadAt: utc("2026-09-21T12:34:00"), phase: "attention", lastOutcome: "expiry_warning", nextAt: now + DAY }), appKey: loop.key };
    const s = await engine().fillCause(before);
    expect(s.lastUploadAt).toBe(utc("2026-11-09T17:05:00"));
    expect(s.phase).toBe("idle");
  });
});

describe("a newer build from Loop's older build workflow", () => {
  it("stops retrying an older run when a build_loop_auto.yml build reached TestFlight since", async () => {
    now = utc("2027-01-10T15:00:00");
    const loop = APPS.find((a) => a.key === "loop")!;
    gh.runs = [run({ id: 700, status: "completed", conclusion: "failure", created_at: "2027-01-10T09:00:00Z" })];
    gh.jobs.set(700, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    const auto = run({ id: 871, status: "completed", conclusion: "success", created_at: "2027-01-10T11:00:00Z", workflow_id: 2 });
    gh.jobs.set(871, [job({ id: 8710, conclusion: "success", completed_at: "2027-01-10T11:40:00Z" })]);
    const main = gh.workflow;
    const g = gh as unknown as { getWorkflow: (f: string, file: string) => Promise<Workflow>; listSuccessfulRuns: (f: string, id: number) => Promise<Run[]> };
    g.getWorkflow = async (_f, file) => (file === "build_loop_auto.yml" ? { ...main, id: 2 } : main);
    g.listSuccessfulRuns = async (_f, id) => (id === 2 ? [auto] : []);
    const s0 = { ...state("live", { lastUploadAt: utc("2026-11-01T00:00:00"), phase: "retry_wait", nextAt: now, run: { id: 700, url: "https://gh/runs/700", startedBy: "guardian", retries: 1, firstSeenAt: now - HOUR, retryAt: now } }), appKey: loop.key } as RepoState;
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(kinds(e)).toContain("newer_build");
    expect(gh.mutations()).toEqual([]);
    expect(s.run).toBeUndefined();
    expect(s.lastUploadAt).toBe(utc("2027-01-10T11:40:00"));
  });
});

describe("Build as soon as possible in the day of a holiday window", () => {
  it("says it's trying again today, not tonight", async () => {
    now = utc("2026-12-24T16:00:00");
    const e = engine();
    await e.wake(state("live", { lastUploadAt: now - 40 * DAY, nextAt: now + DAY, asap: { setAt: now - DAY, nextAt: now, nights: 1, tries: 21, tonight: 0 } }), "alarm");
    const note = e.events.find((x) => x.kind === "asap_night")!.detail;
    expect(note).toBe("Trying the build you asked for again today, since GitHub is likely quiet.");
    expect(gh.mutations()).toContain("dispatch");
  });
});

describe("the retry note in the day of a holiday window", () => {
  it("doesn't say all night", async () => {
    now = utc("2026-12-24T18:00:00");
    let s = await engine().wake(state("live", { lastUploadAt: now - 40 * DAY, nextAt: now }), "alarm");
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    const e = engine();
    s = await e.wake(s, "alarm");
    const note = e.events.find((x) => x.kind === "runner_start")!.detail;
    expect(note).toMatch(/tries again in about 20 minutes\.$/);
    expect(note).not.toContain("all night");
    expect(s.run?.retryAt).toBe(now + 20 * MINUTE);
  });
});

describe("looking again for the last upload, once", () => {
  it("clears a date that older rules made up, when no build in 100 days reached TestFlight", async () => {
    now = utc("2026-12-23T20:00:00");
    // Built in May; GitHub touched the run on Dec 3, and older rules took that as the build date.
    gh.runs = [run({ id: 863, status: "completed", conclusion: "success", created_at: "2026-05-08T01:52:00Z", updated_at: "2026-12-03T00:49:00Z" })];
    gh.jobs.set(863, [job({ id: 8630, conclusion: "success", completed_at: "2026-05-08T02:30:00Z" })]);
    const e = engine();
    const s = await e.fillCause(state("live", { lastUploadAt: utc("2026-12-03T00:49:00"), nextAt: now + DAY }));
    expect(s.lastUploadAt).toBeNull();
    expect(kinds(e)).toEqual(["upload_found"]);
  });

  it("keeps the date when it couldn't read every run", async () => {
    now = utc("2026-12-23T20:00:00");
    gh.runs = Array.from({ length: 30 }, (_, i) => run({ id: 1000 + i, status: "completed", conclusion: "success", event: "schedule", created_at: new Date(now - (i + 1) * DAY).toISOString() }));
    for (let i = 0; i < 30; i++) gh.jobs.set(1000 + i, [job({ id: 20000 + i, name: "Build", conclusion: "skipped" })]);
    const s = await engine().fillCause(state("live", { lastUploadAt: utc("2026-11-01T00:00:00"), nextAt: now + DAY }));
    expect(s.lastUploadAt).toBe(utc("2026-11-01T00:00:00"));
  });

  it("corrects a date that older rules set too late", async () => {
    now = utc("2026-12-23T20:00:00");
    gh.runs = [run({ id: 862, status: "completed", conclusion: "success", created_at: "2026-10-13T21:20:00Z", updated_at: "2026-12-21T21:12:00Z" })];
    gh.jobs.set(862, [job({ id: 8620, conclusion: "success", completed_at: "2026-10-13T22:02:00Z" })]);
    const e = engine();
    const s = await e.fillCause(state("live", { lastUploadAt: utc("2026-12-21T21:12:00"), nextAt: now + DAY }));
    expect(s.lastUploadAt).toBe(utc("2026-10-13T22:02:00"));
    expect(e.events[0]?.detail).toContain("Corrected");
  });

  it("finds a build the old rules missed, clears the expiry problem, and doesn't look again", async () => {
    now = utc("2026-12-23T20:00:00");
    gh.runs = [run({ id: 903, status: "completed", conclusion: "success", event: "schedule", created_at: "2026-12-20T10:00:00Z", updated_at: "2026-12-20T10:02:00Z" })];
    gh.jobs.set(903, [job({ id: 9030, name: "Build", conclusion: "skipped" })]);
    gh.olderRuns = [run({ id: 850, status: "completed", conclusion: "success", created_at: "2026-11-09T16:38:00Z", updated_at: "2026-11-09T17:10:00Z" })];
    gh.jobs.set(850, [job({ id: 8500, conclusion: "success" })]);
    const before = state("live", { phase: "attention", lastOutcome: "expiry_warning", lastUploadAt: utc("2026-09-21T12:34:00"), warned: { uploadAt: utc("2026-09-21T12:34:00"), level: 10 }, nextAt: now + DAY });
    const e = engine();
    const s = await e.fillCause(before);
    expect(s.lastUploadAt).toBe(Date.parse("2026-11-09T17:10:00Z"));
    expect(s.phase).toBe("idle");
    expect(s.lastOutcome).toBe("built");
    expect(s.uploadReread).toBe(UPLOAD_RULES);
    expect(kinds(e)).toEqual(["upload_found"]);
    expect(gh.mutations()).toEqual([]);
    const e2 = engine();
    expect(await e2.fillCause(s)).toEqual(s);
  });
});

describe("a person's own build that Guardian kept restarting", () => {
  it("gets the success email when it lands, saying so", async () => {
    now = utc("2026-12-24T08:12:00");
    gh.runs = [run({ id: 900, status: "completed", conclusion: "success", created_at: "2026-12-24T07:52:00Z" })];
    gh.jobs.set(900, [job({ id: 9000, conclusion: "success", completed_at: "2026-12-24T08:11:00Z" })]);
    const s = await engine().wake(state("live", { phase: "following", lastUploadAt: now - 50 * DAY, nextAt: now, run: { id: 900, url: "https://gh/runs/900", startedBy: "fork", retries: 2, firstSeenAt: now - 10 * MINUTE } }), "alarm");
    expect(s.justBuilt?.restarted).toBe(true);
    const m = renderEmail("built_by_guardian", s, now);
    expect(m.subject).toBe("Trio: your build reached TestFlight");
    expect(m.text).toContain("You started this build, and Guardian kept restarting it");
  });

  it("doesn't email when Guardian only watched it", async () => {
    now = utc("2026-12-24T08:12:00");
    gh.runs = [run({ id: 901, status: "completed", conclusion: "success", created_at: "2026-12-24T07:52:00Z" })];
    gh.jobs.set(901, [job({ id: 9010, conclusion: "success" })]);
    const s = await engine().wake(state("live", { phase: "following", lastUploadAt: now - 50 * DAY, nextAt: now, run: { id: 901, url: "https://gh/runs/901", startedBy: "fork", retries: 0, firstSeenAt: now - 10 * MINUTE } }), "alarm");
    expect(s.justBuilt).toBeUndefined();
  });
});

describe("not hammering GitHub", () => {
  it("waits a random 8 to 12 minutes overnight and 15 to 25 minutes in the day of a holiday window", () => {
    const night = utc("2027-01-10T06:00:00");
    expect(noMacGap(night, () => 0)).toBe(8 * MINUTE);
    expect(noMacGap(night, () => 0.999999)).toBeLessThanOrEqual(12 * MINUTE);
    const holidayDay = utc("2026-12-24T18:00:00");
    expect(noMacGap(holidayDay, () => 0)).toBe(15 * MINUTE);
    expect(noMacGap(holidayDay, () => 0.999999)).toBeLessThanOrEqual(25 * MINUTE);
    expect(noMacGap(utc("2026-12-25T06:00:00"), () => 0)).toBe(8 * MINUTE); // holiday night is regular night pace
  });

  it("restarts one repo at most 60 times in any 24 hours", () => {
    const t = utc("2027-01-10T06:00:00");
    const s = state("live", { restarts: Array.from({ length: 60 }, (_, i) => t - 23 * HOUR + i * MINUTE) });
    expect(capWait(s, t)).toBe(t - 23 * HOUR + DAY);
    s.restarts = s.restarts!.slice(1);
    expect(capWait(s, t)).toBeNull();
    expect(capWait(state("live", { restarts: [t - 25 * HOUR] }), t)).toBeNull();
  });

  it("holds a retry back once the cap is reached, and says so once", async () => {
    now = utc("2027-01-10T06:00:00");
    let s = await engine().wake(state("live", { lastUploadAt: now - 80 * DAY, nextAt: now }), "alarm");
    s.restarts = Array.from({ length: 60 }, (_, i) => now - 2 * HOUR + i * MINUTE);
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure", run_attempt: 1 });
    gh.jobs.set(500, [job({ conclusion: "cancelled", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    now = s.nextAt;
    const before = gh.mutations().length;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations().length).toBe(before);
    expect(kinds(e)).toContain("daily_cap");
    expect(s.nextAt).toBe(utc("2027-01-10T06:00:00") - 2 * HOUR + DAY);
    // Holding back isn't a problem for the person: the outcome, status and emails stay as they were.
    expect(s.lastOutcome).toBe("building");
    expect(publicStatus(s)).toBe("building");
    // Woken early while still held: nothing restarted, and not said again.
    const again = engine();
    s = await again.wake({ ...s, run: { ...s.run!, retryAt: now } }, "alarm");
    expect(gh.mutations().length).toBe(before);
    expect(kinds(again)).not.toContain("daily_cap");
  });
});

describe("a quiet holiday at GitHub", () => {
  it("runs the overnight pace all day from Christmas Eve through Sunday Dec 27, and ends Dec 28 at 7 AM Central", () => {
    expect(inNight(utc("2026-12-24T18:00:00"))).toBe(true);
    expect(inNight(utc("2026-12-25T20:00:00"))).toBe(true);
    expect(inNight(utc("2026-12-26T18:00:00"))).toBe(true);
    expect(inNight(utc("2026-12-27T20:00:00"))).toBe(true);
    expect(nightEnd(utc("2026-12-24T18:00:00"))).toBe(utc("2026-12-28T13:00:00"));
    expect(inNight(utc("2026-12-28T18:00:00"))).toBe(false);
    expect(inNight(utc("2026-12-23T18:00:00"))).toBe(false);
  });

  it("moves up a Build as soon as possible try that was waiting for tonight, and gives a repo whose retries ran out another round", () => {
    now = utc("2026-12-24T14:30:00");
    const a = state("live", { lastUploadAt: now - 16 * DAY, nextAt: utc("2026-12-25T04:00:00"), asap: { setAt: now - DAY, nextAt: utc("2026-12-25T04:00:00"), nights: 1, tries: 21, tonight: 0 } });
    expect(holidayRetry(a, now)).toContain("through the day");
    expect(a.asap?.nextAt).toBe(now);
    expect(nextWake(a, now)).toBe(now);
    const b = state("live", { phase: "attention", lastOutcome: "runner_retries_exhausted", lastUploadAt: now - 40 * DAY, nextAt: now + 3 * DAY });
    expect(holidayRetry(b, now)).toContain("trying your build again now");
    expect(b.scheduled).toEqual({ at: now, setAt: now, auto: true, reason: "no_mac_overnight" });
    // Not for a failure someone has to fix, a paused repo, or outside the window.
    expect(holidayRetry(state("live", { phase: "attention", lastOutcome: "build_failed", nextAt: now }), now)).toBeNull();
    expect(holidayRetry(state("live", { ...b, paused: true }), now)).toBeNull();
    expect(holidayRetry(state("live", { phase: "attention", lastOutcome: "runner_retries_exhausted", nextAt: now }), utc("2026-12-28T15:00:00"))).toBeNull();
  });
});

describe("a run deleted on GitHub", () => {
  it("stops following it and picks up a build that landed since", async () => {
    now = utc("2026-12-23T22:00:00");
    gh.runs = [run({ id: 800, status: "completed", conclusion: "success", created_at: "2026-12-23T20:38:00Z", updated_at: "2026-12-23T21:40:00Z" })];
    gh.jobs.set(800, [job({ id: 8001, conclusion: "success" })]);
    const s0 = state("live", { phase: "following", lastOutcome: "building", lastUploadAt: utc("2026-10-11T15:00:00"), nextAt: now, run: { id: 799, url: "https://gh/runs/799", startedBy: "guardian", retries: 0, firstSeenAt: now - 3 * HOUR } });
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(kinds(e)).toContain("run_gone");
    expect(kinds(e)).not.toContain("error");
    expect(s.run).toBeUndefined();
    expect(s.phase).toBe("idle");
    expect(s.lastOutcome).toBe("built");
    expect(s.lastUploadAt).toBe(Date.parse("2026-12-23T21:40:00Z"));
    expect(s.nextAt).toBeGreaterThan(now);
  });

  it("also when it was waiting to retry it", async () => {
    now = utc("2026-12-23T22:00:00");
    gh.runs = [];
    const s0 = state("live", { phase: "retry_wait", lastOutcome: "building", lastUploadAt: now - 30 * DAY, nextAt: now, run: { id: 799, url: "https://gh/runs/799", startedBy: "guardian", retries: 1, firstSeenAt: now - 3 * HOUR, retryAt: now } });
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(kinds(e)).toContain("run_gone");
    expect(s.run).toBeUndefined();
    expect(s.phase).toBe("idle");
  });
});

describe("a build cancelled on GitHub", () => {
  it("isn't reported as a failure on the first look", async () => {
    now = utc("2026-12-24T04:10:00");
    gh.runs = [run({ id: 890, status: "completed", conclusion: "cancelled", created_at: "2026-12-24T03:00:00Z" })];
    gh.jobs.set(890, [job({ id: 8900, name: "Build", conclusion: "cancelled", steps: [{ name: "Install Project Dependencies", conclusion: "cancelled" }] })]);
    const e = engine();
    const s = await e.firstLook(state("live", { lastUploadAt: now - 20 * DAY }));
    expect(s.phase).not.toBe("attention");
    expect(kinds(e)).toContain("first_look_cancelled");
    expect(kinds(e)).not.toContain("build_failed");
  });

  it("clears a failure older rules recorded for a cancelled build", async () => {
    now = utc("2026-12-24T04:10:00");
    gh.runs = [run({ id: 891, status: "completed", conclusion: "cancelled", created_at: "2026-12-24T03:00:00Z" })];
    gh.jobs.set(891, [job({ id: 8910, name: "Build", conclusion: "cancelled", steps: [{ name: "Install Project Dependencies", conclusion: "cancelled" }] })]);
    const s = await engine().fillCause(state("live", { phase: "attention", lastOutcome: "build_failed", lastUploadAt: now - 20 * DAY, uploadReread: UPLOAD_RULES, failure: { job: "Build", step: "Install Project Dependencies", cause: "The build was cancelled", fix: [], excerpt: null, runUrl: "https://gh/runs/891" } }));
    expect(s.phase).toBe("idle");
    expect(s.failure).toBeUndefined();
  });

  it("stops following Guardian's own build that someone cancelled, without retrying it", async () => {
    now = utc("2026-12-24T04:10:00");
    gh.runs = [run({ id: 892, status: "completed", conclusion: "cancelled", created_at: "2026-12-24T03:40:00Z" })];
    gh.jobs.set(892, [job({ id: 8920, name: "Build", conclusion: "cancelled", steps: [{ name: "Fastlane Build & Archive", conclusion: "cancelled" }] })]);
    const e = engine();
    const s = await e.wake(state("live", { phase: "following", lastUploadAt: now - 20 * DAY, nextAt: now, run: { id: 892, url: "https://gh/runs/892", startedBy: "guardian", retries: 0, firstSeenAt: now - 30 * MINUTE } }), "alarm");
    expect(s.run).toBeUndefined();
    expect(s.phase).toBe("idle");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toContain("run_cancelled");
  });
});

describe("I fixed it, try again", () => {
  function failedRun(minutesAgo: number) {
    gh.runs = [run({ id: 700, status: "completed", conclusion: "failure", created_at: new Date(now - minutesAgo * MINUTE).toISOString(), html_url: "https://gh/runs/700" })];
    gh.jobs.set(700, [job({ id: 7001, name: "Build", conclusion: "failure" })]);
  }
  const failedState = () => state("live", { phase: "attention", lastOutcome: "build_failed", lastUploadAt: now - 10 * DAY, nextAt: now + 3 * DAY, failure: { cause: "watch", summary: "x", runUrl: "https://gh/runs/700" } as unknown as RepoState["failure"] });

  it("starts a new build instead of reading the failed one again, even when no build is due", async () => {
    now = utc("2026-12-23T20:30:00");
    failedRun(120);
    gh.ahead = 0;
    const e = engine();
    const s = await e.wake(failedState(), "check_now");
    expect(kinds(e)).not.toContain("found_recent_run");
    expect(e.events.find((x) => x.kind === "dispatched")?.detail).toContain("fixed_retry");
    expect(s.phase).toBe("following");
    expect(s.run?.id).not.toBe(700);
  });

  it("does the same after GitHub had no Mac, even when no build is due", async () => {
    now = utc("2026-12-23T20:30:00");
    gh.runs = [];
    gh.ahead = 0;
    const e = engine();
    const s = await e.wake(state("live", { phase: "attention", lastOutcome: "runner_retries_exhausted", lastUploadAt: now - 10 * DAY, nextAt: now + 3 * DAY }), "check_now");
    expect(kinds(e)).toContain("dispatched");
    expect(s.phase).toBe("following");
  });

  it("still follows a build that's running", async () => {
    now = utc("2026-12-23T20:30:00");
    failedRun(120);
    gh.runs[0] = { ...gh.runs[0]!, status: "in_progress", conclusion: null };
    const e = engine();
    const s = await e.wake(failedState(), "check_now");
    expect(kinds(e)).toContain("found_recent_run");
    expect(gh.mutations()).not.toContain("dispatch");
    expect(s.run?.id).toBe(700);
  });

  it("doesn't pick up a run started before the latest build reached TestFlight", async () => {
    now = utc("2026-12-23T20:30:00");
    failedRun(60); // the person's own run, which got no Mac
    gh.ahead = 0;
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: now - 5 * MINUTE, nextAt: now }), "alarm");
    expect(kinds(e)).not.toContain("found_recent_run");
    expect(gh.mutations()).toEqual([]);
    expect(s.run).toBeUndefined();
  });

  it("leaves the weekly check as it was", async () => {
    now = utc("2026-12-23T20:30:00");
    failedRun(120);
    const e = engine();
    await e.wake({ ...failedState(), nextAt: now }, "alarm");
    expect(kinds(e)).toContain("found_recent_run");
    expect(gh.mutations()).not.toContain("dispatch");
  });

  it("drops Guardian's own extra try once a build starts another way", async () => {
    now = utc("2026-12-23T20:30:00");
    gh.runs = [];
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: now - 88 * DAY, nextAt: now + 3 * DAY, scheduled: { at: now - MINUTE, setAt: now - 5 * MINUTE, auto: true } }), "check_now");
    expect(kinds(e)).toContain("dispatched");
    expect(s.scheduled).toBeUndefined();
  });

  it("says why it built in the success email", () => {
    now = utc("2026-12-23T20:00:00");
    const s = state("live", { lastUploadAt: now, justBuilt: { at: now, runUrl: "https://gh/runs/1", reason: "fixed_retry", attempts: 1, reenabled: 0, manual: false } });
    expect(renderEmail("built_by_guardian", s, now).text).toContain("because you said you fixed the problem");
  });
});

describe("an app that comes in close to expiry", () => {
  const left = (days: number) => now - (90 - days) * DAY;

  it("starts tries on sign-in instead of waiting for Sunday", async () => {
    now = utc("2026-12-22T15:00:00");
    gh.runs = [run({ id: 950, status: "completed", conclusion: "success", created_at: "2026-09-27T14:00:00Z", updated_at: "2026-09-27T15:21:00Z" })];
    gh.jobs.set(950, [job({ id: 9501, conclusion: "success" })]);
    const e = engine();
    const s = await e.lookNow(state("live", { phase: "attention", lastOutcome: "expiry_warning", lastUploadAt: Date.parse("2026-09-27T15:21:00Z"), nextAt: now + DAY }));
    expect(kinds(e)).toContain("expiring_start");
    expect(s.scheduled).toEqual({ at: now, setAt: now, auto: true });
    expect(nextWake(s, now)).toBe(now);
    expect(s.lastOutcome).toBe("expiry_warning");
  });

  it("starts a build on the next wake for an app that already expired, as Guardian's own build", async () => {
    now = utc("2026-12-23T20:00:00");
    let s = state("live", { phase: "attention", lastOutcome: "expiry_warning", lastUploadAt: left(-4), nextAt: now + 3 * DAY });
    expect(startExpiringTries(s, now)).toBe(true);
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(e.events.find((x) => x.kind === "dispatched")?.detail).toContain("expiring_soon");
    expect(s.phase).toBe("following");
    expect(s.run?.manual).toBeUndefined();
    expect(s.scheduled).toBeUndefined();
  });

  it("leaves alone apps that need a fix, are paused, check-only, dry, have builds turned off, or have time", () => {
    now = utc("2026-12-23T20:00:00");
    const base = { lastUploadAt: left(5), nextAt: now + 3 * DAY };
    expect(startExpiringTries(state("live", { ...base, phase: "attention", lastOutcome: "build_failed" }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, phase: "attention", lastOutcome: "access_lost" }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, paused: true }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, checkOnly: true }), now)).toBe(false);
    expect(startExpiringTries(state("dry", base), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, autoBuilds: false }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, lastUploadAt: left(11) }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, lastUploadAt: left(-15) }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, asap: { setAt: now, nextAt: now, nights: 0, tries: 0, tonight: 0 } }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, scheduled: { at: now + HOUR, setAt: now, auto: true } }), now)).toBe(false);
    expect(startExpiringTries(state("live", { ...base, phase: "attention", lastOutcome: "runner_retries_exhausted" }), now)).toBe(true);
    expect(startExpiringTries(state("live", base), now)).toBe(true);
  });

  it("says why it built in the success email", () => {
    now = utc("2026-12-23T20:00:00");
    const s = state("live", { lastUploadAt: now, justBuilt: { at: now, runUrl: "https://github.com/x/actions/runs/1", reason: "expiring_soon", attempts: 3, reenabled: 0, manual: false } });
    const mail = renderEmail("built_by_guardian", s, now);
    const text = JSON.stringify(mail);
    expect(text).toContain("because your app was close to expiring");
    expect(text).not.toContain("you scheduled");
  });
});

describe("an app about to expire", () => {
  function failNoRunner() {
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(gh.runs[0]!.id, [job({ name: "Build", conclusion: "cancelled", runner_name: null, steps: [] })]);
  }

  it("overnight, tries again about every 10 minutes instead of following the ladder, without anyone asking", async () => {
    now = utc("2026-12-24T05:00:00");
    gh.runs = [run({ id: 895, status: "completed", conclusion: "failure", created_at: "2026-12-24T04:40:00Z" })];
    failNoRunner();
    const s0 = state("live", { lastUploadAt: now - 88 * DAY, phase: "following", nextAt: now, run: { id: 895, url: "https://gh/runs/895", startedBy: "guardian", retries: 8, firstSeenAt: now - 20 * MINUTE } });
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(s.phase).toBe("retry_wait");
    expect(s.run?.retryAt).toBe(now + 10 * MINUTE);
    expect(e.events.find((x) => x.kind === "runner_start")?.detail).toContain("about 10 minutes, all night");
    expect(progressOf(s, now)).toBeNull();
    // Every build gets it overnight, even one for an app with plenty of time left.
    const e2 = engine();
    gh.runs = [run({ id: 896, status: "completed", conclusion: "failure", created_at: "2026-12-24T04:40:00Z" })];
    failNoRunner();
    const s2 = await e2.wake(state("live", { lastUploadAt: now - 40 * DAY, phase: "following", nextAt: now, run: { id: 896, url: "https://gh/runs/896", startedBy: "guardian", retries: 0, firstSeenAt: now - 20 * MINUTE } }), "alarm");
    expect(s2.run?.retryAt).toBe(now + 10 * MINUTE);
    // In the day the ladder stays.
    now = utc("2026-12-29T16:00:00");
    gh.runs = [run({ id: 899, status: "completed", conclusion: "failure", created_at: "2026-12-29T15:40:00Z" })];
    failNoRunner();
    const s3 = await engine().wake(state("live", { lastUploadAt: now - 40 * DAY, phase: "following", nextAt: now, run: { id: 899, url: "https://gh/runs/899", startedBy: "guardian", retries: 0, firstSeenAt: now - 20 * MINUTE } }), "alarm");
    expect(s3.run?.retryAt).toBe(now + 30 * MINUTE);
  });

  it("does the same overnight for a build a person asked for, even with plenty of time left", async () => {
    now = utc("2026-12-24T05:00:00");
    for (const [id, extra] of [[897, { manual: true }], [898, { asked: true }]] as const) {
      gh.runs = [run({ id, status: "completed", conclusion: "failure", created_at: "2026-12-24T04:40:00Z" })];
      failNoRunner();
      const s = await engine().wake(state("live", { lastUploadAt: now - 40 * DAY, phase: "following", nextAt: now, run: { id, url: `https://gh/runs/${id}`, startedBy: "guardian", retries: 0, firstSeenAt: now - 20 * MINUTE, ...extra } }), "alarm");
      expect(s.run?.retryAt).toBe(now + 10 * MINUTE);
    }
  });

  it("marks a build started with Check now as asked for", async () => {
    now = utc("2026-12-24T05:00:00");
    gh.runs = [];
    const s = await engine().wake(state("live", { phase: "attention", lastOutcome: "runner_retries_exhausted", lastUploadAt: now - 40 * DAY, nextAt: now + DAY }), "check_now");
    expect(s.run?.asked).toBe(true);
  });

  it("keeps trying after the retries run out, with one email", async () => {
    now = utc("2027-01-10T14:43:00"); // a Sunday, in the day (overnight, an expiring app retries every 5 minutes instead)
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
    expect(e2.events.find((x) => x.kind === "dispatched")?.detail).toContain("expiring_soon");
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

describe("waiting for a Mac", () => {
  it("says the build is waiting until GitHub gives its build job a Mac, then stops looking", async () => {
    now = utc("2027-01-10T08:43:00");
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(s.run?.mac).toBe(false); // just started: no Mac yet

    // Queued: no need to ask GitHub about its jobs.
    now += 15 * MINUTE;
    gh.calls = [];
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.run?.mac).toBe(false);
    expect(gh.calls).not.toContain("listJobs 500");

    // Running, but the build job is still waiting for a runner.
    now += 15 * MINUTE;
    gh.runs[0]!.status = "in_progress";
    gh.jobs.set(500, [job({ status: "queued", conclusion: null, runner_name: null, steps: [] })]);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.run?.mac).toBe(false);

    // A Mac picked it up.
    now += 15 * MINUTE;
    gh.jobs.set(500, [job({ status: "in_progress", conclusion: null, runner_name: "GitHub Actions 7" })]);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.run?.mac).toBe(true);
    expect(s.phase).toBe("following");

    // From then on it doesn't look again while the build runs.
    now += 15 * MINUTE;
    gh.calls = [];
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.calls).toEqual(["getRun 500"]);
    expect(s.run?.mac).toBe(true);
  });

  it("goes back to waiting when Guardian starts another attempt", async () => {
    now = utc("2027-01-10T08:43:00");
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    s.run!.mac = true; // say an earlier look found one
    // The attempt ends without a Mac.
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toContain("rerun 500");
    expect(s.phase).toBe("following");
    expect(s.run?.mac).toBe(false);
  });
});

describe("back-to-back tries", () => {
  it("restarts a build a minute or two after each try that got no Mac, checks every 2 minutes, and stops when it lands", async () => {
    now = utc("2026-12-24T23:00:00"); // daytime: normally 15 to 25 minutes, or the ladder
    // An overdue app: Guardian starts a build, which never gets a Mac.
    let e = engine();
    let s = await e.wake(state("live", { lastUploadAt: utc("2026-11-13T20:00:00"), nextAt: now, push: { until: utc("2026-12-25T13:00:00") } }), "alarm");
    expect(s.phase).toBe("following");
    now += 2 * MINUTE;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.nextAt).toBe(now + 2 * MINUTE);
    // GitHub gives up on it.
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    expect(s.run!.retryAt! - now).toBe(2 * MINUTE); // the middle of 1 to 3 minutes
    expect(e.events.at(-1)!.detail).toContain("about 2 minutes");
    expect(progressOf(s, now)).toBeNull(); // no fixed number of tries to show
    // Restarted.
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toContain("rerun 500");
    expect(e.events.find((x) => x.kind === "rerun")!.detail).toBe("Started attempt 2.");
    // It lands: back-to-back tries end.
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", updated_at: new Date(now).toISOString() });
    gh.jobs.set(500, [job()]);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toContain("built");
    expect(s.push).toBeUndefined();
  });

  it("starts a new build instead of a restart when the fork has newer code than the run", async () => {
    now = utc("2026-12-27T20:00:00");
    const failed = { status: "completed", conclusion: "failure", head_branch: "main", head_sha: "old1", html_url: "https://gh/runs/400" } as const;
    const waiting = () =>
      state("live", { lastUploadAt: utc("2026-11-13T20:00:00"), phase: "retry_wait", nextAt: now, run: { id: 400, url: "https://gh/runs/400", startedBy: "guardian", retries: 2, firstSeenAt: now - HOUR, retryAt: now } });
    gh.runs = [run({ id: 400, ...failed, run_attempt: 3 })];
    gh.jobs.set(400, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    gh.dispatchReturns = 600;

    // Same code as the run: restarted as before.
    let e = engine();
    let s = await e.wake(waiting(), "alarm");
    expect(gh.mutations().filter((m) => m !== "enable")).toEqual(["rerun 400"]);
    expect(gh.calls).toContain("commitsSince");

    // The run's first job synced the fork to a new version: a new build, with the tries still counted.
    gh.calls = [];
    gh.runs = [run({ id: 400, ...failed, run_attempt: 3 })];
    gh.newerCommits = 4;
    e = engine();
    s = await e.wake(waiting(), "alarm");
    expect(gh.mutations().filter((m) => m !== "enable")).toEqual(["dispatch"]);
    expect(e.events.find((x) => x.kind === "new_run")!.detail).toBe("Your fork has newer code than this build, so Guardian started a new build with it instead of repeating the old one.");
    expect(e.events.find((x) => x.kind === "rerun")!.detail).toContain("Started attempt 4");
    expect(s.run).toMatchObject({ id: 600, earlier: 3, retries: 3 });

    // Can't tell: restarted, as before.
    gh.calls = [];
    gh.runs = [run({ id: 400, ...failed, run_attempt: 3 })];
    gh.commitsSince = async () => {
      throw new GitHubError(500, "compare", "down");
    };
    e = engine();
    s = await e.wake(waiting(), "alarm");
    expect(gh.mutations().filter((m) => m !== "enable")).toEqual(["rerun 400"]);
  });

  it("moves the build to a new run before GitHub's limit of 50 restarts, and keeps counting tries", async () => {
    now = utc("2026-12-25T08:00:00");
    const failed = { status: "completed", conclusion: "failure", head_branch: "main", html_url: "https://gh/runs/400" } as const;
    gh.runs = [run({ id: 400, ...failed, run_attempt: 47 })];
    gh.jobs.set(400, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    gh.dispatchReturns = 600;
    const waiting = (retries: number) =>
      state("live", { lastUploadAt: utc("2026-11-13T20:00:00"), phase: "retry_wait", nextAt: now, push: { until: utc("2026-12-25T13:00:00") }, run: { id: 400, url: "https://gh/runs/400", startedBy: "fork", asked: true, retries, firstSeenAt: now - HOUR, retryAt: now } });
    // Attempt 47: still restarted.
    let e = engine();
    let s = await e.wake(waiting(46), "alarm");
    expect(gh.mutations()).toEqual(["enable", "rerun 400"]);
    expect(s.run!.id).toBe(400);
    // Attempt 48: a new run instead.
    gh.calls = [];
    Object.assign(gh.runs[0]!, failed);
    now = s.nextAt + 15 * MINUTE;
    e = engine();
    s = await e.wake(s, "alarm"); // the attempt got no Mac
    expect(s.phase).toBe("retry_wait");
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(kinds(e)).toEqual(["new_run", "rerun"]);
    expect(e.events.find((x) => x.kind === "rerun")!.detail).toBe("Started attempt 49.");
    expect(s.run).toMatchObject({ id: 600, url: "https://gh/runs/600", earlier: 48, retries: 48, startedBy: "fork", asked: true, mac: false });
    expect(s.phase).toBe("following");
    // The new run gets no Mac either: restarted, not mistaken for someone else's restart.
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(600, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    now = s.nextAt;
    gh.calls = [];
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations()).toEqual(["rerun 600"]);
    expect(e.events.find((x) => x.kind === "rerun")!.detail).toBe("Started attempt 50.");
    // It lands: the email counts every try.
    now += 40 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success", updated_at: new Date(now).toISOString() });
    gh.jobs.set(600, [job()]);
    s = await engine().wake(s, "alarm");
    expect(s.justBuilt).toMatchObject({ attempts: 50, restarted: true, runUrl: "https://gh/runs/600" });
  });

  it("notices someone else restarting the new run", async () => {
    now = utc("2026-12-25T08:00:00");
    gh.runs = [run({ id: 600, status: "completed", conclusion: "failure", run_attempt: 3, html_url: "https://gh/runs/600" })];
    const s0 = state("live", { lastUploadAt: utc("2026-11-13T20:00:00"), phase: "retry_wait", nextAt: now, run: { id: 600, url: "https://gh/runs/600", startedBy: "fork", retries: 48, earlier: 48, firstSeenAt: now - HOUR, retryAt: now } });
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(gh.mutations()).toEqual([]);
    expect(kinds(e)).toEqual(["restarted_by_someone_else"]);
    expect(s.run!.retries).toBe(50);
  });

  it("stops without sending again when the new run doesn't show up", async () => {
    now = utc("2026-12-25T08:00:00");
    gh.runs = [run({ id: 400, status: "completed", conclusion: "failure", run_attempt: 48, head_branch: "main", html_url: "https://gh/runs/400" })];
    gh.dispatchReturns = null;
    gh.dispatchCreatesRun = false;
    const s0 = state("live", { lastUploadAt: utc("2026-11-13T20:00:00"), phase: "retry_wait", nextAt: now, run: { id: 400, url: "https://gh/runs/400", startedBy: "guardian", retries: 47, firstSeenAt: now - HOUR, retryAt: now } });
    const e = engine();
    const s = await e.wake(s0, "alarm");
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    expect(kinds(e)).toContain("dispatch_unconfirmed");
    expect(s.run).toBeUndefined();
    expect(s.phase).toBe("attention");
  });

  it("goes back to the usual waits once the time is up", async () => {
    now = utc("2026-12-25T13:30:00");
    const s0 = state("live", { lastUploadAt: utc("2026-11-13T20:00:00"), nextAt: now, push: { until: utc("2026-12-25T13:00:00") } });
    let s = await engine().wake(s0, "alarm");
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(500, [job({ conclusion: "failure", runner_name: null, steps: [] })]);
    s = await engine().wake(s, "alarm");
    expect(s.phase).toBe("retry_wait");
    expect(s.run!.retryAt! - now).toBeGreaterThan(5 * MINUTE);
  });
});

describe("Add Identifiers", () => {
  const lf = APPS.find((a) => a.key === "loopfollow")!;
  const LF = "family-org/LoopFollow";
  const WATCH_LOG = "2026-12-24T23:59:00.0000000Z [!] The Apple Watch app identifiers are not set up yet. Run the Add Identifiers action, add the LoopFollow App Group to the LoopFollow Watch App and LoopFollow Watch Complications identifiers, then build again.\n##[error]Process completed with exit code 1.";
  const lfState = (over: Partial<RepoState> = {}): RepoState => ({
    ...initialState({ repoId: 16, fullName: LF, installationId: 1, app: lf, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now: now - DAY }),
    lastUploadAt: utc("2026-12-13T20:00:00"),
    ...over,
  });
  // The build Guardian follows gets a Mac and fails for want of the watch identifiers.
  function watchFailure(sha = "abc") {
    Object.assign(gh.runs.find((r) => r.id === 500)!, { status: "completed", conclusion: "failure", head_sha: sha, run_started_at: new Date(now - 40 * MINUTE).toISOString() });
    gh.jobs.set(500, [job({ id: 5000, name: "Check certificates / Certificates", conclusion: "failure", steps: [{ name: "Check certificates", conclusion: "failure" }] as never })]);
    gh.logs.set(5000, WATCH_LOG);
  }
  const addIdsRun = (id: number, p: Partial<Run> = {}) => {
    const at = new Date(now).toISOString();
    return run({ id, workflow_id: 20, created_at: at, run_started_at: at, html_url: `https://gh/runs/${id}`, ...p });
  };
  const noMac = (id: number) => gh.jobs.set(id, [job({ name: "Validate / Fastlane", conclusion: "cancelled", runner_name: null, steps: [], labels: ["xcode-27"] }), job({ name: "Add Identifiers", conclusion: "skipped", runner_name: null, steps: [], labels: ["xcode-27"] })]);
  const worked = (id: number) => gh.jobs.set(id, [job({ name: "Validate / Fastlane", labels: ["xcode-27"] }), job({ name: "Add Identifiers", labels: ["xcode-27"], steps: [] })]);
  async function failedBuild(): Promise<RepoState> {
    gh = new FakeGitHub(); // a fresh GitHub for each scenario
    gh.clock = () => now;
    now = utc("2027-01-10T14:43:00");
    let s = await engine().wake(lfState({ nextAt: now }), "alarm"); // the monthly build starts
    expect(gh.mutations()).toEqual(["enable", "dispatch"]);
    now += 40 * MINUTE;
    watchFailure();
    return s;
  }

  it("runs it when a build fails for want of the identifiers, restarts it when GitHub has no Mac, and emails the step only the person can do", async () => {
    let s = await failedBuild();
    let e = engine();
    s = await e.wake(s, "alarm");
    expect(s).toMatchObject({ phase: "attention", lastOutcome: "build_failed" });
    expect(s.failure).toMatchObject({ addIds: true, cause: "The Apple Watch identifiers that LoopFollow 8 needs aren't set up." });
    // In the same wake Guardian starts the action, so the failure email can say so.
    expect(gh.mutations().slice(2)).toEqual(["dispatch add_ids"]);
    expect(s.addIds).toMatchObject({ forRun: "https://gh/runs/500", runId: 700, tries: 1 });
    expect(kinds(e)).toEqual(["build_failed", "add_ids_started"]);
    expect(s.nextAt).toBe(now + 5 * MINUTE);
    const failMail = renderEmail("build_failed", s, now);
    expect(failMail.text).toContain("1. Wait for Guardian's next email. It's running the Add Identifiers action for you now");
    expect(failMail.text).toContain("2. In your Apple Developer account, add the LoopFollow App Group to LoopFollow Watch App and LoopFollow Watch Complications");
    expect(failMail.text).toContain("3. On your Guardian page, press I fixed it, try again.");
    expect(failMail.text).not.toContain(RUN_ADD_IDS);
    expect(planEmail(s, null, now).send).toEqual({ key: "problem:build_failed", kind: "build_failed" });
    s.failEmailed = "https://gh/runs/500"; // the failure email went out
    // GitHub gives up on it without a Mac: a random wait, then a restart.
    now += 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    noMac(700);
    s = await engine().wake(s, "alarm");
    expect(s.addIds).toMatchObject({ waiting: true, tries: 1 });
    expect(s.nextAt).toBe(now + 20 * MINUTE); // the middle of 15 to 25 minutes in the day
    now = s.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations().slice(3)).toEqual(["rerun 700"]);
    expect(e.events.at(-1)).toMatchObject({ kind: "add_ids_rerun", detail: "GitHub didn't give the Add Identifiers action a Mac. Started try 2." });
    // It works: one note with the step only the person can do.
    now += 5 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success" });
    worked(700);
    e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["add_ids_done"]);
    expect(s.addIds?.result).toBe("done");
    expect(s.addIdsNote).toEqual({ at: now, result: "done", runUrl: "https://gh/runs/700" });
    const plan = planEmail(s, "problem:build_failed", now);
    expect(plan.send).toEqual({ key: "addids:https://gh/runs/700:done", kind: "add_ids_done" });
    const note = renderEmail("add_ids_done", s, now);
    expect(note.subject).toBe("LoopFollow: one step left to fix your build");
    expect(note.text).toContain("1. In your Apple Developer account, add the LoopFollow App Group");
    expect(note.text).toContain("2. On your Guardian page, press I fixed it, try again.");
    expect(note.text).toContain("Open Add Identifiers on GitHub: https://gh/runs/700");
    // Done: back to the weekly check, and the same failure never starts it again.
    expect(wantsAddIds(s)).toBe(false);
    expect(s.nextAt).toBe(nextWake(s, now));
    expect(s.nextAt).toBeGreaterThan(now + DAY);
  });

  it("doesn't run it again when it already ran since the failed build, and the failure email asks only for the App Group", async () => {
    let s = await failedBuild();
    gh.runs.push(addIdsRun(701, { run_started_at: new Date(now - 10 * MINUTE).toISOString() })); // the person ran it
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations().slice(2)).toEqual([]);
    expect(kinds(e)).toEqual(["build_failed", "add_ids_done"]);
    expect(s.addIds).toMatchObject({ result: "done" });
    expect(s.addIdsNote).toBeUndefined(); // the failure email hasn't gone out, so it covers this
    const mail = renderEmail("build_failed", s, now);
    expect(mail.text).toContain("1. In your Apple Developer account, add the LoopFollow App Group");
    expect(mail.text).not.toContain("Wait for Guardian's next email");
  });

  it("counts an earlier run only on the same code as the failed build", async () => {
    let s = await failedBuild();
    gh.runs.push(addIdsRun(702, { head_sha: "old", run_started_at: new Date(now - 3 * DAY).toISOString() }));
    s = await engine().wake(s, "alarm");
    expect(gh.mutations().slice(2)).toEqual(["dispatch add_ids"]); // older code: it may not have made the new identifiers
    s = await failedBuild();
    gh.runs = gh.runs.filter((r) => r.workflow_id !== 20);
    gh.runs.push(addIdsRun(703, { head_sha: "abc", run_started_at: new Date(now - 3 * DAY).toISOString() }));
    s = await engine().wake(s, "alarm");
    expect(gh.mutations().slice(2)).toEqual([]); // the same code: the identifiers exist
    expect(s.addIds?.result).toBe("done");
  });

  it("follows a run that's already going instead of starting another", async () => {
    let s = await failedBuild();
    gh.runs.push(addIdsRun(704, { status: "queued", conclusion: null }));
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.mutations().slice(2)).toEqual([]);
    expect(s.addIds).toMatchObject({ runId: 704, tries: 1 });
    expect(e.events.at(-1)!.kind).toBe("add_ids_started");
  });

  it("stops after a dozen tries without a Mac and says to run it later", async () => {
    let s = await failedBuild();
    s = await engine().wake(s, "alarm");
    s.failEmailed = "https://gh/runs/500";
    for (let i = 1; i < ONE_SHOT_TRIES; i++) {
      now = s.nextAt + 15 * MINUTE;
      Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
      noMac(700);
      s = await engine().wake(s, "alarm");
      now = s.nextAt;
      s = await engine().wake(s, "alarm");
    }
    expect(s.addIds?.tries).toBe(ONE_SHOT_TRIES);
    now = s.nextAt + 15 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["add_ids_no_mac"]);
    expect(s.addIdsNote).toMatchObject({ result: "no_mac", runUrl: `https://github.com/${LF}/actions/workflows/add_identifiers.yml` });
    const note = renderEmail("add_ids_no_mac", s, now);
    expect(note.text).toContain(`Guardian tried the Add Identifiers action in ${LF} ${ONE_SHOT_TRIES} times`);
    expect(note.text).toContain("1. Run the Add Identifiers action yourself on GitHub.");
    expect(gh.mutations().filter((m) => m.startsWith("rerun")).length).toBe(ONE_SHOT_TRIES - 1);
  });

  it("waits for an Add Identifiers run GitHub can't read back yet instead of calling it deleted", async () => {
    let s = await failedBuild();
    gh.unreadable.set(700, 4); // the three reads right after starting it, and the next look
    s = await engine().wake(s, "alarm");
    expect(s.addIds?.runId).toBe(700);
    now += 5 * MINUTE;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).not.toContain("add_ids_failed");
    expect(s.addIds?.result).toBeUndefined();
    expect(s.addIds?.nextAt).toBe(now + 2 * MINUTE);
  });

  it("says so when the action itself fails, or its run is deleted", async () => {
    let s = await failedBuild();
    s = await engine().wake(s, "alarm");
    s.failEmailed = "https://gh/runs/500";
    now += 10 * MINUTE;
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(700, [job({ name: "Validate / Fastlane", conclusion: "failure", labels: ["xcode-27"], steps: [{ name: "Validate", conclusion: "failure" }] })]);
    s = await engine().wake(s, "alarm");
    expect(s.addIdsNote).toMatchObject({ result: "failed", runUrl: "https://gh/runs/700" });
    expect(renderEmail("add_ids_failed", s, now).text).toContain("1. Open the Add Identifiers run on GitHub, fix what the first red step says");

    s = await failedBuild();
    s = await engine().wake(s, "alarm");
    gh.runs = gh.runs.filter((r) => r.id !== 700);
    now += 31 * MINUTE; // past the time a new run may be unreadable
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["add_ids_failed"]);
    expect(e.events.at(-1)!.detail).toBe("The Add Identifiers run Guardian was following was deleted on GitHub.");
    expect(wantsAddIds(s)).toBe(false);
  });

  it("starts on the next wake for a failure Guardian found by only looking, such as at signup", async () => {
    now = utc("2027-01-10T14:43:00");
    gh.runs = [run({ id: 500, status: "completed", conclusion: "failure", head_sha: "abc", html_url: "https://gh/runs/500" })];
    const s0 = lfState({ phase: "attention", lastOutcome: "build_failed", failEmailed: "https://gh/runs/500", nextAt: now + DAY, failure: { job: "Build", step: null, cause: "x", fix: [], excerpt: null, addIds: true, runUrl: "https://gh/runs/500", reread: RULES_VERSION } });
    expect(wantsAddIds(s0)).toBe(true);
    expect(addIdsAt(s0)).toBe(0);
    expect(nextWake(s0, now)).toBe(now);
    const s = await engine().wake({ ...s0, nextAt: now }, "alarm");
    expect(gh.mutations()).toEqual(["dispatch add_ids"]);
    expect(s.addIds?.runId).toBe(700);
  });

  it("does nothing in a dry run, for a repo only being checked, or once the person presses I fixed it", async () => {
    let s = await failedBuild();
    const e = engine();
    s = await e.wake({ ...s, mode: "dry" }, "alarm");
    expect(gh.mutations().slice(2)).toEqual([]);
    expect(kinds(e)).toContain("would_add_ids");
    expect(wantsAddIds(s)).toBe(false);
    // Without Guardian running it, the email asks the person to.
    expect(renderEmail("build_failed", s, now).text).toContain(`1. ${RUN_ADD_IDS}`);
    expect(wantsAddIds({ ...s, addIds: undefined, checkOnly: true })).toBe(false);
    expect(wantsAddIds({ ...s, addIds: undefined, paused: true })).toBe(false);
    // I fixed it: the person wants a build now, and the build is what Guardian follows.
    s = await failedBuild();
    s = await engine().wake(s, "alarm");
    expect(s.addIds?.runId).toBe(700);
    gh.calls = [];
    now += 2 * MINUTE;
    s = await engine().wake(s, "check_now");
    expect(gh.mutations()).toEqual(["dispatch"]);
    expect(s.phase).toBe("following");
    expect(wantsAddIds(s)).toBe(false);
  });
});

describe("Xcode Cloud (noted only)", () => {
  it("notes an Xcode Cloud build once, changes nothing else, and looks once per wake", async () => {
    const looks: string[] = [];
    const withXcode = (id: number | null) => {
      gh.xcodeCloudSuite = async (_f: string, ref: string) => {
        looks.push(ref);
        return ref === "dev" && id !== null ? { id, sha: "abc123" } : null;
      };
    };
    // The monthly Sunday: a weekly check that starts a build.
    now = utc("2027-01-10T08:43:00");
    withXcode(77);
    let e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["xcode_cloud", "enabled", "dispatched"]);
    expect(gh.mutations()).toEqual(["enable", "dispatch"]); // same as without Xcode Cloud
    expect(looks).toEqual(["main", "dev"]);
    const note = e.events.find((x) => x.kind === "xcode_cloud")!;
    expect(note.detail).toBe("Xcode Cloud built this fork (dev branch). Noted only. Guardian changed nothing.");
    expect(note.runUrl).toBe(`https://github.com/${FULL}/commit/abc123/checks`);
    expect(s.xcodeCloudSuite).toBe(77);

    // The same Xcode Cloud build next week: not noted again. A new one is.
    now = utc("2027-01-17T08:43:00");
    e = engine();
    const later = await e.wake({ ...s, phase: "idle", run: undefined, lastUploadAt: now - DAY, nextAt: now }, "alarm");
    expect(kinds(e)).not.toContain("xcode_cloud");
    withXcode(78);
    e = engine();
    await e.wake({ ...later, nextAt: now + 7 * DAY }, "check_now");
    expect(kinds(e)).toContain("xcode_cloud");
  });

  it("never lets a failed look stop the check", async () => {
    now = utc("2026-12-20T08:43:00");
    gh.xcodeCloudSuite = async () => {
      throw new GitHubError(403, "check-suites", "Resource not accessible by integration");
    };
    const e = engine();
    const s = await e.wake(state("live", { lastUploadAt: utc("2026-12-13T20:00:00"), nextAt: now }), "alarm");
    expect(kinds(e)).toEqual(["not_due"]);
    expect(s.xcodeCloudSuite).toBeUndefined();
  });
});
