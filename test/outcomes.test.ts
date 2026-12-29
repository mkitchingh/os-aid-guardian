import { describe, expect, it } from "vitest";
import { BUILD_CAN_FIX, BUILD_ON_CHECK, FIXED_BY_A_BUILD, HEALTHY, OUTCOMES, PROBLEM_OUTCOMES } from "../src/outcomes";

const sorted = (s: Set<string>) => [...s].sort();

describe("the outcome table", () => {
  it("gives the same sets the separate lists used to", () => {
    expect(sorted(FIXED_BY_A_BUILD)).toEqual(["build_failed", "dispatch_unconfirmed", "expiry_warning", "runner_retries_exhausted", "stuck"]);
    expect(sorted(BUILD_ON_CHECK)).toEqual(["build_failed", "dispatch_unconfirmed", "expiring_retrying", "expiry_warning", "runner_retries_exhausted", "stuck"]);
    expect(sorted(BUILD_CAN_FIX)).toEqual(["asap_waiting", "building", "built", "enrolled", "expiring_retrying", "expiry_warning", "not_due", "runner_retries_exhausted"]);
    expect(sorted(HEALTHY)).toEqual(["building", "built", "enrolled", "not_due", "would_dispatch"]);
  });

  it("never calls one outcome both healthy and a problem", () => {
    for (const [k, r] of Object.entries(OUTCOMES)) expect(r.healthy && r.problem, k).toBe(false);
    for (const k of FIXED_BY_A_BUILD) expect(PROBLEM_OUTCOMES.has(k), k).toBe(true);
    for (const k of BUILD_ON_CHECK) expect(PROBLEM_OUTCOMES.has(k), k).toBe(true);
  });
});

describe("every outcome is covered everywhere", () => {
  it("lists every outcome the code can set", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const set = new Set<string>();
    for (const f of readdirSync("src")) {
      const src = readFileSync(`src/${f}`, "utf8");
      for (const m of src.matchAll(/lastOutcome = "([a-z_]+)"/g)) set.add(m[1]!);
      for (const m of src.matchAll(/attention\(s, "([a-z_]+)"/g)) set.add(m[1]!);
    }
    expect(set.size).toBeGreaterThan(10);
    for (const k of set) expect(OUTCOMES[k], `${k} is missing from OUTCOMES in src/outcomes.ts`).toBeDefined();
    // Every attention(...) outcome is a problem.
    for (const f of readdirSync("src")) {
      for (const m of readFileSync(`src/${f}`, "utf8").matchAll(/attention\(s, "([a-z_]+)"/g)) expect(OUTCOMES[m[1]!]!.problem, m[1]).toBe(true);
    }
  });

  it("explains every problem on the person's page, the admin page and in an email", async () => {
    const { PROBLEMS: page } = await import("../src/pages");
    const { PROBLEMS: admin } = await import("../src/admin");
    const { renderEmail } = await import("../src/notify");
    const { initialState } = await import("../src/state");
    const { APPS } = await import("../src/apps");
    const now = Date.parse("2027-01-10T15:00:00Z");
    const s = initialState({ repoId: 1, fullName: "o/Trio", installationId: 1, app: APPS[0]!, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now });
    const fallback = renderEmail("no_such_outcome", s, now).subject;
    for (const k of PROBLEM_OUTCOMES) {
      expect(page[k], `pages.ts PROBLEMS lacks ${k}`).toBeTruthy();
      expect(admin[k], `admin.ts PROBLEMS lacks ${k}`).toBeTruthy();
      // "config" (an app Guardian doesn't know) can't happen for a real repo: the generic email is enough.
      if (k !== "config" && !OUTCOMES[k]!.quiet) expect(renderEmail(k, { ...s, phase: "attention", lastOutcome: k }, now).subject, `notify.ts has no email for ${k}`).not.toBe(fallback);
    }
  });
});
