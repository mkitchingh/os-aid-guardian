// Where Guardian's email goes out, and which alert addresses it may email.
//
// Two ways, picked on the admin Settings page:
//   Cloudflare: the send_email binding. It only delivers to addresses
//     verified in the Cloudflare account (200 at most), and Cloudflare sends
//     the person the link that verifies one.
//   Amazon SES: any address. Guardian confirms each one itself, with a link
//     in its own email, and skips addresses SES has stopped sending to
//     because they bounced or were marked as spam.
// If SES is picked but its keys aren't set, Guardian keeps using Cloudflare.
import { cfConfig, deleteDestination, DESTINATION_LIMIT, ensureDestination, listDestinations, type CfConfig } from "./alerts";
import { FROM, SITE, confirmEmail } from "./notify";
import { recordSent } from "./sent";
import { seal, sessionKey, unseal } from "./session";
import { settings } from "./settings";
import { listSuppressed, sesConfig, SesError, sesSend, type Outgoing } from "./ses";
import { SETTLE_MS } from "./mailgate";

type Fetcher = typeof fetch;

export interface MailEnv {
  DB: D1Database;
  EMAIL?: SendEmail;
  CF_ACCOUNT_ID?: string;
  CF_EMAIL_TOKEN?: string;
  SES_ACCESS_KEY_ID?: string;
  SES_SECRET_ACCESS_KEY?: string;
  SES_REGION?: string;
  GITHUB_APP_PRIVATE_KEY: string;
}

export interface Sender {
  send(m: Outgoing): Promise<unknown>;
}

export interface Entry {
  email: string;
  verified: number | null; // when it was confirmed, or null while waiting
}

export interface AddressBook {
  kind: "cloudflare" | "ses";
  limit: number | null; // most addresses it can hold, if there is a limit
  settleMs: number; // wait this long after confirming before emailing it
  list(): Promise<Entry[]>;
  // Adds the address and asks the person to confirm it, or returns it if it's there.
  add(email: string): Promise<Entry>;
  // Takes it off. Returns false if it wasn't there.
  remove(email: string): Promise<boolean>;
}

// True when email goes through Amazon SES right now.
export function usingSes(env: MailEnv): boolean {
  return settings().emailProvider === "ses" && sesConfig(env) !== null;
}

// What sends Guardian's email, or undefined if nothing can.
export function mailer(env: MailEnv, fetcher: Fetcher = fetch): Sender | undefined {
  const c = usingSes(env) ? sesConfig(env) : null;
  if (!c) return env.EMAIL;
  return {
    async send(m) {
      if (await isSuppressed(env.DB, m.to)) throw Object.assign(new Error("E_RECIPIENT_SUPPRESSED"), { code: "E_RECIPIENT_SUPPRESSED" });
      try {
        return await sesSend(c, m, fetcher);
      } catch (e) {
        if (e instanceof SesError) throw Object.assign(new Error(e.message), { code: `SES_${e.code}` });
        throw e;
      }
    },
  };
}

// The alert addresses Guardian may email, or null if it can't manage them.
export function addressBook(env: MailEnv, fetcher: Fetcher = fetch): AddressBook | null {
  if (usingSes(env)) return sesBook(env, fetcher);
  const cf = cfConfig(env);
  return cf ? cloudflareBook(cf, fetcher) : null;
}

// Cloudflare gives the verified time as text. One that doesn't parse still
// counts as verified (1 = long settled).
const cfTime = (v: string | null) => (v ? Date.parse(v) || 1 : null);

export function cloudflareBook(cf: CfConfig, fetcher: Fetcher): AddressBook {
  let tags = new Map<string, string>();
  const list = async () => {
    const d = await listDestinations(cf, fetcher);
    tags = new Map(d.map((x) => [x.email, x.tag]));
    return d.map((x) => ({ email: x.email, verified: cfTime(x.verified) }));
  };
  return {
    kind: "cloudflare",
    limit: DESTINATION_LIMIT,
    settleMs: SETTLE_MS,
    list,
    async add(email) {
      const d = await ensureDestination(cf, email, fetcher);
      return { email: d.email, verified: cfTime(d.verified) };
    },
    async remove(email) {
      if (!tags.has(email)) await list();
      const tag = tags.get(email);
      if (!tag) return false;
      await deleteDestination(cf, tag, fetcher);
      tags.delete(email);
      return true;
    },
  };
}

// A new confirmation email goes out at most this often per address.
export const RESEND_MS = 10 * 60_000;
const LINK_DAYS = 7;

export function sesBook(env: MailEnv, fetcher: Fetcher): AddressBook {
  const db = env.DB;
  return {
    kind: "ses",
    limit: null,
    settleMs: 0,
    async list() {
      // An address SES stopped sending to counts as not confirmed, so alerts hold for it.
      const rows = await db
        .prepare("SELECT a.email, CASE WHEN s.email IS NULL THEN a.confirmed_at END AS confirmed_at FROM email_addresses a LEFT JOIN email_suppressed s ON s.email = a.email")
        .all<{ email: string; confirmed_at: number | null }>();
      return rows.results.map((r) => ({ email: r.email, verified: r.confirmed_at }));
    },
    async add(email) {
      const now = Date.now();
      const row = await db.prepare("SELECT confirmed_at, asked_at FROM email_addresses WHERE email = ?1").bind(email).first<{ confirmed_at: number | null; asked_at: number }>();
      if (row?.confirmed_at) return { email, verified: row.confirmed_at };
      if (row && row.asked_at > now - RESEND_MS) return { email, verified: null };
      await db
        .prepare("INSERT INTO email_addresses (email, confirmed_at, asked_at) VALUES (?1, NULL, ?2) ON CONFLICT (email) DO UPDATE SET asked_at = excluded.asked_at")
        .bind(email, now)
        .run();
      const m = confirmEmail(await confirmLink(env, email, now));
      const sender = mailer(env, fetcher);
      if (!sender) throw new Error("no mailer");
      try {
        await sender.send({ from: FROM, to: email, ...m });
        await recordSent(db, { repoId: null, to: email, kind: "confirm", ...m }, now);
      } catch (e) {
        const code = (e as { code?: string }).code ?? String(e);
        await recordSent(db, { repoId: null, to: email, kind: "confirm", ...m, error: code }, now);
        // Let them ask again right away.
        await db.prepare("UPDATE email_addresses SET asked_at = 0 WHERE email = ?1").bind(email).run();
        throw e;
      }
      return { email, verified: null };
    },
    async remove(email) {
      return Boolean(await db.prepare("DELETE FROM email_addresses WHERE email = ?1 RETURNING email").bind(email).first());
    },
  };
}

// ---------- Guardian's own confirmation link ----------

const linkKey = (env: MailEnv) => sessionKey(env.GITHUB_APP_PRIVATE_KEY, "guardian-confirm-v1");

export async function confirmLink(env: MailEnv, email: string, now = Date.now()): Promise<string> {
  const t = await seal(await linkKey(env), { e: email, exp: now + LINK_DAYS * 86400_000 });
  return `${SITE}/confirm?t=${encodeURIComponent(t)}`;
}

// The address in a confirmation link, or null if it's not valid or has expired.
export async function readConfirmLink(env: MailEnv, token: string | null, now = Date.now()): Promise<string | null> {
  if (!token) return null;
  const v = await unseal<{ e: string; exp: number }>(await linkKey(env), token);
  return v && typeof v.e === "string" && v.exp > now ? v.e : null;
}

// Marks the address confirmed. Returns false if Guardian wasn't waiting for it.
export async function markConfirmed(db: D1Database, email: string, now = Date.now()): Promise<boolean> {
  const row = await db.prepare("SELECT confirmed_at FROM email_addresses WHERE email = ?1").bind(email).first<{ confirmed_at: number | null }>();
  if (!row) return false;
  if (!row.confirmed_at) await db.prepare("UPDATE email_addresses SET confirmed_at = ?2 WHERE email = ?1").bind(email, now).run();
  return true;
}

// ---------- Switching to SES ----------

// Once per switch to SES: addresses already verified in Cloudflare count as
// confirmed, and anyone still waiting on Cloudflare's link gets Guardian's
// instead. Switching back to Cloudflare clears the mark (see index.ts), so a
// later switch copies what Cloudflare verified in between. Returns how many
// were copied, or null if already done.
export async function copyFromCloudflare(env: MailEnv, fetcher: Fetcher = fetch): Promise<number | null> {
  const db = env.DB;
  if (await db.prepare("SELECT 1 FROM meta WHERE key = 'ses_copied_at'").first()) return null;
  const cf = cfConfig(env);
  const verified = cf ? (await listDestinations(cf, fetcher)).filter((d) => d.verified) : [];
  const stmts = verified.map((d) =>
    db.prepare("INSERT INTO email_addresses (email, confirmed_at, asked_at) VALUES (?1, ?2, ?2) ON CONFLICT (email) DO NOTHING").bind(d.email, cfTime(d.verified)),
  );
  stmts.push(db.prepare("INSERT INTO meta (key, value) VALUES ('ses_copied_at', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(String(Date.now())));
  await db.batch(stmts);
  const book = sesBook(env, fetcher);
  const waiting = (await db.prepare("SELECT DISTINCT notify_pending AS email FROM repos WHERE notify_pending IS NOT NULL AND status != 'removed'").all<{ email: string }>()).results;
  for (const { email } of waiting) await book.add(email).catch(() => undefined);
  return verified.length;
}

// Called when email goes back to Cloudflare, so the next switch copies again.
export async function forgetCopy(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM meta WHERE key = 'ses_copied_at'").run();
}

// ---------- Bounces and spam reports ----------

export async function isSuppressed(db: D1Database, email: string): Promise<boolean> {
  return Boolean(await db.prepare("SELECT 1 FROM email_suppressed WHERE email = ?1").bind(email.toLowerCase()).first());
}

// Reads what SES added to its suppression list since the last look, so
// Guardian stops emailing those addresses, and notes it on each repo that
// uses one. Returns the new ones.
export async function readSuppressed(env: MailEnv, now = Date.now(), fetcher: Fetcher = fetch): Promise<string[]> {
  const c = sesConfig(env);
  if (!c || !usingSes(env)) return [];
  const db = env.DB;
  const m = await db.prepare("SELECT value FROM meta WHERE key = 'ses_suppressed_since'").first<{ value: string }>();
  const since = m ? Number(m.value) : now - 30 * 86400_000;
  const found = await listSuppressed(c, since, fetcher);
  const fresh: string[] = [];
  for (const s of found) {
    if (await isSuppressed(db, s.email)) continue;
    await db.prepare("INSERT INTO email_suppressed (email, reason, at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO NOTHING").bind(s.email, s.reason, s.at).run();
    fresh.push(s.email);
    const why = s.reason === "COMPLAINT" ? "it was marked as spam" : "it bounced";
    const repos = (
      await db
        .prepare("SELECT repo_id FROM repos WHERE status != 'removed' AND (lower(notify_email) = ?1 OR lower(notify_pending) = ?1 OR ',' || lower(notify_cc) || ',' LIKE '%,' || ?1 || ',%')")
        .bind(s.email)
        .all<{ repo_id: number }>()
    ).results;
    for (const r of repos)
      await db.prepare("INSERT INTO events (repo_id, at, kind, detail) VALUES (?1, ?2, 'email_suppressed', ?3)").bind(r.repo_id, now, `Amazon SES stopped email to ${s.email} because ${why}. Guardian won't email it.`).run();
  }
  // A little overlap, so nothing added during the last call is missed.
  await db.prepare("INSERT INTO meta (key, value) VALUES ('ses_suppressed_since', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(String(now - 60 * 60_000)).run();
  return fresh;
}

