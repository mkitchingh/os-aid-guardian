import { describe, expect, it } from "vitest";
import { gate, REFUSED_RETRY_MS, SETTLE_MS, updateBlocked } from "../src/mailgate";

const now = Date.parse("2026-12-23T03:00:00Z");
const MIN = 60_000;
const verified = (entries: [string, number | null][]) => new Map(entries);

describe("which addresses an email can go to", () => {
  it("sends to an address verified long ago", () => {
    const g = gate(["a@x.com"], verified([["a@x.com", now - 30 * 86400_000]]), {}, "k", now);
    expect(g).toEqual({ ready: ["a@x.com"], unverified: [], retryAt: null });
  });

  it("holds back an address verified a minute ago, and wakes when it has settled", () => {
    // What happened to vincentkoeter: emailed about a minute after verifying, and refused.
    const at = now - 1 * MIN;
    const g = gate(["v@me.com"], verified([["v@me.com", at]]), {}, "k", now);
    expect(g.ready).toEqual([]);
    expect(g.retryAt).toBe(at + SETTLE_MS);
  });

  it("sends once the settle time has passed", () => {
    const g = gate(["v@me.com"], verified([["v@me.com", now - SETTLE_MS]]), {}, "k", now);
    expect(g.ready).toEqual(["v@me.com"]);
  });

  it("never sends to an address that isn't verified, or isn't in Cloudflare at all", () => {
    const g = gate(["pending@x.com", "missing@x.com"], verified([["pending@x.com", null]]), {}, "k", now);
    expect(g.ready).toEqual([]);
    expect(g.unverified).toEqual(["missing@x.com", "pending@x.com"]);
    expect(g.retryAt).toBeNull(); // the sweep sends it once Cloudflare says it's verified
  });

  it("sends to the ready address and holds the others", () => {
    const g = gate(
      ["a@x.com", "fresh@x.com", "pending@x.com"],
      verified([["a@x.com", now - 86400_000], ["fresh@x.com", now - 2 * MIN], ["pending@x.com", null]]),
      {},
      "k",
      now,
    );
    expect(g.ready).toEqual(["a@x.com"]);
    expect(g.unverified).toEqual(["pending@x.com"]);
    expect(g.retryAt).toBe(now - 2 * MIN + SETTLE_MS);
  });

  it("sends as before when Cloudflare can't be asked", () => {
    const g = gate(["a@x.com", "b@x.com"], null, {}, "k", now);
    expect(g.ready).toEqual(["a@x.com", "b@x.com"]);
  });

  it("holds an address refused for this email until the wait is over", () => {
    const blocked = { "v@me.com": { key: "k", until: now + 20 * MIN } };
    const g = gate(["v@me.com"], verified([["v@me.com", now - 86400_000]]), blocked, "k", now);
    expect(g.ready).toEqual([]);
    expect(g.retryAt).toBe(now + 20 * MIN);
    // Once the wait is over it's tried again.
    expect(gate(["v@me.com"], verified([["v@me.com", now - 86400_000]]), blocked, "k", now + 20 * MIN).ready).toEqual(["v@me.com"]);
  });

  it("doesn't hold a different email because an earlier one was refused", () => {
    const blocked = { "v@me.com": { key: "old", until: now + 20 * MIN } };
    expect(gate(["v@me.com"], null, blocked, "new", now).ready).toEqual(["v@me.com"]);
  });
});

describe("remembering refused addresses", () => {
  it("records a refusal for an hour and drops expired ones", () => {
    const before = { "old@x.com": { key: "k0", until: now - 1 } };
    const after = updateBlocked(before, ["v@me.com"], "k", now);
    expect(after).toEqual({ "v@me.com": { key: "k", until: now + REFUSED_RETRY_MS } });
  });

  it("keeps a refusal that hasn't expired", () => {
    const before = { "v@me.com": { key: "k", until: now + 5 * MIN } };
    expect(updateBlocked(before, [], "k", now)).toEqual(before);
  });
});
