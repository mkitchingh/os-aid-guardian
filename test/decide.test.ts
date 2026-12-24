import { describe, expect, it } from "vitest";
import { buildDue, classifyRun, daysLeft, hasSchedule, neverStarted, recentRun } from "../src/decide";
import type { Job, Run } from "../src/github";
import { DAY } from "../src/time";

const utc = (s: string) => Date.parse(s + "Z");

export function run(p: Partial<Run> = {}): Run {
  return {
    id: 1,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    created_at: "2026-12-13T16:32:00Z",
    html_url: "https://github.com/x/y/actions/runs/1",
    workflow_id: 9,
    ...p,
  };
}

export function job(p: Partial<Job> = {}): Job {
  return {
    id: 1,
    name: "Build",
    status: "completed",
    conclusion: "success",
    runner_name: "GitHub Actions 1",
    labels: ["macos-26"],
    steps: [{ name: "Fastlane upload to TestFlight", conclusion: "success" }],
    ...p,
  };
}

const noRunner = (name: string, conclusion = "failure") =>
  job({ name, conclusion, runner_name: null, steps: [], labels: ["macos-26"] });

describe("classifyRun", () => {
  it("treats queued and in-progress runs as running", () => {
    expect(classifyRun(run({ status: "queued", conclusion: null }), [], "Build")).toBe("running");
    expect(classifyRun(run({ status: "in_progress", conclusion: null }), [], "Build")).toBe("running");
  });

  it("calls a run built only when the Build job succeeded", () => {
    expect(classifyRun(run(), [job({ name: "Check status to decide whether to build" }), job()], "Build")).toBe("built");
    expect(classifyRun(run(), [job({ name: "Build", conclusion: "skipped", steps: [] })], "Build")).toBe("nothing_due");
  });

  it("recognizes a job that never got a macOS runner", () => {
    const jobs = [
      job({ name: "Check status to decide whether to build", labels: ["ubuntu-latest"] }),
      noRunner("Check certificates / Create Certificates", "cancelled"),
      job({ name: "Build", conclusion: "skipped", steps: [], runner_name: null }),
    ];
    expect(classifyRun(run({ conclusion: "failure" }), jobs, "Build")).toBe("runner_start");
    expect(classifyRun(run({ conclusion: "failure" }), [noRunner("Build")], "Build")).toBe("runner_start");
  });

  it("does not retry a real failure, even alongside a runner failure", () => {
    const realFailure = job({ name: "Build", conclusion: "failure", steps: [{ name: "Fastlane Build & Archive", conclusion: "failure" }] });
    expect(classifyRun(run({ conclusion: "failure" }), [realFailure], "Build")).toBe("failed");
    expect(classifyRun(run({ conclusion: "failure" }), [noRunner("Check certificates"), realFailure], "Build")).toBe("failed");
  });

  it("does not treat a Linux job with no steps as a macOS runner failure", () => {
    const linux = job({ name: "Check status", conclusion: "failure", runner_name: null, steps: [], labels: ["ubuntu-latest"] });
    expect(neverStarted(linux)).toBe(false);
    expect(classifyRun(run({ conclusion: "failure" }), [linux], "Build")).toBe("failed");
  });

  it("reads a scheduled run that cancelled itself as nothing due", () => {
    const jobs = [
      job({ name: "Check status to decide whether to build", labels: ["ubuntu-latest"] }),
      job({ name: "Cancel run when there is nothing to build", conclusion: "cancelled", labels: ["ubuntu-latest"], steps: [{ name: "Cancel", conclusion: "cancelled" }] }),
      job({ name: "Build", conclusion: "skipped", steps: [], runner_name: null }),
    ];
    expect(classifyRun(run({ event: "schedule", conclusion: "cancelled" }), jobs, "Build")).toBe("nothing_due");
    expect(classifyRun(run({ event: "workflow_dispatch", conclusion: "cancelled" }), jobs, "Build")).toBe("nothing_due");
  });

  it("reads a build someone cancelled as cancelled, not failed, unless a job really failed", () => {
    const cancelled = [job({ name: "Check status to decide whether to build" }), job({ name: "Build", conclusion: "cancelled", steps: [{ name: "Install Project Dependencies", conclusion: "cancelled" }] })];
    expect(classifyRun(run({ event: "workflow_dispatch", conclusion: "cancelled" }), cancelled, "Build")).toBe("cancelled");
    const realFailure = [job({ name: "Validate", conclusion: "failure", steps: [{ name: "x", conclusion: "failure" }] }), job({ name: "Build", conclusion: "cancelled", steps: [{ name: "y", conclusion: "cancelled" }] })];
    expect(classifyRun(run({ event: "workflow_dispatch", conclusion: "cancelled" }), realFailure, "Build")).toBe("failed");
  });
});

describe("buildDue", () => {
  const base = { now: utc("2026-12-20T08:50:00"), lastUploadAt: utc("2026-12-13T20:00:00"), upstreamAhead: 0, settings: { scheduledSync: null, scheduledBuild: null } };

  it("builds in the monthly window", () => {
    expect(buildDue({ ...base, slotAt: utc("2027-01-10T08:43:00") })).toBe("monthly");
    expect(buildDue({ ...base, slotAt: utc("2026-12-20T08:43:00") })).toBe(null);
  });

  it("builds when upstream has new commits", () => {
    expect(buildDue({ ...base, slotAt: utc("2026-12-20T08:43:00"), upstreamAhead: 3 })).toBe("upstream_updates");
  });

  it("catches up a missed monthly build after 35 days", () => {
    const slotAt = utc("2027-01-17T08:43:00");
    expect(buildDue({ ...base, slotAt, now: slotAt, lastUploadAt: slotAt - 34 * DAY })).toBe(null);
    expect(buildDue({ ...base, slotAt, now: slotAt, lastUploadAt: slotAt - 35 * DAY })).toBe("monthly_overdue");
  });

  it("honors the fork's opt-outs exactly as the workflow does", () => {
    const slotAt = utc("2027-01-10T08:43:00");
    expect(buildDue({ ...base, slotAt, settings: { scheduledSync: null, scheduledBuild: "false" } })).toBe(null);
    expect(buildDue({ ...base, slotAt: utc("2026-12-20T08:43:00"), upstreamAhead: 5, settings: { scheduledSync: "false", scheduledBuild: null } })).toBe(null);
    // Only the exact string "false" turns a setting off, as in the workflow.
    expect(buildDue({ ...base, slotAt, settings: { scheduledSync: null, scheduledBuild: "False" } })).toBe("monthly");
  });
});

describe("recentRun", () => {
  const now = utc("2026-12-20T08:50:00");
  it("finds the newest run on the branch in the last 6 hours", () => {
    const runs = [
      run({ id: 1, created_at: "2026-12-20T01:00:00Z" }),
      run({ id: 2, created_at: "2026-12-20T06:43:00Z" }),
      run({ id: 3, created_at: "2026-12-20T07:00:00Z", head_branch: "dev" }),
    ];
    expect(recentRun(runs, "main", now)?.id).toBe(2);
    expect(recentRun([run({ created_at: "2026-12-20T02:49:00Z" })], "main", now)).toBeUndefined();
  });
});

describe("daysLeft", () => {
  it("counts down from 90 days after the upload", () => {
    const up = utc("2026-12-13T20:00:00");
    expect(daysLeft(up, up)).toBe(90);
    expect(daysLeft(up, up + 70 * DAY)).toBe(20);
  });
});

describe("hasSchedule", () => {
  it("finds a cron schedule", () => {
    expect(hasSchedule('on:\n  workflow_dispatch:\n  schedule:\n    - cron: "33 7 * * 0" # Sunday\n')).toBe(true);
  });
  it("ignores a commented-out schedule and mentions in comments", () => {
    expect(hasSchedule("on:\n  # No schedule here: GitHub kept disabling it.\n  workflow_dispatch:\n  workflow_call:\n")).toBe(false);
    expect(hasSchedule('on:\n  # schedule:\n  #   - cron: "33 7 * * 0"\n  workflow_dispatch:\n')).toBe(false);
  });
});

describe("the missing-runner helper job (Trio 1.1.0, Loop dev)", () => {
  it("treats a build that never got a Mac as a runner problem, not a failure", () => {
    const run = { status: "completed", conclusion: "failure", event: "workflow_dispatch" } as any;
    const jobs = [
      { name: "Check status to decide whether to build", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}], labels: ["ubuntu-latest"] },
      { name: "Build", conclusion: "cancelled", runner_name: null, steps: [], labels: ["macos-26"] },
      { name: "Cancel run when there is nothing to build", conclusion: "skipped", runner_name: null, steps: [], labels: ["ubuntu-latest"] },
      { name: "Explain a missing runner", conclusion: "failure", runner_name: "GitHub Actions 2", steps: [{ name: "Explain a missing runner", conclusion: "failure" }], labels: ["ubuntu-latest"] },
    ] as any;
    expect(classifyRun(run, jobs, "Build")).toBe("runner_start");
  });
});

describe("expiryWords", () => {
  it("reads naturally on both sides of the date", async () => {
    const { expiryWords } = await import("../src/decide");
    expect([5, 1, 0, -1, -4].map(expiryWords)).toEqual(["expires in 5 days", "expires tomorrow", "expires today", "expired yesterday", "expired 4 days ago"]);
  });
});
