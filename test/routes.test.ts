// The buttons on the person's page, through the Worker: each reaches the right
// repo's Durable Object, and only for a repo the person can reach that
// Guardian protects.
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { seal, sessionKey, SESSION_COOKIE } from "../src/session";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const worker = (await import("../src/index")).default;

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const ORIGIN = "https://guardian.example";

describe("the buttons on the person's page", () => {
  let db: ReturnType<typeof makeD1>;
  let calls: string[];
  let env: Record<string, unknown>;
  let cookie: string;

  beforeEach(async () => {
    db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (7, 'v/Trio', 1, 'trio', 'protected', 'live', 0)").run();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (8, 'v/Gone', 1, 'trio', 'removed', 'live', 0)").run();
    calls = [];
    const stub = (id: string) =>
      new Proxy({}, { get: (_t, name: string) => async (...args: unknown[]) => {
        calls.push(`${id} ${name}${args.length ? ` ${JSON.stringify(args)}` : ""}`);
        if (name === "buildAsap") return { ok: true, startsAt: Date.now() + 3600_000, already: false };
        if (name === "protect") return true;
        if (name === "state") return undefined;
        if (name === "checkNow") return { lastOutcome: "not_due" };
        return undefined;
      } });
    env = {
      DB: db,
      GITHUB_APP_PRIVATE_KEY: pem,
      GITHUB_CLIENT_ID: "id",
      GITHUB_CLIENT_SECRET: "secret",
      REPO_GUARDIAN: { idFromName: (n: string) => n, get: (id: string) => stub(id) },
    };
    const token = await seal(await sessionKey(pem), { uid: 1, login: "v", repos: [7, 8], exp: Date.now() + 3600_000 });
    cookie = `${SESSION_COOKIE}=${token}`;
  });

  const press = (path: string, origin = ORIGIN) =>
    worker.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie, origin } }), env as never, { waitUntil: () => undefined } as never);

  const cases: [string, string, RegExp][] = [
    ["build", "7 buildAsap", /Guardian will start trying tonight/],
    ["stop", "7 stopAsap", /Stopped/],
    ["schedule", "7 buildAsap", /Guardian will start trying tonight/],
    ["unschedule", "7 stopAsap", /Stopped/],
    ["pause", "7 setPaused [true]", /Paused/],
    ["resume", "7 setPaused [false]", /Resumed/],
    ["autobuild-on", "7 setAutoBuilds [true]", /Automatic builds are on/],
    ["autobuild-off", "7 setAutoBuilds [false]", /Automatic builds are off/],
    ["protect", "7 protect", /Protection is on/],
    ["recheck", "7 recheck", /Checked again/],
    ["check", "7 checkNow", /Check finished/],
  ];

  for (const [action, call, notice] of cases) {
    it(`${action} reaches the repo and says so`, async () => {
      const res = await press(`/apps/7/${action}`);
      expect(res.status).toBe(303);
      expect(decodeURIComponent(res.headers.get("location") ?? "")).toMatch(notice);
      expect(calls).toContain(call);
    });

    it(`${action} does nothing for a repo Guardian no longer protects`, async () => {
      const res = await press(`/apps/8/${action}`);
      if (action === "check") {
        expect(decodeURIComponent(res.headers.get("location") ?? "")).toMatch(/not enrolled/);
      } else {
        expect(res.status).toBe(404);
      }
      expect(calls.filter((c) => !c.endsWith(" state"))).toEqual([]);
    });
  }

  it("refuses a repo the person can't reach, and a post from another site", async () => {
    expect((await press("/apps/9/pause")).status).toBe(404);
    expect((await press("/apps/7/pause", "https://evil.example")).status).toBe(403);
    expect(calls).toEqual([]);
  });
});
