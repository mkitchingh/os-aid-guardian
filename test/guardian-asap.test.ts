// The person's Build as soon as possible and Stop trying buttons, through the
// Durable Object, and the sweep turning old scheduled builds into ASAP ones.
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

const trio = APPS.find((a) => a.key === "trio")!;
const DAYTIME = Date.parse("2026-12-23T15:00:00Z"); // 9 AM Central
const NIGHT = Date.parse("2026-12-24T04:00:00Z"); // 10 PM Central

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

describe("Build as soon as possible, from the person's page", () => {
  let db: ReturnType<typeof makeD1>;
  let storage: ReturnType<typeof fakeStorage>;
  let g: InstanceType<typeof RepoGuardian>;
  const base = (): RepoState => ({
    ...initialState({ repoId: 7, fullName: "v/Trio", installationId: 1, app: trio, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now: DAYTIME - 86400_000 }),
    lastUploadAt: Date.parse("2026-12-01T00:00:00Z"),
    nextAt: DAYTIME + 4 * 86400_000,
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DAYTIME);
    db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (7, 'v/Trio', 1, 'trio', 'protected', 'live', 0)").run();
    storage = fakeStorage();
    g = new RepoGuardian({ storage } as never, { DB: db, MODE: "live" } as never);
    (g as unknown as { app: unknown }).app = { forInstallation: async () => ({}) };
    await storage.put("state", base());
  });
  afterEach(() => vi.useRealTimers());

  const row = () => db.prepare("SELECT asap_since, asap_next, asap_nights, scheduled_at FROM repos WHERE repo_id = 7").first<Record<string, number | null>>();

  it("asked during the day: saved, shown on the page, and the first try waits for tonight", async () => {
    const r = await g.buildAsap();
    expect(r).toEqual({ ok: true, startsAt: NIGHT, already: false });
    expect((await storage.get("state") as RepoState).asap).toMatchObject({ setAt: DAYTIME, nights: 0 });
    expect(await row()).toMatchObject({ asap_since: DAYTIME, asap_next: NIGHT, asap_nights: 0 });
    expect(storage.alarm()).toBe(NIGHT); // even though the weekly check is days away
    // Pressing it again doesn't start a second request.
    expect(await g.buildAsap()).toEqual({ ok: true, startsAt: NIGHT, already: true });
    const ev = (await db.prepare("SELECT kind FROM events WHERE repo_id = 7").all<{ kind: string }>()).results.map((e) => e.kind);
    expect(ev).toEqual(["asap"]);
  });

  it("refused while protection is paused", async () => {
    await storage.put("state", { ...base(), paused: true });
    expect(await g.buildAsap()).toEqual({ ok: false, error: "Resume protection first." });
  });

  it("Stop trying clears it, and a try waiting to start again is dropped", async () => {
    await g.buildAsap();
    const s = (await storage.get("state")) as RepoState;
    s.phase = "retry_wait";
    s.run = { id: 5, url: "u", startedBy: "guardian", retries: 0, firstSeenAt: DAYTIME, asap: true, retryAt: DAYTIME + 300_000 };
    await storage.put("state", s);
    await g.stopAsap();
    const after = (await storage.get("state")) as RepoState;
    expect(after.asap).toBeUndefined();
    expect(after.run).toBeUndefined();
    expect(after.phase).toBe("idle");
    expect(await row()).toMatchObject({ asap_since: null, asap_next: null });
  });

  it("Stop trying while a try is running: watched to the end, not tried again", async () => {
    await g.buildAsap();
    const s = (await storage.get("state")) as RepoState;
    s.phase = "following";
    s.run = { id: 5, url: "u", startedBy: "guardian", retries: 0, firstSeenAt: DAYTIME, asap: true };
    await storage.put("state", s);
    await g.stopAsap();
    const after = (await storage.get("state")) as RepoState;
    expect(after.asap).toBeUndefined();
    expect(after.run?.stop).toBe(true);
    expect(after.phase).toBe("following");
  });

  it("a fault inside the engine is logged and the repo tries again in 15 minutes, not lost", async () => {
    const { Engine } = await import("../src/engine");
    const spy = vi.spyOn(Engine.prototype, "wake").mockRejectedValue(new Error("boom"));
    const look = vi.spyOn(Engine.prototype, "lookNow").mockRejectedValue(new Error("boom"));
    try {
      await g.alarm();
      const after = (await storage.get("state")) as RepoState;
      expect(after.nextAt).toBe(DAYTIME + 15 * 60_000);
      expect(after.lastUploadAt).toBe(base().lastUploadAt);
      const ev = await db.prepare("SELECT kind, detail FROM events WHERE repo_id = 7").all<{ kind: string; detail: string }>();
      expect(ev.results).toEqual([{ kind: "internal_error", detail: "Error: boom" }]);
      // A failed look when the person signs in changes nothing.
      await g.lookNow();
      expect(((await storage.get("state")) as RepoState).nextAt).toBe(DAYTIME + 15 * 60_000);
      expect((await db.prepare("SELECT COUNT(*) AS n FROM events WHERE repo_id = 7").first<{ n: number }>())?.n).toBe(1);
    } finally {
      spy.mockRestore();
      look.mockRestore();
    }
  });

  it("the sweep saves nothing for a repo that's already up to date", async () => {
    const { repoOffsetMinutes } = await import("../src/time");
    await storage.put("state", { ...base(), offsetMinutes: repoOffsetMinutes(7), uploadReread: 4 });
    let puts = 0;
    const put = storage.put;
    storage.put = async (k: string, v: unknown) => {
      if (k === "state") puts++;
      return put(k, v);
    };
    await g.refresh();
    expect(puts).toBe(0);
    const events = await db.prepare("SELECT COUNT(*) AS n FROM events WHERE repo_id = 7").first<{ n: number }>();
    expect(events?.n ?? 0).toBe(0);
  });

  it("the sweep turns a build someone scheduled for a time into an ASAP build", async () => {
    await storage.put("state", { ...base(), scheduled: { at: Date.parse("2026-12-26T03:07:00Z"), setAt: DAYTIME - 3600_000 } });
    await g.refresh();
    const after = (await storage.get("state")) as RepoState;
    expect(after.scheduled).toBeUndefined();
    expect(after.asap).toMatchObject({ setAt: DAYTIME - 3600_000 });
    expect(await row()).toMatchObject({ asap_since: DAYTIME - 3600_000, scheduled_at: null });
    expect(storage.alarm()).toBe(NIGHT); // first try tonight
  });
});
