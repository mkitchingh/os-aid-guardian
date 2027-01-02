// An alert address is required: a newly protected repo has 7 days to get one,
// then Guardian pauses it until one is added. Repos protected before this rule
// have no deadline.
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { APPS } from "../src/apps";
import { initialState, type RepoState } from "../src/state";
import { appsPage, type RepoRow } from "../src/pages";
import { seal, sessionKey, SESSION_COOKIE } from "../src/session";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const { RepoGuardian } = await import("../src/guardian");
const { default: worker, requireEmail, WELCOME_CRON } = await import("../src/index");
const { cloudflareBook } = await import("../src/book");

const DAY = 86400_000;
const NOW = Date.parse("2026-12-23T15:00:00Z");
const trio = APPS.find((a) => a.key === "trio")!;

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

// A fork whose last build landed: nothing for Guardian to do on GitHub.
function healthyGitHub() {
  const run = { id: 701, status: "completed", conclusion: "success", created_at: "2026-12-20T00:45:00Z", updated_at: "2026-12-20T01:30:00Z", html_url: "https://gh/runs/701", head_branch: "main", event: "schedule" };
  return {
    getRepo: async () => ({ id: 7, full_name: "v/Trio", default_branch: "main", fork: true, archived: false, disabled: false }),
    getWorkflow: async () => ({ id: 9, path: ".github/workflows/build_trio.yml", state: "active" }),
    listRuns: async () => [run],
    listSuccessfulRuns: async () => [run],
    getRun: async () => run,
    listJobs: async () => [{ id: 7010, name: "Build", status: "completed", conclusion: "success", runner_name: "mac", labels: ["macos-26"], started_at: "2026-12-20T00:50:00Z", steps: [{ name: "Upload to TestFlight", conclusion: "success" }] }],
    jobLogTail: async () => "",
    workflowSource: async () => "on:\n  workflow_dispatch:\n  schedule:\n    - cron: '0 8 * * 3'\n",
    getVariable: async () => null,
    upstreamAhead: async () => 0,
    enableWorkflow: async () => undefined,
    dispatch: async () => null,
    rerunFailedJobs: async () => undefined,
    cancelRun: async () => undefined,
  };
}

describe("the deadline, in the Durable Object", () => {
  let db: ReturnType<typeof makeD1>;
  let storage: ReturnType<typeof fakeStorage>;
  let g: InstanceType<typeof RepoGuardian>;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (7, 'v/Trio', 1, 'trio', 'protected', 'live', 0)").run();
    storage = fakeStorage();
    globalThis.fetch = (async () => new Response(JSON.stringify({ success: true, errors: [], result: [] }))) as typeof fetch;
    const EMAIL = { send: async () => ({ messageId: "m" }) };
    g = new RepoGuardian({ storage } as never, { DB: db, MODE: "live", EMAIL, CF_ACCOUNT_ID: "a", CF_EMAIL_TOKEN: "t" } as never);
    (g as unknown as { app: unknown }).app = { forInstallation: async () => healthyGitHub() };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  const state = async () => (await storage.get("state")) as RepoState;
  const row = () => db.prepare("SELECT status, email_due_at, email_paused FROM repos WHERE repo_id = 7").first<{ status: string; email_due_at: number | null; email_paused: number | null }>();
  const kinds = async () => (await db.prepare("SELECT kind FROM events WHERE repo_id = 7 ORDER BY id").all<{ kind: string }>()).results.map((e) => e.kind);
  const address = (col: "notify_email" | "notify_pending", v: string | null) => db.prepare(`UPDATE repos SET ${col} = ?1 WHERE repo_id = 7`).bind(v).run();

  it("a new signup has 7 days, kept on the page's row too", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    expect((await state()).emailDueAt).toBe(NOW + 7 * DAY);
    expect(await row()).toMatchObject({ email_due_at: NOW + 7 * DAY, email_paused: null });
  });

  it("someone only checking has no deadline; it starts when they turn on protection", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    await g.setCheckOnly();
    expect((await state()).emailDueAt).toBeUndefined();
    expect((await row())?.email_due_at).toBeNull();
    vi.setSystemTime(NOW + 3 * DAY);
    await g.protect();
    expect((await state()).emailDueAt).toBe(NOW + 10 * DAY);
    expect((await row())?.email_due_at).toBe(NOW + 10 * DAY);
  });

  it("pauses only past the deadline, with no address, and never over the person's own pause", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    expect(await g.pauseForEmail()).toBe(false); // not yet
    vi.setSystemTime(NOW + 7 * DAY + 1);
    await address("notify_pending", "v@example.com");
    expect(await g.pauseForEmail()).toBe(false); // waiting for Cloudflare's link counts
    await address("notify_pending", null);
    await address("notify_email", "v@example.com");
    expect(await g.pauseForEmail()).toBe(false);
    await address("notify_email", null);
    await g.setPaused(true);
    expect(await g.pauseForEmail()).toBe(false); // they paused it themselves
    expect((await state()).noEmail).toBeUndefined();
    await g.setPaused(false);

    expect(await g.pauseForEmail()).toBe(true);
    const s = await state();
    expect(s.paused).toBe(true);
    expect(s.noEmail).toBe(true);
    expect(storage.alarm()).toBeNull();
    expect(await row()).toMatchObject({ status: "paused", email_paused: 1 });
    expect(await kinds()).toContain("email_paused");
    expect(await g.pauseForEmail()).toBe(false); // once
  });

  it("an address resumes it right away", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    vi.setSystemTime(NOW + 8 * DAY);
    await g.pauseForEmail();
    await g.catchUpEmail(); // no address yet: stays paused
    expect((await state()).paused).toBe(true);

    await address("notify_pending", "v@example.com");
    await g.catchUpEmail();
    const s = await state();
    expect(s.paused).toBe(false);
    expect(s.noEmail).toBeUndefined();
    expect(storage.alarm()).toBeGreaterThanOrEqual(NOW + 8 * DAY);
    expect(await row()).toMatchObject({ status: "protected", email_paused: null });
    expect(await kinds()).toContain("email_resumed");
  });

  it("doesn't resume a repo the person paused themselves", async () => {
    await g.enroll({ repoId: 7, fullName: "v/Trio", installationId: 1, appKey: "trio" });
    await g.setPaused(true);
    await address("notify_email", "v@example.com");
    await g.catchUpEmail();
    expect((await state()).paused).toBe(true);
  });

  it("never pauses a repo protected before the rule", async () => {
    await storage.put("state", initialState({ repoId: 7, fullName: "v/Trio", installationId: 1, app: trio, check: { weekday: 3, hour: 9, minute: 0 }, offsetMinutes: 0, mode: "live", now: NOW - 90 * DAY }));
    vi.setSystemTime(NOW + 30 * DAY);
    expect(await g.pauseForEmail()).toBe(false);
    expect((await state()).paused).toBe(false);
  });
});

describe("the hourly sweep", () => {
  let db: ReturnType<typeof makeD1>;
  let calls: string[];
  let destinations: number;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    db = makeD1();
    calls = [];
    destinations = 50;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      const n = Math.max(0, Math.min(50, destinations - (page - 1) * 50));
      return new Response(JSON.stringify({ success: true, errors: [], result: Array.from({ length: n }, (_, i) => ({ tag: `t${page}-${i}`, email: `${page}-${i}@x.co`, verified: null })) }));
    }) as typeof fetch;
    const add = (id: number, status: string, due: number | null, extra = "") =>
      db.prepare(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, email_due_at${extra ? ", " + extra.split("=")[0] : ""}) VALUES (?1, 'a/T', 1, 'trio', ?2, 'live', 0, ?3${extra ? ", " + extra.split("=")[1] : ""})`).bind(id, status, due).run();
    await add(1, "protected", NOW - 1); // due, no address: paused
    await add(2, "attention", NOW - 1, "notify_pending='p@x.co'"); // has one
    await add(3, "protected", NOW + DAY); // not yet
    await add(4, "protected", null); // protected before the rule
    await add(5, "removed", NOW - 1);
    await add(6, "paused", NOW - 1); // already paused
    await add(7, "paused", NOW - 1, "email_paused=1");
    await add(8, "paused", NOW - 1, "notify_email='e@x.co'");
    await db.prepare("UPDATE repos SET email_paused = 1 WHERE repo_id = 8").run();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const env = () => ({
    DB: db,
    REPO_GUARDIAN: { idFromName: (n: string) => n, get: (id: string) => ({ pauseForEmail: async () => void calls.push(`${id} pause`), catchUpEmail: async () => void calls.push(`${id} resume`) }) },
  });

  it("resumes repos that got an address and pauses those past the deadline", async () => {
    await requireEmail(env() as never, cloudflareBook({ accountId: "a", token: "t" }, (i, o) => fetch(i, o)), NOW);
    expect(calls).toEqual(["8 resume", "1 pause"]);
  });

  it("pauses nobody while Cloudflare's address list is full, since they couldn't add one", async () => {
    destinations = 200; // four full pages of 50
    await requireEmail(env() as never, cloudflareBook({ accountId: "a", token: "t" }, (i, o) => fetch(i, o)), NOW);
    expect(calls).toEqual(["8 resume"]);
  });
});

describe("the person's page", () => {
  const now = NOW;
  const base = { repo_id: 1, full_name: "a/Trio", app: "trio", status: "protected", mode: "live", last_upload_at: now - 20 * DAY, next_check_at: now + 3 * DAY, notify_email: null, notify_pending: null, auto_builds: 1 } as RepoRow;
  const page = (rows: RepoRow[]) => appsPage("a", rows, null, now, { selfService: true }).text();

  it("gives the date to add an address by", async () => {
    const html = await page([{ ...base, email_due_at: now + 5 * DAY }]);
    expect(html).toContain("Add an alert email by");
    expect(html).toContain(", or Guardian will pause protection.");
    expect(html).toContain(`<time datetime="${new Date(now + 5 * DAY).toISOString()}" data-f="date">`);
    expect(html).not.toContain("Turn off alert emails");
  });

  it("says why it's paused, with no Resume button", async () => {
    const html = await page([{ ...base, status: "paused", email_due_at: now - DAY, email_paused: 1 }]);
    expect(html).toContain("Protection is paused. Add an alert email to turn it back on.");
    expect(html).toContain("Paused until you add an alert email.");
    expect(html).not.toContain(">Resume</button>");
  });

  it("is unchanged for repos protected before the rule", async () => {
    const html = await page([base]);
    expect(html).toContain("No alert email set.");
    expect(html).not.toContain("Add an alert email by");
    const paused = await page([{ ...base, status: "paused" }]);
    expect(paused).toContain(">Resume</button>");
  });

  it("says nothing about a deadline once an address is in", async () => {
    const html = await page([{ ...base, email_due_at: now + 5 * DAY, notify_pending: "a@b.co" }]);
    expect(html).not.toContain("Add an alert email by");
  });
});

describe("the Resume button", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const ORIGIN = "https://guardian.example";

  it("asks for an address first when the repo is past its deadline without one", async () => {
    const db = makeD1();
    const calls: string[] = [];
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, email_due_at) VALUES (7, 'v/Trio', 1, 'trio', 'paused', 'live', 0, ?1)").bind(Date.now() - DAY).run();
    const env = { DB: db, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s", REPO_GUARDIAN: { idFromName: (n: string) => n, get: (id: string) => ({ setPaused: async (p: boolean) => void calls.push(`${id} ${p}`) }) } };
    const cookie = `${SESSION_COOKIE}=${await seal(await sessionKey(pem), { uid: 1, login: "v", repos: [7], exp: Date.now() + 3600_000 })}`;
    const press = () => worker.fetch(new Request(`${ORIGIN}/apps/7/resume`, { method: "POST", headers: { cookie, origin: ORIGIN } }), env as never, { waitUntil: () => undefined } as never);

    const res = await press();
    expect(decodeURIComponent(res.headers.get("location") ?? "")).toContain("Add an alert email to turn protection back on.");
    expect(calls).toEqual([]);

    await db.prepare("UPDATE repos SET notify_pending = 'v@example.com' WHERE repo_id = 7").run();
    await press();
    expect(calls).toEqual(["7 false"]);
  });
});

describe("the welcome email, end to end", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const ORIGIN = "https://guardian.example";
  afterEach(() => vi.unstubAllGlobals());

  it("goes out once, a little later, when a new person gives an address Cloudflare has already confirmed", async () => {
    const db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, enrolled_at) VALUES (7, 'v/Trio', 1, 'trio', 'protected', 'live', 0, ?1)").bind(Date.now() - DAY).run();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ success: true, errors: [], result: [{ tag: "t1", email: "v@example.com", verified: "2026-12-26T00:00:00Z" }] })));
    const mails: string[] = [];
    const env = {
      DB: db, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s", CF_EMAIL_TOKEN: "t", CF_ACCOUNT_ID: "a",
      EMAIL: { send: async (m: { to: string; subject: string }) => void mails.push(`${m.to}: ${m.subject}`) },
      REPO_GUARDIAN: { idFromName: (n: string) => n, get: () => ({ catchUpEmail: async () => undefined }) },
    };
    const cookie = `${SESSION_COOKIE}=${await seal(await sessionKey(pem), { uid: 1, login: "v", repos: [7], exp: Date.now() + 3600_000 })}`;
    const give = () => {
      const body = new FormData();
      body.set("email", "v@example.com");
      return worker.fetch(new Request(`${ORIGIN}/apps/alerts`, { method: "POST", headers: { cookie, origin: ORIGIN }, body }), env as never, { waitUntil: () => undefined } as never);
    };
    await give();
    await give(); // giving the same address again doesn't queue it twice
    expect(mails).toEqual([]); // not straight away: Cloudflare can refuse a just-confirmed address
    const ctl = { cron: WELCOME_CRON } as ScheduledController;
    const later = Date.now() + 21 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    let job: Promise<unknown> = Promise.resolve();
    await worker.scheduled!(ctl, env as never, { waitUntil: (p: Promise<unknown>) => void (job = p) } as never);
    await job;
    vi.restoreAllMocks();
    expect(mails).toEqual(["v@example.com: You're set up with OS-AID Guardian"]);
  });
});
