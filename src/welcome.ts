// A one-time welcome email for each new person. When their alert address is
// confirmed it is queued, then sent about 20 minutes later (Cloudflare can
// refuse an address for a little while after it's confirmed) and retried
// hourly if it fails. Keyed by address, so it goes once per person even with
// several apps. People who signed up long ago and only now confirmed an
// address don't get it.
import { DAY, HOUR, MINUTE } from "./time";
import { FROM, welcomeEmail } from "./notify";
import { recordSent } from "./sent";
import { appByKey } from "./apps";
import { settings } from "./settings";
import type { Sender } from "./book";

export const WELCOME_WINDOW = 14 * DAY;
export const WELCOME_DELAY = 20 * MINUTE;
export const WELCOME_RETRY = HOUR;
export const WELCOME_TRIES = 6;

const ELIGIBLE = "status != 'removed' AND mode = 'live' AND COALESCE(check_only, 0) = 0";

// Queue a welcome for each new person among these repos.
export async function queueWelcome(db: D1Database, repoIds: number[], now = Date.now()): Promise<void> {
  if (!repoIds.length || !settings().welcomeEmails) return;
  const marks = repoIds.map((_, i) => `?${i + 3}`).join(",");
  await db
    .prepare(
      `INSERT OR IGNORE INTO welcomed (email, at, due_at, sent, tries)
       SELECT DISTINCT lower(notify_email), ?1, ?1 + ${WELCOME_DELAY}, 0, 0 FROM repos
       WHERE repo_id IN (${marks}) AND notify_email IS NOT NULL AND ${ELIGIBLE} AND enrolled_at >= ?2`,
    )
    .bind(now, now - WELCOME_WINDOW, ...repoIds)
    .run();
}

// Send every queued welcome that is due.
// Welcomes queued too long ago, say while welcome emails were off, aren't sent late.
export async function sendDueWelcomes(db: D1Database, mail: Sender | undefined, now = Date.now()): Promise<void> {
  if (!mail || !settings().welcomeEmails) return;
  const due = (
    await db
      .prepare("SELECT email, due_at FROM welcomed WHERE sent = 0 AND due_at <= ?1 AND tries < ?2 AND at >= ?3 ORDER BY due_at LIMIT 20")
      .bind(now, WELCOME_TRIES, now - WELCOME_WINDOW)
      .all<{ email: string; due_at: number }>()
  ).results;
  for (const w of due) {
    // Claim it first by pushing the next try out, so two runs at once can't both send.
    const claimed = await db
      .prepare("UPDATE welcomed SET due_at = ?3, tries = tries + 1 WHERE email = ?1 AND due_at = ?2 AND sent = 0 RETURNING email")
      .bind(w.email, w.due_at, now + WELCOME_RETRY)
      .first();
    if (!claimed) continue;
    // Everything Guardian protects for this person right now.
    const repos = (
      await db.prepare(`SELECT repo_id, app, full_name FROM repos WHERE lower(notify_email) = ?1 AND ${ELIGIBLE} ORDER BY full_name`).bind(w.email).all<{ repo_id: number; app: string; full_name: string }>()
    ).results;
    if (!repos.length) {
      // Nothing to welcome them to any more, for example they removed Guardian.
      await db.prepare("DELETE FROM welcomed WHERE email = ?1").bind(w.email).run();
      continue;
    }
    const m = welcomeEmail(repos.map((r) => `${appByKey(r.app)?.name ?? r.app} (${r.full_name})`));
    const repoId = repos[0]!.repo_id;
    try {
      await mail.send({ from: FROM, to: w.email, subject: m.subject, text: m.text, html: m.html });
      await db.prepare("UPDATE welcomed SET sent = 1 WHERE email = ?1").bind(w.email).run();
      await recordSent(db, { repoId, to: w.email, kind: "welcome", ...m }, now);
      await db.prepare("INSERT INTO events (repo_id, at, kind, detail) VALUES (?1, ?2, 'emailed', ?3)").bind(repoId, now, `Emailed ${w.email} a welcome.`).run();
    } catch (e) {
      const code = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
      await recordSent(db, { repoId, to: w.email, kind: "welcome", ...m, error: code }, now);
    }
  }
}
