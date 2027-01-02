import { clearFormerAddresses, markFormer } from "./former";
import type { SetupStep } from "./state";
import { pruneSent, recordSent } from "./sent";
import { iconResponse } from "./icons";
import { accessConfig, verifyAdmin } from "./access";
import { adminActivity, adminReport, adminEmail as adminEmailPage, adminEmails, adminHome, adminRepo, adminSettings, adminSetup, checkNow, refreshRepo, sendNote, sendTestEmail, setAlertCc, setAlertEmail } from "./admin";
import { finishSignIn, signInConfigured, signOut, startSignIn } from "./auth";
import { alertsDefaultedPage, appsPage, checkStartPage, confirmPage, emailStepPage, helpPage, homePage, INSTALL_URL, startPage, wordsPage, type RepoRow, type WaitingRow } from "./pages";
import { type AllReposInstall, cookie, derivedSecretHex, getSession, hmacSha256Hex, readCookie, safeEqual, seal, sessionKey, unseal } from "./session";
import { GitHubApp } from "./github";
import type { Env } from "./guardian";
import { addEvents, overdueRepoIds, setMeta, summary } from "./store";
import { normalizeEmail, promoteVerified, requestAlertAddress, type AlertResult } from "./alerts";
import { sesConfig } from "./ses";
import { addressBook, copyFromCloudflare, forgetCopy, mailer, markConfirmed, readConfirmLink, readSuppressed, type AddressBook } from "./book";
import { CHECK_FRESH, freshForCheck } from "./check";
import { approve, deny, handleWebhook, processNew, reconcile, shareAlertAddresses, PROCESS_PER_SWEEP, type EnrollDeps } from "./enroll";
import { FROM } from "./notify";
import { queueWelcome, sendDueWelcomes } from "./welcome";

export const WELCOME_CRON = "*/10 * * * *";
import { DAY, nextMorning } from "./time";
import { fromForm, hourLabel, loadSettings, saveSettings, settings } from "./settings";
import { knownCauses, RULES_VERSION } from "./failure";
import { TOKEN_RULES, UPLOAD_RULES } from "./engine";

export { RepoGuardian } from "./guardian";

const HOUR = 60 * 60_000;

function guardian(env: Env, repoId: number) {
  return env.REPO_GUARDIAN.get(env.REPO_GUARDIAN.idFromName(String(repoId)));
}

// Until signup opens, only repos on this list are protected without approval.
// It is a secret, so no one's account name appears in the public repo.
function allowlist(env: Env): Set<string> {
  return new Set(
    (env.ENROLL_ALLOWLIST ?? "")
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

// The operator's addresses (ADMIN_EMAILS). The first one gets signup notices.
export function operatorEmails(env: Env): string[] {
  return (env.ADMIN_EMAILS ?? "").split(/[\s,]+/).map((e) => e.trim()).filter(Boolean);
}

export function adminEmail(env: Env): string | null {
  return operatorEmails(env)[0] ?? null;
}

// An email to the operator: new signups and repos waiting for approval.
async function notifyAdmin(env: Env, subject: string, text: string): Promise<void> {
  const to = adminEmail(env);
  const mail = mailer(env);
  if (!to || !mail) return;
  try {
    await mail.send({ from: FROM, to, subject, text: `${text}\n` });
    await recordSent(env.DB, { repoId: null, to, kind: "operator", subject, text: `${text}\n` });
  } catch (e) {
    console.log(JSON.stringify({ msg: "admin email failed", error: (e as { code?: string }).code ?? String(e) }));
  }
}

async function addressesFull(env: Env): Promise<void> {
  await notifyAdmin(env, "Guardian alert addresses are full", "Someone tried to add an alert address, but the Cloudflare account has reached its limit of 200 verified addresses. Remove unused ones in Cloudflare Email Routing, or move to the Workers paid plan.");
}

async function isEnrolled(env: Env, repoId: number): Promise<boolean> {
  return Boolean(await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND status != 'removed'").bind(repoId).first());
}

export function enrollDeps(env: Env): EnrollDeps {
  return {
    db: env.DB,
    gh: new GitHubApp(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY),
    guardian: (id) => guardian(env, id),
    notifyAdmin: (subject, text) => notifyAdmin(env, subject, text),
    signupOpen: settings().signupOpen,
    allowlist: allowlist(env),
    now: () => Date.now(),
  };
}

// Hourly. Catches up on installations a couple at a time, looks at new repos,
// and wakes any repo whose timer is overdue. Webhooks do the real-time work;
// each repo runs on its own timer. This is the safety net, sized to stay
// inside the free plan's per-run limits however many people sign up.
async function sweep(env: Env): Promise<void> {
  const now = Date.now();
  await setMeta(env.DB, { last_sweep_at: String(now) });
  try {
    // Stopped from the admin page: nothing here talks to GitHub, so no installs
    // are caught up, no new repos are looked at and no repo is woken.
    const stopped = settings().stopAll;
    if (!stopped) {
      const d = enrollDeps(env);
      const m = await env.DB.prepare("SELECT value FROM meta WHERE key = 'reconcile_cursor'").first<{ value: string }>();
      const cursor = m ? (JSON.parse(m.value) as { page: number; index: number }) : { page: 1, index: 0 };
      const next = await reconcile(d, cursor);
      await setMeta(env.DB, { reconcile_cursor: JSON.stringify(next) });
      await processNew(d, PROCESS_PER_SWEEP);
    }
    const book = addressBook(env);
    if (book?.kind === "ses") {
      await copyFromCloudflare(env).catch((e) => console.log(JSON.stringify({ msg: "address copy failed", error: String(e) })));
      await readSuppressed(env, now).catch((e) => console.log(JSON.stringify({ msg: "suppression list read failed", error: String(e) })));
    }
    if (book) await promoteVerified(env.DB, book, [], catchUp(env)).catch((e) => console.log(JSON.stringify({ msg: "alert verify check failed", error: String(e) })));
    // A repo that signed up before its sibling's address was verified.
    await shareAlertAddresses(env.DB).then(catchUp(env)).catch((e) => console.log(JSON.stringify({ msg: "address share failed", error: String(e) })));
    if (book) await requireEmail(env, book, now).catch((e) => console.log(JSON.stringify({ msg: "email deadline check failed", error: String(e) })));
    if (!stopped) await refreshSchedules(env);
    await pruneSent(env.DB, now).catch((e) => console.log(JSON.stringify({ msg: "sent email cleanup failed", error: String(e) })));
    await markFormer(env.DB, now).catch((e) => console.log(JSON.stringify({ msg: "former user check failed", error: String(e) })));
    if (book) await clearFormerAddresses(env.DB, book, now, operatorEmails(env)).catch((e) => console.log(JSON.stringify({ msg: "former address cleanup failed", error: String(e) })));
    if (!stopped) for (const id of await overdueRepoIds(env.DB, now - 5 * 60_000)) await guardian(env, id).poke();
    await setMeta(env.DB, { last_sweep_ok_at: String(Date.now()), sweep_error: null });
  } catch (err) {
    await setMeta(env.DB, { sweep_error: String(err).slice(0, 300) });
    throw err;
  }
}

// A newly protected repo needs an alert address within a week. Resumes repos
// that got one some other way (say, from the admin page), then pauses those
// past the deadline. Nobody is paused while the address list is full (only
// Cloudflare's has a limit), since they couldn't have added one.
export async function requireEmail(env: Env, book: AddressBook, now: number): Promise<void> {
  const ids = async (q: D1PreparedStatement) => (await q.all<{ repo_id: number }>()).results.map((r) => r.repo_id);
  await catchUp(env)(await ids(env.DB.prepare("SELECT repo_id FROM repos WHERE email_paused = 1 AND (notify_email IS NOT NULL OR notify_pending IS NOT NULL) LIMIT 50")));
  const due = await ids(
    env.DB.prepare("SELECT repo_id FROM repos WHERE email_due_at < ?1 AND status NOT IN ('removed', 'paused') AND notify_email IS NULL AND notify_pending IS NULL LIMIT 50").bind(now),
  );
  if (!due.length || (book.limit !== null && (await book.list()).length >= book.limit)) return;
  for (const id of due) await guardian(env, id).pauseForEmail();
}

// The sweep walks every repo once, 100 per run, calling refresh() on each (see
// guardian.ts), whenever any of these change, so repos already enrolled pick
// up the change without waiting for their next wake:
//   SCHEDULE_VERSION: bump it when the weekly check times change.
//   RULES_VERSION (failure.ts): the rules or fix text for failed builds.
//     Recorded failures are read again; nothing is emailed.
//   TOKEN_RULES (engine.ts): the GH_PAT warning rule.
//   UPLOAD_RULES (engine.ts): the way the last TestFlight build is found.
//     Every repo's date is worked out again; nothing is emailed.
// refresh() has to stay inside the Workers Free limit of 50 outside requests
// per call, which is why the upload recheck reads at most 12 runs' jobs.
const SCHEDULE_VERSION = "20"; // 20: the all-day window runs through Dec 27
export const REFRESH_VERSION = [SCHEDULE_VERSION, RULES_VERSION, TOKEN_RULES, UPLOAD_RULES].join(".");

export async function refreshSchedules(env: Env): Promise<void> {
  const v = await env.DB.prepare("SELECT value FROM meta WHERE key = 'schedule_version'").first<{ value: string }>();
  if (v?.value === REFRESH_VERSION) return;
  const c = await env.DB.prepare("SELECT value FROM meta WHERE key = 'schedule_cursor'").first<{ value: string }>();
  const after = Number(c?.value ?? 0);
  const ids = (
    await env.DB.prepare("SELECT repo_id FROM repos WHERE status != 'removed' AND repo_id > ?1 ORDER BY repo_id LIMIT 100").bind(after).all<{ repo_id: number }>()
  ).results.map((r) => r.repo_id);
  for (const id of ids) await guardian(env, id).refresh();
  if (ids.length < 100) await setMeta(env.DB, { schedule_version: REFRESH_VERSION, schedule_cursor: "0" });
  else await setMeta(env.DB, { schedule_cursor: String(ids.at(-1)) });
}

// GitHub tells Guardian about installs and repo changes here. Signed with a
// secret derived from the App key; anything unsigned is refused.
async function webhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await req.arrayBuffer();
  const secret = await derivedSecretHex(env.GITHUB_APP_PRIVATE_KEY, "guardian-webhook-v1");
  const expected = "sha256=" + (await hmacSha256Hex(secret, body));
  if (!safeEqual(expected, req.headers.get("x-hub-signature-256") ?? "")) return new Response("Bad signature", { status: 401 });
  const event = req.headers.get("x-github-event") ?? "";
  if (event === "ping") return new Response("pong");
  const payload = JSON.parse(new TextDecoder().decode(body));
  ctx.waitUntil(
    handleWebhook(enrollDeps(env), event, payload).catch((e) => console.log(JSON.stringify({ msg: "webhook failed", event, error: String(e) }))),
  );
  return new Response("accepted", { status: 202 });
}

async function status(env: Env): Promise<Response> {
  const now = Date.now();
  const s = await summary(env.DB, now);
  const sweepFresh = s.last_sweep_ok_at !== null && now - s.last_sweep_ok_at < 2 * HOUR;
  // Sign-in and email are part of the service: report them so the watchdog
  // notices if a deploy or a settings change breaks either one.
  const signIn = signInConfigured(env);
  const email = Boolean(mailer(env));
  // Repos fall overdue on purpose while everything is stopped.
  const stopped = settings().stopAll;
  const ok = sweepFresh && s.sweep_error === null && (stopped || s.overdue_wakes === 0) && signIn && email;
  return Response.json(
    {
      ok,
      mode: env.MODE === "live" ? "live" : "dry",
      stopped,
      checked_at: new Date(now).toISOString(),
      sign_in_ready: signIn,
      email_ready: email,
      self_service_alerts: Boolean(addressBook(env)),
      ...s,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

// Admin pages sit behind Cloudflare Access and are checked again here. Without
// Access configured they do not exist.
async function admin(req: Request, env: Env, url: URL): Promise<Response> {
  const notFound = new Response("Not found", { status: 404 });
  const cfg = accessConfig(env);
  if (!cfg) return notFound;
  const email = await verifyAdmin(req, cfg);
  if (!email) return notFound;

  if (req.method === "GET") {
    if (url.pathname === "/admin") return adminHome(env, email, url);
    if (url.pathname === "/admin/activity") return adminActivity(env, email, url);
    if (url.pathname === "/admin/report") return adminReport(env, email, url);
    if (url.pathname === "/admin/settings") return adminSettings(email, url.searchParams.get("notice"));
    if (url.pathname === "/admin/emails") return adminEmails(env, email, url);
    const sent = url.pathname.match(/^\/admin\/emails\/(\d+)$/);
    if (sent) return adminEmailPage(env, email, Number(sent[1]));
    if (url.pathname === "/admin/setup")
      return adminSetup(env, email, await derivedSecretHex(env.GITHUB_APP_PRIVATE_KEY, "guardian-webhook-v1"), url.origin);
    const r = url.pathname.match(/^\/admin\/repos\/(\d+)$/);
    if (r) return (await adminRepo(env, email, Number(r[1]), url.searchParams.get("notice"))) ?? notFound;
    return notFound;
  }
  if (req.method !== "POST") return notFound;
  // Only accept form posts from these pages, not from other sites.
  if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  const back = (path: string, notice: string) => Response.redirect(`${url.origin}${path}?notice=${encodeURIComponent(notice)}`, 303);

  const m = url.pathname.match(/^\/admin\/repos\/(\d+)\/(check|refresh|email|cc|test-email|note|protect|push|unpush|setup-on|setup-off)$/);
  if (m) {
    const repoId = Number(m[1]);
    let notice: string;
    if (m[2] === "check") notice = await checkNow(env, repoId);
    else if (m[2] === "refresh") notice = await refreshRepo(env, repoId);
    else if (m[2] === "protect") notice = (await guardian(env, repoId).protect(true)) ? "Protection is on. No email was sent." : "Protection was already on.";
    else if (m[2] === "push") notice = (await guardian(env, repoId).setPush(nextMorning(Date.now()))) ? `Back-to-back tries are on until about ${hourLabel(settings().nightEnd)} Central.` : "Repo not found.";
    else if (m[2] === "unpush") notice = (await guardian(env, repoId).setPush(null)) ? "Back-to-back tries are off." : "Repo not found.";
    else if (m[2] === "setup-on" || m[2] === "setup-off") notice = await guardian(env, repoId).setSetupHelp(m[2] === "setup-on");
    else if (m[2] === "email") {
      notice = await setAlertEmail(env, repoId, String((await req.formData()).get("email") ?? ""));
      await guardian(env, repoId).catchUpEmail().catch(() => undefined);
    }
    else if (m[2] === "cc") notice = await setAlertCc(env, repoId, String((await req.formData()).get("cc") ?? ""));
    else if (m[2] === "note") notice = await sendNote(env, repoId, await req.formData());
    else notice = await sendTestEmail(env, repoId);
    return back(`/admin/repos/${repoId}`, notice);
  }
  if (url.pathname === "/admin/settings") {
    const next = fromForm(await req.formData());
    if (typeof next === "string") return back("/admin/settings", next);
    if (next.emailProvider === "ses" && !sesConfig(env)) return back("/admin/settings", "Add the Amazon SES keys first. The Setup page says how.");
    const changes = await saveSettings(env.DB, next);
    // Next time SES is picked, copy what Cloudflare verified in the meantime.
    if (next.emailProvider === "cloudflare") await forgetCopy(env.DB);
    // Logged as Guardian's own events (repo 0), so they show in Activity.
    await addEvents(env.DB, 0, changes.map((c) => ({ kind: "setting_changed", detail: `${c}, by ${email}.` })), Date.now());
    return back("/admin/settings", changes.length ? "Saved. Guardian uses the new settings within 5 minutes." : "Nothing changed.");
  }
  const c = url.pathname.match(/^\/admin\/candidates\/(\d+)\/(approve|deny)$/);
  if (c) {
    const d = enrollDeps(env);
    const notice = c[2] === "approve" ? await approve(d, Number(c[1]), String((await req.formData()).get("app") ?? "")) : await deny(d, Number(c[1]));
    return back("/admin", notice);
  }
  return notFound;
}

// Each new address makes Cloudflare send a verification email, so cap how
// often one person can ask: 5 a day.
async function allowAlertRequest(db: D1Database, uid: number): Promise<boolean> {
  const key = `alert_requests:${uid}`;
  const day = new Date().toISOString().slice(0, 10);
  const row = await db.prepare("SELECT value FROM meta WHERE key = ?1").bind(key).first<{ value: string }>();
  const prev = row ? (JSON.parse(row.value) as { day: string; n: number }) : null;
  const n = prev?.day === day ? prev.n : 0;
  if (n >= 5) return false;
  await setMeta(db, { [key]: JSON.stringify({ day, n: n + 1 }) });
  return true;
}

// Signed-in pages for people whose repos Guardian protects.
async function user(req: Request, env: Env, url: URL): Promise<Response> {
  if (!signInConfigured(env)) return new Response("Not found", { status: 404 });
  if (url.pathname === "/auth/login") return startSignIn(env, url);
  if (url.pathname === "/auth/callback") return finishSignIn(env, req, url);
  if (url.pathname === "/auth/logout") return signOut();
  // The GitHub App's Setup URL: right after someone installs it. GitHub's
  // query parameters are not trusted; the person simply signs in.
  if (url.pathname === "/setup") return Response.redirect(`${url.origin}/auth/login?welcome=0`, 302);

  const key = await sessionKey(env.GITHUB_APP_PRIVATE_KEY);
  const session = await getSession(req, key);
  if (!session) return Response.redirect(`${url.origin}/auth/login`, 302);

  const book = addressBook(env);
  const ids = session.repos.slice(0, 100);

  if (req.method === "GET" && url.pathname === "/apps") {
    let rows: RepoRow[] = [];
    if (ids.length && book) {
      // Pick up an address the person has just verified with Cloudflare.
      const marks = ids.map((_, i) => `?${i + 1}`).join(",");
      const hasPending = await env.DB.prepare(`SELECT 1 FROM repos WHERE notify_pending IS NOT NULL AND repo_id IN (${marks}) LIMIT 1`).bind(...ids).first();
      if (hasPending) await promoteVerified(env.DB, book, ids, catchUp(env)).catch(() => 0);
    }
    const loadRows = async () => {
      if (!ids.length) return [];
      const marks = ids.map((_, i) => `?${i + 1}`).join(",");
      return (
        await env.DB.prepare(
          `SELECT r.*, (SELECT run_url FROM events e WHERE e.repo_id = r.repo_id AND e.run_url IS NOT NULL ORDER BY e.id DESC LIMIT 1) AS run_url
           FROM repos r WHERE r.status != 'removed' AND r.repo_id IN (${marks}) ORDER BY r.full_name`,
        )
          .bind(...ids)
          .all<RepoRow>()
      ).results;
    };
    rows = await loadRows();
    // Came through "Check why my build failed": the repos they just added are
    // only checked until they turn on protection. Repos they already had stay as they are.
    const checkCookie = readCookie(req, CHECK_COOKIE);
    const checking = Boolean(checkCookie);
    if (checking && rows.length) {
      // The cookie holds when the check started. An older page set "1": treat it as two hours ago.
      const since = /^\d{13}$/.test(checkCookie ?? "") ? Number(checkCookie) : Date.now() - CHECK_FRESH;
      const fresh = freshForCheck(rows, Date.now(), since);
      let changed = false;
      for (const r of fresh) changed = (await guardian(env, r.repo_id).setCheckOnly()) || changed;
      if (changed) rows = await loadRows();
    }
    // One person, one alert address: a repo of theirs with none (say, a fork in
    // an organization they added later) uses the one their other repos use.
    const addresses = [...new Set(rows.map((r) => r.notify_email).filter((e): e is string => Boolean(e)))];
    const missing = rows.filter((r) => !r.notify_email && !r.notify_pending);
    if (book && addresses.length === 1 && missing.length) {
      await env.DB.prepare(`UPDATE repos SET notify_email = ?1 WHERE notify_email IS NULL AND notify_pending IS NULL AND repo_id IN (${missing.map((_, i) => `?${i + 2}`).join(",")})`)
        .bind(addresses[0], ...missing.map((r) => r.repo_id))
        .run();
      for (const r of missing) r.notify_email = addresses[0]!;
      await catchUp(env)(missing.map((r) => r.repo_id));
    }
    // For apps with a build under way or needing a look: what Guardian did lately.
    const busy = rows.filter((r) => r.status === "building" || r.status === "attention");
    for (const r of busy.slice(0, 10)) {
      r.activity = (
        await env.DB.prepare(
          "SELECT at, detail, run_url FROM events WHERE repo_id = ?1 AND at >= ?2 AND kind NOT IN ('runner_wait', 'check', 'xcode_cloud') ORDER BY id DESC LIMIT 8",
        )
          .bind(r.repo_id, Date.now() - 12 * 3600_000)
          .all<{ at: number; detail: string; run_url: string | null }>()
      ).results;
    }
    const waitIds = (session.waiting ?? []).slice(0, 50);
    // Installed on all of an account's repositories: nothing new is protected
    // until they pick their app repos, and the page says how. GitHub's answer
    // at sign-in shows it on the first page; Guardian's own record covers a
    // change made since, either way.
    const seenIds = [...new Set([...ids, ...waitIds])];
    const known = seenIds.length
      ? (
          await env.DB.prepare(
            `SELECT DISTINCT i.installation_id, i.account_login, i.account_type FROM installations i JOIN candidates c ON c.installation_id = i.installation_id
             WHERE i.all_repos = 1 AND i.removed_at IS NULL AND c.repo_id IN (${seenIds.map((_, i) => `?${i + 1}`).join(",")})`,
          )
            .bind(...seenIds)
            .all<AllReposInstall>()
        ).results
      : [];
    const atSignIn = session.allRepos ?? [];
    const picked = atSignIn.length
      ? new Set(
          (
            await env.DB.prepare(`SELECT installation_id FROM installations WHERE all_repos = 0 AND installation_id IN (${atSignIn.map((_, i) => `?${i + 1}`).join(",")})`)
              .bind(...atSignIn.map((i) => i.installation_id))
              .all<{ installation_id: number }>()
          ).results.map((r) => r.installation_id),
        )
      : new Set<number>();
    const allRepos = [...new Map([...atSignIn.filter((i) => !picked.has(i.installation_id)), ...known].map((i) => [i.installation_id, i])).values()].sort((x, y) =>
      x.account_login.localeCompare(y.account_login),
    );
    const reviewed = waitIds.length
      ? (
          await env.DB.prepare(
            `SELECT c.full_name, c.state FROM candidates c LEFT JOIN installations i ON i.installation_id = c.installation_id
             WHERE c.state IN ('new', 'pending', 'denied') AND COALESCE(i.all_repos, 0) = 0 AND c.repo_id IN (${waitIds.map((_, i) => `?${i + 1}`).join(",")}) ORDER BY c.full_name`,
          )
            .bind(...waitIds)
            .all<WaitingRow>()
        ).results
      : [];
    const waiting = reviewed.filter((r) => r.state !== "denied");
    const denied = reviewed.filter((r) => r.state === "denied");
    const w = url.searchParams.get("welcome");
    const noAddress = !rows.some((r) => r.notify_email || r.notify_pending);
    // An address given before the GitHub install: use it once the repos are in.
    const given = book ? await unseal<{ e: string; exp: number }>(key, readCookie(req, SIGNUP_COOKIE)) : null;
    if (given && (given.exp < Date.now() || rows.length)) {
      let notice: string | null = null;
      if (given.exp >= Date.now() && noAddress && (await allowAlertRequest(env.DB, session.uid))) {
        notice = (await setAddress(env, book!, rows.map((x) => x.repo_id), given.e)).notice;
      }
      const q = new URLSearchParams();
      if (w !== null) q.set("welcome", w);
      if (notice) q.set("notice", notice);
      const qs = q.toString();
      const headers = new Headers({ location: `/apps${qs ? `?${qs}` : ""}` });
      headers.append("set-cookie", cookie(SIGNUP_COOKIE, "", 0));
      return new Response(null, { status: 303, headers });
    }
    // Just installed and no address yet. If their GitHub profile shows a public
    // email, alerts go there by default: Cloudflare sends its confirmation link,
    // and the page tells them so, with a way to change it.
    // Otherwise ask for one. Someone who only came to check is asked when they
    // turn on protection.
    if (book && w !== null && rows.length && noAddress && !given && !checking) {
      if (session.email && (await allowAlertRequest(env.DB, session.uid))) {
        const r = await setAddress(env, book, rows.map((x) => x.repo_id), session.email);
        if (r.ok) return alertsDefaultedPage(session.login, rows.length, session.email, Boolean(r.verified));
      }
      return emailStepPage(session.login, rows.length, session.email);
    }
    const page = appsPage(session.login, rows, url.searchParams.get("notice"), Date.now(), {
      selfService: Boolean(book),
      welcome: w !== null && /^\d$/.test(w) ? Number(w) : null,
      waiting,
      denied,
      prefill: session.email,
      allRepos,
    });
    if (checking && rows.length) page.headers.append("set-cookie", cookie(CHECK_COOKIE, "", 0));
    return page;
  }

  const a = url.pathname.match(/^\/apps\/alerts(?:\/(check|weekly-on|weekly-off))?$/);
  if (req.method === "POST" && a) {
    if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
    if (!book) return new Response("Not found", { status: 404 });
    const marks = ids.map((_, i) => `?${i + 1}`).join(",");
    const mine = ids.length
      ? (await env.DB.prepare(`SELECT repo_id FROM repos WHERE status != 'removed' AND repo_id IN (${marks})`).bind(...ids).all<{ repo_id: number }>()).results.map((r) => r.repo_id)
      : [];
    let notice: string;
    if (a[1] === "check") {
      const n = await promoteVerified(env.DB, book, mine, catchUp(env)).catch(() => -1);
      notice =
        n > 0
          ? "Verified. Alerts will go to that address."
          : n === 0
            ? book.kind === "ses"
              ? "That address isn't confirmed yet. Open the link in Guardian's email, then try again."
              : "Cloudflare hasn't seen the click yet. Open the link in Cloudflare's email, then try again."
            : "Couldn't check just now. Please try again in a minute.";
    } else if (a[1] === "weekly-on" || a[1] === "weekly-off") {
      const on = a[1] === "weekly-on";
      for (const id of mine) await guardian(env, id).setWeeklyNote(on);
      notice = on ? "You'll get a short note every Sunday, even when nothing's wrong." : "Sunday notes are off. You'll still get an email when something needs you.";
    } else if (!(await allowAlertRequest(env.DB, session.uid))) {
      notice = "That's a lot of address changes for one day. Please try again tomorrow.";
    } else {
      notice = (await setAddress(env, book, mine, String((await req.formData()).get("email") ?? ""))).notice;
    }
    return Response.redirect(`${url.origin}/apps?notice=${encodeURIComponent(notice)}`, 303);
  }

  const m = url.pathname.match(/^\/apps\/(\d+)\/(check|pause|resume|build|stop|schedule|unschedule|autobuild-on|autobuild-off|protect|recheck|setup-secrets|setup-identifiers|setup-certs)$/);
  if (req.method === "POST" && m) {
    if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
    const repoId = Number(m[1]);
    // Only repos this person can reach through the App, checked at sign-in.
    if (!session.repos.includes(repoId)) return new Response("Not found", { status: 404 });
    let notice: string;
    if (m[2] === "check") {
      notice = await checkNow(env, repoId);
    } else if (m[2]!.startsWith("setup-")) {
      if (!(await isEnrolled(env, repoId))) return new Response("Not found", { status: 404 });
      notice = await guardian(env, repoId).startSetup(m[2]!.slice(6) as SetupStep);
    } else if (m[2] === "protect" || m[2] === "recheck") {
      if (!(await isEnrolled(env, repoId))) return new Response("Not found", { status: 404 });
      if (m[2] === "recheck") {
        await guardian(env, repoId).recheck();
        notice = "Checked again.";
      } else {
        const on = await guardian(env, repoId).protect();
        notice = on ? "Protection is on. Guardian will keep this app building from now on." : "Protection is already on.";
      }
    } else if (["build", "stop", "schedule", "unschedule"].includes(m[2]!)) {
      // "schedule" and "unschedule" are the old form names, from a page opened before the change.
      if (!(await isEnrolled(env, repoId))) return new Response("Not found", { status: 404 });
      if (m[2] === "stop" || m[2] === "unschedule") {
        await guardian(env, repoId).stopAsap();
        notice = "Stopped. Guardian won't start more tries for that build.";
      } else {
        const r = await guardian(env, repoId).buildAsap();
        notice = !r.ok
          ? r.error
          : r.already
            ? "Guardian is already working on that build."
            : r.startsAt <= Date.now()
              ? "Got it. Guardian is starting your build now and will keep trying through the night."
              : "Got it. Guardian will start trying tonight, when GitHub is most likely to have a Mac free, and keep going every night until your build lands.";
      }
    } else if (m[2] === "autobuild-on" || m[2] === "autobuild-off") {
      if (!(await isEnrolled(env, repoId))) return new Response("Not found", { status: 404 });
      const on = m[2] === "autobuild-on";
      await guardian(env, repoId).setAutoBuilds(on);
      notice = on
        ? "Automatic builds are on. Guardian will start a build when one is due."
        : "Automatic builds are off. Guardian will still email you before your app expires.";
    } else if (m[2] === "resume" && (await needsEmail(env, repoId))) {
      notice = "Add an alert email to turn protection back on.";
    } else {
      if (!(await isEnrolled(env, repoId))) return new Response("Not found", { status: 404 });
      await guardian(env, repoId).setPaused(m[2] === "pause");
      notice = m[2] === "pause" ? "Paused. Guardian won't check this app until you resume it." : "Resumed. Guardian is protecting this app again.";
    }
    return Response.redirect(`${url.origin}/apps?notice=${encodeURIComponent(notice)}`, 303);
  }
  return new Response("Not found", { status: 404 });
}

// The address someone gives before the GitHub install, kept until they're back.
const SIGNUP_COOKIE = "guardian_signup";

// Set by "Check why my build failed", read when the person lands back on their
// page after the GitHub install. Only repos that signed up this recently count.
const CHECK_COOKIE = "guardian_check";

async function check(req: Request, env: Env, url: URL): Promise<Response> {
  if (!settings().signupOpen) return Response.redirect(`${url.origin}/`, 302);
  if (req.method === "GET") return checkStartPage();
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  return new Response(null, { status: 303, headers: { location: INSTALL_URL, "set-cookie": cookie(CHECK_COOKIE, String(Date.now()), 86400) } });
}

async function start(req: Request, env: Env, url: URL): Promise<Response> {
  if (!settings().signupOpen) return Response.redirect(`${url.origin}/`, 302);
  // Without self-service alerts there's nothing to ask for.
  if (!addressBook(env) || !signInConfigured(env)) return Response.redirect(INSTALL_URL, 302);
  if (req.method === "GET") return startPage();
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  const email = normalizeEmail(String((await req.formData()).get("email") ?? ""));
  if (!email) return startPage("That doesn't look like an email address.");
  const value = await seal(await sessionKey(env.GITHUB_APP_PRIVATE_KEY), { e: email, exp: Date.now() + 86400_000 });
  return new Response(null, { status: 303, headers: { location: INSTALL_URL, "set-cookie": cookie(SIGNUP_COOKIE, value, 86400) } });
}

// The build errors Guardian has explained most in the last 90 days, counted
// once per repo, most first, for the Help page.
async function commonErrors(db: D1Database, limit = 8): Promise<{ cause: string; fix: string[] }[]> {
  const rows = (
    await db.prepare("SELECT DISTINCT repo_id, detail FROM events WHERE kind = 'build_failed' AND at > ?1").bind(Date.now() - 90 * DAY).all<{ repo_id: number; detail: string }>()
  ).results;
  return knownCauses()
    .map((c) => ({ ...c, repos: new Set(rows.filter((r) => r.detail.includes(c.cause)).map((r) => r.repo_id)).size }))
    .filter((c) => c.repos > 0)
    .sort((a, b) => b.repos - a.repos)
    .slice(0, limit)
    .map(({ cause, fix }) => ({ cause, fix }));
}

// Past its deadline for an alert address without one.
async function needsEmail(env: Env, repoId: number): Promise<boolean> {
  return Boolean(
    await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND email_due_at < ?2 AND notify_email IS NULL AND notify_pending IS NULL").bind(repoId, Date.now()).first(),
  );
}

// The button in Guardian's confirmation email (only sent with Amazon SES).
// Opening the link shows a button; pressing it confirms. Mail scanners that
// open links on their own don't press buttons.
async function confirm(req: Request, env: Env, url: URL): Promise<Response> {
  const email = await readConfirmLink(env, url.searchParams.get("t"));
  if (!email) return confirmPage("expired");
  if (req.method === "GET") return confirmPage("ask");
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  // Back on Cloudflare, only Cloudflare's link turns alerts on.
  const book = addressBook(env);
  if (book?.kind !== "ses" || !(await markConfirmed(env.DB, email))) return confirmPage("expired");
  await promoteVerified(env.DB, book, [], catchUp(env)).catch(() => 0);
  return confirmPage("done");
}

// Sets where alerts go for a person's repos, then catches them up.
async function setAddress(env: Env, book: AddressBook, repoIds: number[], raw: string): Promise<AlertResult> {
  const r = await requestAlertAddress(env.DB, book, repoIds, raw);
  if (r.full) await addressesFull(env);
  if (r.repoIds) await catchUp(env)(r.repoIds);
  return r;
}

// Resumes repos paused for want of an address, sends any alert that was
// held back, and queues a welcome for a new person, once these repos have one.
const catchUp = (env: Env) => async (ids: number[]) => {
  for (const id of ids) await guardian(env, id).catchUpEmail().catch(() => undefined);
  await queueWelcome(env.DB, ids).catch((e) => console.log(JSON.stringify({ msg: "welcome queue failed", error: String(e) })));
};

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    await loadSettings(env.DB);
    if (url.pathname === "/github/webhook" && req.method === "POST") return webhook(req, env, ctx);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return admin(req, env, url);
    if (url.pathname === "/apps" || url.pathname.startsWith("/apps/") || url.pathname.startsWith("/auth/") || url.pathname === "/setup") return user(req, env, url);
    if (url.pathname === "/start") return start(req, env, url);
    if (url.pathname === "/check") return check(req, env, url);
    if (url.pathname === "/confirm") return confirm(req, env, url);
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/health") return new Response("ok");
    const icon = iconResponse(url.pathname);
    if (icon) return icon;
    if (url.pathname === "/status") return status(env);
    if (url.pathname === "/words" || url.pathname === "/help") {
      const session = signInConfigured(env) ? await getSession(req, await sessionKey(env.GITHUB_APP_PRIVATE_KEY)) : null;
      return url.pathname === "/help" ? helpPage(session?.login ?? null, await commonErrors(env.DB)) : wordsPage(session?.login ?? null);
    }
    if (url.pathname === "/") {
      const session = signInConfigured(env) ? await getSession(req, await sessionKey(env.GITHUB_APP_PRIVATE_KEY)) : null;
      const why = url.searchParams.get("signin");
      return homePage({
        signupOpen: settings().signupOpen,
        signedIn: session?.login ?? null,
        notice: why ? "Sign-in didn't finish. Please try again." : null,
      });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await loadSettings(env.DB);
    // The hourly sweep, plus a light check every 10 minutes for welcome emails that are due.
    if (event.cron === WELCOME_CRON) ctx.waitUntil(sendDueWelcomes(env.DB, mailer(env)).catch((e) => console.log(JSON.stringify({ msg: "welcome send failed", error: String(e) }))));
    else ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;
