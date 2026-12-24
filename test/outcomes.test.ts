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
