// "Check why my build failed" through the Durable Object: marking a new
// signup check-only, no alerts while checking, Turn on protection, Check again,
// and the 10-minute wait after any signup.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { APPS } from "../src/apps";
import { initialState, type RepoState } from "../src/state";
import { freshForCheck } from "../src/check";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const { RepoGuardian } = await import("../src/guardian");

const trio = APPS.find((a) => a.key === "trio")!;
const NOW = Date.parse("2026-12-23T15:00:00Z");

function fakeStorage() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    alarm: () => alarm,
    get: async (k: string) => map.get(k),
    put: async (k: string, v: unknown) => void map.set(k, structuredClone(v)),
    delete: async (k: string) => map.delete(k),
    setAlarm: async (t: number) => void (alarm = t),
    getAlarm: async () => alarm,
    deleteAlarm: async () => void (alarm = null),
  };
}

// A fork whose last build failed for a real reason, and whose workflow GitHub turned off.
function failingGitHub(mutations: string[]) {
  const failed = { id: 703, status: "completed", conclusion: "failure", created_at: "2026-12-22T00:45:00Z", updated_at: "2026-12-22T01:30:00Z", html_url: "https://gh/runs/703", head_branch: "main", event: "workflow_dispatch" };
  return {
    getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true, archived: false, disabled: false }),
    getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "disabled_inactivity" }),
    listRuns: async () => [failed],
    getRun: async () => failed,
    listJobs: async () => [{ id: 7030, name: "Build", status: "completed", conclusion: "failure", runner_name: "mac", labels: ["macos-26"], started_at: "2026-12-22T00:50:00Z", steps: [{ name: "Fastlane Build & Archive", conclusion: "failure" }] }],
    jobLogTail: async () => "##[error]\u274C Assign the Trio App Group (group.org.nightscout.x.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch Complication (org.nightscout.x.trio.watchkitapp.TrioWatchComplication). You only need to do this once.",
    workflowSource: async () => "on:\n  workflow_dispatch:\n",
    getVariable: async () => null,
    upstreamAhead: async () => 0,
    enableWorkflow: async () => void mutations.push("enable"),
    dispatch: async () => (mutations.push("dispatch"), null),
    rerunFailedJobs: async () => void mutations.push("rerun"),
    cancelRun: async () => void mutations.push("cancel"),
  };
}

describe("check why my build failed", () => {
  let db: ReturnType<typeof makeD1>;
  let storage: ReturnType<typeof fakeStorage>;
  let g: InstanceType<typeof RepoGuardian>;
  let sent: string[];
  let mutations: string[];
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email) VALUES (7, 'v/Trio', 1, 'trio', 'protected', 'live', 0, 'v@example.com')").run();
    storage = fakeStorage();
    sent = [];
    mutations = [];
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: true, errors: [], result: [{ tag: "t", email: "v@example.com", verified: "2026-01-01T00:00:00Z" }] }))) as typeof fetch;
    const EMAIL = { send: async (m: { to: string; subject: string }) => (sent.push(m.subject), { messageId: "m" }) };
    g = new RepoGuardian({ storage } as never, { DB: db, MODE: "live", EMAIL, CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t" } as never);
    (g as unknown as { app: unknown }).app = { forInstallation: async () => failingGitHub(mutations) };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  const state = async () => (await storage.get("state")) as RepoState;
  const row = () => db.prepare("SELECT status, check_only, failure_cause, failure_fix FROM repos WHERE repo_id = 7").first<Record<string, string | number | null>>();

  it("a new signup waits 10 minutes before acting, so a checker can say so first", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    const s = await state();
    expect(s.nextAt).toBeGreaterThanOrEqual(NOW + 10 * 60_000);
    expect(storage.alarm()).toBeGreaterThanOrEqual(NOW + 10 * 60_000);
    expect(mutations).toEqual([]);
  });

  it("check only: keeps the diagnosis and fix for the page, sends no alert, changes nothing", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    expect(sent).toEqual([]); // nothing at signup: the findings wait out the grace
    expect(await g.setCheckOnly()).toBe(true);
    expect(await g.setCheckOnly()).toBe(false); // once
    const r = await row();
    expect(r).toMatchObject({ status: "attention", check_only: 1 });
    expect(String(r?.failure_cause)).toMatch(/App Group/);
    expect(JSON.parse(String(r?.failure_fix)).length).toBeGreaterThan(0);
    // Its timer fires: a look, nothing more.
    vi.setSystemTime(NOW + 7 * 86400_000);
    await g.alarm();
    expect(mutations).toEqual([]);
    expect(sent).toEqual([]);
    // Check again: same, read-only.
    await g.recheck();
    expect(mutations).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("Turn on protection: from then on it's protected, and the alert goes out", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    await g.setCheckOnly();
    sent.length = 0;
    expect(await g.protect()).toBe(true);
    expect(await g.protect()).toBe(false);
    const s = await state();
    expect(s.checkOnly).toBeUndefined();
    expect((await row())?.check_only).toBe(0);
    expect(sent).toEqual(["Trio needs you: the build failed"]);
    const kinds = (await db.prepare("SELECT kind FROM events WHERE repo_id = 7 ORDER BY id").all<{ kind: string }>()).results.map((e) => e.kind);
    expect(kinds).toContain("check_only");
    expect(kinds).toContain("protection_on");
  });

  it("a protected signup gets its findings by email when the 10 minutes are up", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    expect(sent).toEqual([]);
    expect(storage.alarm()).toBe(NOW + 10 * 60_000);
    vi.setSystemTime(NOW + 10 * 60_000);
    await g.alarm();
    expect(sent).toEqual(["Trio needs you: the build failed"]);
    expect(mutations).toEqual([]); // the failure needs a fix; nothing to start
  });

  it("the admin's Refresh looks again right away and never starts a build", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    vi.setSystemTime(NOW + 10 * 60_000);
    await g.alarm();
    expect(sent).toEqual(["Trio needs you: the build failed"]);
    // Twice in a row: no 10-minute wait, nothing started, no second email.
    const first = await g.lookNow(true);
    const again = await g.lookNow(true);
    expect(again?.lookedAt).toBeGreaterThanOrEqual(first!.lookedAt!);
    expect(mutations).toEqual([]);
    expect(sent).toEqual(["Trio needs you: the build failed"]);
    expect(await state()).toMatchObject({ phase: "attention", lastOutcome: "build_failed" });
  });

  it("no email during the 10 minutes, even through the catch-up a shared address triggers", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    await g.catchUpEmail(); // what sharing a sibling's address does right after signup
    expect(sent).toEqual([]);
    await g.setCheckOnly();
    vi.setSystemTime(NOW + 10 * 60_000);
    await g.alarm();
    await g.catchUpEmail();
    expect(sent).toEqual([]); // checked only: still nothing
  });

  it("only repos that just signed up become check-only", () => {
    const rows = [
      { id: "new", check_only: 0, enrolled_at: NOW - 5 * 60_000 },
      { id: "old", check_only: 0, enrolled_at: NOW - 30 * 86400_000 },
      { id: "already", check_only: 1, enrolled_at: NOW - 60_000 },
      { id: "unknown", check_only: null, enrolled_at: null },
    ];
    expect(freshForCheck(rows, NOW).map((r) => r.id)).toEqual(["new"]);
  });

  it("only repos added after the person pressed Check, not ones they protected just before", () => {
    const rows = [
      { id: "protected-earlier", check_only: 0, enrolled_at: NOW - 30 * 60_000 },
      { id: "added-in-this-check", check_only: 0, enrolled_at: NOW - 2 * 60_000 },
    ];
    expect(freshForCheck(rows, NOW, NOW - 5 * 60_000).map((r) => r.id)).toEqual(["added-in-this-check"]);
  });

  it("once the person turns on protection, a later check never turns it back to check only", async () => {
    // What happened Dec 23: protected at 9:58, back through Check at 10:29.
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    expect(await g.setCheckOnly()).toBe(true);
    expect(await g.protect()).toBe(true);
    expect(await g.setCheckOnly()).toBe(false);
    const s = await state();
    expect(s.checkOnly).toBeUndefined();
    expect(s.protectionChosen).toBe(true);
    expect((await row())?.check_only).toBe(0);
  });

  it("turned on from the admin page: protected, and nothing is emailed", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    await g.setCheckOnly();
    sent.length = 0;
    expect(await g.protect(true)).toBe(true);
    expect((await state()).checkOnly).toBeUndefined();
    expect(sent).toEqual([]);
    expect(await g.setCheckOnly()).toBe(false);
  });
});

describe("back-to-back tries switch", () => {
  it("turns on, restarts a build waiting between tries now, shows on the row, and turns off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (7, 'v/Trio', 1, 'trio', 'building', 'live', 0)").run();
    const storage = fakeStorage();
    const s: RepoState = {
      ...initialState({ repoId: 7, fullName: "v/Trio", installationId: 1, app: trio, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now: NOW }),
      phase: "retry_wait",
      run: { id: 703, url: "https://gh/runs/703", startedBy: "guardian", retries: 2, firstSeenAt: NOW - 3_600_000, retryAt: NOW + 20 * 60_000 },
      nextAt: NOW + 20 * 60_000,
    };
    await storage.put("state", s);
    const g = new RepoGuardian({ storage } as never, { DB: db, MODE: "live" } as never);
    const until = NOW + 10 * 3_600_000;
    expect(await g.setPush(until)).toBe(true);
    const on = (await storage.get("state")) as RepoState;
    expect(on.push).toEqual({ until });
    expect(on.run!.retryAt).toBe(NOW);
    expect(storage.alarm()).toBe(NOW);
    expect((await db.prepare("SELECT push_until FROM repos WHERE repo_id = 7").first<{ push_until: number }>())!.push_until).toBe(until);
    expect(await g.setPush(null)).toBe(true);
    expect(((await storage.get("state")) as RepoState).push).toBeUndefined();
    expect((await db.prepare("SELECT push_until FROM repos WHERE repo_id = 7").first<{ push_until: number | null }>())!.push_until).toBeNull();
    const kinds = (await db.prepare("SELECT kind FROM events WHERE repo_id = 7 ORDER BY id").all<{ kind: string }>()).results.map((r) => r.kind);
    expect(kinds).toEqual(["push_on", "push_off"]);
    vi.useRealTimers();
  });
});
