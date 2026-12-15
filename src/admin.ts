import { appByKey } from "./apps";
import type { Env } from "./guardian";
import { FROM, testEmail } from "./notify";

// A deliberately plain admin page: one sentence per repo, its recent events,
// and a "Check now" button. The full dashboard comes later.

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
}

interface EventRow {
  at: number;
  kind: string;
  detail: string;
  run_url: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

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

const PROBLEMS: Record<string, string> = {
  build_failed: "the last build failed and needs a person to fix it",
  runner_retries_exhausted: "GitHub could not find a Mac after three retries",
  stuck: "a build has been running for more than 10 hours",
  dispatch_unconfirmed: "Guardian started a build but could not confirm it began",
  access_lost: "Guardian lost access to the repo",
  config: "Guardian does not recognize this app",
  repo_changed: "the repo was renamed, archived or disabled",
  expiry_warning: "the TestFlight build expires soon with no new build",
};

const RESULTS: Record<string, string> = {
  not_due: "No build is due right now.",
  would_dispatch: "A build is due. In live mode Guardian would start it now.",
  building: "A build is due, so Guardian started it.",
  built: "The latest build finished and uploaded to TestFlight.",
  expiry_warning: "The TestFlight build expires soon.",
};

export function sentence(r: RepoRow): string {
  const app = appByKey(r.app)?.name ?? r.app;
  const upload = r.last_upload_at ? `Last TestFlight build ${fmt(r.last_upload_at)}.` : "Last TestFlight build not known yet.";
  switch (r.status) {
    case "building":
      return `${app} is building now and Guardian is watching it. ${upload}`;
    case "attention":
      return `${app} needs a look: ${PROBLEMS[r.last_outcome ?? ""] ?? "see the events below"}. ${upload}`;
    case "paused":
      return `${app} protection is paused. ${upload}`;
    default:
      return `${app} is protected. Next check ${fmt(r.next_check_at)}. ${upload}`;
  }
}

export async function adminPage(env: Env, email: string, notice: string | null): Promise<Response> {
  const repos = (await env.DB.prepare("SELECT * FROM repos WHERE status != 'removed' ORDER BY full_name").all<RepoRow>()).results;
  const sections: string[] = [];
  for (const r of repos) {
    const events = (
      await env.DB.prepare("SELECT at, kind, detail, run_url FROM events WHERE repo_id = ?1 ORDER BY id DESC LIMIT 25").bind(r.repo_id).all<EventRow>()
    ).results;
    const rows = events
      .map(
        (e) =>
          `<tr><td class="t">${esc(fmt(e.at))}</td><td>${esc(e.detail)}${
            e.run_url ? ` <a href="${esc(e.run_url)}" target="_blank" rel="noopener">run</a>` : ""
          }</td></tr>`,
      )
      .join("");
    sections.push(`<section>
  <h2>${esc(r.full_name)} <span class="mode">${r.mode === "live" ? "live" : "dry run"}</span></h2>
  <p class="s">${esc(sentence(r))}</p>
  <form method="post" action="/admin/repos/${r.repo_id}/email" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 12px">
    <label for="e${r.repo_id}" style="font-size:14px;color:#555">Alerts go to</label>
    <input id="e${r.repo_id}" name="email" type="email" value="${esc(r.notify_email ?? "")}" placeholder="not set" style="font:inherit;padding:.35rem .5rem;border:1px solid #ccc;border-radius:6px;min-width:240px">
    <button>Save</button>
  </form>
  <form method="post" action="/admin/repos/${r.repo_id}/test-email" style="display:inline" onsubmit="this.querySelector('button').disabled=true"><button${r.notify_email ? "" : " disabled"}>Send test email</button></form>
  <form method="post" action="/admin/repos/${r.repo_id}/check" style="display:inline" onsubmit="const b=this.querySelector('button');b.disabled=true;b.textContent='Checking...'"><button>Check now</button></form>
  <table>${rows || '<tr><td colspan="2">No events yet.</td></tr>'}</table>
</section>`);
  }

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OS-AID Guardian admin</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-bottom:.25rem}.mode{font-size:.8rem;font-weight:normal;color:#666;border:1px solid #ccc;border-radius:4px;padding:0 .4rem}
.s{margin:.25rem 0 .75rem}section{border-top:1px solid #ddd;padding-top:1rem;margin-top:1.5rem}
button{font:inherit;padding:.4rem 1rem;border-radius:6px;border:1px solid #1a1a1a;background:#fff;cursor:pointer}button:disabled{color:#666;border-color:#bbb;cursor:wait}
table{width:100%;border-collapse:collapse;margin-top:1rem;font-size:.9rem}td{padding:.35rem .25rem;border-bottom:1px solid #eee;vertical-align:top}.t{white-space:nowrap;color:#666;width:1%}
.n{background:#f3f6ff;border:1px solid #c9d6ff;padding:.6rem .8rem;border-radius:6px}.who{color:#666;font-size:.85rem}
</style></head><body>
<h1>OS-AID Guardian</h1>
<p class="who">Signed in as ${esc(email)}</p>
${notice ? `<p class="n">${esc(notice)}</p>` : ""}
${sections.join("\n") || "<p>No repos enrolled yet.</p>"}
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function checkNow(env: Env, repoId: number): Promise<string> {
  const exists = await env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND status != 'removed'").bind(repoId).first();
  if (!exists) return "That repo is not enrolled.";
  const stub = env.REPO_GUARDIAN.get(env.REPO_GUARDIAN.idFromName(String(repoId)));
  const before = await stub.state();
  if (before?.lastCheckAt && Date.now() - before.lastCheckAt < 30_000) return "Checked moments ago. The result is below.";
  const s = await stub.checkNow();
  if (!s) return "Nothing to check.";
  const code = s.lastOutcome ?? "";
  const plain = RESULTS[code] ?? (PROBLEMS[code] ? `Needs a look: ${PROBLEMS[code]}.` : "See the events below.");
  return `Check finished. ${plain}`;
}

export async function setAlertEmail(env: Env, repoId: number, email: string): Promise<string> {
  const clean = email.trim().toLowerCase();
  if (clean && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return "That doesn't look like an email address.";
  await env.DB.prepare("UPDATE repos SET notify_email = ?2 WHERE repo_id = ?1").bind(repoId, clean || null).run();
  return clean
    ? `Alerts will go to ${clean}. It must be a verified destination address in Cloudflare, or sending fails.`
    : "Alert address removed.";
}

export async function sendTestEmail(env: Env, repoId: number): Promise<string> {
  const row = await env.DB.prepare("SELECT notify_email FROM repos WHERE repo_id = ?1").bind(repoId).first<{ notify_email: string | null }>();
  if (!row?.notify_email) return "Set an alert address first.";
  if (!env.EMAIL) return "Email sending is not set up on this Worker.";
  const m = testEmail();
  try {
    await env.EMAIL.send({ from: FROM, to: row.notify_email, subject: m.subject, text: m.text, html: m.html });
    return `Test email sent to ${row.notify_email}.`;
  } catch (e) {
    const code = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
    if (code === "E_RECIPIENT_PLAN_RESTRICTED" || code === "E_RECIPIENT_NOT_ALLOWED")
      return `Not sent: ${row.notify_email} is not a verified destination address in Cloudflare yet.`;
    return `Not sent: ${code}.`;
  }
}
