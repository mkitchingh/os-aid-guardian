// First-time setup help: the admin turns it on for an app that has never been
// built, and the person runs each setup step from their page. Guardian starts
// the step's action and restarts it when GitHub has no Mac, even while
// protection is paused, and runs nothing else alongside it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { APPS } from "../src/apps";
import { Engine } from "../src/engine";
import { initialState, type Client, type RepoState } from "../src/state";
import type { Job, Repo, Run, Workflow } from "../src/github";
import { planEmail, renderEmail } from "../src/notify";
import { appsPage, type RepoRow } from "../src/pages";
import { adminRepo } from "../src/admin";
import { job, run } from "./decide.test";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const { RepoGuardian } = await import("../src/guardian");

const trio = APPS.find((a) => a.key === "trio")!;
const MINUTE = 60_000;
const NOW = Date.parse("2026-12-28T03:00:00Z");
const FULL = "julie-org/Trio";

// Only what the setup steps use.
class FakeGitHub implements Client {
  repo: Repo = { id: 16, full_name: FULL, default_branch: "main", archived: false, disabled: false, fork: true, owner: { login: "julie-org" }, source: { id: 766196692, full_name: "nightscout/Trio" } };
  workflows: Record<string, Workflow> = {
    "validate_secrets.yml": { id: 31, path: ".github/workflows/validate_secrets.yml", state: "active" },
    "add_identifiers.yml": { id: 32, path: ".github/workflows/add_identifiers.yml", state: "active" },
    "create_certs.yml": { id: 33, path: ".github/workflows/create_certs.yml", state: "disabled_inactivity" },
    "build_trio.yml": { id: 9, path: ".github/workflows/build_trio.yml", state: "active" },
  };
  runs: Run[] = [];
  jobs = new Map<number, Job[]>();
  calls: string[] = [];
  nextId = 700;
  async getRepo() {
    return this.repo;
  }
  async getWorkflow(_f: string, file: string) {
    return this.workflows[file]!;
  }
  async listRuns() {
    return this.runs;
  }
  async getRun(_f: string, id: number) {
    return this.runs.find((r) => r.id === id)!;
  }
  async listJobs(_f: string, id: number) {
    return this.jobs.get(id) ?? [];
  }
  async getVariable() {
    return null;
  }
  async upstreamAhead() {
    return 0;
  }
  async enableWorkflow(_f: string, id: number) {
    this.calls.push(`enable ${id}`);
  }
  async workflowSource() {
    return null;
  }
  async dispatch(_f: string, workflowId: number) {
    this.calls.push(`dispatch ${workflowId}`);
    const id = this.nextId++;
    this.runs.unshift(run({ id, workflow_id: workflowId, status: "queued", conclusion: null, created_at: new Date(now).toISOString(), html_url: `https://gh/runs/${id}` }));
    return id;
  }
  async rerunFailedJobs(_f: string, id: number) {
    this.calls.push(`rerun ${id}`);
    Object.assign(this.runs.find((r) => r.id === id)!, { status: "queued", conclusion: null });
  }
  async cancelRun() {}
  async jobLogTail() {
    return "";
  }
}

let now: number;
let gh: FakeGitHub;
const engine = () => new Engine({ now: () => now, client: async () => gh, sleep: async () => {}, random: () => 0.5 });
const kinds = (e: Engine) => e.events.map((x) => x.kind);
const noMac = (id: number) => [job({ id, name: "Fastlane", conclusion: "cancelled", runner_name: null, steps: [], labels: ["xcode-27"] }), job({ id: id + 1, name: "Explain a missing runner", conclusion: "failure", labels: ["ubuntu-26.04"] })];

function state(over: Partial<RepoState> = {}): RepoState {
  return {
    ...initialState({ repoId: 7, fullName: FULL, installationId: 1, app: trio, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now: now - 86400_000 }),
    lastUploadAt: null,
    nextAt: now + 5 * 86400_000,
    ...over,
  };
}

describe("setup steps, in the engine", () => {
  beforeEach(() => {
    now = NOW;
    gh = new FakeGitHub();
  });

  it("runs a step while paused, restarts it when GitHub has no Mac, and records it done", async () => {
    let s = state({ paused: true, setup: { done: {}, current: { step: "secrets", tries: 0, nextAt: now } } });
    let e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.calls).toEqual(["dispatch 31"]);
    expect(kinds(e)).toEqual(["setup_started"]);
    expect(s.setup!.current).toMatchObject({ step: "secrets", runId: 700, tries: 1 });

    // No Mac: waits, then starts it again.
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(700, noMac(1));
    now = s.setup!.current!.nextAt;
    s = await engine().wake(s, "alarm");
    expect(s.setup!.current!.waiting).toBe(true);
    now = s.setup!.current!.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(gh.calls).toEqual(["dispatch 31", "rerun 700"]);
    expect(e.events[0]).toMatchObject({ kind: "setup_rerun", detail: "GitHub didn't give the Validate Secrets action a Mac. Started try 2." });

    // It gets a Mac and works.
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "success" });
    gh.jobs.set(700, [job({ name: "Fastlane" })]);
    now = s.setup!.current!.nextAt;
    e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["setup_done"]);
    expect(s.setup).toEqual({ done: { secrets: now }, note: { at: now, step: "secrets", result: "done", url: "https://gh/runs/700" } });
    expect(s.paused).toBe(true);
  });

  it("keeps trying for 24 hours from the press, well past the 12 tries other helper actions get", async () => {
    const pressed = now;
    let s = state({ setup: { done: {}, current: { step: "identifiers", tries: 0, nextAt: now, startedAt: now } } });
    s = await engine().wake(s, "alarm");
    let e = engine();
    for (let i = 0; i < 200 && s.setup?.current; i++) {
      Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
      gh.jobs.set(700, noMac(1));
      now = Math.max(now + 15 * MINUTE, s.setup.current.nextAt);
      e = engine();
      s = await e.wake(s, "alarm");
      if (s.setup?.current) expect(now).toBeLessThan(pressed + 24 * 60 * MINUTE + 30 * MINUTE);
    }
    expect(now).toBeGreaterThanOrEqual(pressed + 24 * 60 * MINUTE);
    const tries = gh.calls.filter((c) => c.startsWith("rerun")).length + 1;
    expect(tries).toBeGreaterThan(12);
    expect(e.events.at(-1)).toMatchObject({ kind: "setup_no_mac", detail: `GitHub didn't give the Add Identifiers action a Mac in 24 hours of tries (${tries} tries).` });
    expect(s.setup!.last).toMatchObject({ step: "identifiers", result: "no_mac" });
  });

  it("turns the workflow back on first, and records a real failure with its run", async () => {
    let s = state({ setup: { done: {}, current: { step: "certs", tries: 0, nextAt: now } } });
    s = await engine().wake(s, "alarm");
    expect(gh.calls).toEqual(["enable 33", "dispatch 33"]);
    Object.assign(gh.runs[0]!, { status: "completed", conclusion: "failure" });
    gh.jobs.set(700, [job({ name: "Create Certificates", conclusion: "failure", steps: [{ name: "Create Certificates", conclusion: "failure" }] })]);
    now = s.setup!.current!.nextAt;
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(e.events[0]).toMatchObject({ kind: "setup_failed", detail: "The Create Certificates action failed.", runUrl: "https://gh/runs/700" });
    expect(s.setup!.current).toBeUndefined();
    expect(s.setup!.last).toEqual({ step: "certs", result: "failed", at: now, url: "https://gh/runs/700" });
  });

  it("starts no build while a step runs", async () => {
    const s = state({ asap: { setAt: now - MINUTE, nextAt: now - MINUTE, nights: 0, tries: 0, tonight: 0 }, setup: { done: {}, current: { step: "identifiers", tries: 1, runId: 900, url: "https://gh/runs/900", nextAt: now + 4 * MINUTE } } });
    await engine().wake(s, "alarm");
    expect(gh.calls).toEqual([]);
  });

  it("dry run: says what it would do and starts nothing", async () => {
    let s = state({ mode: "dry", setup: { done: {}, current: { step: "secrets", tries: 0, nextAt: now } } });
    const e = engine();
    s = await e.wake(s, "alarm");
    expect(kinds(e)).toEqual(["would_setup"]);
    expect(gh.calls).toEqual([]);
    expect(s.setup!.current).toBeUndefined();
  });

  it("ends with the first build", async () => {
    const s = await engine().wake(state({ paused: true, lastUploadAt: now - 86400_000, setup: { done: { secrets: now - 2 * 86400_000 } } }), "alarm");
    expect(s.setup).toBeUndefined();
  });
});

describe("setup emails", () => {
  it("one note when a step finishes, even while paused, with the next step", () => {
    const s = state({ paused: true, setup: { done: { identifiers: NOW }, note: { at: NOW, step: "identifiers", result: "done", url: "https://gh/runs/700" } } });
    const plan = planEmail(s, null, NOW + MINUTE);
    expect(plan.send).toEqual({ key: `setup:identifiers:done:${NOW}`, kind: "setup_done" });
    expect(planEmail(s, plan.emailed, NOW + MINUTE).send).toBeNull();
    const msg = renderEmail("setup_done", s, NOW);
    expect(msg.subject).toBe("Trio setup: add identifiers worked");
    expect(msg.text).toContain("add the App Group to your Trio identifiers");
    expect(msg.text).toContain("https://triodocs.org/install/build/browser/actions/prepare-app/");
    expect(msg.text).toContain("press Start next to Create certificates");
    expect(msg.text).not.toContain("—");
  });

  it("a step that got no Mac says it's GitHub, not their setup", () => {
    const s = state({ setup: { done: {}, last: { step: "secrets", result: "no_mac", at: NOW, url: "u" }, note: { at: NOW, step: "secrets", result: "no_mac", url: "u" } } });
    const msg = renderEmail("setup_no_mac", s, NOW);
    expect(msg.subject).toBe("Trio setup: GitHub had no Mac to check your secrets");
    expect(msg.text).toContain("for 24 hours");
    expect(msg.text).toContain("not a problem with your setup");
  });
});

describe("the person's page", () => {
  const row = (setup: object, app = "trio"): RepoRow =>
    ({ repo_id: 7, full_name: FULL, app, status: "paused", mode: "live", next_check_at: null, last_check_at: NOW, last_upload_at: null, last_outcome: null, setup: JSON.stringify(setup) }) as RepoRow;
  const page = async (r: RepoRow) => (await appsPage("julie-org", [r], null, NOW)).text();

  it("shows every step, a Start button for each, and the App Group link for the app", async () => {
    const html = await page(row({ done: {}, current: null, last: null }));
    expect(html).toContain("First-time setup help");
    for (const step of ["secrets", "identifiers", "certs"]) expect(html).toContain(`action="/apps/7/setup-${step}"`);
    expect(html).toContain('href="https://triodocs.org/install/build/browser/actions/prepare-app/"');
  });

  it("while a step runs: its status, and no buttons", async () => {
    const html = await page(row({ done: { secrets: NOW }, current: { step: "identifiers", tries: 3 }, last: null }));
    expect(html).toContain("GitHub had no Mac free. Guardian is on try 3.");
    expect(html).not.toContain("/setup-");
  });

  it("a step that failed links to its run and can be started again", async () => {
    const html = await page(row({ done: {}, current: null, last: { step: "secrets", result: "failed", at: NOW, url: "https://gh/runs/700" } }));
    expect(html).toContain('<a href="https://gh/runs/700" target="_blank" rel="noopener">See what went wrong</a>');
    expect(html).toContain(">Start again</button>");
  });

  it("no App Group link where Guardian doesn't know the app's page, and nothing when setup help is off", async () => {
    expect(await page(row({ done: {}, current: null, last: null }, "loopfollow"))).not.toContain("How to add the App Group");
    const off = { ...row({}), setup: null };
    expect(await page(off)).not.toContain("First-time setup help");
  });
});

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

describe("turning it on, and pressing a step", () => {
  let db: ReturnType<typeof makeD1>;
  let storage: ReturnType<typeof fakeStorage>;
  let g: InstanceType<typeof RepoGuardian>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    now = NOW;
    db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (7, ?1, 1, 'trio', 'paused', 'live', 0)").bind(FULL).run();
    storage = fakeStorage();
    g = new RepoGuardian({ storage } as never, { DB: db, MODE: "live" } as never);
    await storage.put("state", state({ paused: true }));
  });
  afterEach(() => vi.useRealTimers());

  const shown = async () => (await db.prepare("SELECT setup FROM repos WHERE repo_id = 7").first<{ setup: string | null }>())?.setup ?? null;

  it("the admin turns it on; a press starts the step and wakes Guardian, even while paused", async () => {
    expect(await g.startSetup("secrets")).toBe("Setup help isn't on for this app.");
    expect(await g.setSetupHelp(true)).toBe("Setup help is on. They'll see the setup steps on their page.");
    expect(JSON.parse((await shown())!)).toEqual({ done: {}, current: null, last: null });
    expect(storage.alarm()).toBeNull(); // paused, nothing running

    expect(await g.startSetup("secrets")).toBe("Got it. Guardian is starting it now and will keep trying if GitHub has no Mac free.");
    expect(storage.alarm()).toBe(NOW);
    expect(JSON.parse((await shown())!).current).toEqual({ step: "secrets", tries: 0 });
    // One step at a time.
    expect(await g.startSetup("identifiers")).toBe("Guardian is already running a setup step. Wait for it to finish.");

    expect(await g.setSetupHelp(false)).toBe("Setup help is off.");
    expect(await shown()).toBeNull();
    expect(storage.alarm()).toBeNull();
  });

  it("not for an app that has been built", async () => {
    await storage.put("state", state({ lastUploadAt: NOW - 86400_000 }));
    expect(await g.setSetupHelp(true)).toBe("This app has already been built, so it doesn't need setup help.");
  });

  it("a press stops Guardian working on a build: the ASAP request and the build it was trying, even while paused", async () => {
    await storage.put("state", state({ paused: true, setup: { done: {} }, asap: { setAt: NOW - 3 * 3600_000, nextAt: NOW - 3 * 3600_000, nights: 0, tries: 5, tonight: 5 }, phase: "following", run: { id: 5, url: "u", startedBy: "guardian", retries: 4, firstSeenAt: NOW, asap: true } }));
    expect(await g.startSetup("secrets")).toBe("Got it. Guardian is starting it now and will keep trying if GitHub has no Mac free.");
    const s = (await storage.get("state")) as RepoState;
    expect(s.asap).toBeUndefined();
    expect(s.run).toBeUndefined();
    expect(s.phase).toBe("idle");
    expect(s.setup!.current).toMatchObject({ step: "secrets", tries: 0 });
    expect(storage.alarm()).toBe(NOW);
    const ev = (await db.prepare("SELECT kind FROM events WHERE repo_id = 7 ORDER BY id").all<{ kind: string }>()).results.map((e) => e.kind);
    expect(ev).toEqual(["setup_stopped_build", "setup_asked"]);
    expect((await db.prepare("SELECT asap_since FROM repos WHERE repo_id = 7").first<{ asap_since: number | null }>())!.asap_since).toBeNull();
  });
});

describe("the admin page", () => {
  it("offers setup help only for an app that has never been built", async () => {
    const db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, last_upload_at) VALUES (7, 'a/Trio', 1, 'trio', 'paused', 'live', 0, NULL), (8, 'b/Trio', 1, 'trio', 'protected', 'live', 0, 1)").run();
    const env = { DB: db } as never;
    expect(await (await adminRepo(env, "me@example.com", 7, null))!.text()).toContain('action="/admin/repos/7/setup-on"');
    expect(await (await adminRepo(env, "me@example.com", 8, null))!.text()).not.toContain("setup help");
    await db.prepare("UPDATE repos SET setup = '{}' WHERE repo_id = 7").run();
    const on = await (await adminRepo(env, "me@example.com", 7, null))!.text();
    expect(on).toContain('action="/admin/repos/7/setup-off"');
    expect(on).toContain("Setup help is on");
  });
});
