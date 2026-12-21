// A copy of every email Guardian sends, so the admin can read exactly what went out.

export const KEEP_SENT_DAYS = 90;

export interface SentEmail {
  repoId: number | null;
  to: string;
  kind: string;
  subject: string;
  text: string;
  html?: string | null;
  error?: string | null;
}

export interface SentRow {
  id: number;
  repo_id: number | null;
  at: number;
  to_addr: string;
  kind: string;
  subject: string;
  text: string;
  html: string | null;
  error: string | null;
  full_name?: string | null;
}

// Never lets a logging problem stop an email from being sent.
export async function recordSent(db: D1Database, e: SentEmail, now = Date.now()): Promise<void> {
  await db
    .prepare("INSERT INTO sent_emails (repo_id, at, to_addr, kind, subject, text, html, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
    .bind(e.repoId, now, e.to, e.kind, e.subject, e.text, e.html ?? null, e.error ?? null)
    .run()
    .catch((err) => console.log(JSON.stringify({ msg: "could not record sent email", error: String(err) })));
}

export async function pruneSent(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare("DELETE FROM sent_emails WHERE at < ?1").bind(now - KEEP_SENT_DAYS * 86_400_000).run();
}

export async function listSent(db: D1Database, repoId: number | null, limit: number, offset: number): Promise<{ rows: SentRow[]; total: number }> {
  const where = repoId === null ? "" : "WHERE s.repo_id = ?3";
  const binds: unknown[] = [limit, offset, ...(repoId === null ? [] : [repoId])];
  const rows = (
    await db
      .prepare(`SELECT s.id, s.repo_id, s.at, s.to_addr, s.kind, s.subject, '' AS text, NULL AS html, s.error, r.full_name FROM sent_emails s LEFT JOIN repos r ON r.repo_id = s.repo_id ${where} ORDER BY s.id DESC LIMIT ?1 OFFSET ?2`)
      .bind(...binds)
      .all<SentRow>()
  ).results;
  const total =
    (await db
      .prepare(`SELECT COUNT(*) AS n FROM sent_emails s ${repoId === null ? "" : "WHERE s.repo_id = ?1"}`)
      .bind(...(repoId === null ? [] : [repoId]))
      .first<{ n: number }>())?.n ?? 0;
  return { rows, total };
}

export async function getSent(db: D1Database, id: number): Promise<SentRow | null> {
  return db
    .prepare("SELECT s.*, r.full_name FROM sent_emails s LEFT JOIN repos r ON r.repo_id = s.repo_id WHERE s.id = ?1")
    .bind(id)
    .first<SentRow>();
}
