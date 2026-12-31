// End to end through the Durable Object: a held-back email arms a wake-up,
// and the wake-up sends it. Cloudflare's address API and mail service are faked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { APPS } from "../src/apps";
import { initialState, type RepoState } from "../src/state";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const { RepoGuardian } = await import("../src/guardian");
const { SETTLE_MS, REFUSED_RETRY_MS } = await import("../src/mailgate");

const trio = APPS.find((a) => a.key === "trio")!;
const T0 = Date.parse("2026-12-23T03:00:00Z");
const ADDR = "v@me.com";

function fakeStorage() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    map,
    alarm: () => alarm,
    get: async (k: string) => map.get(k),
    put: async (k: string, v: unknown) => void map.set(k, structuredClone(v)),
    delete: async (k: string) => map.delete(k),
    setAlarm: async (t: number) => void (alarm = t),
    getAlarm: async () => alarm,
    deleteAlarm: async () => void (alarm = null),
  };
}

describe("sending an alert email", () => {
  let db: ReturnType<typeof makeD1>;
  let storage: ReturnType<typeof fakeStorage>;
  let verifiedAt: string | null;
  let refuseNext: number;
  let sent: string[];
  let g: InstanceType<typeof RepoGuardian>;
  const realFetch = globalThis.fetch;

  const failedState = (): RepoState => ({
    ...initialState({ repoId: 7, fullName: "v/Trio", installationId: 1, app: trio, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now: T0 - 86400_000 }),
    phase: "attention",
    lastOutcome: "build_failed",
    nextAt: T0 + 5 * 86400_000, // next scheduled wake is days away
    failure: { job: "Build", step: "Fastlane Build & Archive", cause: "The App Group isn't on the watch identifiers.", fix: ["Add it."], excerpt: "x", runUrl: "https://gh/runs/1" },
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email) VALUES (7, 'v/Trio', 1, 'trio', 'attention', 'live', 0, ?1)").bind(ADDR).run();
    storage = fakeStorage();
    sent = [];
    refuseNext = 0;
    verifiedAt = new Date(T0 - 86400_000).toISOString();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "api.cloudflare.com") return new Response(JSON.stringify({ success: true, errors: [], result: [{ tag: "t", email: ADDR, verified: verifiedAt }] }));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const EMAIL = {
      send: async (m: { to: string }) => {
        if (refuseNext > 0) {
          refuseNext--;
          throw Object.assign(new Error("refused"), { code: "E_RECIPIENT_PLAN_RESTRICTED" });
        }
        sent.push(m.to);
        return { messageId: "m" };
      },
    };
    const env = { DB: db, MODE: "live", EMAIL, CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "x" };
    g = new RepoGuardian({ storage } as never, env as never);
    // GitHub isn't needed for these wakes; keep the engine off the network.
    (g as unknown as { app: unknown }).app = { forInstallation: async () => ({}) };
    await storage.put("state", failedState());
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  const events = async () => (await db.prepare("SELECT kind, detail FROM events WHERE repo_id = 7 ORDER BY id").all<{ kind: string; detail: string }>()).results;

  it("sends right away to an address verified long ago, once", async () => {
    await g.catchUpEmail();
    expect(sent).toEqual([ADDR]);
    await g.catchUpEmail();
    expect(sent).toEqual([ADDR]); // not twice
  });

  it("waits out a fresh verification, wakes itself, then sends", async () => {
    verifiedAt = new Date(T0 - 60_000).toISOString(); // verified a minute ago
    await g.catchUpEmail();
    expect(sent).toEqual([]);
    const wake = T0 - 60_000 + SETTLE_MS;
    expect(storage.alarm()).toBe(wake); // not days away
    vi.setSystemTime(wake);
    await g.alarm();
    expect(sent).toEqual([ADDR]);
    // Back to the repo's own schedule, not another early wake.
    const after = (await storage.get("state")) as RepoState;
    expect(storage.alarm()).toBe(after.nextAt);
    expect(after.nextAt).toBeGreaterThan(wake + 86400_000);
  });

  it("after a refusal, wakes an hour later and tries again", async () => {
    refuseNext = 1;
    await g.catchUpEmail();
    expect(sent).toEqual([]);
    expect((await events()).map((e) => e.kind)).toContain("email_failed");
    expect(storage.alarm()).toBe(T0 + REFUSED_RETRY_MS);
    // Checks in between don't try again.
    vi.setSystemTime(T0 + 20 * 60_000);
    await g.catchUpEmail();
    expect(sent).toEqual([]);
    expect((await events()).filter((e) => e.kind === "email_failed")).toHaveLength(1);
    // An hour after the refusal it goes out.
    vi.setSystemTime(T0 + REFUSED_RETRY_MS);
    await g.alarm();
    expect(sent).toEqual([ADDR]);
  });

  it("the sweep's refresh fills in a missing cause and saves it for the person's page", async () => {
    const st = failedState();
    st.failure = { job: "Build", step: "Check certificates after a failed build", cause: null, fix: [], excerpt: null, runUrl: "https://gh/runs/703" };
    await storage.put("state", st);
    const log = '##[error]\u274C Assign the Trio App Group (group.org.nightscout.x.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch Complication (org.nightscout.x.trio.watchkitapp.TrioWatchComplication). You only need to do this once.';
    (g as unknown as { app: unknown }).app = {
      forInstallation: async () => ({
        getRun: async () => ({ id: 703, status: "completed", conclusion: "failure", html_url: "https://gh/runs/703", created_at: "2026-12-20T00:45:00Z" }),
        listJobs: async () => [{ id: 7030, name: "Build", status: "completed", conclusion: "failure", runner_name: "mac", labels: [], steps: [{ name: "Fastlane Build & Archive", conclusion: "success" }, { name: "Check certificates after a failed build", conclusion: "failure" }] }],
        jobLogTail: async () => log,
      }),
    };
    await g.refresh();
    const after = (await storage.get("state")) as RepoState;
    expect(after.failure?.cause).toMatch(/App Group/);
    const row = await db.prepare("SELECT failure_cause FROM repos WHERE repo_id = 7").first<{ failure_cause: string | null }>();
    expect(row?.failure_cause).toMatch(/App Group/);
    expect((await events()).map((e) => e.kind)).toEqual(["cause_found"]);
    expect(sent).toEqual([]); // refresh never sends email
  });

  it("sends the success note once, even if a sign-in look comes days later", async () => {
    // What happened on Dec 23: the build landed Sunday, the flag was never
    // cleared, and a sign-in look sent the note again.
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "built";
    st.failure = undefined;
    st.justBuilt = { at: T0 - 3600_000, runUrl: "https://gh/runs/9", reason: "upstream_updates", attempts: 1, reenabled: 1, manual: false };
    await storage.put("state", st);
    const quietGitHub = {
      getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true }),
      getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
      listRuns: async () => [],
      workflowSource: async () => "on:\n  workflow_dispatch:\n",
    };
    (g as unknown as { app: unknown }).app = { forInstallation: async () => quietGitHub };
    await g.lookNow(); // the sign-in look
    expect(sent).toEqual([ADDR]);
    expect(((await storage.get("state")) as RepoState).justBuilt).toBeUndefined();
    vi.setSystemTime(T0 + 3 * 86400_000);
    await g.lookNow();
    expect(sent).toEqual([ADDR]); // not again
  });

  it("the Sunday check sends the note once, and a sign-in later that week sends nothing", async () => {
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "not_due";
    st.failure = undefined;
    st.weeklyNote = true;
    st.lastUploadAt = T0 - 5 * 86400_000;
    st.nextAt = T0; // the weekly check is due now
    await storage.put("state", st);
    const quietGitHub = {
      getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true, parent: { full_name: "nightscout/Trio" } }),
      getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
      listRuns: async () => [],
      workflowSource: async () => "on:\n  workflow_dispatch:\n",
      upstreamAhead: async () => 0,
      getVariable: async () => null,
    };
    (g as unknown as { app: unknown }).app = { forInstallation: async () => quietGitHub };
    await g.alarm(); // the Sunday check, through the real wake
    expect(sent).toEqual([ADDR]);
    const kinds = (await db.prepare("SELECT kind FROM sent_emails WHERE repo_id = 7").all<{ kind: string }>()).results.map((r) => r.kind);
    expect(kinds).toEqual(["weekly_note"]);
    vi.setSystemTime(T0 + 3 * 86400_000); // Wednesday
    await g.lookNow();
    await g.lookNow();
    expect(sent).toEqual([ADDR]); // still once
  });

  it("a check that looks again a couple of hours later doesn't send the Sunday note twice", async () => {
    // What happened on Dec 27: the first check waited on the fork's own run and
    // looked again about two hours later. That second look sent the note again.
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "not_due";
    st.failure = undefined;
    st.weeklyNote = true;
    st.lastUploadAt = T0 - 5 * 86400_000;
    st.nextAt = T0;
    await storage.put("state", st);
    const quietGitHub = {
      getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true, parent: { full_name: "nightscout/Trio" } }),
      getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
      listRuns: async () => [],
      workflowSource: async () => "on:\n  workflow_dispatch:\n",
      upstreamAhead: async () => 0,
      getVariable: async () => null,
    };
    (g as unknown as { app: unknown }).app = { forInstallation: async () => quietGitHub };
    await g.alarm();
    expect(sent).toEqual([ADDR]);
    // The look again, two hours later, is another weekly check on the timer.
    const later = T0 + 2 * 3600_000;
    const after = (await storage.get("state")) as RepoState;
    await storage.put("state", { ...after, nextAt: later });
    vi.setSystemTime(later);
    await g.alarm();
    expect(sent).toEqual([ADDR]); // still once
    // Next Sunday it goes out again.
    const nextWeek = T0 + 7 * 86400_000;
    const again = (await storage.get("state")) as RepoState;
    await storage.put("state", { ...again, nextAt: nextWeek });
    vi.setSystemTime(nextWeek);
    await g.alarm();
    expect(sent).toEqual([ADDR, ADDR]);
  });

  it("never sends the Sunday note from a sign-in, even with the flag left from Sunday", async () => {
    // What happened on Dec 30: the note went out Sunday, its flag stayed set
    // until the next weekly check, and a sign-in look on Wednesday sent it again.
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "not_due";
    st.failure = undefined;
    st.weeklyNote = true;
    st.weeklyNoteDue = true;
    await storage.put("state", st);
    const quietGitHub = {
      getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true }),
      getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
      listRuns: async () => [],
      workflowSource: async () => "on:\n  workflow_dispatch:\n",
    };
    (g as unknown as { app: unknown }).app = { forInstallation: async () => quietGitHub };
    await g.lookNow();
    expect(sent).toEqual([]);
    const after = (await storage.get("state")) as RepoState;
    expect(after.weeklyNoteDue).toBeUndefined();
    expect(after.weeklyNote).toBe(true); // still on for next Sunday
  });

  it("clears the Sunday note once it's sent, so nothing can send it twice", async () => {
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "not_due";
    st.failure = undefined;
    st.weeklyNote = true;
    st.weeklyNoteDue = true;
    await storage.put("state", st);
    // Any email decision outside a look, like the one after an address is added.
    const inner = g as unknown as { notify: (s: RepoState, e: unknown[]) => Promise<void> };
    const s = (await storage.get("state")) as RepoState;
    await inner.notify(s, []);
    expect(sent).toEqual([ADDR]);
    expect(s.weeklyNoteDue).toBeUndefined();
  });

  it("a failure re-read with the Add Identifiers rule wakes the repo now, not at its weekly check", async () => {
    const st = failedState();
    st.failure = { job: "Build", step: "Check certificates", cause: "The Apple Watch identifiers that LoopFollow 8 needs aren't set up.", fix: ["Add the App Group."], excerpt: "x", runUrl: "https://gh/runs/703", reread: 8 }; // read before the Add Identifiers rule
    st.failEmailed = "https://gh/runs/703";
    await storage.put("state", st);
    (g as unknown as { app: unknown }).app = {
      forInstallation: async () => ({
        getRun: async () => ({ id: 703, status: "completed", conclusion: "failure", html_url: "https://gh/runs/703", created_at: "2026-12-20T00:45:00Z" }),
        listJobs: async () => [{ id: 7030, name: "Build", status: "completed", conclusion: "failure", runner_name: "mac", labels: [], steps: [{ name: "Check certificates", conclusion: "failure" }] }],
        jobLogTail: async () => "[!] The Apple Watch app identifiers are not set up yet. Run the Add Identifiers action.",
      }),
    };
    await g.refresh();
    const after = (await storage.get("state")) as RepoState;
    expect(after.failure?.addIds).toBe(true);
    expect(after.nextAt).toBeGreaterThan(T0 + 86400_000); // the weekly time stays days away
    expect(storage.alarm()).toBe(T0); // but the alarm is now
    expect(sent).toEqual([]); // the same failure: no second failure email
  });

  it("sends the Add Identifiers note once, then never again", async () => {
    const st = failedState();
    st.failure = { ...st.failure!, addIds: true, fix: ["Run the Add Identifiers action in your fork. It creates the new identifiers.", "Add the App Group.", "Run the build action again."] };
    st.failEmailed = st.failure.runUrl;
    st.addIds = { forRun: st.failure.runUrl, runId: 700, url: "https://gh/runs/700", tries: 2, nextAt: T0, result: "done" };
    st.addIdsNote = { at: T0 - 60_000, result: "done", runUrl: "https://gh/runs/700" };
    await storage.put("state", st);
    await storage.put("emailed", "problem:build_failed");
    const quietGitHub = {
      getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true }),
      getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
      listRuns: async () => [],
      workflowSource: async () => "on:\n  workflow_dispatch:\n",
    };
    (g as unknown as { app: unknown }).app = { forInstallation: async () => quietGitHub };
    await g.lookNow();
    expect(sent).toEqual([ADDR]);
    expect(((await storage.get("state")) as RepoState).addIdsNote).toBeUndefined();
    vi.setSystemTime(T0 + 3 * 86400_000);
    await g.lookNow();
    expect(sent).toEqual([ADDR]);
  });

  it("an old flag left from before this fix still goes out only once", async () => {
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "built";
    st.failure = undefined;
    st.justBuilt = { at: T0 - 3 * 86400_000, runUrl: "https://gh/runs/9", reason: "upstream_updates", attempts: 1, reenabled: 1, manual: false };
    await storage.put("state", st);
    await storage.put("emailed", `built:${T0 - 3 * 86400_000}`); // already sent
    (g as unknown as { app: unknown }).app = {
      forInstallation: async () => ({
        getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true }),
        getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
        listRuns: async () => [],
        workflowSource: async () => "on:\n  workflow_dispatch:\n",
      }),
    };
    await g.lookNow();
    expect(sent).toEqual([]);
  });

  it("a flag left from before the fix, never marked sent, is dropped instead of sent days late", async () => {
    // A real repo's state after a repeat email: flag still set, nothing recorded as sent.
    const st = failedState();
    st.phase = "idle";
    st.lastOutcome = "built";
    st.failure = undefined;
    st.justBuilt = { at: T0 - 3 * 86400_000, runUrl: "https://gh/runs/9", reason: "upstream_updates", attempts: 1, reenabled: 1, manual: false };
    await storage.put("state", st);
    (g as unknown as { app: unknown }).app = {
      forInstallation: async () => ({
        getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true }),
        getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
        listRuns: async () => [],
        workflowSource: async () => "on:\n  workflow_dispatch:\n",
      }),
    };
    await g.lookNow();
    expect(sent).toEqual([]);
    expect(((await storage.get("state")) as RepoState).justBuilt).toBeUndefined();
  });

  it("doesn't email an address that isn't verified, and says so once", async () => {
    verifiedAt = null;
    await g.catchUpEmail();
    await g.catchUpEmail();
    expect(sent).toEqual([]);
    expect((await events()).filter((e) => e.kind === "address_unverified")).toHaveLength(1);
    // Verified later: the next check sends it (after the settle time).
    verifiedAt = new Date(T0).toISOString();
    vi.setSystemTime(T0 + SETTLE_MS);
    await g.catchUpEmail();
    expect(sent).toEqual([ADDR]);
  });
});
