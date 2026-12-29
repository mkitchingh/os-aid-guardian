// Minimal GitHub client for a GitHub App. It only calls the endpoints Guardian
// needs: read repo, workflow and run state; enable a workflow; dispatch it;
// rerun failed jobs; read Actions variables; compare a fork with upstream;
// read the build workflow file to see whether it has a schedule.

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";

export interface WorkflowEntry {
  file: string;
  name: string;
}

export class GitHubError extends Error {
  // GitHub's own words for the refusal, such as "Resource not accessible by integration".
  public reason: string;
  constructor(public status: number, public path: string, message: string) {
    super(`GitHub ${status} on ${path}: ${message}`);
    let reason = message;
    try {
      reason = String(JSON.parse(message).message ?? message);
    } catch {
      // not JSON: keep the text as it came
    }
    this.reason = reason.trim().slice(0, 160);
  }
}

// Apple's Xcode Cloud GitHub app (github.com/apps/xcode-cloud).
export const XCODE_CLOUD_APP_ID = 117084;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface Repo {
  id: number;
  full_name: string;
  default_branch: string;
  archived: boolean;
  disabled: boolean;
  fork: boolean;
  owner: { login: string };
  parent?: { id: number; full_name: string } | null;
  source?: { id: number; full_name: string } | null;
}

export interface Workflow {
  id: number;
  path: string;
  state: string; // "active" or "disabled_*"
}

export interface Run {
  id: number;
  event: string;
  status: string | null; // queued, in_progress, completed, ...
  conclusion: string | null;
  head_branch: string | null;
  head_sha?: string;
  created_at: string;
  updated_at?: string;
  run_started_at?: string;
  run_attempt?: number;
  html_url: string;
  workflow_id: number;
}

export interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  runner_name: string | null;
  labels: string[];
  started_at?: string | null;
  completed_at?: string | null;
  steps?: { name: string; conclusion: string | null }[];
}

// ---------- App authentication ----------

function b64url(bytes: Uint8Array | string): string {
  const s = typeof bytes === "string" ? btoa(bytes) : btoa(String.fromCharCode(...bytes));
  return s.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  while (n > 0) {
    out.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | out.length, ...out];
}

function der(tag: number, body: Uint8Array): Uint8Array {
  const len = derLength(body.length);
  const out = new Uint8Array(1 + len.length + body.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

// GitHub issues App keys as PKCS#1 ("BEGIN RSA PRIVATE KEY"). WebCrypto only
// imports PKCS#8, so wrap the PKCS#1 key in a PKCS#8 envelope.
export function pemToPkcs8(pem: string): Uint8Array {
  const pkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const raw = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  if (!pkcs1) return raw;
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const rsaOid = new Uint8Array([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  const algorithm = der(0x30, rsaOid);
  const key = der(0x04, raw);
  return der(0x30, concat(version, algorithm, key));
}

export async function appJwt(appId: string, pem: string, now = Date.now()): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const iat = Math.floor(now / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }));
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, data));
  return `${header}.${payload}.${b64url(sig)}`;
}

// ---------- HTTP ----------

async function call(fetcher: Fetcher, token: string, method: string, path: string, body?: unknown): Promise<Response> {
  const res = await fetcher(API + path, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": "os-aid-guardian",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function json<T>(fetcher: Fetcher, token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await call(fetcher, token, method, path, body);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new GitHubError(res.status, path, text.slice(0, 200));
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ---------- App-level calls ----------

export interface Installation {
  id: number;
  account: { login: string; type?: string };
  suspended_at?: string | null;
  repository_selection?: "all" | "selected";
}

export class GitHubApp {
  private cache = new Map<number, { token: string; expires: number }>();

  private fetcher: Fetcher;

  // fetch must be called as a plain function: on Cloudflare Workers, calling it
  // as a method (this.fetcher(...)) throws "Illegal invocation".
  constructor(private appId: string, private pem: string, fetcher: Fetcher = fetch) {
    this.fetcher = (input, init) => fetcher(input, init);
  }

  async jwt(): Promise<string> {
    return appJwt(this.appId, this.pem);
  }

  async installationToken(installationId: number): Promise<string> {
    const hit = this.cache.get(installationId);
    if (hit && hit.expires - Date.now() > 5 * 60_000) return hit.token;
    const res = await json<{ token: string; expires_at: string }>(
      this.fetcher,
      await this.jwt(),
      "POST",
      `/app/installations/${installationId}/access_tokens`,
    );
    this.cache.set(installationId, { token: res.token, expires: Date.parse(res.expires_at) });
    return res.token;
  }

  async listInstallations(page = 1): Promise<Installation[]> {
    return json(this.fetcher, await this.jwt(), "GET", `/app/installations?per_page=100&page=${page}`);
  }

  async forInstallation(installationId: number): Promise<RepoClient> {
    return new RepoClient(await this.installationToken(installationId), this.fetcher);
  }
}

// ---------- Installation-scoped calls ----------

export class RepoClient {
  private fetcher: Fetcher;

  // See GitHubApp: wrapped so this.fetcher(...) never passes `this` to fetch.
  constructor(private token: string, fetcher: Fetcher = fetch) {
    this.fetcher = (input, init) => fetcher(input, init);
  }

  private get<T>(path: string) {
    return json<T>(this.fetcher, this.token, "GET", path);
  }

  async listRepos(maxPages = 3): Promise<Repo[]> {
    const all: Repo[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.get<{ repositories: Repo[] }>(`/installation/repositories?per_page=100&page=${page}`);
      all.push(...res.repositories);
      if (res.repositories.length < 100) break;
    }
    return all;
  }

  // Whether this install still includes the repo: false when it was taken off
  // the app, null when that can't be told (too many repos to list in full).
  async grantsRepo(repoId: number): Promise<boolean | null> {
    const repos = await this.listRepos();
    if (repos.some((r) => r.id === repoId)) return true;
    return repos.length < 300 ? false : null;
  }

  getRepo(full: string): Promise<Repo> {
    return this.get(`/repos/${full}`);
  }

  // File names of the repo's workflows, such as build_trio.yml.
  // Each workflow's file name and its display name (the name: line).
  async listWorkflows(full: string): Promise<WorkflowEntry[]> {
    const res = await this.get<{ workflows: { path: string; name: string }[] }>(`/repos/${full}/actions/workflows?per_page=100`);
    return res.workflows.map((w) => ({ file: w.path.split("/").pop()!, name: w.name }));
  }

  getWorkflow(full: string, file: string): Promise<Workflow> {
    return this.get(`/repos/${full}/actions/workflows/${encodeURIComponent(file)}`);
  }

  async listRuns(full: string, workflowId: number, branch: string, perPage = 20): Promise<Run[]> {
    const res = await this.get<{ workflow_runs: Run[] }>(
      `/repos/${full}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&per_page=${perPage}`,
    );
    return res.workflow_runs;
  }

  // Successful runs of a workflow on any branch, newest first.
  async listSuccessfulRuns(full: string, workflowId: number, perPage = 50): Promise<Run[]> {
    const res = await this.get<{ workflow_runs: Run[] }>(`/repos/${full}/actions/workflows/${workflowId}/runs?status=success&per_page=${perPage}`);
    return res.workflow_runs;
  }

  getRun(full: string, runId: number): Promise<Run> {
    return this.get(`/repos/${full}/actions/runs/${runId}`);
  }

  async listJobs(full: string, runId: number): Promise<Job[]> {
    const res = await this.get<{ jobs: Job[] }>(`/repos/${full}/actions/runs/${runId}/jobs?filter=latest&per_page=100`);
    return res.jobs;
  }

  // Repo-level value wins over an org-level value, as in GitHub Actions.
  async getVariable(full: string, name: string): Promise<string | null> {
    try {
      const v = await this.get<{ value: string }>(`/repos/${full}/actions/variables/${name}`);
      return v.value;
    } catch (e) {
      if (!(e instanceof GitHubError) || e.status !== 404) throw e;
    }
    // A repo under a personal account has no organization variables, and
    // GitHub answers 404 or 403 for the list: that means not set.
    try {
      const org = await this.get<{ variables: { name: string; value: string }[] }>(
        `/repos/${full}/actions/organization-variables?per_page=30`,
      );
      return org.variables.find((v) => v.name === name)?.value ?? null;
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    }
  }

  // Number of upstream commits the fork does not have yet.
  async upstreamAhead(full: string, branch: string, upstreamOwner: string): Promise<number> {
    const spec = `${encodeURIComponent(branch)}...${encodeURIComponent(upstreamOwner)}:${encodeURIComponent(branch)}`;
    const res = await this.get<{ ahead_by: number }>(`/repos/${full}/compare/${spec}`);
    return res.ahead_by;
  }

  // Number of commits on the branch that came after sha.
  async commitsSince(full: string, sha: string, branch: string): Promise<number> {
    const res = await this.get<{ ahead_by: number }>(`/repos/${full}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(branch)}`);
    return res.ahead_by;
  }

  // Xcode Cloud's check on the commit at ref, if it built that commit. Xcode
  // Cloud's GitHub app leaves one on every commit it builds. Public forks need
  // no extra permission. Null when there is none or the branch doesn't exist.
  async xcodeCloudSuite(full: string, ref: string): Promise<{ id: number; sha: string } | null> {
    try {
      const res = await this.get<{ check_suites?: { id: number; head_sha: string }[] }>(
        `/repos/${full}/commits/${encodeURIComponent(ref)}/check-suites?app_id=${XCODE_CLOUD_APP_ID}&per_page=1`,
      );
      const suite = res.check_suites?.[0];
      return suite ? { id: suite.id, sha: suite.head_sha } : null;
    } catch (e) {
      if (e instanceof GitHubError && (e.status === 404 || e.status === 422)) return null;
      throw e;
    }
  }

  // The workflow file as it is on the branch. Forks of public repos are public,
  // so this reads the public copy and needs no extra permission. Null if it
  // could not be read.
  async workflowSource(full: string, branch: string, path: string): Promise<string | null> {
    const url = `https://raw.githubusercontent.com/${full}/${encodeURIComponent(branch)}/${path.split("/").map(encodeURIComponent).join("/")}`;
    try {
      const res = await this.fetcher(url, { headers: { "User-Agent": "os-aid-guardian" } });
      return res.ok ? await res.text() : null;
    } catch {
      return null;
    }
  }

  enableWorkflow(full: string, workflowId: number): Promise<void> {
    return json(this.fetcher, this.token, "PUT", `/repos/${full}/actions/workflows/${workflowId}/enable`);
  }

  // Returns the new run's ID when GitHub reports it, otherwise null.
  async dispatch(full: string, workflowId: number, ref: string): Promise<number | null> {
    const path = `/repos/${full}/actions/workflows/${workflowId}/dispatches`;
    let res = await call(this.fetcher, this.token, "POST", path, { ref, return_run_details: true });
    // A 422 means nothing was created. Older API behavior may reject the
    // run-details flag, so ask once more without it.
    if (res.status === 422) res = await call(this.fetcher, this.token, "POST", path, { ref });
    if (!res.ok) throw new GitHubError(res.status, "dispatch", (await res.text().catch(() => "")).slice(0, 200));
    if (res.status === 204) return null;
    const body = (await res.json().catch(() => ({}))) as { workflow_run_id?: number };
    return body.workflow_run_id ?? null;
  }

  // The last part of a job's log. GitHub answers with a short-lived download
  // link; only the tail is fetched, since that is where the error is.
  async jobLogTail(full: string, jobId: number, bytes = 256 * 1024): Promise<string> {
    const res = await this.fetcher(`${API}/repos/${full}/actions/jobs/${jobId}/logs`, {
      headers: { Authorization: `Bearer ${this.token}`, "X-GitHub-Api-Version": API_VERSION, "User-Agent": "os-aid-guardian" },
      redirect: "manual",
    });
    const url = res.headers.get("location");
    if (!url) throw new GitHubError(res.status, `/repos/${full}/actions/jobs/${jobId}/logs`, "no log link");
    const log = await this.fetcher(url, { headers: { Range: `bytes=-${bytes}` } });
    if (!log.ok) throw new GitHubError(log.status, "job log", "download failed");
    const buf = new Uint8Array(await log.arrayBuffer());
    return new TextDecoder().decode(buf.length > bytes ? buf.subarray(buf.length - bytes) : buf);
  }

  rerunFailedJobs(full: string, runId: number): Promise<void> {
    return json(this.fetcher, this.token, "POST", `/repos/${full}/actions/runs/${runId}/rerun-failed-jobs`);
  }

  cancelRun(full: string, runId: number): Promise<void> {
    return json(this.fetcher, this.token, "POST", `/repos/${full}/actions/runs/${runId}/cancel`);
  }
}
