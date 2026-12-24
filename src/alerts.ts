// Self-service alert addresses. On the Workers free plan Guardian can only
// email verified destination addresses in its Cloudflare account, so adding
// an address means asking Cloudflare to verify it: Cloudflare emails the
// person a link, and once they click it Guardian can send to them.
//
// An address waits in repos.notify_pending until Cloudflare says it is
// verified, then moves to repos.notify_email. Checks happen when the person
// presses "I've verified it", when they load their page, and in the hourly
// sweep.

const CF_API = "https://api.cloudflare.com/client/v4";
export const DESTINATION_LIMIT = 200; // per Cloudflare account

type Fetcher = typeof fetch;

export interface CfConfig {
  accountId: string;
  token: string;
}

export interface Destination {
  tag: string;
  email: string;
  verified: string | null; // when Cloudflare verified it, or null
}

export class CfError extends Error {
  constructor(public status: number, public codes: number[], message: string) {
    super(message);
  }
}

export function cfConfig(env: { CF_ACCOUNT_ID?: string; CF_EMAIL_TOKEN?: string }): CfConfig | null {
  const accountId = env.CF_ACCOUNT_ID?.trim();
  const token = env.CF_EMAIL_TOKEN?.trim();
  return accountId && token ? { accountId, token } : null;
}

async function cf<T>(c: CfConfig, method: string, path: string, body: unknown, fetcher: Fetcher): Promise<{ result: T; total?: number }> {
  const res = await fetcher(`${CF_API}/accounts/${c.accountId}/email/routing${path}`, {
    method,
    headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: T;
    errors?: { code: number; message: string }[];
    result_info?: { total_count?: number };
  };
  if (!res.ok || !json.success) {
    const errs = json.errors ?? [];
    throw new CfError(res.status, errs.map((e) => e.code), errs.map((e) => e.message).join("; ") || `HTTP ${res.status}`);
  }
  return { result: json.result as T, total: json.result_info?.total_count };
}

export function normalizeEmail(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@<>()",;]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e)) return null;
  return e;
}

// Every destination address in the account (at most 200, so a few pages).
export async function listDestinations(c: CfConfig, fetcher: Fetcher = fetch): Promise<Destination[]> {
  const all: Destination[] = [];
  for (let page = 1; page <= 5; page++) {
    const { result } = await cf<Destination[]>(c, "GET", `/addresses?per_page=50&page=${page}`, null, fetcher);
    all.push(...result.map((d) => ({ tag: d.tag, email: d.email.toLowerCase(), verified: d.verified ?? null })));
    if (result.length < 50) break;
  }
  return all;
}

// Ask Cloudflare to verify an address, or find it if it is already there.
export async function ensureDestination(c: CfConfig, email: string, fetcher: Fetcher = fetch): Promise<Destination> {
  const existing = (await listDestinations(c, fetcher)).find((d) => d.email === email);
  if (existing) return existing;
  const { result } = await cf<Destination>(c, "POST", "/addresses", { email }, fetcher);
  return { tag: result.tag, email: result.email.toLowerCase(), verified: result.verified ?? null };
}

export async function deleteDestination(c: CfConfig, tag: string, fetcher: Fetcher = fetch): Promise<void> {
  await cf(c, "DELETE", `/addresses/${tag}`, null, fetcher);
}

// ---------- The flows, against D1 ----------

export interface AlertResult {
  ok: boolean;
  notice: string;
  full?: boolean; // Cloudflare's address limit is reached
  verified?: boolean; // the address was already confirmed, so alerts go there now
}

// Set where alerts go for all of a person's repos.
export async function requestAlertAddress(
  db: D1Database,
  c: CfConfig,
  repoIds: number[],
  raw: string,
  fetcher: Fetcher = fetch,
): Promise<AlertResult> {
  const email = normalizeEmail(raw);
  if (!email) return { ok: false, notice: "That doesn't look like an email address." };
  if (!repoIds.length) return { ok: false, notice: "Guardian isn't protecting any of your repos yet." };
  let d: Destination;
  try {
    d = await ensureDestination(c, email, fetcher);
  } catch (e) {
    console.log(JSON.stringify({ msg: "alert address add failed", error: e instanceof CfError ? e.codes : String(e) }));
    const full = e instanceof CfError && /limit|maximum/i.test(e.message);
    return {
      ok: false,
      full,
      notice: full
        ? "Guardian can't add more alert addresses right now. The operator has been told."
        : "Guardian couldn't add that address just now. Please try again in a few minutes.",
    };
  }
  // One person, one address: other repos on the same GitHub installation that
  // have no address yet get it too, even ones that signed up a moment later
  // and weren't on the page when the address was given.
  const inMarks = repoIds.map((_, i) => `?${i + 1}`).join(",");
  const siblings = (
    await db
      .prepare(
        `SELECT repo_id FROM repos WHERE status != 'removed' AND notify_email IS NULL AND notify_pending IS NULL
         AND installation_id IN (SELECT installation_id FROM repos WHERE repo_id IN (${inMarks}))`,
      )
      .bind(...repoIds)
      .all<{ repo_id: number }>()
  ).results.map((r) => r.repo_id);
  repoIds = [...new Set([...repoIds, ...siblings])];
  const marks = repoIds.map((_, i) => `?${i + 3}`).join(",");
  if (d.verified) {
    await db
      .prepare(`UPDATE repos SET notify_email = ?1, notify_pending = NULL, updated_at = ?2 WHERE repo_id IN (${marks})`)
      .bind(email, Date.now(), ...repoIds)
      .run();
    return { ok: true, verified: true, notice: `Alerts will go to ${email}.` };
  }
  await db
    .prepare(`UPDATE repos SET notify_pending = ?1, updated_at = ?2 WHERE repo_id IN (${marks})`)
    .bind(email, Date.now(), ...repoIds)
    .run();
  return {
    ok: true,
    notice: `Cloudflare is emailing ${email} a verification link (it comes from Cloudflare, not Guardian). Click it, then press "I've verified it" here.`,
  };
}

// Move any pending address that Cloudflare has now verified, for the given
// repos or for all of them. Returns how many addresses were confirmed.
export async function promoteVerified(
  db: D1Database,
  c: CfConfig,
  repoIds: number[] = [],
  fetcher: Fetcher = fetch,
  onPromoted?: (repoIds: number[]) => Promise<void>,
): Promise<number> {
  const scope = (from: number) => (repoIds.length ? `AND repo_id IN (${repoIds.map((_, i) => `?${i + from}`).join(",")})` : "");
  const pending = (
    await db
      .prepare(`SELECT DISTINCT notify_pending AS email FROM repos WHERE notify_pending IS NOT NULL AND status != 'removed' ${scope(1)} LIMIT 200`)
      .bind(...repoIds)
      .all<{ email: string }>()
  ).results;
  if (!pending.length) return 0;
  const verified = new Set((await listDestinations(c, fetcher)).filter((d) => d.verified).map((d) => d.email));
  let changed = 0;
  for (const { email } of pending) {
    if (!verified.has(email)) continue;
    const ids = (
      await db.prepare(`SELECT repo_id FROM repos WHERE notify_pending = ?1 ${scope(2)}`).bind(email, ...repoIds).all<{ repo_id: number }>()
    ).results.map((r) => r.repo_id);
    await db
      .prepare(`UPDATE repos SET notify_email = notify_pending, notify_pending = NULL, updated_at = ?2 WHERE notify_pending = ?1 ${scope(3)}`)
      .bind(email, Date.now(), ...repoIds)
      .run();
    changed++;
    if (onPromoted && ids.length) await onPromoted(ids).catch(() => undefined);
  }
  return changed;
}

// Stop alerts for a person's repos. The Cloudflare address is deleted once no
// repo uses it, which keeps the account under its 200-address limit.
// `keep` lists addresses never to delete from Cloudflare, such as the operator's.
// Extra alert addresses are stored comma separated.
export function splitCc(v: string | null | undefined): string[] {
  return (v ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

export async function removeAlertAddress(
  db: D1Database,
  c: CfConfig | null,
  repoIds: number[],
  keep: string[] = [],
  fetcher: Fetcher = fetch,
): Promise<AlertResult> {
  if (!repoIds.length) return { ok: false, notice: "Nothing to change." };
  const marks = repoIds.map((_, i) => `?${i + 1}`).join(",");
  const before = (
    await db
      .prepare(`SELECT DISTINCT e FROM (SELECT notify_email AS e FROM repos WHERE repo_id IN (${marks}) UNION SELECT notify_pending FROM repos WHERE repo_id IN (${marks})) WHERE e IS NOT NULL`)
      .bind(...repoIds)
      .all<{ e: string }>()
  ).results.map((r) => r.e);
  await db
    .prepare(`UPDATE repos SET notify_email = NULL, notify_pending = NULL, updated_at = ?${repoIds.length + 1} WHERE repo_id IN (${marks})`)
    .bind(...repoIds, Date.now())
    .run();
  if (c && before.length) {
    const stillUsed = new Set(
      (await db.prepare("SELECT notify_email AS e FROM repos WHERE notify_email IS NOT NULL UNION SELECT notify_pending FROM repos WHERE notify_pending IS NOT NULL").all<{ e: string }>()).results.map((r) => r.e),
    );
    // Extra addresses set by the admin stay verified too.
    const cc = await db.prepare("SELECT notify_cc FROM repos WHERE notify_cc IS NOT NULL").all<{ notify_cc: string }>();
    for (const r of cc.results) for (const e of splitCc(r.notify_cc)) stillUsed.add(e);
    const kept = new Set(keep.map((e) => e.toLowerCase()));
    const unused = before.filter((e) => !stillUsed.has(e) && !kept.has(e));
    if (unused.length) {
      const dests = await listDestinations(c, fetcher).catch(() => []);
      for (const d of dests.filter((x) => unused.includes(x.email))) await deleteDestination(c, d.tag, fetcher).catch(() => undefined);
    }
  }
  return { ok: true, notice: "Alerts are off. Guardian still protects your apps, it just won't email you." };
}
