// Any rules change reaches repos already enrolled at the next sweep, without
// anyone having to remember a second number to bump.
import { describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { RULES_VERSION } from "../src/failure";
import { TOKEN_RULES, UPLOAD_RULES } from "../src/engine";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { REFRESH_VERSION, refreshSchedules } = await import("../src/index");

describe("the sweep's refresh", () => {
  it("follows every rules version", () => {
    expect(REFRESH_VERSION.split(".").slice(1)).toEqual([String(RULES_VERSION), String(TOKEN_RULES), String(UPLOAD_RULES)]);
  });

  it("walks the repos once after a change, then not again", async () => {
    const db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (1, 'a/T', 1, 'trio', 'attention', 'live', 0), (2, 'b/T', 1, 'trio', 'removed', 'live', 0)").run();
    await db.prepare("INSERT INTO meta (key, value) VALUES ('schedule_version', '19')").run(); // before rules were part of it
    const calls: string[] = [];
    const env = { DB: db, REPO_GUARDIAN: { idFromName: (n: string) => n, get: (id: string) => ({ refresh: async () => void calls.push(id) }) } };
    await refreshSchedules(env as never);
    expect(calls).toEqual(["1"]);
    await refreshSchedules(env as never);
    expect(calls).toEqual(["1"]);
  });
});
