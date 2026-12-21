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
