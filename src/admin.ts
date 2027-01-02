import { getSent, KEEP_SENT_DAYS, listSent, recordSent } from "./sent";
import { ICON_LINKS } from "./icons";
import { cfConfig, DESTINATION_LIMIT, listDestinations, splitCc } from "./alerts";
import { addressBook, mailer, usingSes } from "./book";
import { sesConfig } from "./ses";
import { appByKey, APPS } from "./apps";
import type { Env } from "./guardian";
import { FROM, noteEmail, testEmail } from "./notify";
import { esc } from "./html";
import { TESTFLIGHT_DAYS } from "./decide";
import { SETUP_STEPS } from "./setup";
import { DAY } from "./time";
import { hourLabel, LABELS, LIMITS, NIGHT_ENDS, NIGHT_STARTS, PROVIDER_LABELS, PROVIDERS, settings, type Settings } from "./settings";

// The operator's pages: totals, the approval queue, a searchable table of
// everyone, a page per repo, and setup details. Built to stay usable with
// thousands of repos: everything is paged and filtered in the database.

interface RepoRow {
  repo_id: number;
  full_name: string;
  app: string;
  status: string;
  mode: string;
  next_check_at: number | null;
  last_check_at: number | null;
  last_upload_at: number | null;
  last_outcome: string | null;
  notify_email?: string | null;
  notify_cc?: string | null;
  scheduled_at?: number | null;
  asap_since?: number | null;
  check_only?: number | null;
  asap_next?: number | null;
  asap_nights?: number | null;
  failure_cause?: string | null;
  failure_fix?: string | null;
  failure_excerpt?: string | null;
  token_no_workflow?: number | null;
  waiting_mac?: number | null;
  push_until?: number | null;
  setup?: string | null;
}

interface EventRow {
  at: number;
  kind: string;
  detail: string;
  run_url: string | null;
}

const fmt = (ms: number | null) =>
  ms === null
    ? "never"
    : new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(ms);

export const PROBLEMS: Record<string, string> = {
  build_failed: "the last build failed and needs a person to fix it",
  runner_retries_exhausted: "GitHub could not find a Mac after all retries",
  stuck: "a build has been running for more than 10 hours",
  dispatch_unconfirmed: "Guardian started a build but could not confirm it began",
  access_lost: "Guardian lost access to the repo",
  github_refused: "GitHub keeps refusing Guardian's changes to this repo",
  config: "Guardian does not recognize this app",
  repo_changed: "the repo was renamed, archived or disabled",
  expiry_warning: "the TestFlight build expires soon with no new build",
  expiring_retrying: "the app expires soon and GitHub had no Mac, so Guardian keeps starting new rounds of tries",
  asap_gave_up: "Build as soon as possible got no Mac on any night for two weeks, so Guardian stopped trying",
};

const RESULTS: Record<string, string> = {
  not_due: "No build is due right now.",
  would_dispatch: "A build is due. In live mode Guardian would start it now.",
  building: "A build is due, so Guardian started it.",
  built: "The latest build finished and uploaded to TestFlight.",
  expiry_warning: "The TestFlight build expires soon.",
};

// Back-to-back tries for one build: restarted a minute or two after each try
// that gets no Mac, until about 7 AM Central, instead of the usual waits.
function pushButton(r: RepoRow): string {
  const on = r.push_until && r.push_until > Date.now();
  return on
    ? ` <form method="post" action="/admin/repos/${r.repo_id}/unpush" class="inline"><button>Stop back-to-back tries</button></form> <span class="muted">On until ${esc(fmt(r.push_until!))}</span>`
    : ` <form method="post" action="/admin/repos/${r.repo_id}/push" class="inline" data-busy="Turning on..."><button>Try back to back until 7 AM</button></form>`;
}

// First-time setup help (see Setup in state.ts): only for an app that has never been built.
function setupButton(r: RepoRow): string {
  if (r.setup) return ` <form method="post" action="/admin/repos/${r.repo_id}/setup-off" class="inline"><button>Turn off setup help</button></form> <span class="muted">Setup help is on</span>`;
  return r.last_upload_at ? "" : ` <form method="post" action="/admin/repos/${r.repo_id}/setup-on" class="inline" data-busy="Turning on..."><button>Turn on setup help</button></form>`;
}

export function sentence(r: RepoRow): string {
  const app = appByKey(r.app)?.name ?? r.app;
  const upload = r.last_upload_at ? `Last TestFlight build ${fmt(r.last_upload_at)}.` : "Last TestFlight build not known yet.";
  switch (r.status) {
    case "building":
      return r.waiting_mac ? `${app} is waiting for GitHub to give its build a Mac. ${upload}` : `${app} is building now and Guardian is watching it. ${upload}`;
    case "attention":
      return `${app} needs a look: ${PROBLEMS[r.last_outcome ?? ""] ?? "see the events below"}. ${upload}`;
    case "paused":
      return `${app} protection is paused. ${upload}`;
    default:
      return `${app} is protected. Next check ${fmt(r.next_check_at)}. ${upload}`;
  }
}

const STYLE = `
*{box-sizing:border-box}body{font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;color:#14181F;background:#F7F8FA}
a{color:#1F5FBF}main{max-width:1180px;margin:0 auto;padding:24px}
header{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:baseline;justify-content:space-between;margin-bottom:8px}
header nav a{margin-left:16px}h1{font-size:22px;margin:0}h2{font-size:18px;margin:28px 0 10px}
.who{color:#4A5361;font-size:13px}.n{background:#F3F6FF;border:1px solid #C9D6FF;padding:10px 14px;border-radius:8px}.n.stop{background:#FFEBE9;border-color:#FF8182}
.set td:first-child{width:38%}.set label{font-weight:600}.set .muted{font-size:13px;margin:4px 0 0}input[type=number]{padding:6px 8px;border:1px solid #C5CCD6;border-radius:8px;width:90px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin:16px 0}
.tile{background:#fff;border:1px solid #E2E6EC;border-radius:10px;padding:12px 14px}.tile .k{font-size:12px;color:#4A5361}.tile .v{font-size:24px;font-weight:700}
.box{background:#fff;border:1px solid #E2E6EC;border-radius:10px;padding:16px;overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:14px}th{text-align:left;font-size:12px;color:#4A5361;font-weight:600;padding:8px;border-bottom:1px solid #E2E6EC;white-space:nowrap}
td{padding:8px;border-bottom:1px solid #EDF0F4;vertical-align:top}tr:last-child td{border-bottom:0}
.pill{display:inline-block;font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid #C5CCD6;white-space:nowrap}
.protected{background:#EEF6F1;border-color:#B7DCC5}.building{background:#EEF3FC;border-color:#BFD0F2}.attention{background:#FFF4E5;border-color:#F1C99A}.paused{background:#F1F2F4}
form.inline{display:inline-flex;gap:6px;align-items:center;margin:0}
button,select,input{font:inherit;font-size:14px}button{padding:6px 12px;border-radius:8px;border:1px solid #14181F;background:#fff;cursor:pointer}button:disabled{color:#666;border-color:#bbb;cursor:wait}
select,input[type=search],input[type=email]{padding:6px 8px;border:1px solid #C5CCD6;border-radius:8px}
.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}.muted{color:#4A5361}.t{white-space:nowrap;color:#4A5361;width:1%}
a.sort{color:inherit;text-decoration:none}a.sort:hover{text-decoration:underline}
table.everyone{table-layout:fixed;min-width:900px}table.everyone td{overflow-wrap:anywhere}table.everyone td.t{width:auto}
table.sortable th{cursor:pointer;user-select:none}
code{background:#F1F2F4;padding:2px 6px;border-radius:6px;font-size:13px;word-break:break-all}
`;

function shell(title: string, email: string, notice: string | null, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${ICON_LINKS}<style>${STYLE}</style></head><body><main>
<header><h1><a href="/admin" style="color:inherit;text-decoration:none">OS-AID Guardian admin</a></h1>
<nav><a href="/admin">Everyone</a><a href="/admin/activity">Activity</a><a href="/admin/report">Report</a><a href="/admin/emails">Sent emails</a><a href="/admin/settings">Settings</a><a href="/admin/setup">Setup</a><a href="/">Site</a></nav></header>
<p class="who">Signed in as ${esc(email)}</p>
${settings().stopAll ? `<p class="n stop"><strong>Guardian is stopped.</strong> Nothing is being checked or built. <a href="/admin/settings">Turn it back on in Settings</a>.</p>` : ""}
${notice ? `<p class="n">${esc(notice)}</p>` : ""}
${body}
</main><script>document.querySelectorAll("table.sortable").forEach(function(t){t.querySelectorAll("th").forEach(function(th,i){th.addEventListener("click",function(){var rows=[].slice.call(t.querySelectorAll("tr")).slice(1);var d=th.dataset.d==="desc"?"asc":"desc";t.querySelectorAll("th").forEach(function(x){delete x.dataset.d;x.textContent=x.textContent.replace(/ [\u25B2\u25BC]$/,"");});th.dataset.d=d;th.textContent+=d==="asc"?" \u25B2":" \u25BC";var val=function(c){return c.dataset.v!==undefined?Number(c.dataset.v):c.textContent.toLowerCase();};rows.sort(function(a,b){var x=val(a.cells[i]),y=val(b.cells[i]);return (x<y?-1:x>y?1:0)*(d==="asc"?1:-1);});rows.forEach(function(r){r.parentNode.appendChild(r);});});});});
document.querySelectorAll("form[data-busy]").forEach(function(f){f.addEventListener("submit",function(){var b=f.querySelector("button");b.disabled=true;b.textContent=f.dataset.busy;});});</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const day = (ms: number | null | undefined) =>
  ms ? new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "2-digit" }).format(ms) : "";

const STATUS_LABEL: Record<string, string> = { protected: "protected", building: "building", attention: "needs a look", paused: "paused" };
const statusLabel = (r: RepoRow) => (r.status === "building" && r.waiting_mac ? "waiting for a Mac" : STATUS_LABEL[r.status] ?? r.status);
const PAGE = 50;
const SORTS: Record<string, string> = {
  attention: "CASE r.status WHEN 'attention' THEN 0 WHEN 'building' THEN 1 WHEN 'paused' THEN 3 ELSE 2 END, r.full_name",
  name: "r.full_name",
  newest: "r.enrolled_at DESC",
  expiry: "r.last_upload_at IS NULL, r.last_upload_at",
};

// Columns of the Everyone table, each sortable by clicking its header.
// width: share of the table, so it always fits the page; long names and emails wrap.
const COLUMNS: { key: string; width: number; label: string; sql: string; first: "asc" | "desc" }[] = [
  { key: "repo", width: 17.5, label: "Repo", sql: "lower(r.full_name)", first: "asc" },
  { key: "account", width: 12, label: "Account", sql: "lower(i.account_login)", first: "asc" },
  { key: "app", width: 11, label: "App", sql: "r.app", first: "asc" },
  { key: "status", width: 11.5, label: "Status", sql: "CASE r.status WHEN 'attention' THEN 0 WHEN 'building' THEN 1 WHEN 'paused' THEN 3 ELSE 2 END", first: "asc" },
  { key: "built", width: 8, label: "Last build", sql: "r.last_upload_at", first: "desc" },
  { key: "until", width: 8, label: "Works until", sql: "r.last_upload_at", first: "asc" },
  { key: "alerts", width: 16, label: "Alerts to", sql: "lower(r.notify_email)", first: "asc" },
  { key: "signed", width: 8, label: "Signed up", sql: "r.enrolled_at", first: "desc" },
  { key: "signin", width: 8, label: "Last sign-in", sql: "r.last_signin", first: "desc" },
];

interface ListRow extends RepoRow {
  account_login: string | null;
  all_repos: number | null; // their installation covers all of the account's repositories
  enrolled_at: number | null;
  last_signin: number | null;
}

interface PendingRow {
  repo_id: number;
  full_name: string;
  app: string | null;
  upstream: string | null;
  reason: string | null;
  created_at: number;
  account_login: string | null;
}

const CANDIDATE_LABEL: Record<string, string> = {
  new: "not looked at yet",
  pending: "waiting for you",
  denied: "you turned it down",
  ignored: "not one of the apps",
  enrolled: "was protected",
};

export async function adminHome(env: Env, email: string, url: URL): Promise<Response> {
  const now = Date.now();
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80);
  const status = url.searchParams.get("status") ?? "";
  const sortParam = url.searchParams.get("sort") ?? "";
  const column = COLUMNS.find((c) => c.key === sortParam);
  const sort = SORTS[sortParam] || column ? sortParam : "attention";
  const dir: "asc" | "desc" = column ? (url.searchParams.get("dir") === "desc" ? "desc" : url.searchParams.get("dir") === "asc" ? "asc" : column.first) : "asc";
  // Empty values always sort last, whichever way.
  const orderBy = column ? `(${column.sql}) IS NULL, ${column.sql} ${dir}, lower(r.full_name)` : SORTS[sort]!;
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  // The list of everyone loads only when asked for, so opening admin stays cheap.
  const show = url.searchParams.has("show") || Boolean(q || status || sortParam) || page > 1;

  const counts = Object.fromEntries(
    (await env.DB.prepare("SELECT status, COUNT(*) AS n FROM repos WHERE status != 'removed' GROUP BY status").all<{ status: string; n: number }>()).results.map(
      (r) => [r.status, r.n],
    ),
  );
  const totalRepos = Object.values(counts).reduce((a, b) => a + b, 0);
  const people = (await env.DB.prepare("SELECT COUNT(*) AS n FROM installations WHERE removed_at IS NULL AND left_at IS NULL").first<{ n: number }>())?.n ?? 0;
  const former = (await env.DB.prepare("SELECT COUNT(*) AS n FROM installations WHERE left_at IS NOT NULL").first<{ n: number }>())?.n ?? 0;
  const week = (await env.DB.prepare("SELECT COUNT(*) AS n FROM repos WHERE status != 'removed' AND enrolled_at >= ?1").bind(now - 7 * 86_400_000).first<{ n: number }>())?.n ?? 0;
  const pending = (
    await env.DB.prepare(
      `SELECT c.repo_id, c.full_name, c.app, c.upstream, c.reason, c.created_at, i.account_login
       FROM candidates c LEFT JOIN installations i ON i.installation_id = c.installation_id
       WHERE c.state = 'pending' ORDER BY c.created_at LIMIT 100`,
    ).all<PendingRow>()
  ).results;
  // Repos the hourly sweep will look at. Repos from an install on all repositories wait for
  // the person to pick their apps instead, and are listed under "Installed, nothing protected".
  // Repos where Guardian has seen an Xcode Cloud build (noted only, for following up by hand).
  const xcodeCloud = (await env.DB.prepare("SELECT COUNT(DISTINCT repo_id) AS n FROM events WHERE kind = 'xcode_cloud'").first<{ n: number }>())?.n ?? 0;
  const waiting = (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM candidates c LEFT JOIN installations i ON i.installation_id = c.installation_id WHERE c.state = 'new' AND COALESCE(i.all_repos, 0) = 0",
    ).first<{ n: number }>()
  )?.n ?? 0;

  const where = ["r.status != 'removed'"];
  const binds: (string | number)[] = [];
  if (q) {
    binds.push(`%${q.toLowerCase()}%`);
    where.push(`(lower(r.full_name) LIKE ?${binds.length} OR lower(COALESCE(i.account_login, '')) LIKE ?${binds.length} OR lower(COALESCE(r.notify_email, '')) LIKE ?${binds.length})`);
  }
  if (STATUS_LABEL[status]) {
    binds.push(status);
    where.push(`r.status = ?${binds.length}`);
  }
  const whereSql = where.join(" AND ");
  const matched = show
    ? ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM repos r LEFT JOIN installations i ON i.installation_id = r.installation_id WHERE ${whereSql}`).bind(...binds).first<{ n: number }>())?.n ?? 0)
    : 0;
  const rows = show
    ? (
        await env.DB.prepare(
          `SELECT r.*, i.account_login, i.all_repos FROM repos r LEFT JOIN installations i ON i.installation_id = r.installation_id
           WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`,
        )
          .bind(...binds)
          .all<ListRow>()
      ).results
    : [];

  const tile = (k: string, v: number, href?: string) =>
    `<div class="tile"><div class="k">${k}</div><div class="v">${href ? `<a href="${href}" style="color:inherit">${v}</a>` : v}</div></div>`;
  const tiles = `<div class="tiles">
${tile("People", people)}${tile("Repos protected", totalRepos)}${tile("Needs a look", counts.attention ?? 0, "/admin?status=attention")}
${tile("Building or waiting", counts.building ?? 0, "/admin?status=building")}${tile("Paused", counts.paused ?? 0, "/admin?status=paused")}
${tile("New this week", week, "/admin?sort=newest")}${tile("Waiting for you", pending.length)}${tile("Xcode Cloud seen", xcodeCloud, "/admin/activity?kind=xcode_cloud&range=all")}${tile("Former users", former, "/admin/activity?kind=taken_off&range=all")}</div>`;

  const appOptions = APPS.map((a) => `<option value="${a.key}">${a.name}</option>`).join("");
  const pendingHtml = pending.length
    ? `<h2>Waiting for your approval</h2><div class="box"><table><tr><th>Repo</th><th>Account</th><th>Forked from</th><th>Why it's waiting</th><th>Added</th><th></th></tr>
${pending
  .map(
    (p) => `<tr><td><a href="https://github.com/${esc(p.full_name)}" target="_blank" rel="noopener">${esc(p.full_name)}</a></td>
<td>${esc(p.account_login ?? "")}</td><td>${esc(p.upstream ?? "")}</td><td>${esc(p.reason ?? "")}</td><td class="t">${day(p.created_at)}</td>
<td style="white-space:nowrap"><form class="inline" method="post" action="/admin/candidates/${p.repo_id}/approve" data-busy="Approving...">
<select name="app" aria-label="Protect as">${p.app ? appOptions.replace(`value="${p.app}"`, `value="${p.app}" selected`) : `<option value="">Protect as...</option>${appOptions}`}</select><button>Approve</button></form>
<form class="inline" method="post" action="/admin/candidates/${p.repo_id}/deny" data-busy="Denying..."><button>Deny</button></form></td></tr>`,
  )
  .join("")}</table></div>`
    : "";

  const link = (o: Record<string, string | number>) => {
    const u = new URLSearchParams({ show: "1", q, status, sort, dir: column ? dir : "", page: String(page), ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)])) });
    for (const [k, v] of [...u.entries()]) if (!v || (k === "page" && v === "1")) u.delete(k);
    return `/admin${u.toString() ? `?${u}` : ""}`;
  };
  const pages = Math.max(1, Math.ceil(matched / PAGE));
  const table = rows.length
    ? `<table class="everyone"><colgroup>${COLUMNS.map((c) => `<col style="width:${c.width}%">`).join("")}</colgroup><tr>${COLUMNS.map((c) => {
        const on = column?.key === c.key;
        const next = on ? (dir === "asc" ? "desc" : "asc") : c.first;
        return `<th><a class="sort" href="${link({ sort: c.key, dir: next, page: 1 })}">${c.label}${on ? (dir === "asc" ? " ▲" : " ▼") : ""}</a></th>`;
      }).join("")}</tr>
${rows
  .map((r) => {
    const expires = r.last_upload_at ? r.last_upload_at + TESTFLIGHT_DAYS * DAY : null;
    return `<tr><td><a href="/admin/repos/${r.repo_id}">${esc(r.full_name)}</a>${r.mode === "live" ? "" : ' <span class="muted">(dry run)</span>'}${r.check_only ? ' <span class="muted">(check only)</span>' : ""}${r.last_upload_at ? "" : ' <span class="muted">(never built)</span>'}${r.scheduled_at ? ' <span class="muted">(build scheduled)</span>' : ""}</td>
<td>${esc(r.account_login ?? "")}${r.all_repos ? ' <span class="muted">(all repos)</span>' : ""}</td><td>${esc(appByKey(r.app)?.name ?? r.app)}</td>
<td><span class="pill ${esc(r.status)}">${esc(statusLabel(r))}</span></td>
<td class="t">${day(r.last_upload_at)}</td><td class="t">${day(expires)}</td><td>${esc(r.notify_email ?? "").replace("@", "@<wbr>")}</td>
<td class="t">${day(r.enrolled_at)}</td><td class="t">${day(r.last_signin)}</td></tr>`;
  })
  .join("")}</table>`
    : `<p class="muted">${q || status ? "No repos match." : "No repos protected yet."}</p>`;

  // Accounts that count toward People but have nothing protected, and what happened to each repo they gave Guardian.
  const unprotected = !show ? [] : (
    await env.DB.prepare(
      `SELECT i.installation_id, i.account_login, i.created_at, i.all_repos, c.repo_id, c.full_name, c.state, c.reason, c.app
       FROM installations i LEFT JOIN candidates c ON c.installation_id = i.installation_id AND c.state != 'removed'
       WHERE i.removed_at IS NULL AND i.left_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM repos r WHERE r.installation_id = i.installation_id AND r.status != 'removed')
       ORDER BY i.created_at DESC, c.full_name`,
    ).all<{ installation_id: number; account_login: string; created_at: number; all_repos: number | null; repo_id: number | null; full_name: string | null; state: string | null; reason: string | null; app: string | null }>()
  ).results;
  const byInstall = new Map<number, { login: string; at: number; all: boolean; repos: string[] }>();
  for (const u of unprotected) {
    const e = byInstall.get(u.installation_id) ?? { login: u.account_login, at: u.created_at, all: u.all_repos === 1, repos: [] };
    byInstall.set(u.installation_id, e);
    if (e.all) continue; // listed as one line below
    // A turned-down repo can still be approved, for example a variant that wasn't recognized at the time.
    const approveForm =
      u.state === "denied" && u.repo_id
        ? ` <form class="inline" method="post" action="/admin/candidates/${u.repo_id}/approve" data-busy="Approving..."><select name="app" aria-label="Protect as">${u.app ? appOptions.replace(`value="${u.app}"`, `value="${u.app}" selected`) : `<option value="">Protect as...</option>${appOptions}`}</select><button>Approve</button></form>`
        : "";
    const why = u.reason && u.reason !== "Denied." ? `: ${esc(u.reason)}` : "";
    if (u.full_name) e.repos.push(`<a href="https://github.com/${esc(u.full_name)}" target="_blank" rel="noopener">${esc(u.full_name)}</a> <span class="muted">(${esc(CANDIDATE_LABEL[u.state ?? ""] ?? u.state ?? "")}${why})</span>${approveForm}`);
    byInstall.set(u.installation_id, e);
  }
  const unprotectedHtml = byInstall.size
    ? `<h2>Installed, nothing protected</h2><p class="muted">These accounts count toward People but have no protected repo.</p><div class="box"><table><tr><th>Account</th><th>Installed</th><th>Repos they gave Guardian</th></tr>${[...byInstall.values()]
        .map((e) => `<tr><td><a href="https://github.com/${esc(e.login)}" target="_blank" rel="noopener">${esc(e.login)}</a></td><td class="t">${esc(fmt(e.at))}</td><td>${e.all ? '<span class="muted">All repositories. Guardian is waiting for them to pick their app repos.</span>' : e.repos.length ? e.repos.join("<br>") : '<span class="muted">None. They installed Guardian without picking a repo.</span>'}</td></tr>`)
        .join("")}</table></div>`
    : "";
  const head = `${tiles}${pendingHtml}${waiting ? `<p class="muted">${waiting} newly added repo${waiting === 1 ? " is" : "s are"} still being looked at. They appear here within the hour.</p>` : ""}`;
  // Until Show is pressed, only the heading and the search controls, nothing below them.
  const controls = `<h2>Everyone</h2>
<form class="filters" method="get" action="/admin">
<input type="hidden" name="show" value="1"><input type="search" name="q" value="${esc(q)}" placeholder="Search repo, account or email" aria-label="Search" style="min-width:260px">
<select name="status" aria-label="Status"><option value="">Any status</option>${Object.entries(STATUS_LABEL)
    .map(([k, v]) => `<option value="${k}"${k === status ? " selected" : ""}>${v}</option>`)
    .join("")}</select>
<select name="sort" aria-label="Sort">${column ? `<option value="${column.key}" selected>By ${column.label.toLowerCase()}${dir === "asc" ? ", up" : ", down"}</option>` : ""}<option value="attention"${sort === "attention" ? " selected" : ""}>Needs a look first</option><option value="name"${sort === "name" ? " selected" : ""}>Name</option><option value="newest"${sort === "newest" ? " selected" : ""}>Newest signups</option><option value="expiry"${sort === "expiry" ? " selected" : ""}>Expiring soonest</option></select>
${column ? `<input type="hidden" name="dir" value="${dir}">` : ""}<button>Show</button>${q || status || column ? ` <a href="/admin?show=1">Clear</a>` : ""}</form>`;
  if (!show) return shell("OS-AID Guardian admin", email, url.searchParams.get("notice"), `${head}\n${controls}`);
  const body = `${head}
${controls}
<div class="box">${table}</div>
<p class="muted">${matched} repo${matched === 1 ? "" : "s"}${pages > 1 ? `, page ${page} of ${pages}` : ""}.
${page > 1 ? `<a href="${link({ page: page - 1 })}">Previous</a>` : ""} ${page < pages ? `<a href="${link({ page: page + 1 })}">Next</a>` : ""}</p>${unprotectedHtml}`;
  return shell("OS-AID Guardian admin", email, url.searchParams.get("notice"), body);
}

// While a build-failed problem is open: the cause, log line and steps Guardian
// stored, the same ones the person's page and alert email use.
function failureBox(r: { failure_cause?: string | null; failure_fix?: string | null; failure_excerpt?: string | null }): string {
  if (!r.failure_cause && !r.failure_excerpt) return "";
  let fix: string[] = [];
  try {
    fix = r.failure_fix ? (JSON.parse(r.failure_fix) as string[]) : [];
  } catch {
    fix = [];
  }
  return `<h2>Why the last build failed</h2><div class="box">
<p style="margin-top:0">${r.failure_cause ? esc(r.failure_cause) : '<span class="muted">No cause found.</span>'}</p>
${r.failure_excerpt ? `<p class="muted" style="margin:0 0 4px">From the build log:</p><pre style="white-space:pre-wrap;word-break:break-word;margin:0 0 12px">${esc(r.failure_excerpt)}</pre>` : ""}
${fix.length ? `<ol style="margin:0">${fix.map((f) => `<li>${esc(f)}</li>`).join("")}</ol>` : ""}
</div>`;
}

export async function adminRepo(env: Env, email: string, repoId: number, notice: string | null): Promise<Response | null> {
  const r = await env.DB.prepare(
    `SELECT r.*, i.account_login FROM repos r LEFT JOIN installations i ON i.installation_id = r.installation_id WHERE r.repo_id = ?1`,
  )
    .bind(repoId)
    .first<ListRow>();
  if (!r) return null;
  const events = (
    await env.DB.prepare("SELECT at, kind, detail, run_url FROM events WHERE repo_id = ?1 ORDER BY id DESC LIMIT 100").bind(repoId).all<EventRow>()
  ).results;
  const rows = events
    .map(
      (e) =>
        `<tr><td class="t">${esc(fmt(e.at))}</td><td>${esc(e.detail)}${e.run_url ? ` <a href="${esc(e.run_url)}" target="_blank" rel="noopener">run</a>` : ""}</td></tr>`,
    )
    .join("");
  const body = `<p><a href="/admin">Everyone</a></p>
<div class="box">
<h2 style="margin-top:0">${esc(r.full_name)} <span class="pill ${esc(r.status)}">${esc(statusLabel(r))}</span> <span class="muted" style="font-size:13px;font-weight:normal">${r.check_only ? "check only · " : ""}${r.mode === "live" ? "live" : "dry run"}${r.account_login ? ` · account ${esc(r.account_login)}` : ""}</span></h2>
<p>${esc(sentence(r))}${r.scheduled_at ? ` Guardian's extra try set for ${esc(fmt(r.scheduled_at))}.` : ""}${r.asap_since ? ` Build ASAP asked ${esc(fmt(r.asap_since))}; next try ${esc(fmt(r.asap_next ?? r.asap_since))}${r.asap_nights ? `, ${r.asap_nights} night${r.asap_nights === 1 ? "" : "s"} without a Mac` : ""}.` : ""}</p>
<form method="post" action="/admin/repos/${r.repo_id}/email" class="inline" style="flex-wrap:wrap;margin:0 0 12px">
<label for="e${r.repo_id}" class="muted">Alerts go to</label>
<input id="e${r.repo_id}" name="email" type="email" value="${esc(r.notify_email ?? "")}" placeholder="not set" style="min-width:260px"><button>Save</button></form>
<form method="post" action="/admin/repos/${r.repo_id}/cc" class="inline" style="flex-wrap:wrap;margin:0 0 12px">
<label for="c${r.repo_id}" class="muted">Also send to</label>
<input id="c${r.repo_id}" name="cc" type="text" value="${esc(splitCc(r.notify_cc).join(", "))}" placeholder="none (only you can see this)" style="min-width:260px"><button>Save</button></form>
<div style="display:flex;flex-wrap:wrap;gap:8px">
<form method="post" action="/admin/repos/${r.repo_id}/test-email" class="inline" data-busy="Sending..."><button${r.notify_email || r.notify_cc ? "" : " disabled"}>Send test email</button></form>
<form method="post" action="/admin/repos/${r.repo_id}/refresh" class="inline" data-busy="Refreshing..."><button title="Reads GitHub again and updates this page. Never starts a build.">Refresh</button></form><form method="post" action="/admin/repos/${r.repo_id}/check" class="inline" data-busy="Checking..."><button title="Runs Guardian's check. If the repo needs a look or a build is due, this starts a build, like the person's I fixed it, try again.">Check now</button></form>${pushButton(r)}${setupButton(r)}${r.check_only ? `<form method="post" action="/admin/repos/${r.repo_id}/protect" class="inline" data-busy="Turning on..."><button>Turn on protection</button></form>` : ""}
<a href="/admin/emails?repo=${r.repo_id}" style="align-self:center">Sent emails</a>
<a href="https://github.com/${esc(r.full_name)}/actions" target="_blank" rel="noopener" style="align-self:center">Actions on GitHub</a></div>
</div>
${failureBox(r)}${r.token_no_workflow ? `<p class="muted" style="margin:-8px 0 20px">Showing the person the GH_PAT warning (missing the workflow permission), from their last Check status log.</p>` : ""}
<h2>Send a message</h2><div class="box">
<p class="muted" style="margin-top:0">Goes to this repo's alert addresses, in the same look as Guardian's alerts. Leave a blank line between paragraphs. Put one step per line.</p>
<form method="post" action="/admin/repos/${r.repo_id}/note" data-busy="Sending..." style="display:grid;gap:8px;max-width:640px">
<input name="subject" required placeholder="Subject" value="${esc(appByKey(r.app)?.name ?? r.app)}: ">
<input name="headline" required placeholder="Headline">
<textarea name="message" required rows="6" placeholder="Message"></textarea>
<textarea name="steps" rows="5" placeholder="Steps (optional, one per line)"></textarea>
<div><button${r.notify_email || r.notify_cc ? "" : " disabled"}>Send message</button></div>
</form></div>
<h2>Events</h2><div class="box"><table>${rows || '<tr><td colspan="2">No events yet.</td></tr>'}</table></div>`;
  return shell(`${r.full_name} · Guardian admin`, email, notice, body);
}

// Settings: switches and numbers that used to need a code change. Each change
// is logged in Activity with the old and new value.
export function adminSettings(email: string, notice: string | null): Response {
  const s = settings();
  const row = (k: keyof Settings, control: string, help: string) =>
    `<tr><td><label for="${k}">${esc(LABELS[k])}</label></td><td>${control}<p class="muted">${help}</p></td></tr>`;
  const box = (k: "signupOpen" | "stopAll" | "welcomeEmails") => `<input type="checkbox" id="${k}" name="${k}"${s[k] ? " checked" : ""}>`;
  const hours = (k: "nightStart" | "nightEnd", list: number[]) =>
    `<select id="${k}" name="${k}">${list.map((h) => `<option value="${h}"${h === s[k] ? " selected" : ""}>${hourLabel(h)}</option>`).join("")}</select>`;
  const num = (k: keyof typeof LIMITS) => `<input type="number" id="${k}" name="${k}" min="${LIMITS[k][0]}" max="${LIMITS[k][1]}" step="1" required value="${s[k]}">`;
  const body = `<h2 style="margin-top:12px">Settings</h2>
<form method="post" action="/admin/settings" data-busy="Saving..."><div class="box"><table class="set">
${row("signupOpen", box("signupOpen"), "Shows the Set up with GitHub button on the home page. When it's off, new repos wait for your approval on the Everyone page.")}
${row("stopAll", box("stopAll"), "For emergencies, like GitHub complaining about Guardian. Guardian stops checking repos, starting builds and sending build alerts. Builds already running finish on their own. When you uncheck it, Guardian picks up where it left off within about an hour.")}
${row("welcomeEmails", box("welcomeEmails"), "The one-time email new people get once their alert address is confirmed. While it's off, none are sent. Ones still waiting after 14 days are dropped.")}
${row("nightStart", hours("nightStart", NIGHT_STARTS), "Builds waiting for a Mac are retried mostly at night, when GitHub's Macs are least busy. Central standard time: during daylight saving time it runs an hour later on the clock.")}
${row("nightEnd", hours("nightEnd", NIGHT_ENDS), "When the night tries stop.")}
${row("refusalsBeforeStop", num("refusalsBeforeStop"), `When GitHub keeps refusing Guardian in one repo, Guardian stops its hourly retries after this many and tries once more at the next weekly check. ${LIMITS.refusalsBeforeStop[0]} to ${LIMITS.refusalsBeforeStop[1]}.`)}
${row("emailProvider", `<select id="emailProvider" name="emailProvider">${PROVIDERS.map((p) => `<option value="${p}"${p === s.emailProvider ? " selected" : ""}>${PROVIDER_LABELS[p]}</option>`).join("")}</select>`, "Cloudflare can only email addresses verified in its account, 200 at most. Amazon SES can email anyone, and Guardian confirms each address with its own email. Switching to SES keeps every confirmed address. It needs the SES keys on the Setup page first.")}
${row("leaveDays", num("leaveDays"), `Counted from when an account's last protected repo leaves Guardian. ${LIMITS.leaveDays[0]} to ${LIMITS.leaveDays[1]}. 60 or more is recommended: it covers two monthly builds, so someone who comes back finds everything as it was.`)}
</table></div><p><button>Save</button> <span class="muted">Changes are logged in <a href="/admin/activity?kind=setting_changed&amp;range=all">Activity</a>.</span></p></form>`;
  return shell("Settings · Guardian admin", email, notice, body);
}

// How Amazon SES is set up, for the Setup page.
async function sesStatus(env: Env): Promise<string> {
  if (!sesConfig(env))
    return `<p>Amazon SES: not set up. To send through it, add two Worker secrets for the IAM user <code>guardian-ses</code>: <code>SES_ACCESS_KEY_ID</code> and <code>SES_SECRET_ACCESS_KEY</code>. Then pick Amazon SES in <a href="/admin/settings">Settings</a>.</p>`;
  if (!usingSes(env)) return `<p>Amazon SES: the keys are set. Email still goes through Cloudflare until you pick Amazon SES in <a href="/admin/settings">Settings</a>.</p>`;
  const n = await env.DB.prepare("SELECT COUNT(confirmed_at) AS ok, COUNT(*) - COUNT(confirmed_at) AS waiting FROM email_addresses").first<{ ok: number; waiting: number }>();
  const stopped = (await env.DB.prepare("SELECT email, reason, at FROM email_suppressed ORDER BY at DESC LIMIT 50").all<{ email: string; reason: string; at: number }>()).results;
  return `<p>Email goes through Amazon SES. ${n?.ok ?? 0} confirmed addresses, ${n?.waiting ?? 0} waiting for the person to confirm.</p>
${stopped.length ? `<p>SES stopped email to these, so Guardian doesn't email them:</p><ul>${stopped.map((x) => `<li>${esc(x.email)}: ${x.reason === "COMPLAINT" ? "marked as spam" : "bounced"}, ${esc(new Date(x.at).toISOString().slice(0, 10))}</li>`).join("")}</ul><p class="muted">To email one again, remove it from the suppression list in the SES console and from the <code>email_suppressed</code> table in D1.</p>` : ""}`;
}

export async function adminSetup(env: Env, email: string, webhookSecret: string, origin: string): Promise<Response> {
  const cf = cfConfig(env);
  let alerts: string;
  if (!cf) {
    alerts = `<p>People can't set their own alert address yet. To turn it on, create a Cloudflare API token with <strong>Account, Email Routing Addresses, Edit</strong> for this account, then add two Worker secrets: <code>CF_EMAIL_TOKEN</code> (the token) and <code>CF_ACCOUNT_ID</code> (the account ID).</p>`;
  } else {
    const used = await listDestinations(cf)
      .then((d) => d.length)
      .catch(() => null);
    alerts =
      used === null
        ? `<p>Self-service is on, but Guardian couldn't reach Cloudflare's address list just now. If this keeps happening, check the token's permission.</p>`
        : `<p>Self-service is on. ${used} of ${DESTINATION_LIMIT} verified addresses used in the Cloudflare account. That limit is Cloudflare's for the Workers free plan.</p>`;
  }
  alerts += await sesStatus(env);
  const meta = Object.fromEntries((await env.DB.prepare("SELECT key, value FROM meta").all<{ key: string; value: string }>()).results.map((r) => [r.key, r.value]));
  const body = `<h2>GitHub webhook</h2><div class="box">
<p>Guardian learns about new installs and repo changes instantly through the GitHub App's webhook. In the App's settings, under <strong>Webhook</strong>: tick <strong>Active</strong>, and use these two values.</p>
<p>Webhook URL<br><code>${esc(origin)}/github/webhook</code></p>
<p>Webhook secret<br><code>${esc(webhookSecret)}</code></p>
<p class="muted">The secret is derived from the App's private key, so nothing extra is stored. If you rotate the key, the secret changes: paste the new one here into GitHub.</p></div>
<h2>After install</h2><div class="box">
<p>So people land on their Guardian page right after installing, set the App's <strong>Setup URL</strong> (under Post installation in the App's settings) to:</p>
<p><code>${esc(origin)}/setup</code></p>
<p class="muted">Also tick <strong>Redirect on update</strong>, so people who add a repo later come back too.</p></div>
<h2>Alert addresses</h2><div class="box">${alerts}</div>
<h2>Service</h2><div class="box"><table>
<tr><td>Signup open</td><td>${settings().signupOpen ? "yes" : "no: recognized forks wait for approval unless they are on the allowlist"} (<a href="/admin/settings">change</a>)</td></tr>
<tr><td>Mode</td><td>${env.MODE === "live" ? "live" : "dry run"}</td></tr>
<tr><td>Last hourly sweep</td><td>${meta.last_sweep_ok_at ? esc(fmt(Number(meta.last_sweep_ok_at))) : "never"}${meta.sweep_error ? ` (last error: ${esc(meta.sweep_error)})` : ""}</td></tr>
<tr><td>Signup emails go to</td><td>${esc((env.ADMIN_EMAILS ?? "").split(/[\s,]+/)[0] ?? "")}</td></tr>
</table></div>`;
  return shell("Setup · Guardian admin", email, null, body);
}

// Refresh: reads GitHub again and updates this page. Never starts a build.
export async function refreshRepo(env: Env, repoId: number): Promise<string> {
  const exists = await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND status != 'removed'").bind(repoId).first();
  if (!exists) return "That repo is not enrolled.";
  const s = await env.REPO_GUARDIAN.get(env.REPO_GUARDIAN.idFromName(String(repoId))).lookNow(true);
  if (!s) return "Nothing to refresh.";
  if (s.paused) return "Protection is paused, so Guardian didn't look.";
  if (s.phase === "following") return "A build is running. Guardian is already following it, so there was nothing to refresh.";
  return "Refreshed from GitHub. Nothing was started.";
}

export async function checkNow(env: Env, repoId: number): Promise<string> {
  const exists = await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND status != 'removed'").bind(repoId).first();
  if (!exists) return "That repo is not enrolled.";
  const stub = env.REPO_GUARDIAN.get(env.REPO_GUARDIAN.idFromName(String(repoId)));
  const before = await stub.state();
  if (before?.lastCheckAt && Date.now() - before.lastCheckAt < 30_000) return "Checked moments ago. The result is below.";
  const s = await stub.checkNow();
  if (!s) return "Nothing to check.";
  // When Guardian didn't run a check, say why, not the result of an earlier build.
  if (s.setup?.current) return `Setup help is running ${SETUP_STEPS[s.setup.current.step].label}, so Guardian didn't check for a build.`;
  if (s.paused) return "Protection is paused, so Guardian didn't check anything or start a build.";
  if (s.checkOnly) return "This repo is only being checked. Guardian looked at its recent builds and started nothing.";
  if (before?.run && s.run?.id === before.run.id && (s.phase === "following" || s.phase === "retry_wait")) return "A build is already under way, so Guardian kept working on it and started nothing new.";
  const code = s.lastOutcome ?? "";
  const plain = RESULTS[code] ?? (PROBLEMS[code] ? `Needs a look: ${PROBLEMS[code]}.` : "See the events below.");
  return `Check finished. ${plain}`;
}

export async function setAlertEmail(env: Env, repoId: number, email: string): Promise<string> {
  const clean = email.trim().toLowerCase();
  if (clean && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return "That doesn't look like an email address.";
  await env.DB.prepare("UPDATE repos SET notify_email = ?2 WHERE repo_id = ?1").bind(repoId, clean || null).run();
  if (!clean) return "Alert address removed.";
  if (!usingSes(env)) return `Alerts will go to ${clean}. It must be a verified destination address in Cloudflare, or sending fails.`;
  const unconfirmed = await askToConfirm(env, [clean]);
  return unconfirmed.length ? `Alerts will go to ${clean} once it's confirmed. ${confirmNote(env, unconfirmed)}` : `Alerts will go to ${clean}.`;
}

// Adds addresses to the address list. Returns the ones not confirmed yet,
// which have just been sent a link (or couldn't be added).
async function askToConfirm(env: Env, list: string[]): Promise<string[]> {
  const book = addressBook(env);
  if (!book) return [];
  const out: string[] = [];
  for (const e of list) {
    const d = await book.add(e).catch(() => null);
    if (!d?.verified) out.push(e);
  }
  return out;
}

const confirmNote = (env: Env, list: string[]) =>
  usingSes(env)
    ? `Guardian has emailed ${list.join(", ")} a link to confirm it.`
    : `Cloudflare has sent a verification email to ${list.join(", ")}. Alerts reach that address once the link in it is clicked.`;

// Extra alert addresses for one repo, admin only. Each new one gets a
// confirmation email, and alerts reach it once it's confirmed.
export async function setAlertCc(env: Env, repoId: number, raw: string): Promise<string> {
  const list = [...new Set(splitCc(raw))];
  const bad = list.filter((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  if (bad.length) return `That doesn't look like an email address: ${bad.join(", ")}.`;
  await env.DB.prepare("UPDATE repos SET notify_cc = ?2 WHERE repo_id = ?1").bind(repoId, list.length ? list.join(",") : null).run();
  if (!list.length) return "Extra alert addresses removed.";
  const unverified = await askToConfirm(env, list);
  return unverified.length ? `Saved. ${confirmNote(env, unverified)}` : `Saved. Alerts also go to ${list.join(", ")}.`;
}

export async function sendNote(env: Env, repoId: number, form: FormData): Promise<string> {
  const f = (k: string) => String(form.get(k) ?? "").trim();
  const [subject, headline, message] = [f("subject"), f("headline"), f("message")];
  if (!subject || !headline || !message) return "Fill in the subject, headline and message.";
  const m = noteEmail(subject, headline, message, f("steps"));
  const result = await sendToRepo(env, repoId, m, "Message");
  await env.DB.prepare("INSERT INTO events (repo_id, at, kind, detail) VALUES (?1, ?2, 'note', ?3)")
    .bind(repoId, Date.now(), `${result} Subject: ${subject}`)
    .run();
  return result;
}

export async function sendTestEmail(env: Env, repoId: number): Promise<string> {
  return sendToRepo(env, repoId, testEmail(), "Test email");
}

async function sendToRepo(env: Env, repoId: number, m: { subject: string; text: string; html: string }, label: string): Promise<string> {
  const row = await env.DB.prepare("SELECT notify_email, notify_cc FROM repos WHERE repo_id = ?1")
    .bind(repoId)
    .first<{ notify_email: string | null; notify_cc: string | null }>();
  const all = [...new Set([...(row?.notify_email ? [row.notify_email] : []), ...splitCc(row?.notify_cc)])];
  if (!all.length) return "Set an alert address first.";
  const mail = mailer(env);
  if (!mail) return "Email sending is not set up on this Worker.";
  const out: string[] = [];
  for (const to of all) {
    try {
      await mail.send({ from: FROM, to, subject: m.subject, text: m.text, html: m.html });
      out.push(`sent to ${to}`);
      await recordSent(env.DB, { repoId, to, kind: label === "Message" ? "message" : "test", ...m });
    } catch (e) {
      const code = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
      await recordSent(env.DB, { repoId, to, kind: label === "Message" ? "message" : "test", ...m, error: code });
      out.push(
        code === "E_RECIPIENT_PLAN_RESTRICTED" || code === "E_RECIPIENT_NOT_ALLOWED"
          ? `not sent to ${to} (not a verified address in Cloudflare yet)`
          : code === "E_RECIPIENT_SUPPRESSED"
            ? `not sent to ${to} (Amazon SES stopped email to it after a bounce or spam report)`
          : `not sent to ${to} (${code})`,
      );
    }
  }
  return `${label} ${out.join("; ")}.`;
}

const SENT_PAGE = 50;
const KIND_LABEL: Record<string, string> = { confirm: "Confirm address", message: "Message", test: "Test", welcome: "Welcome", operator: "Notice to you, not to the user", heads_up: "Heads-up about an earlier failure" };

// Every email Guardian sent in the last 90 days, newest first. ?repo= narrows it to one repo.
export async function adminEmails(env: Env, email: string, url: URL): Promise<Response> {
  const repoParam = url.searchParams.get("repo");
  const repoId = repoParam && /^\d+$/.test(repoParam) ? Number(repoParam) : null;
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
  const { rows, total } = await listSent(env.DB, repoId, SENT_PAGE, (page - 1) * SENT_PAGE);
  const name = repoId === null ? null : rows[0]?.full_name ?? (await env.DB.prepare("SELECT full_name FROM repos WHERE repo_id = ?1").bind(repoId).first<{ full_name: string }>())?.full_name ?? `repo ${repoId}`;
  const list = rows
    .map(
      (r) => `<tr><td class="t">${esc(fmt(r.at))}</td><td><a href="/admin/emails/${r.id}">${esc(r.subject)}</a>${r.error ? ` <span class="pill attention">not sent</span>` : ""}</td><td>${esc(r.to_addr)}</td><td>${r.repo_id ? `<a href="/admin/repos/${r.repo_id}">${esc(r.full_name ?? String(r.repo_id))}</a>` : '<span class="muted">none</span>'}</td><td class="muted">${esc(KIND_LABEL[r.kind] ?? r.kind)}</td></tr>`,
    )
    .join("");
  const q = (p: number) => `/admin/emails?${repoId === null ? "" : `repo=${repoId}&`}page=${p}`;
  const pager =
    total > SENT_PAGE
      ? `<p>${page > 1 ? `<a href="${q(page - 1)}">Newer</a> ` : ""}Page ${page} of ${Math.ceil(total / SENT_PAGE)}${page * SENT_PAGE < total ? ` <a href="${q(page + 1)}">Older</a>` : ""}</p>`
      : "";
  const body = `<h2>Sent emails${name ? ` for ${esc(name)}` : ""}</h2>
<p class="muted">Every email Guardian sent in the last ${KEEP_SENT_DAYS} days, including ones that failed to send.${repoId === null ? "" : ' <a href="/admin/emails">Show all</a>'}</p>
<div class="box"><table><tr><th>When</th><th>Subject</th><th>To</th><th>Repo</th><th>Kind</th></tr>${list || '<tr><td colspan="5">No emails yet.</td></tr>'}</table></div>${pager}`;
  return shell("Sent emails · Guardian admin", email, null, body);
}

// One email, shown as the person received it. The HTML is shown in a sandboxed frame so nothing in it can run.
// Its links open in a new tab, as they would from the person's mail app.
export async function adminEmail(env: Env, email: string, id: number): Promise<Response> {
  const r = await getSent(env.DB, id);
  if (!r) return shell("Not found · Guardian admin", email, "That email isn't on file. Emails are kept for 90 days.", "");
  const view = r.html
    ? `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" title="The email" srcdoc="${esc(`<base target="_blank">${r.html}`)}" style="width:100%;height:720px;border:1px solid #E2E6EC;border-radius:10px;background:#EEF0F3"></iframe>`
    : `<div class="box"><pre style="white-space:pre-wrap;margin:0;font:14px/1.6 ui-monospace,Menlo,Consolas,monospace">${esc(r.text)}</pre></div>`;
  const body = `<p><a href="/admin/emails${r.repo_id ? `?repo=${r.repo_id}` : ""}">Sent emails</a></p>
<div class="box"><h2 style="margin-top:0">${esc(r.subject)}</h2>
<p class="muted" style="margin:0">${esc(fmt(r.at))} · to ${esc(r.to_addr)} · ${esc(KIND_LABEL[r.kind] ?? r.kind)}${r.repo_id ? ` · <a href="/admin/repos/${r.repo_id}">${esc(r.full_name ?? String(r.repo_id))}</a>` : ""}</p>
${r.error ? `<p class="n" style="margin:12px 0 0">Not sent: ${esc(r.error)}</p>` : ""}</div>
<h2>As received</h2>${view}
${r.html ? `<details style="margin-top:16px"><summary>Plain-text version</summary><div class="box" style="margin-top:8px"><pre style="white-space:pre-wrap;margin:0;font:14px/1.6 ui-monospace,Menlo,Consolas,monospace">${esc(r.text)}</pre></div></details>` : ""}`;
  return shell(`${r.subject} · Guardian admin`, email, null, body);
}

// ---------- Activity ----------

export const RANGES: Record<string, { label: string; ms: number | null }> = {
  "24h": { label: "Last 24 hours", ms: 86_400_000 },
  "7d": { label: "Last 7 days", ms: 7 * 86_400_000 },
  "30d": { label: "Last 30 days", ms: 30 * 86_400_000 },
  "90d": { label: "Last 90 days", ms: 90 * 86_400_000 },
  all: { label: "All time", ms: null },
};

// What each kind of event means, in a few words.
const EVENT_LABEL: Record<string, string> = {
  setting_changed: "Setting changed",
  enrolled: "Signed up",
  dispatched: "Started a build",
  rerun: "Retried a build",
  add_ids_started: "Started Add Identifiers",
  add_ids_rerun: "Retried Add Identifiers",
  add_ids_done: "Add Identifiers done",
  xcode_cloud: "Xcode Cloud seen",
  taken_off: "Taken off Guardian on GitHub",
  addresses_cleared: "Alert address taken off Cloudflare",
  add_ids_failed: "Add Identifiers failed",
  add_ids_no_mac: "No Mac for Add Identifiers",
  would_add_ids: "Dry run: would run Add Identifiers",
  new_run: "Started a new run (restart limit)",
  restart_lost: "Try never queued: new run",
  runner_start: "No Mac from GitHub",
  enabled: "Turned the workflow back on",
  built: "Reached TestFlight",
  build_failed: "Build failed",
  runner_retries_exhausted: "Gave up after retries",
  expiring_retrying: "Kept trying near expiry",
  expiry_warning: "Expiry warning",
  emailed: "Emailed the user",
  email_failed: "Email failed",
  no_alert_address: "No alert address",
  note: "Message you sent",
  scheduled: "User scheduled a build",
  check_only: "Signed up to check only",
  protection_on: "User turned on protection",
  asap: "User asked for a build ASAP",
  expiring_start: "Started tries: app expiring",
  run_gone: "Build deleted on GitHub",
  upload_found: "Found a newer TestFlight build",
  run_cancelled: "Build cancelled on GitHub",
  holiday_retry: "Holiday: trying again today",
  first_look_cancelled: "First look: build was cancelled",
  cancel_not_failure: "Cancelled, not failed",
  asap_cancelled: "User stopped the ASAP build",
  asap_done: "ASAP build not needed (a build landed)",
  asap_night: "ASAP: night of tries started",
  asap_night_over: "ASAP: no Mac all night",
  push_on: "You turned on back-to-back tries",
  push_off: "You turned off back-to-back tries",
  asap_stopped: "ASAP stopped: build needs a fix",
  asap_resumed: "ASAP resumed after someone else's tries",
  asap_gave_up: "ASAP gave up after 14 nights",
  scheduled_cancelled: "Scheduled build cancelled",
  scheduled_skipped: "Scheduled build skipped",
  first_look: "First look",
  cause_found: "Found the cause",
  address_unverified: "Address not verified",
  first_look_no_mac: "First look: no Mac",
  newer_build: "A newer build landed",
  fixed_by_build: "Fixed by a later build",
  restarted_by_someone_else: "Someone else retried",
  left_to_others: "Left to someone else",
  took_over: "Guardian took over the retries",
  daily_cap: "Daily restart limit reached",
  access_lost: "Lost access",
  github_refused: "GitHub keeps refusing",
  repo_changed: "Repo changed",
  stuck: "Build stuck",
  dispatch_unconfirmed: "Build start not confirmed",
  not_due: "Nothing due",
  built_recently: "Built recently",
  found_recent_run: "Found a build already running",
  runner_wait: "Waiting for a Mac",
  workflow_off: "Workflow off (old alert)",
  auto_builds_off: "Build due, but automatic builds are off",
  auto_builds_off_set: "User turned off automatic builds",
  auto_builds_on: "User turned on automatic builds",
  weekly_note_on: "User turned on the Sunday note",
  weekly_note_off: "User turned off the Sunday note",
  weekly_note: "Sunday note",
  compare_failed: "Couldn't compare with upstream",
  sync_blocked: "Couldn't sync from upstream",
  token_no_workflow: "GH_PAT missing workflow access",
  settings_unreadable: "Couldn't read repo settings",
  schedule_found: "Found the fork's schedule",
  no_schedule: "Fork has no build schedule",
  waiting_for_fork: "Waiting for the fork's own run",
  would_dispatch: "Dry run: would start a build",
  would_rerun: "Dry run: would retry",
  would_enable: "Dry run: would turn the workflow on",
  would_email: "Dry run: would email",
  built_by_guardian: "Guardian's build reached TestFlight",
  runner_miss: "No Mac from GitHub",
  operator: "Notice to you",
  config: "Setup problem",
  heads_up: "Found an earlier failure",
  paused: "Paused",
  resumed: "Resumed",
  email_paused: "Paused: no alert email",
  email_resumed: "Resumed: alert email added",
  internal_error: "Guardian error",
  error: "Error",
};
const eventLabel = (k: string) => EVENT_LABEL[k] ?? k.replace(/_/g, " ");

// The tiles at the top: the main things Guardian did.
const TILES: [string, string][] = [
  ["New signups", "enrolled"],
  ["Builds Guardian started", "dispatched"],
  ["Retries", "rerun"],
  ["No Mac from GitHub", "runner_start"],
  ["Workflows turned back on", "enabled"],
  ["Reached TestFlight", "built"],
  ["Builds failed", "build_failed"],
  ["Gave up after retries", "runner_retries_exhausted"],
  ["Expiry warnings", "expiry_warning"],
  ["Messages you sent", "note"],
];
const BY_REPO = ["dispatched", "rerun", "runner_start", "enabled", "built", "build_failed"];
const ACTIVITY_PAGE = 100;

export async function adminActivity(env: Env, email: string, url: URL): Promise<Response> {
  const now = Date.now();
  const rangeKey = RANGES[url.searchParams.get("range") ?? ""] ? url.searchParams.get("range")! : "24h";
  const range = RANGES[rangeKey]!;
  const since = range.ms === null ? 0 : now - range.ms;
  const kind = (url.searchParams.get("kind") ?? "").replace(/[^a-z_]/g, "");
  const repoParam = url.searchParams.get("repo") ?? "";
  const repoId = /^\d+$/.test(repoParam) ? Number(repoParam) : null;
  const page = Math.max(1, Number(url.searchParams.get("page")) || 1);

  // "+kind" and "+e.repo_id" below keep SQLite on the time index, so it reads only the
  // events in the period instead of walking every event ever logged to group them.
  const kinds = (await env.DB.prepare("SELECT kind, COUNT(*) AS n FROM events WHERE at >= ?1 GROUP BY +kind ORDER BY n DESC").bind(since).all<{ kind: string; n: number }>()).results;
  const count = Object.fromEntries(kinds.map((k) => [k.kind, k.n]));
  const mail = (
    await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS failed FROM sent_emails WHERE at >= ?1 AND kind NOT IN ('operator', 'test')")
      .bind(since)
      .first<{ n: number; failed: number | null }>()
  ) ?? { n: 0, failed: 0 };

  const link = (o: Record<string, string | number | null>) => {
    const u = new URLSearchParams();
    const v = { range: rangeKey, kind, repo: repoId === null ? "" : String(repoId), page: "", ...o };
    for (const [k, x] of Object.entries(v)) if (x !== null && x !== "" && !(k === "range" && x === "24h")) u.set(k, String(x));
    return `/admin/activity${u.toString() ? `?${u}` : ""}`;
  };
  const tile = (label: string, n: number, href: string) => `<div class="tile"><div class="k">${label}</div><div class="v"><a href="${href}" style="color:inherit">${n}</a></div></div>`;
  const tiles = `<div class="tiles">${TILES.map(([label, k]) => tile(label, count[k] ?? 0, link({ kind: k, repo: null }))).join("")}
${tile("Emails to users", mail.n, "/admin/emails")}${mail.failed ? tile("Emails not sent", mail.failed, "/admin/emails") : ""}</div>`;

  // Per repo, for the main actions.
  const perRepo = (
    await env.DB.prepare(
      `SELECT g.*, COALESCE(r.full_name, c.full_name) AS full_name,
         (SELECT COUNT(*) FROM sent_emails s WHERE s.repo_id = g.repo_id AND s.at >= ?1 AND s.kind NOT IN ('operator', 'test') AND s.error IS NULL) AS mails
       FROM (SELECT e.repo_id, COUNT(*) AS total, ${BY_REPO.map((k, i) => `SUM(CASE WHEN e.kind = ?${i + 2} THEN 1 ELSE 0 END) AS k${i}`).join(", ")}
             FROM events e WHERE e.at >= ?1 GROUP BY +e.repo_id ORDER BY total DESC LIMIT 200) g
       LEFT JOIN repos r ON r.repo_id = g.repo_id LEFT JOIN candidates c ON c.repo_id = g.repo_id
       ORDER BY g.total DESC`,
    )
      .bind(since, ...BY_REPO)
      .all<Record<string, number | string | null>>()
  ).results;
  const num = (n: unknown) => `<td data-v="${Number(n) || 0}">${Number(n) || ""}</td>`;
  const repoTable = perRepo.length
    ? `<div class="box"><table class="sortable"><tr><th>Repo</th>${BY_REPO.map((k) => `<th>${eventLabel(k)}</th>`).join("")}<th>Emails to user</th><th>All events</th></tr>
${perRepo
  .map(
    (r) => `<tr><td><a href="${link({ repo: Number(r.repo_id), page: null })}">${esc(String(r.full_name ?? (r.repo_id ? r.repo_id : "Guardian")))}</a>${r.repo_id ? ` <a class="muted" href="/admin/repos/${r.repo_id}" title="Admin page">&#8599;</a>` : ""}</td>${BY_REPO.map((_, i) => num(r[`k${i}`])).join("")}${num(r.mails)}${num(r.total)}</tr>`,
  )
  .join("")}</table></div>`
    : `<p class="muted">Nothing happened in this period.</p>`;

  // The events themselves, newest first.
  const where = ["e.at >= ?1"];
  const binds: (string | number)[] = [since];
  if (kind) {
    binds.push(kind);
    where.push(`e.kind = ?${binds.length}`);
  }
  if (repoId !== null) {
    binds.push(repoId);
    where.push(`e.repo_id = ?${binds.length}`);
  }
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM events e WHERE ${where.join(" AND ")}`).bind(...binds).first<{ n: number }>())?.n ?? 0;
  const events = (
    await env.DB.prepare(
      `SELECT e.at, e.kind, e.detail, e.run_url, e.repo_id, COALESCE(r.full_name, c.full_name) AS full_name
       FROM events e LEFT JOIN repos r ON r.repo_id = e.repo_id LEFT JOIN candidates c ON c.repo_id = e.repo_id
       WHERE ${where.join(" AND ")} ORDER BY e.at DESC, e.id DESC LIMIT ${ACTIVITY_PAGE} OFFSET ${(page - 1) * ACTIVITY_PAGE}`,
    )
      .bind(...binds)
      .all<{ at: number; kind: string; detail: string; run_url: string | null; repo_id: number; full_name: string | null }>()
  ).results;
  const repoName = repoId === null ? null : repoId === 0 ? "Guardian" : events[0]?.full_name ?? perRepo.find((r) => Number(r.repo_id) === repoId)?.full_name ?? String(repoId);
  const pages = Math.max(1, Math.ceil(total / ACTIVITY_PAGE));
  const list = events.length
    ? `<div class="box"><table><tr><th>When</th><th>Repo</th><th>What</th><th>Detail</th></tr>
${events
  .map(
    (e) => `<tr><td class="t">${esc(fmt(e.at))}</td><td>${e.repo_id ? `<a href="/admin/repos/${e.repo_id}">${esc(e.full_name ?? String(e.repo_id))}</a>` : "Guardian"}</td><td style="white-space:nowrap">${esc(eventLabel(e.kind))}</td><td>${esc(e.detail)}${e.run_url ? ` <a href="${esc(e.run_url)}" target="_blank" rel="noopener">run</a>` : ""}</td></tr>`,
  )
  .join("")}</table></div>`
    : `<p class="muted">No events match.</p>`;

  const body = `<h2 style="margin-top:12px">Activity</h2>
<form class="filters" method="get" action="/admin/activity">
<select name="range" aria-label="Period">${Object.entries(RANGES)
    .map(([k, v]) => `<option value="${k}"${k === rangeKey ? " selected" : ""}>${v.label}</option>`)
    .join("")}</select>
<select name="kind" aria-label="What"><option value="">Everything</option>${kinds
    .map((k) => `<option value="${esc(k.kind)}"${k.kind === kind ? " selected" : ""}>${esc(eventLabel(k.kind))} (${k.n})</option>`)
    .join("")}</select>
${repoId !== null ? `<input type="hidden" name="repo" value="${repoId}">` : ""}<button>Show</button>${kind || repoId !== null ? ` <a href="${link({ kind: null, repo: null })}">Clear</a>` : ""}</form>
${tiles}
<h2>By repo</h2><p class="muted" style="margin-top:0">Click a column to sort. Click a repo to see only its events.</p>${repoTable}
<h2>Events${repoName ? ` for ${esc(String(repoName))}` : ""}${kind ? `: ${esc(eventLabel(kind))}` : ""}</h2>${list}
<p class="muted">${total} event${total === 1 ? "" : "s"}${pages > 1 ? `, page ${page} of ${pages}` : ""}.
${page > 1 ? `<a href="${link({ page: page - 1 })}">Previous</a>` : ""} ${page < pages ? `<a href="${link({ page: page + 1 })}">Next</a>` : ""}</p>`;
  return shell(`Activity · OS-AID Guardian admin`, email, url.searchParams.get("notice"), body);
}

// Report: what Guardian did for people over a date range, for sharing.
const REPORT_REASONS: [string, string[]][] = [
  ["Someone pressed Build ASAP", ["you asked for a build"]],
  ["Monthly build was due", ["monthly", "monthly_overdue"]],
  ["App was about to expire", ["expiring_soon", "another try, because the app expires soon"]],
  ["New version upstream", ["upstream_updates"]],
  ["Someone scheduled a build", ["scheduled by you"]],
  ["Retried after a fix", ["fixed_retry"]],
  ["Overnight retry after no Mac", ["no_mac_overnight"]],
];

// "YYYY-MM-DDTHH:MM" in Eastern time, the form a datetime box uses.
const easternStamp = (t: number) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(t)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};

// An Eastern date ("2026-12-28", meaning midnight) or date and time
// ("2026-12-28T14:30") as a timestamp, like every time in the admin.
export function easternTime(v: string): number | null {
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/);
  if (!m) return null;
  const [y, mo, d, h = "00", mi = "00"] = m.slice(1);
  for (const offset of [5, 4]) {
    const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h) + offset, Number(mi));
    if (easternStamp(t) === `${y}-${mo}-${d}T${h}:${mi}`) return t;
  }
  return null;
}

// The YYYY-MM-DD after a YYYY-MM-DD, or "" if it isn't one.
const nextDay = (ymd: string) => {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1)).toISOString().slice(0, 10) : "";
};
const when = (t: number) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "2-digit", hour: "numeric", minute: "2-digit" }).format(t);
const MINUTE = 60_000;

export async function adminReport(env: Env, email: string, url: URL): Promise<Response> {
  const now = Date.now();
  const preset = url.searchParams.get("range") ?? "";
  const fromParam = url.searchParams.get("from") ?? "";
  const toParam = url.searchParams.get("to") ?? "";
  let from = 0;
  let to = now;
  if (preset === "7d" || preset === "30d") from = now - (preset === "7d" ? 7 : 30) * DAY;
  else if (!preset) {
    from = easternTime(fromParam) ?? 0;
    // A To time counts its whole minute. A To date alone (older links) counts the whole day.
    const end = toParam.includes("T") ? (easternTime(toParam) ?? NaN) + MINUTE : easternTime(nextDay(toParam));
    if (end !== null && !Number.isNaN(end)) to = Math.min(now, end);
  }
  if (to < from) [from, to] = [to, from];
  const last = to === now ? now : to - MINUTE; // the last minute counted, as shown

  const kinds = Object.fromEntries(
    (
      await env.DB.prepare("SELECT kind, COUNT(*) AS n FROM events WHERE kind IN ('built', 'dispatched', 'asap') AND at >= ?1 AND at < ?2 GROUP BY kind")
        .bind(from, to)
        .all<{ kind: string; n: number }>()
    ).results.map((r) => [r.kind, r.n]),
  );
  const details = (
    await env.DB.prepare("SELECT detail, COUNT(*) AS n FROM events WHERE kind = 'dispatched' AND at >= ?1 AND at < ?2 GROUP BY detail").bind(from, to).all<{ detail: string; n: number }>()
  ).results;
  const reasons = new Map<string, number>();
  for (const d of details) {
    const why = d.detail.match(/^Started a build \((.+)\)\.$/)?.[1] ?? "";
    const label = REPORT_REASONS.find(([, keys]) => keys.includes(why))?.[0] ?? "Other";
    reasons.set(label, (reasons.get(label) ?? 0) + d.n);
  }
  const people = (await env.DB.prepare("SELECT COUNT(*) AS n FROM installations WHERE removed_at IS NULL AND created_at >= ?1 AND created_at < ?2").bind(from, to).first<{ n: number }>())?.n ?? 0;
  const byApp = (
    await env.DB.prepare("SELECT app, COUNT(*) AS n FROM repos WHERE status != 'removed' AND COALESCE(enrolled_at, 0) >= ?1 AND COALESCE(enrolled_at, 0) < ?2 GROUP BY app")
      .bind(from, to)
      .all<{ app: string; n: number }>()
  ).results;
  const apps = byApp.reduce((a, r) => a + r.n, 0);
  const status = (
    await env.DB.prepare(
      "SELECT status AS s, COUNT(*) AS n FROM repos WHERE status != 'removed' GROUP BY status",
    ).all<{ s: string; n: number }>()
  ).results;
  const statusCount = Object.fromEntries(status.map((r) => [r.s, r.n]));

  const n = (v: number) => v.toLocaleString("en-US");
  const tile = (label: string, v: number, accent: string) => `<div class="rt" style="--a:${accent}"><div class="rv">${n(v)}</div><div class="rk">${label}</div></div>`;
  const bars = (title: string, rows: [string, number][], color: (i: number) => string, note = "") => {
    const list = rows.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const max = Math.max(1, ...list.map(([, v]) => v));
    const body = list.length
      ? list.map(([l, v], i) => `<div class="rr"><span>${esc(l)}</span><b>${n(v)}</b><div class="track"><div style="width:${((100 * v) / max).toFixed(1)}%;background:${color(i)}"></div></div></div>`).join("")
      : `<p class="muted">Nothing in this period.</p>`;
    return `<div class="rc"><h3>${title}</h3>${note ? `<p class="muted rn">${note}</p>` : ""}${body}</div>`;
  };
  const palette = ["#2F6FDE", "#1F9D74", "#D9822B", "#8A5CD0"];
  const appName = (k: string) => appByKey(k)?.name ?? k;

  const pick = (k: string, label: string) => `<a href="/admin/report${k ? `?range=${k}` : ""}"${preset === k && !(k === "" && (fromParam || toParam)) ? ' class="on"' : ""}>${label}</a>`;
  const shown = `${from ? when(from) : "The start"} to ${when(last)}`;
  const body = `<style>
.rp-form{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:12px 0 4px}.rp-form input[type=datetime-local]{padding:6px 8px;border:1px solid #C5CCD6;border-radius:8px}
.rp-pick a{margin-right:12px}.rp-pick a.on{font-weight:700;color:#14181F;text-decoration:none}
.rg{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin:16px 0}
.rt{background:#fff;border:1px solid #E2E6EC;border-radius:12px;padding:18px 18px 16px 22px;position:relative;overflow:hidden}
.rt::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--a)}
.rv{font:400 40px/1.05 Georgia,"Times New Roman",serif;font-variant-numeric:tabular-nums}.rk{color:#4A5361;margin-top:6px}
.rcs{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin:16px 0;align-items:start}
.rc{background:#fff;border:1px solid #E2E6EC;border-radius:12px;padding:18px}.rc h3{font-size:16px;margin:0 0 12px}.rn{margin:-8px 0 12px;font-size:13px}
.rr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;margin-bottom:10px}.rr b{font-variant-numeric:tabular-nums}
.track{grid-column:1/-1;height:10px;border-radius:999px;background:#EDF0F4;overflow:hidden}.track div{height:100%;border-radius:999px}
</style>
<h2>Report</h2>
<p class="rp-pick">${pick("", "All time")}${pick("30d", "Last 30 days")}${pick("7d", "Last 7 days")}</p>
<form class="rp-form" method="get" action="/admin/report"><label>From <input type="datetime-local" name="from" value="${esc(from ? easternStamp(from) : "")}"></label>
<label>To <input type="datetime-local" name="to" value="${esc(easternStamp(last))}"></label><button>Show</button></form>
<p class="muted">${esc(shown)}. Times are Eastern.</p>
<div class="rg">${tile("People who joined", people, "#1F9D74")}${tile("Apps protected", apps, "#1F9D74")}${tile("Builds that reached TestFlight", kinds.built ?? 0, "#1F9D74")}${tile("Builds Guardian started for people", kinds.dispatched ?? 0, "#1F9D74")}${tile("Build ASAP requests", kinds.asap ?? 0, "#D9822B")}</div>
<div class="rcs">
${bars("Apps protected, by app", byApp.map((r) => [appName(r.app), r.n] as [string, number]), (i) => palette[i % palette.length]!)}
${bars("Why Guardian started each build", [...reasons], () => palette[0]!)}
${bars(
  "Where every app stands today",
  [
    ["Protected", statusCount.protected ?? 0],
    ["Building or waiting for a Mac", statusCount.building ?? 0],
    ["Paused by the user", statusCount.paused ?? 0],
    ["Needs a look", statusCount.attention ?? 0],
  ],
  (i) => ["#1F9D74", "#D9822B", "#9AA3AF", "#9AA3AF"][i] ?? "#9AA3AF",
  "Right now, whatever the dates.",
)}
</div>`;
  return shell(`Report · OS-AID Guardian admin`, email, null, body);
}
