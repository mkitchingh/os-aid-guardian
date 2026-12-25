// Guardian's timing and retry rules, as pure functions of a repo's state and
// the time: when to try again, how hard, when to stop, and what the person's
// page shows. The engine applies them; nothing here talks to GitHub.

import type { AppConfig } from "./apps";
import { daysLeft, MANUAL_RETRY_DELAYS_MIN, RETRY_DELAYS_MIN } from "./decide";
import { BUILD_CAN_FIX } from "./outcomes";
import type { RepoState, TrackedRun } from "./state";
import type { MacOdds } from "./store";
import { DAY, defaultCheckTime, HOUR, inAllDayWindow, inNight, inRegularNight, MINUTE, nextNightStart, nextWeekly, nightEnd, repoOffsetMinutes } from "./time";

// ---------- Builds that get no Mac ----------

// How long Guardian waits before restarting a build that got no Mac, in the
// overnight window. A random wait in a range, so restarts across many repos
// don't all land at the same moment and don't look like a bot hammering GitHub.
export const NIGHT_GAP_MIN: [number, number] = [8, 12];
// Daytime inside an all-day holiday window: slower still.
export const HOLIDAY_DAY_GAP_MIN: [number, number] = [15, 25];
// Back-to-back tries you asked for on one repo: still a random wait, but short.
export const PUSH_GAP_MIN: [number, number] = [1, 3];
// At most this many restarts Guardian makes for one repo in any 24 hours.
export const DAILY_RESTART_CAP = 60;
// GitHub restarts one run at most 50 times. From this attempt on, the build
// carries on in a new run instead, a little short of the limit.
export const RUN_ATTEMPT_LIMIT = 48;

// Back-to-back tries are on for this repo.
export function pushing(s: RepoState, now: number): boolean {
  return Boolean(s.push && now < s.push.until);
}

export function noMacGap(now: number, rand: () => number = Math.random, push = false): number {
  const [lo, hi] = push ? PUSH_GAP_MIN : inRegularNight(now) ? NIGHT_GAP_MIN : HOLIDAY_DAY_GAP_MIN;
  return Math.round((lo + (hi - lo) * rand()) * MINUTE);
}

// When the repo may be restarted again under the daily cap, or null if now is fine.
export function capWait(s: RepoState, now: number): number | null {
  const recent = (s.restarts ?? []).filter((t) => t > now - DAY);
  s.restarts = recent;
  if (recent.length < DAILY_RESTART_CAP) return null;
  return recent[recent.length - DAILY_RESTART_CAP]! + DAY;
}

// How many nights of tries a build the person asked for gets before Guardian stops.
export const ASAP_MAX_NIGHTS = 14;
// GitHub gives up on a run that gets no Mac after about 15 minutes. A try that
// can't finish before the window ends waits for the next night.
export const ASAP_TRY_LENGTH = 20 * MINUTE;

// How close to expiry an app has to be for Guardian to push harder: the longer
// retry ladder for every build, and another round of tries within a few hours
// when a round runs out, instead of waiting for the next weekly check.
export const EXPIRING_SOON_DAYS = 10;

// How long a newly protected repo has to get an alert address before Guardian
// pauses it.
export const EMAIL_GRACE_DAYS = 7;

export function nearExpiry(s: RepoState, now: number): boolean {
  const left = s.lastUploadAt === null ? null : daysLeft(s.lastUploadAt, now);
  return left !== null && left <= EXPIRING_SOON_DAYS && left > -14;
}

// Minutes between attempts. Builds someone scheduled or started with a button,
// and any build for an app close to expiry, get the longer ladder.
export function retryDelays(s: RepoState, r: { manual?: boolean; asked?: boolean }, now: number): number[] {
  return r.manual || r.asked || nearExpiry(s, now) ? MANUAL_RETRY_DELAYS_MIN : RETRY_DELAYS_MIN;
}

// When the next round starts. With enough data, the earliest hour 1 to 4 hours
// from now whose odds of getting a Mac are close to the best in that window.
// Without it, 1 hour from now.
export function nextTryAt(now: number, mac?: MacOdds | null): number {
  if (!mac) return now + HOUR;
  const hours = [1, 2, 3, 4];
  const slot = (t: number) => {
    const d = new Date(t);
    return (d.getUTCDay() === 0 || d.getUTCDay() === 6 ? 24 : 0) + d.getUTCHours();
  };
  const odds = hours.map((h) => mac.odds[slot(now + h * HOUR)] ?? 0);
  const best = Math.max(...odds);
  return now + hours[odds.findIndex((o) => o >= best * 0.85)]! * HOUR;
}

// Every build Guardian follows gets the overnight pace of Build as soon as
// possible: during the overnight window, when a try gets no Mac, the next
// starts 8 to 12 minutes later instead of following the slower ladder. Overnight,
// US time, is when GitHub most often has a Mac free.
export function nightRush(s: RepoState, r: { asap?: boolean; othersRetry?: boolean }, now: number): boolean {
  return !r.asap && !r.othersRetry && inNight(now) && now + ASAP_TRY_LENGTH <= nightEnd(now);
}

// What happens after a try that got no Mac, for a build nobody else is
// restarting. gap is the random wait for the overnight pace (noMacGap).
//   asap_soon:       the build the person asked for: next try in a few minutes
//   asap_night_over: the same, but no try fits before the window ends
//   soon:            any other build at night: the overnight pace
//   ladder:          in the day: the next step of the slower ladder
//   ladder_done:     in the day, and the ladder ran out
export type NoMacPlan =
  | { kind: "asap_soon"; at: number }
  | { kind: "asap_night_over" }
  | { kind: "soon"; at: number }
  | { kind: "ladder"; at: number; minutes: number }
  | { kind: "ladder_done" };

export function planNoMac(s: RepoState, r: TrackedRun, now: number, gap: number): NoMacPlan {
  if (pushing(s, now) && !r.othersRetry) return { kind: "soon", at: now + gap };
  if (r.asap && s.asap && !r.othersRetry) {
    return inNight(now) && now + gap + ASAP_TRY_LENGTH <= nightEnd(now) ? { kind: "asap_soon", at: now + gap } : { kind: "asap_night_over" };
  }
  if (nightRush(s, r, now)) return { kind: "soon", at: now + gap };
  const delays = retryDelays(s, r, now);
  if (r.retries >= delays.length) return { kind: "ladder_done" };
  return { kind: "ladder", at: now + delays[r.retries]! * MINUTE, minutes: delays[r.retries]! };
}

// ---------- What the person asked for ----------

// A build the person asked for. Starts tonight's tries now if the window is
// open, otherwise waits for it.
export function requestAsap(s: RepoState, now: number): boolean {
  if (s.asap) return false;
  s.asap = { setAt: now, nextAt: firstAsapTry(now), nights: 0, tries: 0, tonight: 0 };
  return true;
}

// The person asked for a build ASAP while Guardian was already following or
// retrying one: that build counts as their first try. One waiting to retry
// tries again now if tonight's window is open.
export function adoptForAsap(s: RepoState, now: number): void {
  if (!s.run || !s.asap) return;
  s.run.asap = true;
  s.asap.tries = Math.max(s.asap.tries, 1);
  s.asap.tonight = inNight(now) ? Math.max(s.asap.tonight, 1) : s.asap.tonight;
  if (s.phase === "retry_wait" && inNight(now) && now + ASAP_TRY_LENGTH <= nightEnd(now)) {
    s.run.retryAt = Math.min(s.run.retryAt ?? now, now);
    s.nextAt = s.run.retryAt;
  }
}

// Right away if tonight's window is open and a try still fits, otherwise when it opens.
export function firstAsapTry(now: number): number {
  return inNight(now) && now + ASAP_TRY_LENGTH <= nightEnd(now) ? now : nextNightStart(now);
}

// Builds people scheduled for a time of their choosing become builds as soon
// as possible: Guardian now picks the hours that have a chance.
export function migrateScheduled(s: RepoState, now: number): boolean {
  if (!s.scheduled || s.scheduled.auto) return false;
  if (!s.asap) s.asap = { setAt: s.scheduled.setAt, nextAt: firstAsapTry(now), nights: 0, tries: 0, tonight: 0 };
  s.scheduled = undefined;
  if (s.phase !== "following" && s.phase !== "retry_wait") s.nextAt = Math.min(s.nextAt, s.asap.nextAt);
  return true;
}

// ---------- When to wake, and what to start on its own ----------

// The next time this repo needs to wake: its weekly check, or a build it is
// waiting to start if that comes first.
export function nextWake(s: RepoState, now: number): number {
  const weekly = nextWeekly(now, s.check, s.offsetMinutes);
  let at = s.scheduled ? Math.min(weekly, Math.max(s.scheduled.at, now)) : weekly;
  if (s.asap) at = Math.min(at, Math.max(s.asap.nextAt, now));
  if (wantsAddIds(s)) at = Math.min(at, Math.max(addIdsAt(s), now));
  return at;
}

// A build failed for want of identifiers that only the Add Identifiers action
// creates, and Guardian hasn't finished running that action for this failure.
export function wantsAddIds(s: RepoState): boolean {
  if (s.paused || s.checkOnly || s.phase !== "attention" || s.lastOutcome !== "build_failed" || !s.failure?.addIds) return false;
  return s.addIds?.forRun !== s.failure.runUrl || !s.addIds.result;
}

// When Guardian next acts on it: now for a failure it hasn't started on.
export function addIdsAt(s: RepoState): number {
  return s.addIds && s.addIds.forRun === s.failure?.runUrl ? s.addIds.nextAt : 0;
}

// Sets Guardian's next try to now when the app is close to expiry (or expired
// in the last two weeks) and nothing is building or waiting to.
export function startExpiringTries(s: RepoState, now: number): boolean {
  if (s.paused || s.checkOnly || s.mode === "dry" || s.autoBuilds === false) return false;
  if (!nearExpiry(s, now) || s.run || s.scheduled || s.asap) return false;
  if (s.phase === "following" || s.phase === "retry_wait") return false;
  if (s.phase === "attention" && !BUILD_CAN_FIX.has(s.lastOutcome ?? "")) return false;
  s.scheduled = { at: now, setAt: now, auto: true };
  s.nextAt = Math.min(s.nextAt, now);
  return true;
}

// During an all-day window (a quiet holiday at GitHub), a build that got no
// Mac overnight is tried again now instead of waiting for tonight or Sunday:
// Build as soon as possible's next try moves up, and a repo whose retries ran
// out gets another round. Returns what changed, for the log.
export function holidayRetry(s: RepoState, now: number): string | null {
  if (s.paused || s.checkOnly || s.mode === "dry" || !inAllDayWindow(now)) return null;
  if (s.asap && !s.run && s.asap.nextAt > now) {
    s.asap.nextAt = now;
    s.nextAt = Math.min(s.nextAt, now);
    return "GitHub is likely quiet today, so Guardian keeps trying your build through the day instead of waiting for tonight.";
  }
  if (s.phase === "attention" && (s.lastOutcome === "runner_retries_exhausted" || s.lastOutcome === "expiring_retrying") && !s.run && !s.scheduled && !s.asap) {
    s.scheduled = { at: now, setAt: now, auto: true, reason: "no_mac_overnight" };
    s.nextAt = Math.min(s.nextAt, now);
    return "GitHub is likely quiet today, so Guardian is trying your build again now instead of waiting for the next check.";
  }
  return null;
}

// Leaves nothing for a check-only repo's timer to act on: no build to follow
// or retry, no build it asked for, no extra tries. Only the weekly look.
export function holdForCheck(s: RepoState, now: number): RepoState {
  s.checkOnly = true;
  if (s.run) {
    s.run = undefined;
    if (s.phase === "following" || s.phase === "retry_wait") {
      s.phase = "idle";
      s.lastOutcome = "building";
    }
  }
  s.asap = undefined;
  s.scheduled = undefined;
  s.nextAt = nextWeekly(now, s.check, s.offsetMinutes);
  return s;
}

// Keeps a repo's weekly check time in step with the current rules, so a
// change to when Guardian checks applies to repos already enrolled. A check
// that is already due is left alone, so it still runs this wake.
export function refreshSchedule(s: RepoState, app: AppConfig, now: number): boolean {
  const check = defaultCheckTime(app.slot);
  const offset = repoOffsetMinutes(s.repoId);
  const same = s.check.weekday === check.weekday && s.check.hour === check.hour && s.check.minute === check.minute && s.offsetMinutes === offset;
  if (same) return false;
  s.check = check;
  s.offsetMinutes = offset;
  if ((s.phase === "idle" || s.phase === "attention") && now < s.nextAt - MINUTE) s.nextAt = nextWake(s, now);
  return true;
}

// ---------- What the person's page shows ----------

export interface Progress {
  state: "running" | "waiting_retry";
  attempt: number; // 1 for the first try
  attempts: number; // most attempts Guardian will make
  retryAt?: number; // when the next attempt starts
  giveUpBy?: number; // roughly when Guardian stops retrying
}

// Where the current build stands, for the person's page.
export function progressOf(s: RepoState, now = Date.now()): Progress | null {
  const r = s.run;
  if (!r || (s.phase !== "following" && s.phase !== "retry_wait")) return null;
  if (r.asap || nightRush(s, r, now) || pushing(s, now)) return null; // no fixed number of tries overnight or back to back
  const delays = retryDelays(s, r, now);
  const attempts = delays.length + 1;
  if (r.retries + 1 > attempts) return null; // past the ladder after a night of 5-minute tries
  if (s.phase === "retry_wait" && r.retryAt) {
    const later = delays.slice(r.retries + 1).reduce((a, b) => a + b, 0);
    return { state: "waiting_retry", attempt: r.retries + 1, attempts, retryAt: r.retryAt, giveUpBy: r.retryAt + later * MINUTE };
  }
  return { state: "running", attempt: r.retries + 1, attempts };
}

export function publicStatus(s: RepoState): "protected" | "building" | "attention" | "paused" {
  if (s.paused) return "paused";
  if (s.phase === "attention") return "attention";
  if (s.phase === "following" || s.phase === "retry_wait") return "building";
  return "protected";
}
