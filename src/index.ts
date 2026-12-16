import { accessConfig, verifyAdmin } from "./access";
import { adminPage, checkNow, sendTestEmail, setAlertEmail } from "./admin";
import { recognize } from "./apps";
import { finishSignIn, signInConfigured, signOut, startSignIn } from "./auth";
import { appsPage, homePage, type RepoRow } from "./pages";
import { getSession, sessionKey } from "./session";
import { GitHubApp } from "./github";
import type { Env } from "./guardian";
import { activeRepoIds, overdueRepoIds, setMeta, summary } from "./store";

export { RepoGuardian } from "./guardian";

const HOUR = 60 * 60_000;

function guardian(env: Env, repoId: number) {
  return env.REPO_GUARDIAN.get(env.REPO_GUARDIAN.idFromName(String(repoId)));
}

// Until signup opens, only repos on this list are protected. It is a secret,
// so no one's account name appears in the public repo.
function allowlist(env: Env): Set<string> {
  return new Set(
    (env.ENROLL_ALLOWLIST ?? "")
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

// Hourly. Finds allowlisted repos the App can see, enrolls new ones, removes
// ones that left, and wakes any repo whose timer is overdue. Each repo then
// runs on its own timer; the sweep is only the safety net.
async function sweep(env: Env): Promise<void> {
  const now = Date.now();
  await setMeta(env.DB, { last_sweep_at: String(now) });
  try {
    const allowed = allowlist(env);
    const owners = new Set([...allowed].map((n) => n.split("/")[0]));
    const gh = new GitHubApp(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
    const seen = new Set<number>();
    let listedEveryInstallation = true;

    for (const inst of await gh.listInstallations()) {
      if (!owners.has(inst.account.login.toLowerCase())) continue;
      let repos;
      try {
        repos = await (await gh.forInstallation(inst.id)).listRepos();
      } catch {
        listedEveryInstallation = false;
        continue;
      }
      for (const r of repos) {
        if (!allowed.has(r.full_name.toLowerCase())) continue;
        // The installation listing has no fork parent, so fetch the repo.
        const full = await (await gh.forInstallation(inst.id)).getRepo(r.full_name);
        const app = recognize(full);
        if (!app) continue;
        seen.add(full.id);
        await guardian(env, full.id).enroll({ repoId: full.id, fullName: full.full_name, installationId: inst.id, appKey: app.key });
      }
    }

    // Only drop repos when every installation was read, so a GitHub hiccup
    // never removes anyone's protection.
    if (listedEveryInstallation) {
      for (const id of await activeRepoIds(env.DB)) {
        if (!seen.has(id)) await guardian(env, id).remove();
      }
    }

    for (const id of await overdueRepoIds(env.DB, now - 5 * 60_000)) {
      await guardian(env, id).poke();
    }
    await setMeta(env.DB, { last_sweep_ok_at: String(Date.now()), sweep_error: null });
  } catch (err) {
    await setMeta(env.DB, { sweep_error: String(err).slice(0, 300) });
    throw err;
  }
}

async function status(env: Env): Promise<Response> {
  const now = Date.now();
  const s = await summary(env.DB, now);
  const sweepFresh = s.last_sweep_ok_at !== null && now - s.last_sweep_ok_at < 2 * HOUR;
  // Sign-in and email are part of the service: report them so the watchdog
  // notices if a deploy or a settings change breaks either one.
  const signIn = signInConfigured(env);
  const email = Boolean(env.EMAIL);
  const ok = sweepFresh && s.sweep_error === null && s.overdue_wakes === 0 && signIn && email;
  return Response.json(
    { ok, mode: env.MODE === "live" ? "live" : "dry", checked_at: new Date(now).toISOString(), sign_in_ready: signIn, email_ready: email, ...s },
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

  if (req.method === "GET" && url.pathname === "/admin") {
    return adminPage(env, email, url.searchParams.get("notice"));
  }
  const m = url.pathname.match(/^\/admin\/repos\/(\d+)\/(check|email|test-email)$/);
  if (req.method === "POST" && m) {
    // Only accept form posts from this page, not from other sites.
    if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
    const repoId = Number(m[1]);
    let notice: string;
    if (m[2] === "check") notice = await checkNow(env, repoId);
    else if (m[2] === "email") notice = await setAlertEmail(env, repoId, String((await req.formData()).get("email") ?? ""));
    else notice = await sendTestEmail(env, repoId);
    return Response.redirect(`${url.origin}/admin?notice=${encodeURIComponent(notice)}`, 303);
  }
  return notFound;
}

// Signed-in pages for people whose repos Guardian protects.
async function user(req: Request, env: Env, url: URL): Promise<Response> {
  if (!signInConfigured(env)) return new Response("Not found", { status: 404 });
  if (url.pathname === "/auth/login") return startSignIn(env, url);
  if (url.pathname === "/auth/callback") return finishSignIn(env, req, url);
  if (url.pathname === "/auth/logout") return signOut();

  const session = await getSession(req, await sessionKey(env.GITHUB_APP_PRIVATE_KEY));
  if (!session) return Response.redirect(`${url.origin}/auth/login`, 302);

  if (req.method === "GET" && url.pathname === "/apps") {
    const ids = session.repos.slice(0, 100);
    let rows: RepoRow[] = [];
    if (ids.length) {
      const marks = ids.map((_, i) => `?${i + 1}`).join(",");
      rows = (
        await env.DB.prepare(
          `SELECT r.*, (SELECT run_url FROM events e WHERE e.repo_id = r.repo_id AND e.run_url IS NOT NULL ORDER BY e.id DESC LIMIT 1) AS run_url
           FROM repos r WHERE r.status != 'removed' AND r.repo_id IN (${marks}) ORDER BY r.full_name`,
        )
          .bind(...ids)
          .all<RepoRow>()
      ).results;
    }
    return appsPage(session.login, rows, url.searchParams.get("notice"));
  }

  const m = url.pathname.match(/^\/apps\/(\d+)\/(check|pause|resume|schedule|unschedule)$/);
  if (req.method === "POST" && m) {
    if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
    const repoId = Number(m[1]);
    // Only repos this person can reach through the App, checked at sign-in.
    if (!session.repos.includes(repoId)) return new Response("Not found", { status: 404 });
    let notice: string;
    if (m[2] === "check") {
      notice = await checkNow(env, repoId);
    } else if (m[2] === "schedule" || m[2] === "unschedule") {
      const enrolled = await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND status != 'removed'").bind(repoId).first();
      if (!enrolled) return new Response("Not found", { status: 404 });
      if (m[2] === "unschedule") {
        await guardian(env, repoId).cancelScheduled();
        notice = "Scheduled build cancelled.";
      } else {
        const at = Date.parse(String((await req.formData()).get("at") ?? ""));
        const r = await guardian(env, repoId).scheduleBuild(at);
        notice = r.ok ? "Build scheduled. Guardian will start it at that time and retry if no Mac is free." : r.error;
      }
    } else {
      const enrolled = await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND status != 'removed'").bind(repoId).first();
      if (!enrolled) return new Response("Not found", { status: 404 });
      await guardian(env, repoId).setPaused(m[2] === "pause");
      notice = m[2] === "pause" ? "Paused. Guardian won't check this app until you resume it." : "Resumed. Guardian is protecting this app again.";
    }
    return Response.redirect(`${url.origin}/apps?notice=${encodeURIComponent(notice)}`, 303);
  }
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return admin(req, env, url);
    if (url.pathname === "/apps" || url.pathname.startsWith("/apps/") || url.pathname.startsWith("/auth/")) return user(req, env, url);
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/status") return status(env);
    if (url.pathname === "/") {
      const session = signInConfigured(env) ? await getSession(req, await sessionKey(env.GITHUB_APP_PRIVATE_KEY)) : null;
      const why = url.searchParams.get("signin");
      return homePage({
        signupOpen: env.SIGNUP_OPEN === "true",
        signedIn: session?.login ?? null,
        notice: why ? "Sign-in didn't finish. Please try again." : null,
      });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;
