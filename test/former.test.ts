import { beforeEach, describe, expect, it } from "vitest";
import type { CfConfig } from "../src/alerts";
import { clearFormerAddresses, markFormer } from "../src/former";
import { cloudflareBook } from "../src/book";
import { DEFAULTS } from "../src/settings";

const LEAVE_DAYS = DEFAULTS.leaveDays;
import { DAY } from "../src/time";
import { makeD1 } from "./d1-shim";

const c: CfConfig = { accountId: "acct", token: "tok" };
const now = Date.parse("2027-03-10T15:00:00Z");

// Cloudflare's address list, with deletes.
function fakeCf(emails: string[]) {
  const dests = new Map(emails.map((e, i) => [e, { tag: `t${i}`, email: e, verified: "2026-12-16T05:00:00Z" }]));
  const deleted: string[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, errors: [] }));
    if ((init?.method ?? "GET") === "GET") return ok([...dests.values()]);
    if (init?.method === "DELETE") {
      const tag = url.pathname.split("/").pop()!;
      const hit = [...dests.values()].find((d) => d.tag === tag);
      if (!hit) return new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: "not found" }] }), { status: 404 });
      dests.delete(hit.email);
      deleted.push(hit.email);
      return ok({});
    }
    return new Response("{}", { status: 400 });
  }) as typeof fetch;
  return { fetcher, deleted, dests };
}

describe("former users", () => {
  let db: ReturnType<typeof makeD1>;
  const inst = (id: number) => db.raw.prepare("SELECT left_at, addresses_cleared_at FROM installations WHERE installation_id = ?").get(id) as { left_at: number | null; addresses_cleared_at: number | null };
  const repo = (id: number) => db.raw.prepare("SELECT notify_email, notify_cc, past_alerts FROM repos WHERE repo_id = ?").get(id) as { notify_email: string | null; notify_cc: string | null; past_alerts: string | null };

  beforeEach(() => {
    db = makeD1();
    // Account 1 left (both repos removed). Account 2 removed one repo and keeps another. Account 3 never had a repo.
    for (const [id, login] of [[1, "gone"], [2, "partial"], [3, "new"]] as const) {
      db.raw.prepare("INSERT INTO installations (installation_id, account_login, created_at, updated_at) VALUES (?, ?, 0, 0)").run(id, login);
    }
    const add = (id: number, installation: number, status: string, email: string | null, cc: string | null = null) =>
      db.raw.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email, notify_cc) VALUES (?, ?, ?, 'trio', ?, 'live', 0, ?, ?)").run(id, `o/r${id}`, installation, status, email, cc);
    add(10, 1, "removed", "gone@example.com", "shared@example.com");
    add(11, 1, "removed", "gone@example.com");
    add(20, 2, "removed", "partial@example.com");
    add(21, 2, "protected", "partial@example.com");
    add(30, 4, "protected", "shared@example.com"); // someone else, still protected, uses the same extra address
  });

  it("marks an account with nothing protected left, and only that one", async () => {
    await markFormer(db, now);
    expect(inst(1).left_at).toBe(now);
    expect(inst(2).left_at).toBeNull();
    expect(inst(3).left_at).toBeNull();
  });

  it("unmarks an account that comes back", async () => {
    await markFormer(db, now);
    db.raw.prepare("UPDATE repos SET status = 'protected' WHERE repo_id = 10").run();
    await markFormer(db, now + DAY);
    expect(inst(1).left_at).toBeNull();
  });

  it("leaves Cloudflare alone until the waiting period is over", async () => {
    await markFormer(db, now - LEAVE_DAYS * DAY + DAY);
    const cf = fakeCf(["gone@example.com", "shared@example.com", "partial@example.com"]);
    expect(await clearFormerAddresses(db, cloudflareBook(c, cf.fetcher), now, [])).toBe(0);
    expect(cf.deleted).toEqual([]);
    expect(repo(10).notify_email).toBe("gone@example.com");
  });

  it("after the waiting period, frees their slot but never one someone protected still uses", async () => {
    await markFormer(db, now - LEAVE_DAYS * DAY - DAY);
    const cf = fakeCf(["gone@example.com", "shared@example.com", "partial@example.com", "boss@example.com"]);
    expect(await clearFormerAddresses(db, cloudflareBook(c, cf.fetcher), now, [])).toBe(1);
    expect(cf.deleted).toEqual(["gone@example.com"]);
    // Kept for the record, no longer an alert address.
    expect(repo(10)).toEqual({ notify_email: null, notify_cc: null, past_alerts: "gone@example.com,shared@example.com" });
    expect(repo(11).past_alerts).toBe("gone@example.com");
    expect(repo(21).notify_email).toBe("partial@example.com");
    expect(inst(1).addresses_cleared_at).toBe(now);
    const ev = db.raw.prepare("SELECT kind, detail FROM events WHERE repo_id = 10").get() as { kind: string; detail: string };
    expect(ev.kind).toBe("addresses_cleared");
    expect(ev.detail).toContain("gone@example.com");
    // Done once: a second pass changes nothing.
    expect(await clearFormerAddresses(db, cloudflareBook(c, cf.fetcher), now + DAY, [])).toBe(0);
  });

  it("never deletes the operator's address", async () => {
    db.raw.prepare("UPDATE repos SET notify_email = 'boss@example.com' WHERE repo_id = 11").run();
    await markFormer(db, now - LEAVE_DAYS * DAY - DAY);
    const cf = fakeCf(["gone@example.com", "boss@example.com"]);
    await clearFormerAddresses(db, cloudflareBook(c, cf.fetcher), now, ["Boss@example.com"]);
    expect(cf.deleted).toEqual(["gone@example.com"]);
  });
});

describe("a repo Guardian finds taken off the app", () => {
  it("is recorded as GitHub's notice would have", async () => {
    const { markTakenOff } = await import("../src/store");
    const db = makeD1();
    db.raw.prepare("INSERT INTO installations (installation_id, account_login, created_at, updated_at) VALUES (1, 'a', 0, 0)").run();
    for (const id of [10, 11]) db.raw.prepare("INSERT INTO candidates (repo_id, full_name, installation_id, state, created_at, updated_at) VALUES (?, ?, 1, 'enrolled', 0, 0)").run(id, `a/r${id}`);
    const state = (id: number) => (db.raw.prepare("SELECT state FROM candidates WHERE repo_id = ?").get(id) as { state: string }).state;
    await markTakenOff(db, 10, null, now);
    expect([state(10), state(11)]).toEqual(["removed", "enrolled"]);
    await markTakenOff(db, 11, 1, now);
    expect(state(11)).toBe("removed");
    expect((db.raw.prepare("SELECT removed_at FROM installations WHERE installation_id = 1").get() as { removed_at: number }).removed_at).toBe(now);
  });
});
