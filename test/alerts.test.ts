import { beforeEach, describe, expect, it } from "vitest";
import { normalizeEmail, promoteVerified, requestAlertAddress, splitCc, type CfConfig } from "../src/alerts";
import { makeD1 } from "./d1-shim";
import { cloudflareBook } from "../src/book";

const c: CfConfig = { accountId: "acct", token: "tok" };

// A fake of Cloudflare's Email Routing address API.
function fakeCf() {
  const dests = new Map<string, { tag: string; email: string; verified: string | null }>();
  let n = 0;
  let full = false;
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
    const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result, errors: [] }));
    if (method === "GET" && url.pathname.endsWith("/addresses")) {
      const page = Number(url.searchParams.get("page"));
      return ok([...dests.values()].slice((page - 1) * 50, page * 50));
    }
    if (method === "POST" && url.pathname.endsWith("/addresses")) {
      if (full) return new Response(JSON.stringify({ success: false, errors: [{ code: 2032, message: "Destination address limit reached" }] }), { status: 400 });
      const email = (JSON.parse(String(init!.body)) as { email: string }).email;
      const d = { tag: `t${++n}`, email, verified: null };
      dests.set(email, d);
      return ok(d);
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return {
    fetcher,
    calls,
    dests,
    verify: (email: string) => (dests.get(email)!.verified = "2026-12-16T05:00:00Z"),
    setFull: () => (full = true),
  };
}

describe("alert addresses", () => {
  let db: ReturnType<typeof makeD1>;
  let cf: ReturnType<typeof fakeCf>;
  const row = (id: number) => db.raw.prepare("SELECT notify_email, notify_pending FROM repos WHERE repo_id = ?").get(id) as { notify_email: string | null; notify_pending: string | null };

  beforeEach(() => {
    db = makeD1();
    cf = fakeCf();
    // Repos 1 and 2 are one person's (one GitHub installation); repo 3 is someone else's.
    for (const id of [1, 2, 3]) {
      db.raw.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (?, ?, ?, 'trio', 'protected', 'dry', 0)").run(id, `u/r${id}`, id === 3 ? 2 : 1);
    }
  });

  it("checks the address looks real", () => {
    expect(normalizeEmail("  Mom@Example.COM ")).toBe("mom@example.com");
    expect(normalizeEmail("not an email")).toBeNull();
    expect(normalizeEmail("a@b")).toBeNull();
  });

  it("asks Cloudflare to verify a new address, then uses it once verified", async () => {
    const r = await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [1, 2], "Mom@Example.com");
    expect(r.ok).toBe(true);
    expect(r.notice).toContain("verification link");
    expect(row(1)).toEqual({ notify_email: null, notify_pending: "mom@example.com" });
    expect(row(3).notify_pending).toBeNull();

    expect(await promoteVerified(db, cloudflareBook(c, cf.fetcher), [1, 2])).toBe(0);
    cf.verify("mom@example.com");
    expect(await promoteVerified(db, cloudflareBook(c, cf.fetcher), [])).toBe(1);
    expect(row(1)).toEqual({ notify_email: "mom@example.com", notify_pending: null });
    expect(row(2)).toEqual({ notify_email: "mom@example.com", notify_pending: null });
  });

  it("gives the address to the person's other repos too, even one that wasn't on the page", async () => {
    await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [1], "kid@example.com");
    expect(row(2).notify_pending).toBe("kid@example.com");
    expect(row(3).notify_pending).toBeNull();
  });

  it("a repo that signs up while the person's address still waits for its link waits for the same one", async () => {
    const { shareAlertAddress } = await import("../src/enroll");
    db.raw.prepare("UPDATE repos SET notify_pending = 'kid@example.com' WHERE repo_id = 1").run();
    expect(await shareAlertAddress(db, 2, 1)).toBe(false);
    expect(row(2).notify_pending).toBe("kid@example.com");
    expect(await shareAlertAddress(db, 3, 2)).toBe(false);
    expect(row(3).notify_pending).toBeNull();
  });

  it("uses an address straight away when Cloudflare already verified it", async () => {
    await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [1], "dad@example.com");
    cf.verify("dad@example.com");
    const r = await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [3], "dad@example.com");
    expect(r.notice).toBe("Alerts will go to dad@example.com.");
    expect(row(3).notify_email).toBe("dad@example.com");
    expect(cf.calls.filter((x) => x.startsWith("POST"))).toHaveLength(1);
  });

  it("only promotes the person's own repos when asked to", async () => {
    await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [1], "a@example.com");
    await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [3], "a@example.com");
    cf.verify("a@example.com");
    await promoteVerified(db, cloudflareBook(c, cf.fetcher), [1]);
    expect(row(1).notify_email).toBe("a@example.com");
    expect(row(3)).toEqual({ notify_email: null, notify_pending: "a@example.com" });
  });

  it("says so when Cloudflare's address limit is reached", async () => {
    cf.setFull();
    const r = await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [1], "x@example.com");
    expect(r).toMatchObject({ ok: false, full: true });
    expect(row(1).notify_pending).toBeNull();
  });

  it("refuses a bad address without calling Cloudflare", async () => {
    expect((await requestAlertAddress(db, cloudflareBook(c, cf.fetcher), [1], "nope")).ok).toBe(false);
    expect(cf.calls).toEqual([]);
  });

  it("reads extra recipients from a comma separated list", () => {
    expect(splitCc(" A@x.com, b@y.org ,,")).toEqual(["a@x.com", "b@y.org"]);
    expect(splitCc(null)).toEqual([]);
  });
});
