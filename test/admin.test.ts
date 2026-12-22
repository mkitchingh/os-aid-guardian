import { describe, expect, it } from "vitest";
import { adminHome } from "../src/admin";
import type { Env } from "../src/guardian";
import { makeD1 } from "./d1-shim";

describe("admin table", () => {
  it("shows a last sign-in for an org-owned fork, from the repos the person could reach", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'Some-org', 'Organization', 0, 0)`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'Some-org/Trio', 5, 'trio', 'protected', 'live', 0)`);
    const signedIn = Date.parse("2026-12-20T15:00:00Z");
    db.raw.exec(`INSERT INTO users (github_id, login, first_seen, last_signin) VALUES (1, 'parent', ${signedIn}, ${signedIn})`);
    db.raw.exec(`INSERT INTO user_repos (github_id, repo_id, seen_at) VALUES (1, 9, ${signedIn})`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin"))).text();
    expect(html).toContain("Dec 20, 26");
  });
});

describe("sent emails", () => {
  it("keeps a copy of each email, lists it, shows it safely, and drops old ones", async () => {
    const { recordSent, pruneSent } = await import("../src/sent");
    const { adminEmails, adminEmail } = await import("../src/admin");
    const db = makeD1();
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'someone/Trio', 5, 'trio', 'protected', 'live', 0)`);
    const now = Date.parse("2026-12-21T23:00:00Z");
    await recordSent(db, { repoId: 9, to: "a@example.com", kind: "build_failed", subject: "Trio build failed", text: "plain", html: "<p>hi<script>x</script></p>" }, now);
    await recordSent(db, { repoId: null, to: "me@example.com", kind: "operator", subject: "Old one", text: "old" }, now - 91 * 86_400_000);
    const env = { DB: db } as unknown as Env;
    let list = await (await adminEmails(env, "me@example.com", new URL("https://x/admin/emails"))).text();
    expect(list).toContain("Trio build failed");
    expect(list).toContain("Old one");
    const one = await (await adminEmail(env, "me@example.com", 1)).text();
    expect(one).toContain('<iframe sandbox title="The email" srcdoc="&lt;p&gt;hi&lt;script&gt;');
    await pruneSent(db, now);
    list = await (await adminEmails(env, "me@example.com", new URL("https://x/admin/emails?repo=9"))).text();
    expect(list).toContain("Trio build failed");
    expect(list).not.toContain("Old one");
  });
});

describe("installed, nothing protected", () => {
  it("lists accounts that count as people but have no protected repo", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'has-trio', 'User', 0, 0), (6, 'only-denied', 'User', 0, 0), (7, 'picked-nothing', 'User', 0, 0)`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'has-trio/Trio', 5, 'trio', 'protected', 'live', 0)`);
    db.raw.exec(`INSERT INTO candidates (repo_id, full_name, installation_id, state, reason, created_at, updated_at) VALUES (10, 'only-denied/os-aid-guardian', 6, 'denied', 'A fork, but not of Trio, Loop or LoopFollow.', 0, 0)`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin"))).text();
    const part = html.slice(html.indexOf("Installed, nothing protected"));
    expect(part).toContain("only-denied/os-aid-guardian");
    expect(part).toContain("you turned it down");
    expect(part).toContain('action="/admin/candidates/10/approve"');
    expect(part).toContain("picked-nothing");
    expect(part).not.toContain("has-trio");
  });
});

describe("Mac odds", () => {
  it("records builds that never got a Mac and turns them into odds", async () => {
    const { addEvents, macOdds } = await import("../src/store");
    const db = makeD1();
    const at = Date.parse("2026-12-22T03:00:00Z");
    const ev = (got: boolean, hour: number) => ({ kind: got ? "runner_wait" : "runner_miss", detail: "", data: { wait_s: got ? 60 : -1, hour_utc: hour, dow_utc: 2, queued_at: at } });
    const events = [...Array.from({ length: 20 }, () => ev(true, 3)), ...Array.from({ length: 20 }, () => ev(false, 15))];
    await addEvents(db, 9, events as any, at);
    const shown = db.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'runner_miss'").get() as { n: number };
    expect(shown.n).toBe(0);
    const o = await macOdds(db, at + 1000);
    expect(o!.odds[3]!).toBeGreaterThan(0.9);
    expect(o!.odds[15]!).toBeLessThan(0.1);
  });
});
