// Former users: accounts that once had protected repos and now have none.
// Their history stays. After a number of days (an admin setting, 65 by
// default) their alert addresses are taken off Cloudflare's list, which has a
// hard limit, unless someone still protected uses the same address.

import { type CfConfig, deleteDestination, listDestinations, splitCc } from "./alerts";
import { addEvents } from "./store";
import { DAY } from "./time";
import { settings } from "./settings";

// The default 65 days covers at least two monthly builds (the second Sunday of
// each month), so someone who comes back in that time finds everything as it was.
const CLEAR_PER_SWEEP = 5;

// Marks accounts that just left, and unmarks any that came back.
export async function markFormer(db: D1Database, now: number): Promise<void> {
  const active = "SELECT 1 FROM repos r WHERE r.installation_id = installations.installation_id AND r.status != 'removed'";
  await db.batch([
    db.prepare(
      `UPDATE installations SET left_at = ?1 WHERE left_at IS NULL
         AND EXISTS (SELECT 1 FROM repos r WHERE r.installation_id = installations.installation_id) AND NOT EXISTS (${active})`,
    ).bind(now),
    db.prepare(`UPDATE installations SET left_at = NULL, addresses_cleared_at = NULL WHERE left_at IS NOT NULL AND EXISTS (${active})`),
  ]);
}

const addressesOf = (r: { notify_email: string | null; notify_cc: string | null; notify_pending: string | null }) =>
  [r.notify_email, r.notify_pending].filter((e): e is string => Boolean(e)).map((e) => e.toLowerCase()).concat(splitCc(r.notify_cc));

// Takes the alert addresses of accounts gone that many days off Cloudflare's list.
// keep: addresses never to delete (the operator's). Returns how many were deleted.
export async function clearFormerAddresses(db: D1Database, cf: CfConfig, now: number, keep: string[], fetcher: typeof fetch = fetch): Promise<number> {
  const days = settings().leaveDays;
  const due = (
    await db
      .prepare("SELECT installation_id FROM installations WHERE left_at < ?1 AND addresses_cleared_at IS NULL LIMIT ?2")
      .bind(now - days * DAY, CLEAR_PER_SWEEP)
      .all<{ installation_id: number }>()
  ).results;
  if (!due.length) return 0;
  type Row = { repo_id: number; notify_email: string | null; notify_cc: string | null; notify_pending: string | null };
  const inUse = new Set(keep.map((e) => e.toLowerCase()));
  for (const r of (await db.prepare("SELECT notify_email, notify_cc, notify_pending FROM repos WHERE status != 'removed'").all<Row>()).results) for (const e of addressesOf(r)) inUse.add(e);
  const listed = new Map((await listDestinations(cf, fetcher)).map((d) => [d.email, d.tag]));
  let deleted = 0;
  for (const { installation_id } of due) {
    const repos = (await db.prepare("SELECT repo_id, notify_email, notify_cc, notify_pending FROM repos WHERE installation_id = ?1").bind(installation_id).all<Row>()).results;
    const theirs = [...new Set(repos.flatMap(addressesOf))];
    const gone: string[] = [];
    for (const email of theirs) {
      const tag = listed.get(email);
      if (inUse.has(email) || !tag) continue;
      await deleteDestination(cf, tag, fetcher);
      listed.delete(email);
      gone.push(email);
      deleted++;
    }
    const stmts = repos
      .filter((r) => addressesOf(r).length)
      .map((r) =>
        db
          .prepare("UPDATE repos SET past_alerts = ?2, notify_email = NULL, notify_cc = NULL, notify_pending = NULL WHERE repo_id = ?1")
          .bind(r.repo_id, addressesOf(r).join(",")),
      );
    stmts.push(db.prepare("UPDATE installations SET addresses_cleared_at = ?2 WHERE installation_id = ?1").bind(installation_id, now));
    await db.batch(stmts);
    if (repos[0]) {
      const detail = gone.length
        ? `${days} days after this account left Guardian, its alert address was taken off Cloudflare's list: ${gone.join(", ")}.`
        : `${days} days after this account left Guardian, its alert addresses were set aside. None were taken off Cloudflare's list: someone still protected uses them, or they weren't on it.`;
      await addEvents(db, repos[0].repo_id, [{ kind: "addresses_cleared", detail }], now);
    }
  }
  return deleted;
}
