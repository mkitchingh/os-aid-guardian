import { progressOf, publicStatus, pushing } from "./rules";
import type { GuardianEvent, RepoState } from "./state";

export async function saveRepo(db: D1Database, s: RepoState, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, next_check_at, last_check_at, last_upload_at, last_outcome, updated_at, scheduled_at, failure_cause, progress, no_schedule, auto_builds, sync_blocked, token_no_workflow, weekly_note, asap_since, asap_next, asap_nights, check_only, failure_fix, last_no_mac, failure_excerpt, waiting_mac, push_until, email_due_at, email_paused, setup)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31)
       ON CONFLICT (repo_id) DO UPDATE SET
         full_name = excluded.full_name, installation_id = excluded.installation_id, app = excluded.app,
         status = excluded.status, mode = excluded.mode, next_check_at = excluded.next_check_at,
         last_check_at = excluded.last_check_at, last_upload_at = excluded.last_upload_at,
         last_outcome = excluded.last_outcome, updated_at = excluded.updated_at, scheduled_at = excluded.scheduled_at,
         failure_cause = excluded.failure_cause,
         progress = excluded.progress, no_schedule = excluded.no_schedule, auto_builds = excluded.auto_builds, sync_blocked = excluded.sync_blocked, token_no_workflow = excluded.token_no_workflow, weekly_note = excluded.weekly_note,
         asap_since = excluded.asap_since, asap_next = excluded.asap_next, asap_nights = excluded.asap_nights,
         check_only = excluded.check_only, failure_fix = excluded.failure_fix, last_no_mac = excluded.last_no_mac, failure_excerpt = excluded.failure_excerpt, waiting_mac = excluded.waiting_mac, push_until = excluded.push_until,
         email_due_at = excluded.email_due_at, email_paused = excluded.email_paused, setup = excluded.setup`,
    )
    .bind(s.repoId, s.fullName, s.installationId, s.appKey, publicStatus(s), s.mode, s.nextAt, s.lastCheckAt, s.lastUploadAt, s.lastOutcome, now, s.scheduled?.at ?? null, s.phase === "attention" && s.lastOutcome === "build_failed" ? (s.failure?.cause ?? null) : null, progressOf(s, now) ? JSON.stringify(progressOf(s, now)) : null, s.noSchedule ? 1 : 0, s.autoBuilds === false ? 0 : 1, s.syncBlocked ? 1 : 0, s.tokenNoWorkflow ? 1 : 0, s.weeklyNote ? 1 : 0, s.asap?.setAt ?? null, s.asap?.nextAt ?? null, s.asap?.nights ?? null, s.checkOnly ? 1 : 0, s.phase === "attention" && s.lastOutcome === "build_failed" && s.failure?.fix.length ? JSON.stringify(s.failure.fix) : null, s.lastNoMac ?? null, s.phase === "attention" && s.lastOutcome === "build_failed" ? (s.failure?.excerpt ?? null) : null, s.phase === "retry_wait" || (s.phase === "following" && s.run?.mac === false) ? 1 : 0, pushing(s, now) ? s.push!.until : null, s.emailDueAt ?? null, s.noEmail ? 1 : null, setupJson(s))
    .run();
}

// What the person's page shows of setup help (see SetupView in pages.ts), or null when it's off.
function setupJson(s: RepoState): string | null {
  if (!s.setup || s.lastUploadAt) return null;
  const c = s.setup.current;
  return JSON.stringify({ done: s.setup.done, current: c ? { step: c.step, tries: c.tries } : null, last: s.setup.last ?? null });
}

export async function markRemoved(db: D1Database, repoId: number, now: number): Promise<void> {
  await db.prepare("UPDATE repos SET status = 'removed', next_check_at = NULL, updated_at = ?2 WHERE repo_id = ?1").bind(repoId, now).run();
}

// What GitHub's notice would have done, for a repo Guardian found taken off the
// app (or whose whole install is gone) on its own.
export async function markTakenOff(db: D1Database, repoId: number, wholeInstall: number | null, now: number): Promise<void> {
  const stmts = [db.prepare("UPDATE candidates SET state = 'removed', updated_at = ?2 WHERE repo_id = ?1").bind(repoId, now)];
  if (wholeInstall !== null) {
    stmts.push(db.prepare("UPDATE installations SET removed_at = ?2, updated_at = ?2 WHERE installation_id = ?1 AND removed_at IS NULL").bind(wholeInstall, now));
    stmts.push(db.prepare("UPDATE candidates SET state = 'removed', updated_at = ?2 WHERE installation_id = ?1 AND state != 'removed'").bind(wholeInstall, now));
  }
  await db.batch(stmts);
}

export async function addEvents(db: D1Database, repoId: number, events: GuardianEvent[], now: number): Promise<void> {
  if (events.length === 0) return;
  const stmt = db.prepare("INSERT INTO events (repo_id, at, kind, detail, run_url) VALUES (?1, ?2, ?3, ?4, ?5)");
  const wait = db.prepare("INSERT INTO runner_waits (queued_at, hour_utc, dow_utc, wait_s, got_mac) VALUES (?1, ?2, ?3, ?4, ?5)");
  // runner_miss only feeds the Mac-availability data; it isn't shown as an event.
  const stmts = events.filter((e) => e.kind !== "runner_miss").map((e) => stmt.bind(repoId, now, e.kind, e.detail, e.runUrl ?? null));
  for (const e of events) {
    if ((e.kind === "runner_wait" || e.kind === "runner_miss") && e.data)
      stmts.push(wait.bind(e.data.queued_at, e.data.hour_utc, e.data.dow_utc, e.data.wait_s, e.kind === "runner_wait" ? 1 : 0));
  }
  if (!stmts.length) return;
  await db.batch(stmts);
}

export async function setMeta(db: D1Database, entries: Record<string, string | null>): Promise<void> {
  const stmts = Object.entries(entries).map(([k, v]) =>
    v === null
      ? db.prepare("DELETE FROM meta WHERE key = ?1").bind(k)
      : db.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(k, v),
  );
  if (stmts.length) await db.batch(stmts);
}

export async function overdueRepoIds(db: D1Database, before: number): Promise<number[]> {
  const res = await db
    .prepare("SELECT repo_id FROM repos WHERE status NOT IN ('removed', 'paused') AND next_check_at IS NOT NULL AND next_check_at < ?1 ORDER BY next_check_at LIMIT 20")
    .bind(before)
    .all<{ repo_id: number }>();
  return res.results.map((r) => r.repo_id);
}

// Service health with counts only. No repo names, owners or links.
export async function summary(db: D1Database, now: number) {
  const meta = await db.prepare("SELECT key, value FROM meta").all<{ key: string; value: string }>();
  const m = Object.fromEntries(meta.results.map((r) => [r.key, r.value]));
  const counts = await db
    .prepare("SELECT status, COUNT(*) AS n FROM repos WHERE status != 'removed' GROUP BY status")
    .all<{ status: string; n: number }>();
  const by = Object.fromEntries(counts.results.map((r) => [r.status, r.n]));
  const overdue = await db
    .prepare("SELECT COUNT(*) AS n FROM repos WHERE status NOT IN ('removed', 'paused') AND next_check_at < ?1")
    .bind(now - 60 * 60_000)
    .first<{ n: number }>();
  return {
    last_sweep_at: m.last_sweep_at ? Number(m.last_sweep_at) : null,
    last_sweep_ok_at: m.last_sweep_ok_at ? Number(m.last_sweep_ok_at) : null,
    sweep_error: m.sweep_error ?? null,
    repos: {
      total: Object.values(by).reduce((a, b) => a + b, 0),
      protected: by.protected ?? 0,
      building: by.building ?? 0,
      attention: by.attention ?? 0,
      paused: by.paused ?? 0,
    },
    overdue_wakes: overdue?.n ?? 0,
  };
}

// How often builds got a Mac in each hour, over the last three weeks: 48 slots,
// hours 0-23 UTC on weekdays then on weekends. Smoothed so a thin hour doesn't
// look perfect or hopeless. Null until there's enough data to trust.
export interface MacOdds {
  odds: number[];
  samples: number;
}

export async function macOdds(db: D1Database, now: number): Promise<MacOdds | null> {
  const rows = (
    await db
      .prepare("SELECT hour_utc, dow_utc, got_mac, COUNT(*) AS n FROM runner_waits WHERE queued_at >= ?1 GROUP BY hour_utc, dow_utc, got_mac")
      .bind(now - 21 * 86_400_000)
      .all<{ hour_utc: number; dow_utc: number; got_mac: number; n: number }>()
  ).results;
  const got = Array<number>(48).fill(0);
  const tries = Array<number>(48).fill(0);
  let samples = 0;
  for (const r of rows) {
    const slot = (r.dow_utc === 0 || r.dow_utc === 6 ? 24 : 0) + r.hour_utc;
    tries[slot] = (tries[slot] ?? 0) + r.n;
    if (r.got_mac) got[slot] = (got[slot] ?? 0) + r.n;
    samples += r.n;
  }
  if (samples < 30) return null;
  return { odds: got.map((g, i) => (g + 1) / (tries[i]! + 2)), samples };
}
