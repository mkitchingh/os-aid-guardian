import { normalizeEmail } from "./alerts";
import type { Env } from "./guardian";
import { cookie, readCookie, seal, sessionKey, SESSION_COOKIE, SESSION_HOURS, STATE_COOKIE, unseal, type AllReposInstall, type Session } from "./session";

// "Sign in with GitHub" through the GitHub App. Guardian asks GitHub only who
// the person is and which repos they can reach through the App, then forgets
// the GitHub token. Nothing is stored except the signed cookie.

const GH_API = "https://api.github.com";
type Fetcher = typeof fetch;

function ghHeaders(token: string) {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "os-aid-guardian",
  };
}

export function signInConfigured(env: Env): boolean {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
}

export async function startSignIn(env: Env, url: URL): Promise<Response> {
  const key = await sessionKey(env.GITHUB_APP_PRIVATE_KEY, "guardian-oauth-v1");
  const nonce = crypto.randomUUID();
  // Coming from the GitHub App install: land on the welcome screen afterwards.
  const w = url.searchParams.get("welcome");
  const welcome = w !== null && /^\d$/.test(w) ? Number(w) : undefined;
  const state = await seal(key, { n: nonce, exp: Date.now() + 10 * 60_000, w: welcome });
  const auth = new URL("https://github.com/login/oauth/authorize");
  auth.searchParams.set("client_id", env.GITHUB_CLIENT_ID!);
  auth.searchParams.set("redirect_uri", `${url.origin}/auth/callback`);
  auth.searchParams.set("state", nonce);
  return new Response(null, {
    status: 302,
    headers: { location: auth.toString(), "set-cookie": cookie(STATE_COOKIE, state, 600, "/auth") },
  });
}

// Every repo id this person can see through Guardian's App installations, and
// the installations they gave all of their repositories.
export async function accessibleRepoIds(token: string, fetcher: Fetcher = fetch): Promise<{ ids: number[]; allRepos: AllReposInstall[] }> {
  const ids: number[] = [];
  const insts = (await (await fetcher(`${GH_API}/user/installations?per_page=100`, { headers: ghHeaders(token) })).json()) as {
    installations?: { id: number; repository_selection?: string; account?: { login: string; type?: string } }[];
  };
  const allRepos = (insts.installations ?? [])
    .filter((i) => i.repository_selection === "all" && i.account)
    .slice(0, 5)
    .map((i) => ({ installation_id: i.id, account_login: i.account!.login, account_type: i.account!.type ?? null }));
  for (const inst of (insts.installations ?? []).slice(0, 20)) {
    for (let page = 1; page <= 5; page++) {
      const res = await fetcher(`${GH_API}/user/installations/${inst.id}/repositories?per_page=100&page=${page}`, { headers: ghHeaders(token) });
      if (!res.ok) break;
      const body = (await res.json()) as { repositories?: { id: number }[] };
      const repos = body.repositories ?? [];
      ids.push(...repos.map((r) => r.id));
      if (repos.length < 100) break;
    }
  }
  return { ids: [...new Set(ids)], allRepos };
}

export async function finishSignIn(env: Env, req: Request, url: URL, fetcher: Fetcher = fetch): Promise<Response> {
  const fail = (why: string) =>
    new Response(null, { status: 302, headers: { location: `/?signin=${encodeURIComponent(why)}`, "set-cookie": cookie(STATE_COOKIE, "", 0, "/auth") } });

  const stateKey = await sessionKey(env.GITHUB_APP_PRIVATE_KEY, "guardian-oauth-v1");
  const saved = await unseal<{ n: string; exp: number; w?: number }>(stateKey, readCookie(req, STATE_COOKIE));
  const code = url.searchParams.get("code");
  if (!saved || saved.exp < Date.now() || saved.n !== url.searchParams.get("state") || !code) return fail("expired");

  const tokenRes = await fetcher("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "os-aid-guardian" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID!.trim(),
      client_secret: env.GITHUB_CLIENT_SECRET!.trim(),
      code,
      redirect_uri: `${url.origin}/auth/callback`,
    }),
  });
  const tok = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!tok.access_token) {
    // GitHub's reason, e.g. incorrect_client_credentials. Never the secret itself.
    console.log(JSON.stringify({ msg: "sign-in token exchange refused", error: tok.error ?? `http_${tokenRes.status}` }));
    return fail("github");
  }

  const userRes = await fetcher(`${GH_API}/user`, { headers: ghHeaders(tok.access_token) });
  if (!userRes.ok) return fail("github");
  // email is only the address they chose to show on their public GitHub profile.
  const user = (await userRes.json()) as { id: number; login: string; email?: string | null };
  const { ids: reachable, allRepos } = await accessibleRepoIds(tok.access_token, fetcher);
  // Keep only repos Guardian protects, so the cookie stays small.
  const enrolled = new Set(
    (await env.DB.prepare("SELECT repo_id FROM repos WHERE status != 'removed'").all<{ repo_id: number }>()).results.map((r) => r.repo_id),
  );
  const repos = reachable.filter((id) => enrolled.has(id)).slice(0, 200);
  const waitingIds = new Set(
    (await env.DB.prepare("SELECT repo_id FROM candidates WHERE state IN ('new', 'pending', 'denied')").all<{ repo_id: number }>()).results.map((r) => r.repo_id),
  );
  const waiting = reachable.filter((id) => waitingIds.has(id)).slice(0, 50);

  // Done with GitHub: revoke the token so nothing usable is left behind.
  await fetcher(`${GH_API}/applications/${env.GITHUB_CLIENT_ID}/token`, {
    method: "DELETE",
    headers: {
      authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID!.trim()}:${env.GITHUB_CLIENT_SECRET!.trim()}`)}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "os-aid-guardian",
    },
    body: JSON.stringify({ access_token: tok.access_token }),
  }).catch(() => undefined);

  // Remember who signs in and when, for the admin page. Nothing else.
  await env.DB.prepare(
    `INSERT INTO users (github_id, login, first_seen, last_signin) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, last_signin = excluded.last_signin`,
  )
    .bind(user.id, user.login, Date.now())
    .run();
  const seen = Date.now();
  await env.DB.batch([
    ...repos.map((id) =>
      env.DB.prepare(
        `INSERT INTO user_repos (github_id, repo_id, seen_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (github_id, repo_id) DO UPDATE SET seen_at = excluded.seen_at`,
      ).bind(user.id, id, seen),
    ),
    // The admin list's Last sign-in: the repos they can see, and every repo of their own account.
    env.DB.prepare("UPDATE repos SET last_signin = ?1 WHERE repo_id IN (SELECT repo_id FROM user_repos WHERE github_id = ?2 AND seen_at = ?1)").bind(seen, user.id),
    env.DB.prepare("UPDATE repos SET last_signin = ?1 WHERE installation_id IN (SELECT installation_id FROM installations WHERE lower(account_login) = lower(?2))").bind(seen, user.login),
  ]);

  // Bring their repos up to date with GitHub before the page loads. Read only,
  // capped at a few seconds so a slow GitHub never holds up sign-in.
  if (repos.length) {
    const looks = Promise.all(
      repos.slice(0, 10).map((id) => env.REPO_GUARDIAN.get(env.REPO_GUARDIAN.idFromName(String(id))).lookNow().catch(() => undefined)),
    );
    await Promise.race([looks, new Promise((r) => setTimeout(r, 5000))]);
  }

  const email = user.email ? normalizeEmail(user.email) : null;
  const session: Session = { uid: user.id, login: user.login, ...(email ? { email } : {}), repos, waiting, ...(allRepos.length ? { allRepos } : {}), exp: Date.now() + SESSION_HOURS * 3600_000 };
  const key = await sessionKey(env.GITHUB_APP_PRIVATE_KEY);
  const headers = new Headers({ location: saved.w !== undefined ? `/apps?welcome=${saved.w}` : "/apps" });
  headers.append("set-cookie", cookie(SESSION_COOKIE, await seal(key, session), SESSION_HOURS * 3600));
  headers.append("set-cookie", cookie(STATE_COOKIE, "", 0, "/auth"));
  return new Response(null, { status: 302, headers });
}

export function signOut(): Response {
  return new Response(null, { status: 302, headers: { location: "/", "set-cookie": cookie(SESSION_COOKIE, "", 0) } });
}
