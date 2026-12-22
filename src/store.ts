import { progressOf, publicStatus, type GuardianEvent, type RepoState } from "./engine";

export async function saveRepo(db: D1Database, s: RepoState, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, next_check_at, last_check_at, last_upload_at, last_outcome, updated_at, scheduled_at, failure_cause, progress, no_schedule, auto_builds, sync_blocked, token_no_workflow)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
       ON CONFLICT (repo_id) DO UPDATE SET
         full_name = excluded.full_name, installation_id = excluded.installation_id, app = excluded.app,
         status = excluded.status, mode = excluded.mode, next_check_at = excluded.next_check_at,
         last_check_at = excluded.last_check_at, last_upload_at = excluded.last_upload_at,
         last_outcome = excluded.last_outcome, updated_at = excluded.updated_at, scheduled_at = excluded.scheduled_at,
         failure_cause = excluded.failure_cause,
         progress = excluded.progress, no_schedule = excluded.no_schedule, auto_builds = excluded.auto_builds, sync_blocked = excluded.sync_blocked, token_no_workflow = excluded.token_no_workflow`,
    )
    .bind(s.repoId, s.fullName, s.installationId, s.appKey, publicStatus(s), s.mode, s.nextAt, s.lastCheckAt, s.lastUploadAt, s.lastOutcome, now, s.scheduled?.at ?? null, s.phase === "attention" && s.lastOutcome === "build_failed" ? (s.failure?.cause ?? null) : null, progressOf(s) ? JSON.stringify(progressOf(s)) : null, s.noSchedule ? 1 : 0, s.autoBuilds === false ? 0 : 1, s.syncBlocked ? 1 : 0, s.tokenNoWorkflow ? 1 : 0)
    .run();
}

export async function markRemoved(db: D1Database, repoId: number, now: number): Promise<void> {
  await db.prepare("UPDATE repos SET status = 'removed', next_check_at = NULL, updated_at = ?2 WHERE repo_id = ?1").bind(repoId, now).run();
}

export async function addEvents(db: D1Database, repoId: number, events: GuardianEvent[], now: number): Promise<void> {
  if (events.length === 0) return;
  const stmt = db.prepare("INSERT INTO events (repo_id, at, kind, detail, run_url) VALUES (?1, ?2, ?3, ?4, ?5)");
  const wait = db.prepare("INSERT INTO runner_waits (queued_at, hour_utc, dow_utc, wait_s) VALUES (?1, ?2, ?3, ?4)");
  const stmts = events.map((e) => stmt.bind(repoId, now, e.kind, e.detail, e.runUrl ?? null));
  for (const e of events) {
    if (e.kind === "runner_wait" && e.data) stmts.push(wait.bind(e.data.queued_at, e.data.hour_utc, e.data.dow_utc, e.data.wait_s));
  }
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

export async function activeRepoIds(db: D1Database): Promise<number[]> {
  const res = await db.prepare("SELECT repo_id FROM repos WHERE status != 'removed'").all<{ repo_id: number }>();
  return res.results.map((r) => r.repo_id);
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
