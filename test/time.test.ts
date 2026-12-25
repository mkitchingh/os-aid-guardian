import { describe, expect, it } from "vitest";
import { APPS, recognize } from "../src/apps";
import { defaultCheckTime, inMonthlyWindow, nextWeekly, repoOffsetMinutes, lastWeekly } from "../src/time";

const utc = (s: string) => Date.parse(s + "Z");

describe("schedule", () => {
  it("checks 5 minutes after each app's own slot", () => {
    const trio = APPS.find((a) => a.key === "trio")!;
    expect(defaultCheckTime(trio.slot)).toEqual({ weekday: 0, hour: 6, minute: 48 });
    const lf = APPS.find((a) => a.key === "loopfollow")!;
    expect(defaultCheckTime(lf.slot)).toEqual({ weekday: 0, hour: 10, minute: 22 });
  });

  it("wraps past midnight into the next day", () => {
    expect(defaultCheckTime({ weekday: 6, hour: 23, minute: 58 })).toEqual({ weekday: 0, hour: 0, minute: 3 });
  });

  it("finds the most recent slot", () => {
    const t = { weekday: 0, hour: 6, minute: 43 };
    expect(lastWeekly(utc("2026-12-20T06:48:00"), t)).toBe(utc("2026-12-20T06:43:00"));
    expect(lastWeekly(utc("2026-12-20T06:40:00"), t)).toBe(utc("2026-12-13T06:43:00"));
    expect(lastWeekly(utc("2026-12-17T12:00:00"), t)).toBe(utc("2026-12-13T06:43:00"));
  });

  it("finds the next Sunday slot strictly after now", () => {
    const t = { weekday: 0, hour: 8, minute: 43 };
    // Tuesday Dec 15 2026 -> Sunday Dec 20
    expect(nextWeekly(utc("2026-12-15T21:00:00"), t, 0)).toBe(utc("2026-12-20T08:43:00"));
    // Exactly at the slot -> the following week
    expect(nextWeekly(utc("2026-12-20T08:43:00"), t, 0)).toBe(utc("2026-12-27T08:43:00"));
    // Same Sunday, before the slot
    expect(nextWeekly(utc("2026-12-20T07:00:00"), t, 0)).toBe(utc("2026-12-20T08:43:00"));
    // With an offset
    expect(nextWeekly(utc("2026-12-15T21:00:00"), t, 17)).toBe(utc("2026-12-20T09:00:00"));
  });

  it("gives each repo a stable offset of 0 to 10 minutes", () => {
    const seen = new Set<number>();
    for (let id = 1000; id < 1200; id++) {
      const o = repoOffsetMinutes(id);
      expect(o).toBeGreaterThanOrEqual(0);
      expect(o).toBeLessThanOrEqual(10);
      expect(repoOffsetMinutes(id)).toBe(o);
      seen.add(o);
    }
    expect(seen.size).toBe(11);
  });

  it("matches the forks' monthly window of days 8 to 14", () => {
    expect(inMonthlyWindow(utc("2027-01-07T12:00:00"))).toBe(false);
    expect(inMonthlyWindow(utc("2027-01-08T00:00:00"))).toBe(true);
    expect(inMonthlyWindow(utc("2027-01-10T08:43:00"))).toBe(true);
    expect(inMonthlyWindow(utc("2027-01-14T23:59:00"))).toBe(true);
    expect(inMonthlyWindow(utc("2027-01-15T00:00:00"))).toBe(false);
  });
});

describe("app recognition", () => {
  it("recognizes forks by the upstream repo ID", () => {
    expect(recognize({ source: { id: 766196692 } })?.key).toBe("trio");
    expect(recognize({ parent: { id: 197956863 } })?.key).toBe("loop");
    expect(recognize({ source: { id: 269483437 }, parent: { id: 5 } })?.key).toBe("loopfollow");
    expect(recognize({ source: { id: 593427042 } })?.key).toBe("loopcaregiver");
    expect(recognize({ source: { id: 42 } })).toBeUndefined();
    expect(recognize({})).toBeUndefined();
  });
});

describe("nextMorning", () => {
  it("is the next 7 AM Central (13:00 UTC) after the time given", async () => {
    const { nextMorning } = await import("../src/time");
    const u = (s: string) => Date.parse(s + "Z");
    expect(nextMorning(u("2026-12-25T00:10:00"))).toBe(u("2026-12-25T13:00:00"));
    expect(nextMorning(u("2026-12-25T12:59:00"))).toBe(u("2026-12-25T13:00:00"));
    expect(nextMorning(u("2026-12-25T13:00:00"))).toBe(u("2026-12-26T13:00:00"));
  });
});
