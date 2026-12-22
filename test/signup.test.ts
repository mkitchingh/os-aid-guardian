import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { seal, sessionKey, SESSION_COOKIE } from "../src/session";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker } = await import("../src/index");
const { INSTALL_URL } = await import("../src/pages");

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const ORIGIN = "https://g.example";

describe("email at signup", () => {
  let env: Record<string, unknown>;
  let db: ReturnType<typeof makeD1>;
  let cfPosts: string[];
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    db = makeD1();
    env = { DB: db, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s", SIGNUP_OPEN: "true", CF_EMAIL_TOKEN: "tok", CF_ACCOUNT_ID: "acct" };
    cfPosts = [];
    // Cloudflare's address API: nothing verified yet, every add accepted.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, errors: [] }));
      if (url.hostname === "api.cloudflare.com" && (init?.method ?? "GET") === "GET") return ok([]);
      if (url.hostname === "api.cloudflare.com" && init?.method === "POST") {
        const email = (JSON.parse(String(init.body)) as { email: string }).email;
        cfPosts.push(email);
        return ok({ tag: "t1", email, verified: null });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (5, 'a/Trio', 1, 'trio', 'protected', 'live', 0)").run();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(ORIGIN + path, init), env as never, {} as never);
  const session = async () => `${SESSION_COOKIE}=${await seal(await sessionKey(pem), { uid: 1, login: "a", repos: [5], exp: Date.now() + 3600_000 })}`;
  const given = async (email: string, exp = Date.now() + 3600_000) => `guardian_signup=${await seal(await sessionKey(pem), { e: email, exp })}`;
  const notify = async () => (await db.prepare("SELECT notify_email, notify_pending FROM repos WHERE repo_id = 5").first<{ notify_email: string | null; notify_pending: string | null }>())!;

  it("asks for an address before GitHub, and keeps it in a cookie", async () => {
    const page = await (await call("/start")).text();
    expect(page).toContain("Where should Guardian email you?");
    expect(page).toContain(`href="${INSTALL_URL}"`);
    const res = await call("/start", { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams({ email: "Me@Example.com" }) });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(INSTALL_URL);
    expect(res.headers.get("set-cookie")).toMatch(/^guardian_signup=.+Max-Age=86400/);
    const bad = await call("/start", { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams({ email: "nope" }) });
    expect(await bad.text()).toContain("That doesn&#39;t look like an email address.");
  });

  it("sends people straight to GitHub when signup is closed or alerts aren't set up", async () => {
    env.SIGNUP_OPEN = "false";
    expect((await call("/start")).headers.get("location")).toBe(`${ORIGIN}/`);
    env.SIGNUP_OPEN = "true";
    delete env.CF_EMAIL_TOKEN;
    expect((await call("/start")).headers.get("location")).toBe(INSTALL_URL);
  });

  it("uses the address once they're back, and clears the cookie", async () => {
    const res = await call("/apps?welcome=1", { headers: { cookie: `${await session()}; ${await given("me@example.com")}` } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^\/apps\?welcome=1&notice=/);
    expect(res.headers.get("set-cookie")).toMatch(/^guardian_signup=; .*Max-Age=0/);
    expect(cfPosts).toEqual(["me@example.com"]);
    expect(await notify()).toEqual({ notify_email: null, notify_pending: "me@example.com" });
  });

  it("doesn't replace an address the repo already has", async () => {
    await db.prepare("UPDATE repos SET notify_email = 'old@example.com' WHERE repo_id = 5").run();
    const res = await call("/apps?welcome=1", { headers: { cookie: `${await session()}; ${await given("me@example.com")}` } });
    expect(res.status).toBe(303);
    expect(cfPosts).toEqual([]);
    expect((await notify()).notify_email).toBe("old@example.com");
  });

  it("shows the one-last-step page after the install when there's no address", async () => {
    const step = await (await call("/apps?welcome=1", { headers: { cookie: await session() } })).text();
    expect(step).toContain("One last step");
    expect(step).toContain('href="/apps">Skip for now');
    // Skipping, or any later visit, shows the normal page.
    const later = await (await call("/apps", { headers: { cookie: await session() } })).text();
    expect(later).not.toContain("One last step");
    expect(later).toContain("No alert email set.");
  });

  it("skips the step when the repo already has an address", async () => {
    await db.prepare("UPDATE repos SET notify_email = 'old@example.com' WHERE repo_id = 5").run();
    const page = await (await call("/apps?welcome=1", { headers: { cookie: await session() } })).text();
    expect(page).not.toContain("One last step");
    expect(page).toContain("You're set up");
  });
});
