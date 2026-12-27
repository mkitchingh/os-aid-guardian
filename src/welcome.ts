// A one-time welcome email for each new person, sent when their alert
// address is confirmed. Keyed by address, so it goes once per person even
// with several apps, and never again after an address change. People who
// signed up long ago and only now confirmed an address don't get it.
import { DAY } from "./time";
import { FROM, welcomeEmail } from "./notify";
import { recordSent } from "./sent";
import { appByKey } from "./apps";

export const WELCOME_WINDOW = 14 * DAY;

export async function sendWelcome(db: D1Database, mail: SendEmail | undefined, repoIds: number[], now = Date.now()): Promise<void> {
  if (!mail || !repoIds.length) return;
  const marks = repoIds.map((_, i) => `?${i + 2}`).join(",");
  const people = (
    await db
      .prepare(
        `SELECT lower(notify_email) AS email, MIN(repo_id) AS repo_id FROM repos
         WHERE repo_id IN (${marks}) AND notify_email IS NOT NULL AND status != 'removed' AND mode = 'live'
           AND COALESCE(check_only, 0) = 0 AND enrolled_at >= ?1
         GROUP BY lower(notify_email)`,
      )
      .bind(now - WELCOME_WINDOW, ...repoIds)
      .all<{ email: string; repo_id: number }>()
  ).results;
  for (const p of people) {
    // Claim the address first, so two requests at once can't both send.
    const claimed = await db.prepare("INSERT INTO welcomed (email, at) VALUES (?1, ?2) ON CONFLICT DO NOTHING RETURNING email").bind(p.email, now).first();
    if (!claimed) continue;
    // Everything Guardian protects for this person, not only the repos that set off this email.
    const apps = (
      await db
        .prepare(`SELECT app, full_name FROM repos WHERE lower(notify_email) = ?1 AND status != 'removed' AND COALESCE(check_only, 0) = 0 ORDER BY full_name`)
        .bind(p.email)
        .all<{ app: string; full_name: string }>()
    ).results.map((r) => `${appByKey(r.app)?.name ?? r.app} (${r.full_name})`);
    const m = welcomeEmail(apps);
    try {
      await mail.send({ from: FROM, to: p.email, subject: m.subject, text: m.text, html: m.html });
      await recordSent(db, { repoId: p.repo_id, to: p.email, kind: "welcome", ...m }, now);
      await db.prepare("INSERT INTO events (repo_id, at, kind, detail) VALUES (?1, ?2, 'emailed', ?3)").bind(p.repo_id, now, `Emailed ${p.email} a welcome.`).run();
    } catch (e) {
      const code = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
      await recordSent(db, { repoId: p.repo_id, to: p.email, kind: "welcome", ...m, error: code }, now);
      // Not sent, so let a later confirmation try again.
      await db.prepare("DELETE FROM welcomed WHERE email = ?1").bind(p.email).run();
    }
  }
}
