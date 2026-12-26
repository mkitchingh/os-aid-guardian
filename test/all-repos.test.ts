// Someone who installs Guardian on all of their repositories is told to pick
// their app repos on GitHub, with a button straight to that setting.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { appsPage } from "../src/pages";
import { seal, sessionKey, SESSION_COOKIE } from "../src/session";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker } = await import("../src/index");

describe("the page for an install on all repositories", () => {
  it("links to the person's own install settings, or the organization's", async () => {
    const html = await appsPage("a", [], null, Date.now(), {
      allRepos: [
        { installation_id: 11, account_login: "a", account_type: "User" },
        { installation_id: 22, account_login: "a-org", account_type: "Organization" },
      ],
    }).text();
    expect(html).toContain("Guardian can't protect your app yet.");
    expect(html).toContain('href="https://github.com/settings/installations/11"');
    expect(html).toContain('href="https://github.com/organizations/a-org/settings/installations/22"');
    expect(html).not.toContain("No apps yet");
  });

  it("doesn't keep refreshing as if repos were still on their way", async () => {
    const html = await appsPage("a", [], null, Date.now(), { welcome: 0, allRepos: [{ installation_id: 11, account_login: "a", account_type: "User" }] }).text();
    expect(html).not.toContain('http-equiv="refresh"');
    const plain = await appsPage("a", [], null, Date.now(), { welcome: 0 }).text();
    expect(plain).toContain('http-equiv="refresh"');
  });
});

describe("the person's page, through the Worker", () => {
  it("shows the block instead of listing every repo as waiting, and keeps protected apps", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const db = makeD1();
    await db.prepare("INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at, all_repos) VALUES (77, 'a', 'User', 0, 0, 1)").run();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email) VALUES (5, 'a/Trio', 77, 'trio', 'protected', 'live', 0, 'a@x.co')").run();
    await db.prepare("INSERT INTO candidates (repo_id, full_name, installation_id, state, created_at, updated_at) VALUES (5, 'a/Trio', 77, 'enrolled', 0, 0), (6, 'a/notes', 77, 'new', 0, 0)").run();
    const env = { DB: db, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" };
    const cookie = `${SESSION_COOKIE}=${await seal(await sessionKey(pem), { uid: 1, login: "a", repos: [5], waiting: [6], exp: Date.now() + 3600_000 })}`;
    const html = await (await worker.fetch(new Request("https://g.example/apps", { headers: { cookie } }), env as never, {} as never)).text();
    expect(html).toContain("Guardian can't protect your app yet.");
    expect(html).toContain("a/Trio");
    expect(html).not.toContain("Waiting for review");
    expect(html).not.toContain("a/notes");
  });

  it("shows it on the very first page, from what GitHub said at sign-in, and drops it once they've picked", async () => {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const db = makeD1(); // GitHub's install notice hasn't arrived yet: Guardian knows nothing
    const env = { DB: db, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" };
    const cookie = `${SESSION_COOKIE}=${await seal(await sessionKey(pem), { uid: 1, login: "a", repos: [], allRepos: [{ installation_id: 77, account_login: "a", account_type: "User" }], exp: Date.now() + 3600_000 })}`;
    const page = async () => (await worker.fetch(new Request("https://g.example/apps?welcome=0", { headers: { cookie } }), env as never, {} as never)).text();
    const first = await page();
    expect(first).toContain("Guardian can't protect your app yet.");
    expect(first).toContain('href="https://github.com/settings/installations/77"');
    expect(first).not.toContain('http-equiv="refresh"');
    await db.prepare("INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at, all_repos) VALUES (77, 'a', 'User', 0, 0, 0)").run();
    expect(await page()).not.toContain("Guardian can't protect your app yet.");
  });
});

describe("the GitHub steps, right before the install", () => {
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const env = { DB: makeD1(), GITHUB_APP_PRIVATE_KEY: pem, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s", SIGNUP_OPEN: "true", CF_EMAIL_TOKEN: "t", CF_ACCOUNT_ID: "a" };
  const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request("https://g.example" + path, init), env as never, {} as never);

  it("are on the check page, which goes on to GitHub only when they press Continue", async () => {
    const page = await (await call("/check")).text();
    expect(page).toContain("On the next screen (GitHub):");
    expect(page).toContain("Choose <strong>Only select repositories</strong>.");
    expect(page).toContain('action="/check"');
    const go = await call("/check", { method: "POST", headers: { origin: "https://g.example" } });
    expect(go.status).toBe(303);
    expect(go.headers.get("location")).toMatch(/^https:\/\/github\.com\/apps\/os-aid-guardian\/installations\/new/);
    expect(go.headers.get("set-cookie")).toMatch(/^guardian_check=\d{13}/);
    expect((await call("/check", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
  });

  it("are on the email page, above Continue to GitHub", async () => {
    const page = await (await call("/start")).text();
    expect(page).toContain("On the next screen (GitHub):");
    expect(page.indexOf("On the next screen (GitHub):")).toBeLessThan(page.indexOf("Continue to GitHub</button>"));
  });
});

describe("the Help page", () => {
  it("answers the common questions and is linked from every page's footer and the home page", async () => {
    const env = { DB: makeD1() };
    const help = await (await worker.fetch(new Request("https://g.example/help"), env as never, {} as never)).text();
    expect(help).toContain("<h1 style=\"margin:0 0 28px;font-size:36px\">Help</h1>");
    expect(help).toContain("Guardian can&#39;t protect your app yet.");
    expect(help).toContain("I fixed it, try again");
    const home = await (await worker.fetch(new Request("https://g.example/"), env as never, {} as never)).text();
    expect(home).toContain('<a href="/help">Help and common questions</a>');
    expect(home).toContain('<a href="/help">Help</a> · <a href="https://github.com/mkitchingh/os-aid-guardian">About</a>');
  });
});
