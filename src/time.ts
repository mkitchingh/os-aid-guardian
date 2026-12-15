export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface WeeklyTime {
  weekday: number; // 0 = Sunday, UTC
  hour: number;
  minute: number;
}

// Default check time: two hours after the app's own slot.
export function defaultCheckTime(slot: WeeklyTime): WeeklyTime {
  const total = slot.weekday * 1440 + slot.hour * 60 + slot.minute + 120;
  const wrapped = ((total % 10080) + 10080) % 10080;
  return { weekday: Math.floor(wrapped / 1440), hour: Math.floor((wrapped % 1440) / 60), minute: wrapped % 60 };
}

// A stable 0 to 30 minute offset per repo, so many repos do not hit GitHub in
// the same minute.
export function repoOffsetMinutes(repoId: number): number {
  let h = 2166136261;
  for (const ch of String(repoId)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 31;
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

// The fork workflows build monthly when the day of the month is 8 to 14.
export function inMonthlyWindow(at: number): boolean {
  const day = new Date(at).getUTCDate();
  return day >= 8 && day <= 14;
}
