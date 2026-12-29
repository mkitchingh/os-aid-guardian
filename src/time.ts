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

// The overnight window for builds a person asked for: GitHub's Macs are
// least busy overnight US time. The core is about 1 to 5 AM Central; Guardian
// starts 3 hours before and keeps going 2 hours after. Fixed in UTC, so it
// moves an hour against US clocks with daylight saving time. The hours are an
// admin setting (settings.ts), which sets them here when it's read. The window
// can cross midnight UTC.
let nightStartUtc = 4; // about 10 PM Central
let nightEndUtc = 13; // about 7 AM Central

export function setNightHours(startUtc: number, endUtc: number): void {
  nightStartUtc = startUtc;
  nightEndUtc = endUtc;
}

// Days when GitHub is likely quiet all day, so the overnight pace runs around
// the clock: from the end of one night to the end of the last night, in UTC.
// Christmas Eve 2026 through Sunday Dec 27, while GitHub is short on Macs.
export const ALL_DAY_WINDOWS: [number, number][] = [[Date.parse("2026-12-24T13:00:00Z"), Date.parse("2026-12-28T13:00:00Z")]];

export function inAllDayWindow(t: number): boolean {
  return Boolean(allDay(t));
}

function allDay(t: number): [number, number] | undefined {
  return ALL_DAY_WINDOWS.find(([a, b]) => t >= a && t < b);
}

export function inNight(t: number): boolean {
  return Boolean(allDay(t)) || inRegularNight(t);
}

// The usual overnight hours only, without the all-day holiday windows.
export function inRegularNight(t: number): boolean {
  const h = new Date(t).getUTCHours();
  return nightStartUtc < nightEndUtc ? h >= nightStartUtc && h < nightEndUtc : h >= nightStartUtc || h < nightEndUtc;
}

// The next end of the usual overnight hours (7 AM Central by default) after t.
export function nextMorning(t: number): number {
  const d = new Date(t);
  d.setUTCHours(nightEndUtc, 0, 0, 0);
  return d.getTime() > t ? d.getTime() : d.getTime() + DAY;
}

// When tonight's window starts, or the next one if it's already running or over.
export function nextNightStart(t: number): number {
  const d = new Date(t);
  d.setUTCHours(nightStartUtc, 0, 0, 0);
  let s = d.getTime();
  while (s <= t) s += DAY;
  // An all-day window that opens sooner counts as the next night.
  const sooner = ALL_DAY_WINDOWS.find(([a]) => a > t && a < s);
  return sooner ? sooner[0] : s;
}

// When the window that t falls in ends (t must be inside one).
export function nightEnd(t: number): number {
  const day = allDay(t);
  if (day) return day[1];
  const end = nextMorning(t);
  // A night that runs straight into an all-day window ends when that window does.
  return ALL_DAY_WINDOWS.find(([a]) => a === end)?.[1] ?? end;
}
