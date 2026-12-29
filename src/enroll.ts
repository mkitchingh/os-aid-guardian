import { appByKey, recognize, APPS } from "./apps";
import { SITE } from "./notify";
import { GitHubError, type Installation, type Repo, type RepoClient, type WorkflowEntry } from "./github";

// Who gets protected, and how repos arrive.
//
// GitHub tells Guardian the moment someone installs the App or adds or removes
// repos (webhooks). Each repo becomes a "candidate". Candidates are looked at
// a few at a time, so one person installing on hundreds of repos never blows
// the free plan's per-request limits:
//   - a fork of Trio, Loop, LoopFollow or LoopCaregiver is protected straight away,
//   - a repo that is not a fork but has the full set of official workflows
//     (a copy or an import) is protected straight away too,
//   - any other fork, or a non-fork with only an app's build workflow, waits
//     for the operator to approve or deny it,
//   - anything else is ignored.
// An installation that covers all of an account's repositories adds nothing
// new until the person switches it to the repos they pick; repos it already
// protects stay protected.
// Until signup opens, recognized forks also wait for approval unless they are
// on the allowlist. An hourly catch-up reads a few installations in turn, so a
// missed webhook is caught within a day or so.

export type CandidateState = "new" | "enrolled" | "pending" | "denied" | "ignored" | "removed";

export interface GuardianStub {
  enroll(e: { repoId: number; fullName: string; installationId: number; appKey: string; copy?: boolean }): Promise<string>;
  remove(what?: "repo" | "install"): Promise<void>;
  catchUpEmail?(): Promise<void>; // sends an alert held back for want of an address
}

export interface AppClient {
  listInstallations(page?: number): Promise<Installation[]>;
  forInstallation(id: number): Promise<Pick<RepoClient, "getRepo" | "listRepos" | "listWorkflows">>;
}

export interface EnrollDeps {
  db: D1Database;
  gh: AppClient;
  guardian(repoId: number): GuardianStub;
  notifyAdmin(subject: string, text: string): Promise<void>;
  signupOpen: boolean;
  allowlist: Set<string>;
  now(): number;
}

export const PROCESS_PER_REQUEST = 5;
export const PROCESS_PER_SWEEP = 10;
export const RECONCILE_PER_SWEEP = 2;

// ---------- Installations ----------

type InstallationInfo = { id: number; login: string; type?: string | null; selection?: string | null };

// selection: GitHub's repository_selection, when the source gave it. Writes
// only when something changed, since the sweep passes every installation each hour.
function installationStmt(db: D1Database, inst: InstallationInfo, now: number): D1PreparedStatement {
  const all = inst.selection === "all" ? 1 : inst.selection === "selected" ? 0 : null;
  return db
    .prepare(
      `INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at, removed_at, all_repos)
       VALUES (?1, ?2, ?3, ?4, ?4, NULL, ?5)
       ON CONFLICT (installation_id) DO UPDATE SET account_login = excluded.account_login,
         account_type = COALESCE(excluded.account_type, installations.account_type), updated_at = excluded.updated_at, removed_at = NULL,
         all_repos = COALESCE(excluded.all_repos, installations.all_repos)
       WHERE installations.account_login IS NOT excluded.account_login OR installations.removed_at IS NOT NULL
         OR (excluded.account_type IS NOT NULL AND installations.account_type IS NOT excluded.account_type)
         OR (excluded.all_repos IS NOT NULL AND installations.all_repos IS NOT excluded.all_repos)`,
    )
    .bind(inst.id, inst.login, inst.type ?? null, now, all);
}

export async function upsertInstallation(db: D1Database, inst: InstallationInfo, now: number) {
  await installationStmt(db, inst, now).run();
}

export async function removeInstallation(d: EnrollDeps, installationId: number) {
  const now = d.now();
  await d.db.prepare("UPDATE installations SET removed_at = ?2, updated_at = ?2 WHERE installation_id = ?1").bind(installationId, now).run();
  const enrolled = await d.db
    .prepare("SELECT repo_id FROM candidates WHERE installation_id = ?1 AND state = 'enrolled'")
    .bind(installationId)
    .all<{ repo_id: number }>();
  for (const r of enrolled.results) await d.guardian(r.repo_id).remove("install");
  await d.db.prepare("UPDATE candidates SET state = 'removed', updated_at = ?2 WHERE installation_id = ?1").bind(installationId, now).run();
}

// ---------- Candidates ----------

export async function addCandidates(db: D1Database, installationId: number, repos: { id: number; full_name: string }[], now: number) {
  if (!repos.length) return;
  const stmt = db.prepare(
    `INSERT INTO candidates (repo_id, full_name, installation_id, state, created_at, updated_at)
     VALUES (?1, ?2, ?3, 'new', ?4, ?4)
     ON CONFLICT (repo_id) DO UPDATE SET full_name = excluded.full_name, installation_id = excluded.installation_id,
       updated_at = excluded.updated_at,
       state = CASE WHEN candidates.state = 'removed' THEN 'new' ELSE candidates.state END`,
  );
  await db.batch(repos.map((r) => stmt.bind(r.id, r.full_name, installationId, now)));
}

export async function removeCandidates(d: EnrollDeps, repoIds: number[]) {
  const now = d.now();
  for (const id of repoIds) {
    const row = await d.db.prepare("SELECT state FROM candidates WHERE repo_id = ?1").bind(id).first<{ state: string }>();
    if (row?.state === "enrolled") await d.guardian(id).remove();
    await d.db.prepare("UPDATE candidates SET state = 'removed', updated_at = ?2 WHERE repo_id = ?1").bind(id, now).run();
  }
}

async function setCandidate(db: D1Database, repoId: number, state: CandidateState, now: number, extra: { app?: string | null; upstream?: string | null; reason?: string | null } = {}) {
  await db
    .prepare("UPDATE candidates SET state = ?2, app = COALESCE(?3, app), upstream = COALESCE(?4, upstream), reason = ?5, updated_at = ?6 WHERE repo_id = ?1")
    .bind(repoId, state, extra.app ?? null, extra.upstream ?? null, extra.reason ?? null, now)
    .run();
}

export type Verdict =
  | { state: "enrolled"; app: string; copy?: boolean }
  | { state: "pending"; app: string | null; upstream: string | null; reason: string }
  | { state: "ignored"; reason: string };

// The rule, on its own so it can be tested and read.
export function judge(repo: Repo, opts: { signupOpen: boolean; allowlisted: boolean }): Verdict {
  if (repo.archived || repo.disabled) return { state: "ignored", reason: "Archived or disabled." };
  const app = recognize(repo);
  const upstream = repo.source?.full_name ?? repo.parent?.full_name ?? null;
  if (app) {
    if (opts.signupOpen || opts.allowlisted) return { state: "enrolled", app: app.key };
    return { state: "pending", app: app.key, upstream, reason: `A ${app.name} fork. Signup is not open yet.` };
  }
  if (repo.fork) return { state: "pending", app: null, upstream, reason: "A fork, but not of Trio, Loop, LoopFollow or LoopCaregiver." };
  return { state: "pending", app: null, upstream: null, reason: "Not a fork." };
}

// The setup workflows every official Trio, Loop, LoopFollow and LoopCaregiver repo has.
const SETUP: [string, string][] = [
  ["validate_secrets.yml", "1. Validate Secrets"],
  ["add_identifiers.yml", "2. Add Identifiers"],
  ["create_certs.yml", "3. Create Certificates"],
];

// For a repo Guardian can't place by its fork link: look at its workflows.
// A non-fork with the full official set, file names and display names both,
// is a copy or an import of the app and is protected like a fork. Anything
// with an app's build workflow but less than that waits for the operator.
// null workflows means they couldn't be read.
export function judgeWorkflows(repo: Repo, v: Verdict & { state: "pending" }, wfs: WorkflowEntry[] | null, opts: { signupOpen: boolean; allowlisted: boolean }): Verdict {
  if (!wfs) {
    return repo.fork
      ? { ...v, app: APPS[0]!.key, reason: `A fork of ${v.upstream ?? "another repo"}. Guardian couldn't read its workflows.` }
      : { ...v, reason: "Not a fork, and Guardian couldn't read its workflows." };
  }
  const has = (file: string, name?: string) => wfs.some((w) => w.file === file && (name === undefined || w.name === name));
  if (!repo.fork && has("trio-builder.yml")) {
    return { ...v, reason: "Made from the Trio Builder template. Guardian can't build these yet, so don't approve it." };
  }
  const app = APPS.find((a) => has(a.workflowFile));
  if (!app) return { state: "ignored", reason: repo.fork ? "A fork with no Trio, Loop, LoopFollow or LoopCaregiver build workflow." : "Not a fork." };
  if (repo.fork) return { ...v, app: app.key, reason: `A fork of ${v.upstream ?? "another repo"} with a ${app.name} build workflow.` };
  const full = SETUP.every(([f, n]) => has(f, n)) && has(app.workflowFile, `4. Build ${app.name}`);
  if (full && (opts.signupOpen || opts.allowlisted)) return { state: "enrolled", app: app.key, copy: true };
  if (full) return { ...v, app: app.key, reason: `A copy of ${app.name} (not a fork). Signup is not open yet.` };
  return { ...v, app: app.key, reason: `Not a fork, but has a ${app.name} build workflow. It doesn't have the full set of ${app.name} setup workflows, so it needs your review.` };
}

const READD_QUIET = 24 * 3600_000;

// Look at up to `limit` new candidates. Repos from an installation that covers
// all of an account's repositories wait until the person picks their app repos
// on GitHub, so Guardian never protects a fork they didn't choose.
export async function processNew(d: EnrollDeps, limit: number): Promise<number> {
  const rows = (
    await d.db
      .prepare(
        `SELECT c.repo_id, c.full_name, c.installation_id FROM candidates c LEFT JOIN installations i ON i.installation_id = c.installation_id
         WHERE c.state = 'new' AND COALESCE(i.all_repos, 0) = 0 ORDER BY c.created_at LIMIT ?1`,
      )
      .bind(limit)
      .all<{ repo_id: number; full_name: string; installation_id: number }>()
  ).results;
  const clients = new Map<number, Pick<RepoClient, "getRepo" | "listRepos" | "listWorkflows">>();
  for (const row of rows) {
    const now = d.now();
    let repo: Repo;
    try {
      let client = clients.get(row.installation_id);
      if (!client) {
        client = await d.gh.forInstallation(row.installation_id);
        clients.set(row.installation_id, client);
      }
      repo = await client.getRepo(row.full_name);
    } catch (e) {
      if (e instanceof GitHubError && [401, 403, 404].includes(e.status)) {
        await setCandidate(d.db, row.repo_id, "removed", now, { reason: `GitHub refused access (${e.status}).` });
        continue;
      }
      throw e;
    }
    const opts = { signupOpen: d.signupOpen, allowlisted: d.allowlist.has(repo.full_name.toLowerCase()) };
    let v = judge(repo, opts);
    // Not placed by its fork link: its workflows decide.
    if (v.state === "pending" && !v.app) {
      let wfs: WorkflowEntry[] | null;
      try {
        wfs = await clients.get(row.installation_id)!.listWorkflows(repo.full_name);
      } catch {
        wfs = null;
      }
      v = judgeWorkflows(repo, v, wfs, opts);
    }
    if (v.state === "enrolled") {
      // Taken off the App and put back within a day (people do this while
      // changing which repos Guardian sees): not a new signup, so no notice.
      const before = await d.db.prepare("SELECT status, updated_at FROM repos WHERE repo_id = ?1").bind(repo.id).first<{ status: string; updated_at: number }>();
      const back = before?.status === "removed" && now - before.updated_at < READD_QUIET;
      await d.guardian(repo.id).enroll({ repoId: repo.id, fullName: repo.full_name, installationId: row.installation_id, appKey: v.app, copy: Boolean(v.copy) });
      await setCandidate(d.db, row.repo_id, "enrolled", now, { app: v.app, reason: v.copy ? "A copy, not a fork, with the full set of official workflows." : null });
      await d.db.prepare("UPDATE repos SET enrolled_at = COALESCE(enrolled_at, ?2) WHERE repo_id = ?1").bind(repo.id, now).run();
      if (await shareAlertAddress(d.db, repo.id, row.installation_id)) await d.guardian(repo.id).catchUpEmail?.().catch(() => undefined);
      const name = appByKey(v.app)!.name;
      if (!back) await d.notifyAdmin(
        `New Guardian signup: ${repo.full_name} (${name}${v.copy ? ", a copy, not a fork" : ""})`,
        `${repo.full_name} is now protected by Guardian as ${name}.${v.copy ? `\n\nIt isn't a fork. It has the full set of official ${name} workflows, so Guardian approved it on its own.` : ""}\n\nSee everyone: ${SITE}/admin`,
      );
    } else if (v.state === "pending") {
      await setCandidate(d.db, row.repo_id, "pending", now, { app: v.app, upstream: v.upstream, reason: v.reason });
      await d.notifyAdmin(
        `Guardian needs your approval: ${repo.full_name}`,
        `${repo.full_name} was added to Guardian and is waiting for you.\n\n${v.reason}${v.upstream ? `\nForked from: ${v.upstream}` : ""}\n\nApprove or deny: ${SITE}/admin`,
      );
    } else {
      await setCandidate(d.db, row.repo_id, "ignored", now, { reason: v.reason });
    }
  }
  return rows.length;
}

// A new repo on an account whose other repos already send alerts somewhere
// uses that same address, so the person doesn't have to add it again.
export async function shareAlertAddress(db: D1Database, repoId: number, installationId: number): Promise<boolean> {
  const before = await db.prepare("SELECT notify_email, notify_pending FROM repos WHERE repo_id = ?1").bind(repoId).first<{ notify_email: string | null; notify_pending: string | null }>();
  if (!before || before.notify_email || before.notify_pending) return false;
  const other = await db
    .prepare(
      `SELECT notify_email, notify_pending FROM repos
       WHERE installation_id = ?1 AND repo_id != ?2 AND status != 'removed' AND (notify_email IS NOT NULL OR notify_pending IS NOT NULL)
       ORDER BY notify_email IS NULL, updated_at DESC LIMIT 1`,
    )
    .bind(installationId, repoId)
    .first<{ notify_email: string | null; notify_pending: string | null }>();
  if (!other) return false;
  if (other.notify_email) {
    await db.prepare("UPDATE repos SET notify_email = ?2 WHERE repo_id = ?1 AND notify_email IS NULL AND notify_pending IS NULL").bind(repoId, other.notify_email).run();
    return true;
  }
  // Still waiting for its Cloudflare link: this repo waits for the same one.
  await db.prepare("UPDATE repos SET notify_pending = ?2 WHERE repo_id = ?1 AND notify_email IS NULL AND notify_pending IS NULL").bind(repoId, other.notify_pending).run();
  return false;
}

// The same, for every repo at once: a repo that signed up before its sibling's
// address was verified gets that address now. Returns the repos that got one.
export async function shareAlertAddresses(db: D1Database): Promise<number[]> {
  const rows = (
    await db
      .prepare(
        `SELECT r.repo_id, (
           SELECT o.notify_email FROM repos o
           WHERE o.installation_id = r.installation_id AND o.repo_id != r.repo_id AND o.status != 'removed' AND o.notify_email IS NOT NULL
           ORDER BY o.updated_at DESC LIMIT 1
         ) AS email
         FROM repos r
         WHERE r.status != 'removed' AND r.notify_email IS NULL AND r.notify_pending IS NULL`,
      )
      .all<{ repo_id: number; email: string | null }>()
  ).results.filter((r) => r.email);
  for (const r of rows) {
    await db.prepare("UPDATE repos SET notify_email = ?2 WHERE repo_id = ?1 AND notify_email IS NULL AND notify_pending IS NULL").bind(r.repo_id, r.email).run();
  }
  return rows.map((r) => r.repo_id);
}

// ---------- Operator decisions ----------

export async function approve(d: EnrollDeps, repoId: number, appKey: string): Promise<string> {
  const app = appByKey(appKey);
  if (!app) return "Pick Trio, Loop, LoopFollow or LoopCaregiver.";
  const row = await d.db
    .prepare("SELECT full_name, installation_id, state, upstream FROM candidates WHERE repo_id = ?1")
    .bind(repoId)
    .first<{ full_name: string; installation_id: number; state: string; upstream: string | null }>();
  if (!row || !["pending", "denied"].includes(row.state)) return "That repo is not waiting for approval.";
  const now = d.now();
  // Forks always have an upstream on file; a repo without one is a copy.
  await d.guardian(repoId).enroll({ repoId, fullName: row.full_name, installationId: row.installation_id, appKey: app.key, copy: row.upstream === null });
  await setCandidate(d.db, repoId, "enrolled", now, { app: app.key, reason: "Approved." });
  await d.db.prepare("UPDATE repos SET enrolled_at = COALESCE(enrolled_at, ?2) WHERE repo_id = ?1").bind(repoId, now).run();
  if (await shareAlertAddress(d.db, repoId, row.installation_id)) await d.guardian(repoId).catchUpEmail?.().catch(() => undefined);
  return `${row.full_name} is now protected as ${app.name}.`;
}

export async function deny(d: EnrollDeps, repoId: number): Promise<string> {
  const row = await d.db.prepare("SELECT full_name, state FROM candidates WHERE repo_id = ?1").bind(repoId).first<{ full_name: string; state: string }>();
  if (!row || row.state !== "pending") return "That repo is not waiting for approval.";
  await setCandidate(d.db, repoId, "denied", d.now(), { reason: "Denied." });
  return `${row.full_name} was denied. Guardian will leave it alone.`;
}

// ---------- Webhooks ----------

interface WebhookPayload {
  action?: string;
  installation?: { id: number; account?: { login: string; type?: string }; repository_selection?: string };
  repository_selection?: string;
  repositories?: { id: number; full_name: string }[];
  repositories_added?: { id: number; full_name: string }[];
  repositories_removed?: { id: number; full_name: string }[];
}

export async function handleWebhook(d: EnrollDeps, event: string, body: WebhookPayload): Promise<string> {
  const inst = body.installation;
  if (!inst) return "ignored";
  const now = d.now();
  if (event === "installation") {
    if (body.action === "deleted" || body.action === "suspend") {
      await removeInstallation(d, inst.id);
      return `installation ${body.action}`;
    }
    if (inst.account) await upsertInstallation(d.db, { id: inst.id, login: inst.account.login, type: inst.account.type, selection: inst.repository_selection }, now);
    if (body.action === "created" || body.action === "unsuspend") await addCandidates(d.db, inst.id, body.repositories ?? [], now);
  } else if (event === "installation_repositories") {
    if (inst.account) await upsertInstallation(d.db, { id: inst.id, login: inst.account.login, type: inst.account.type, selection: body.repository_selection ?? inst.repository_selection }, now);
    await addCandidates(d.db, inst.id, body.repositories_added ?? [], now);
    await removeCandidates(d, (body.repositories_removed ?? []).map((r) => r.id));
  } else {
    return "ignored";
  }
  await processNew(d, PROCESS_PER_REQUEST);
  return "ok";
}

// ---------- Hourly catch-up ----------

// Reads one page of installations and a couple of them in full, in turn.
// `cursor` is where the last run stopped; returns where to start next time.
export async function reconcile(d: EnrollDeps, cursor: { page: number; index: number }): Promise<{ page: number; index: number }> {
  const now = d.now();
  let { page, index } = cursor;
  let insts = await d.gh.listInstallations(page);
  if (!insts.length && page > 1) {
    page = 1;
    index = 0;
    insts = await d.gh.listInstallations(1);
  }
  const stmts = insts.filter((i) => !i.suspended_at).map((i) => installationStmt(d.db, { id: i.id, login: i.account.login, type: i.account.type, selection: i.repository_selection }, now));
  if (stmts.length) await d.db.batch(stmts);
  for (let n = 0; n < RECONCILE_PER_SWEEP && index < insts.length; n++, index++) {
    const inst = insts[index]!;
    if (inst.suspended_at) continue;
    const repos = await (await d.gh.forInstallation(inst.id)).listRepos();
    await addCandidates(d.db, inst.id, repos.map((r) => ({ id: r.id, full_name: r.full_name })), now);
    // Repos this installation no longer grants. Only judged when its listing
    // came back whole (fewer than the page cap), so a partial read removes nothing.
    if (repos.length < 300) {
      const have = new Set(repos.map((r) => r.id));
      const known = (
        await d.db
          .prepare("SELECT repo_id FROM candidates WHERE installation_id = ?1 AND state != 'removed'")
          .bind(inst.id)
          .all<{ repo_id: number }>()
      ).results.map((r) => r.repo_id);
      await removeCandidates(d, known.filter((id) => !have.has(id)));
    }
  }
  if (index >= insts.length) {
    index = 0;
    page = insts.length === 100 ? page + 1 : 1;
  }
  return { page, index };
}
