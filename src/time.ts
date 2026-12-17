export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface WeeklyTime {
  weekday: number; // 0 = Sunday, UTC
  hour: number;
  minute: number;
}

// How long after the fork's own weekly slot Guardian checks. GitHub keeps
// turning these workflows off, and then the fork's own run never starts, so
// Guardian checks soon after the slot. If the workflow is still on, the
// engine waits for the fork's run instead (see FORK_RUN_GRACE).
export const CHECK_AFTER_SLOT_MIN = 5;
// GitHub can start a scheduled run well after its time. While the workflow is
// on, Guardian gives the fork's own run this long before starting a build.
export const FORK_RUN_GRACE = 2 * HOUR;

export function defaultCheckTime(slot: WeeklyTime): WeeklyTime {
  const total = slot.weekday * 1440 + slot.hour * 60 + slot.minute + CHECK_AFTER_SLOT_MIN;
  const wrapped = ((total % 10080) + 10080) % 10080;
  return { weekday: Math.floor(wrapped / 1440), hour: Math.floor((wrapped % 1440) / 60), minute: wrapped % 60 };
}

// A stable 0 to 10 minute offset per repo, so many repos do not hit GitHub in
// the same minute.
export function repoOffsetMinutes(repoId: number): number {
  let h = 2166136261;
  for (const ch of String(repoId)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 11;
}

// The next weekly occurrence strictly after `after`, including the repo offset.
export function nextWeekly(after: number, t: WeeklyTime, offsetMinutes: number): number {
  const d = new Date(after);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), t.hour, t.minute) + offsetMinutes * MINUTE;
  const dayDiff = (t.weekday - d.getUTCDay() + 7) % 7;
  let candidate = base + dayDiff * DAY;
  while (candidate <= after) candidate += 7 * DAY;
  return candidate;
}

// The most recent weekly occurrence at or before `at` (no repo offset).
export function lastWeekly(at: number, t: WeeklyTime): number {
  const d = new Date(at);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), t.hour, t.minute);
  const dayDiff = (d.getUTCDay() - t.weekday + 7) % 7;
  let candidate = base - dayDiff * DAY;
  while (candidate > at) candidate -= 7 * DAY;
  return candidate;
}

// The fork workflows build monthly when the day of the month is 8 to 14.
export function inMonthlyWindow(at: number): boolean {
  const day = new Date(at).getUTCDate();
  return day >= 8 && day <= 14;
}
