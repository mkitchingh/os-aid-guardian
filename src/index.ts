import { accessConfig, verifyAdmin } from "./access";
import { adminPage, checkNow } from "./admin";
import { recognize } from "./apps";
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
  const ok = sweepFresh && s.sweep_error === null && s.overdue_wakes === 0;
  return Response.json(
    { ok, mode: env.MODE === "live" ? "live" : "dry", checked_at: new Date(now).toISOString(), ...s },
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
  const m = url.pathname.match(/^\/admin\/repos\/(\d+)\/check$/);
  if (req.method === "POST" && m) {
    // Only accept form posts from this page, not from other sites.
    if (req.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
    const notice = await checkNow(env, Number(m[1]));
    return Response.redirect(`${url.origin}/admin?notice=${encodeURIComponent(notice)}`, 303);
  }
  return notFound;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return admin(req, env, url);
    if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/status") return status(env);
    if (url.pathname === "/") {
      return new Response("OS-AID Guardian keeps DIY diabetes app build workflows running. Not yet open for signup.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sweep(env));
  },
} satisfies ExportedHandler<Env>;
