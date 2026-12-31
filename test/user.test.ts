import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accessibleRepoIds, finishSignIn } from "../src/auth";
import type { Env } from "../src/guardian";
import { cardModel, nextMonthlySunday, type RepoRow } from "../src/pages";
import { getSession, seal, sessionKey, SESSION_COOKIE, STATE_COOKIE, unseal } from "../src/session";
import { DAY } from "../src/time";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const utc = (s: string) => Date.parse(s + "Z");

describe("signed cookies", () => {
  it("round-trips and rejects tampering", async () => {
    const key = await sessionKey(pem);
    const token = await seal(key, { uid: 1, login: "a", repos: [5], exp: 9e15 });
    expect(await unseal(key, token)).toEqual({ uid: 1, login: "a", repos: [5], exp: 9e15 });
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ uid: 1, login: "a", repos: [5, 6], exp: 9e15 })).toString("base64url");
    expect(await unseal(key, `${forged}.${sig}`)).toBeNull();
    expect(await unseal(key, `${body}.AAAA`)).toBeNull();
    expect(await unseal(key, "garbage")).toBeNull();
  });

  it("uses a different key for sign-in state than for sessions", async () => {
    const token = await seal(await sessionKey(pem, "guardian-oauth-v1"), { uid: 1, login: "a", repos: [], exp: 9e15 });
    expect(await unseal(await sessionKey(pem), token)).toBeNull();
  });

  it("ignores expired sessions", async () => {
    const key = await sessionKey(pem);
    const req = (exp: number) =>
      seal(key, { uid: 1, login: "a", repos: [], exp }).then((v) => new Request("https://x/apps", { headers: { cookie: `${SESSION_COOKIE}=${v}` } }));
    expect(await getSession(await req(Date.now() + 1000), key)).not.toBeNull();
    expect(await getSession(await req(Date.now() - 1000), key)).toBeNull();
  });
});

describe("sign-in", () => {
  it("refuses a callback whose state does not match", async () => {
    const env = { GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" } as unknown as Env;
    const state = await seal(await sessionKey(pem, "guardian-oauth-v1"), { n: "good", exp: Date.now() + 60_000 });
    const req = new Request("https://g.example/auth/callback?code=c&state=evil", { headers: { cookie: `${STATE_COOKIE}=${state}` } });
    let called = false;
    const res = await finishSignIn(env, req, new URL(req.url), (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("signin=expired");
    expect(called).toBe(false);
  });

  it("collects repo ids across installations and pages", async () => {
    const page = (n: number, start: number) => ({ repositories: Array.from({ length: n }, (_, i) => ({ id: start + i })) });
    const f = (async (url: string) => {
      if (url.includes("/user/installations?")) return Response.json({ installations: [{ id: 1, repository_selection: "selected", account: { login: "a", type: "User" } }, { id: 2, repository_selection: "all", account: { login: "a-org", type: "Organization" } }] });
      if (url.includes("/installations/1/") && url.endsWith("page=1")) return Response.json(page(100, 0));
      if (url.includes("/installations/1/") && url.endsWith("page=2")) return Response.json(page(3, 100));
      if (url.includes("/installations/2/")) return Response.json(page(2, 50)); // overlaps
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    const { ids, allRepos } = await accessibleRepoIds("t", f);
    expect(ids).toHaveLength(103);
    expect(allRepos).toEqual([{ installation_id: 2, account_login: "a-org", account_type: "Organization" }]); // for the first page they see
  });
});

describe("app cards", () => {
  const base: RepoRow = {
    repo_id: 1, full_name: "x/Trio", app: "trio", status: "protected", mode: "dry",
    next_check_at: utc("2026-12-20T09:11:00"), last_check_at: null, last_upload_at: utc("2026-12-14T01:54:00"), last_outcome: "not_due",
  };
  const now = utc("2026-12-15T23:00:00");

  it("says plainly what is going on", () => {
    const ok = cardModel(base, now);
    expect(ok.headline).toBe("Trio is protected");
    expect(ok.daysLeft).toBe(88);
    expect(cardModel({ ...base, status: "building", run_url: "https://gh/run/1" }, now).sentence).toContain("Watch it on GitHub");
    const waiting = cardModel(
      { ...base, status: "building", run_url: "https://gh/run/1", progress: JSON.stringify({ state: "waiting_retry", attempt: 1, attempts: 9, retryAt: now + 600_000, giveUpBy: now + 270 * 60_000 }) },
      now,
    );
    expect(waiting.headline).toBe("Trio is waiting for a Mac");
    expect(waiting.sentence).toContain("Attempt 1 didn't get a Mac from GitHub");
    expect(waiting.sentence).toContain("(attempt 2 of 9)");
    expect(waiting.sentence).toContain("See the last attempt");
    const second = cardModel({ ...base, status: "building", progress: JSON.stringify({ state: "running", attempt: 2, attempts: 9 }) }, now);
    expect(second.sentence).toContain("Attempt 2 of 9 is running");
    const queued = cardModel({ ...base, status: "building", waiting_mac: 1, run_url: "https://gh/run/1", progress: JSON.stringify({ state: "running", attempt: 2, attempts: 9 }) }, now);
    expect(queued.headline).toBe("Trio is waiting for a Mac");
    expect(queued.sentence).toContain("Attempt 2 of 9 is waiting for GitHub to give it a Mac.");
    expect(queued.sentence).toContain("Watch it on GitHub");
    expect(cardModel({ ...base, status: "building", waiting_mac: 1 }, now).sentence).toMatch(/^Your build is waiting for GitHub to give it a Mac\./);
    const asap = cardModel({ ...base, status: "building", waiting_mac: 1, asap_since: now - 3_600_000 }, now);
    expect(asap.headline).toBe("Trio is waiting for a Mac");
    expect(asap.sentence).toContain("the build you asked for, but GitHub hasn't given it a Mac yet");
    // After a build that got a Mac and failed, waiting for a Mac isn't "not a problem with your setup".
    const failedBefore = cardModel({ ...base, status: "building", waiting_mac: 1, failure_cause: "Your Apple membership has expired." }, now);
    expect(failedBefore.sentence).toContain("Your last build that did get a Mac failed, though. Most likely: Your Apple membership has expired.");
    expect(failedBefore.sentence).not.toContain("not a problem with your setup");
    expect(cardModel({ ...base, status: "attention", last_outcome: "runner_retries_exhausted", failure_cause: "Your Apple membership has expired." }, now).sentence).toContain("Your last build that did get a Mac failed, though.");
    // Between tries the retry wording still wins.
    const between = cardModel({ ...base, status: "building", waiting_mac: 1, progress: JSON.stringify({ state: "waiting_retry", attempt: 1, attempts: 9, retryAt: now + 600_000 }) }, now);
    expect(between.sentence).toContain("Attempt 1 didn't get a Mac from GitHub");
    // Once it has a Mac: building now.
    expect(cardModel({ ...base, status: "building", waiting_mac: 0, asap_since: now - 3_600_000 }, now).headline).toBe("Trio is building now");
    const warn = cardModel({ ...base, status: "attention", last_outcome: "runner_retries_exhausted" }, now);
    expect(warn.headline).toBe("Trio needs a look");
    expect(warn.sentence).toContain("could not find a Mac");
    expect(cardModel({ ...base, status: "paused" }, now).headline).toBe("Trio protection is paused");
  });

  it("escapes repo data in links", () => {
    const m = cardModel({ ...base, status: "building", run_url: 'https://gh/"><script>' }, now);
    expect(m.sentence).not.toContain("<script>");
  });

  it("finds the next monthly build Sunday", () => {
    expect(new Date(nextMonthlySunday(now)).toISOString().slice(0, 10)).toBe("2027-01-10");
    expect(new Date(nextMonthlySunday(utc("2027-01-10T05:00:00"))).toISOString().slice(0, 10)).toBe("2027-01-10");
    expect(new Date(nextMonthlySunday(utc("2027-01-11T05:00:00"))).toISOString().slice(0, 10)).toBe("2027-02-14");
  });

  it("does not crash without an upload date", () => {
    expect(cardModel({ ...base, last_upload_at: null }, now).daysLeft).toBeNull();
    expect(DAY).toBe(86_400_000);
  });
});

describe("sign-in keeps the public profile email", () => {
  const signIn = async (email: string | null) => {
    const { makeD1 } = await import("./d1-shim");
    const env = { GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s", DB: makeD1() } as unknown as Env;
    const state = await seal(await sessionKey(pem, "guardian-oauth-v1"), { n: "good", exp: Date.now() + 60_000 });
    const req = new Request("https://g.example/auth/callback?code=c&state=good", { headers: { cookie: `${STATE_COOKIE}=${state}` } });
    const f = (async (url: string) => {
      if (url.includes("/login/oauth/access_token")) return Response.json({ access_token: "t" });
      if (url.endsWith("/user")) return Response.json({ id: 7, login: "a", email });
      if (url.includes("/user/installations")) return Response.json({ installations: [] });
      return new Response("{}");
    }) as unknown as typeof fetch;
    const res = await finishSignIn(env, req, new URL(req.url), f);
    const set = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
    return unseal<{ email?: string }>(await sessionKey(pem), (set.split(";")[0] ?? "").slice(SESSION_COOKIE.length + 1));
  };
  it("keeps it, tidied, when the profile shows one", async () => {
    expect((await signIn(" Kid@Example.com "))?.email).toBe("kid@example.com");
  });
  it("keeps nothing when the profile shows none", async () => {
    expect((await signIn(null))?.email).toBeUndefined();
  });
});

describe("sign-in records when someone last signed in, for the admin list", () => {
  it("stamps the repos they can see and every repo of their own account, and nothing else", async () => {
    const { makeD1 } = await import("./d1-shim");
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'Kid', 'User', 0, 0), (6, 'some-org', 'Organization', 0, 0), (7, 'stranger', 'User', 0, 0)`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES
      (20, 'Kid/Trio', 5, 'trio', 'protected', 'live', 0), (21, 'some-org/Loop', 6, 'loop', 'protected', 'live', 0), (22, 'stranger/Trio', 7, 'trio', 'protected', 'live', 0)`);
    const REPO_GUARDIAN = { idFromName: (n: string) => n, get: () => ({ lookNow: async () => undefined }) };
    const env = { GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s", DB: db, REPO_GUARDIAN } as unknown as Env;
    const state = await seal(await sessionKey(pem, "guardian-oauth-v1"), { n: "good", exp: Date.now() + 60_000 });
    const req = new Request("https://g.example/auth/callback?code=c&state=good", { headers: { cookie: `${STATE_COOKIE}=${state}` } });
    const f = (async (url: string) => {
      if (url.includes("/login/oauth/access_token")) return Response.json({ access_token: "t" });
      if (url.endsWith("/user")) return Response.json({ id: 7, login: "kid" });
      if (url.includes("/user/installations/6/repositories")) return Response.json({ repositories: [{ id: 21 }] });
      if (url.includes("/user/installations?")) return Response.json({ installations: [{ id: 6, repository_selection: "selected", account: { login: "some-org" } }] });
      return new Response("{}");
    }) as unknown as typeof fetch;
    const before = Date.now();
    await finishSignIn(env, req, new URL(req.url), f);
    const at = (id: number) => (db.raw.prepare("SELECT last_signin FROM repos WHERE repo_id = ?").get(id) as { last_signin: number | null }).last_signin;
    expect(at(20)).toBeGreaterThanOrEqual(before); // their own account, matched without regard to case
    expect(at(21)).toBeGreaterThanOrEqual(before); // an org repo they could reach
    expect(at(22)).toBeNull();
  });
});
