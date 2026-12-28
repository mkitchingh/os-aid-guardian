import { beforeEach, describe, expect, it } from "vitest";
import { approve, deny, handleWebhook, judge, judgeWorkflows, processNew, reconcile, type EnrollDeps } from "../src/enroll";
import { GitHubError, type Installation, type Repo } from "../src/github";
import { derivedSecretHex, hmacSha256Hex, safeEqual } from "../src/session";
import { makeD1 } from "./d1-shim";

const TRIO = 766196692;
const repo = (id: number, full: string, p: Partial<Repo> = {}): Repo =>
  ({ id, full_name: full, default_branch: "main", archived: false, disabled: false, fork: false, owner: { login: full.split("/")[0]! }, ...p }) as Repo;

describe("who gets in", () => {
  const trio = repo(1, "a/Trio", { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } });
  it("protects a Trio, Loop or LoopFollow fork once signup is open", () => {
    expect(judge(trio, { signupOpen: true, allowlisted: false })).toEqual({ state: "enrolled", app: "trio" });
  });
  it("protects a LoopCaregiver fork, which builds from its dev branch", () => {
    const lc = repo(2, "a/LoopCaregiver", { fork: true, default_branch: "dev", source: { id: 593427042, full_name: "LoopKit/LoopCaregiver" } });
    expect(judge(lc, { signupOpen: true, allowlisted: false })).toEqual({ state: "enrolled", app: "loopcaregiver" });
  });
  it("protects a LoopCaregiver copy (not a fork) with the full official set of workflows", () => {
    const wfs = [
      { file: "validate_secrets.yml", name: "1. Validate Secrets" },
      { file: "add_identifiers.yml", name: "2. Add Identifiers" },
      { file: "create_certs.yml", name: "3. Create Certificates" },
      { file: "build_loopcaregiver.yml", name: "4. Build LoopCaregiver" },
    ];
    const v = judge(repo(4, "a/LoopCaregiver"), { signupOpen: true, allowlisted: false });
    expect(judgeWorkflows(repo(4, "a/LoopCaregiver"), v as never, wfs, { signupOpen: true, allowlisted: false })).toEqual({ state: "enrolled", app: "loopcaregiver", copy: true });
  });
  it("holds recognized forks for approval before signup opens, unless allowlisted", () => {
    expect(judge(trio, { signupOpen: false, allowlisted: false }).state).toBe("pending");
    expect(judge(trio, { signupOpen: false, allowlisted: true }).state).toBe("enrolled");
  });
  it("sends any other fork to the operator", () => {
    const v = judge(repo(2, "a/iAPS", { fork: true, parent: { id: 5, full_name: "Artificial-Pancreas/iAPS" } }), { signupOpen: true, allowlisted: false });
    expect(v).toMatchObject({ state: "pending", app: null, upstream: "Artificial-Pancreas/iAPS" });
  });
  it("ignores repos that are not forks, and archived ones", () => {
    // A non-fork waits on its workflows; with none of an app's, it's ignored.
    const v = judge(repo(3, "a/notes"), { signupOpen: true, allowlisted: false });
    expect(v).toMatchObject({ state: "pending", app: null, upstream: null });
    expect(judgeWorkflows(repo(3, "a/notes"), v as never, [], { signupOpen: true, allowlisted: false }).state).toBe("ignored");
    expect(judge({ ...trio, archived: true }, { signupOpen: true, allowlisted: false }).state).toBe("ignored");
  });
});

describe("webhook signatures", () => {
  it("derives a stable secret and checks the signature", async () => {
    const a = await derivedSecretHex("pem-text", "guardian-webhook-v1");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await derivedSecretHex("pem-text", "guardian-webhook-v1")).toBe(a);
    expect(await derivedSecretHex("pem-text", "guardian-session-v1")).not.toBe(a);
    const body = new TextEncoder().encode('{"action":"created"}');
    const sig = await hmacSha256Hex(a, body);
    expect(safeEqual(sig, await hmacSha256Hex(a, body))).toBe(true);
    expect(safeEqual(sig, await hmacSha256Hex("other", body))).toBe(false);
  });
});

describe("enrollment flow", () => {
  let d: EnrollDeps;
  let repos: Map<string, Repo>;
  let enrolled: { repoId: number; appKey: string }[];
  let removed: number[];
  let mail: string[];
  let installs: Installation[];
  let listed: Map<number, Repo[]>;
  let workflows: Map<string, (string | { file: string; name: string })[]>;
  let now: number;

  beforeEach(() => {
    now = Date.parse("2026-12-16T03:00:00Z");
    repos = new Map();
    enrolled = [];
    removed = [];
    mail = [];
    installs = [];
    listed = new Map();
    workflows = new Map();
    d = {
      db: makeD1(),
      gh: {
        listInstallations: async (page = 1) => (page === 1 ? installs : []),
        forInstallation: async (id: number) => ({
          getRepo: async (full: string) => {
            const r = repos.get(full);
            if (!r) throw new GitHubError(404, full, "Not Found");
            return r;
          },
          listRepos: async () => listed.get(id) ?? [],
          listWorkflows: async (full: string) => (workflows.get(full) ?? []).map((w) => (typeof w === "string" ? { file: w, name: "" } : w)),
        }),
      },
      guardian: (id) => ({
        enroll: async (e) => {
          enrolled.push({ repoId: e.repoId, appKey: e.appKey });
          await d.db.prepare("INSERT OR REPLACE INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (?1, ?2, ?3, ?4, 'protected', 'dry', 0)").bind(e.repoId, e.fullName, e.installationId, e.appKey).run();
          return "protected";
        },
        remove: async () => {
          removed.push(id);
        },
      }),
      notifyAdmin: async (subject) => {
        mail.push(subject);
      },
      signupOpen: true,
      allowlist: new Set(),
      now: () => now,
    };
  });

  const install = (repoList: { id: number; full_name: string }[]) =>
    handleWebhook(d, "installation", { action: "created", installation: { id: 77, account: { login: "a", type: "User" } }, repositories: repoList });

  it("a repo taken off and put back within a day is protected again without a second signup email", async () => {
    repos.set("a/Trio", repo(1, "a/Trio", { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } }));
    await install([{ id: 1, full_name: "a/Trio" }]);
    const change = (body: object) => handleWebhook(d, "installation_repositories", { installation: { id: 77, account: { login: "a", type: "User" } }, ...body });
    const removeNow = async () => {
      await change({ repositories_removed: [{ id: 1, full_name: "a/Trio" }] });
      await d.db.prepare("UPDATE repos SET status = 'removed', updated_at = ?2 WHERE repo_id = ?1").bind(1, now).run(); // what remove() does
    };
    await removeNow();
    now += 5 * 60_000;
    await change({ repositories_added: [{ id: 1, full_name: "a/Trio" }] });
    expect(enrolled).toEqual([{ repoId: 1, appKey: "trio" }, { repoId: 1, appKey: "trio" }]);
    expect(mail).toEqual(["New Guardian signup: a/Trio (Trio)"]);
    // Back after more than a day: that is news again.
    await removeNow();
    now += 2 * 86400_000;
    await change({ repositories_added: [{ id: 1, full_name: "a/Trio" }] });
    expect(mail).toEqual(["New Guardian signup: a/Trio (Trio)", "New Guardian signup: a/Trio (Trio)"]);
  });

  it("protects a Trio fork on install, ignores other repos, and emails the operator", async () => {
    repos.set("a/Trio", repo(1, "a/Trio", { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } }));
    repos.set("a/notes", repo(2, "a/notes"));
    await install([{ id: 1, full_name: "a/Trio" }, { id: 2, full_name: "a/notes" }]);
    expect(enrolled).toEqual([{ repoId: 1, appKey: "trio" }]);
    expect(mail).toEqual(["New Guardian signup: a/Trio (Trio)"]);
    const states = (await d.db.prepare("SELECT repo_id, state FROM candidates ORDER BY repo_id").all<{ repo_id: number; state: string }>()).results;
    expect(states).toEqual([{ repo_id: 1, state: "enrolled" }, { repo_id: 2, state: "ignored" }]);
    expect((await d.db.prepare("SELECT account_login FROM installations").first<{ account_login: string }>())?.account_login).toBe("a");
  });

  it("protects a copy with the full set of official workflows, and queues weaker matches", async () => {
    const official = (build: string, name: string) => [
      { file: "validate_secrets.yml", name: "1. Validate Secrets" },
      { file: "add_identifiers.yml", name: "2. Add Identifiers" },
      { file: "create_certs.yml", name: "3. Create Certificates" },
      { file: build, name },
      { file: "stale_issues.yml", name: "zzz [DO NOT RUN] Close Inactive Issues" },
    ];
    repos.set("a/my-trio", repo(10, "a/my-trio"));
    repos.set("a/half-loop", repo(11, "a/half-loop"));
    repos.set("a/builder", repo(12, "a/builder"));
    repos.set("a/renamed", repo(13, "a/renamed"));
    workflows.set("a/my-trio", official("build_trio.yml", "4. Build Trio"));
    workflows.set("a/half-loop", [{ file: "build_loop.yml", name: "4. Build Loop" }]);
    workflows.set("a/builder", [{ file: "build.yml", name: "Build Trio" }, { file: "trio-builder.yml", name: "Trio Builder" }]);
    workflows.set("a/renamed", official("build_trio.yml", "Build my app"));
    await install([10, 11, 12, 13].map((id) => ({ id, full_name: [...repos.values()].find((r) => r.id === id)!.full_name })));
    expect(enrolled).toEqual([{ repoId: 10, appKey: "trio" }]);
    expect(mail[0]).toBe("New Guardian signup: a/my-trio (Trio, a copy, not a fork)");
    const rows = (await d.db.prepare("SELECT repo_id, state, app, reason FROM candidates ORDER BY repo_id").all<{ repo_id: number; state: string; app: string | null; reason: string }>()).results;
    expect(rows.map((r) => [r.repo_id, r.state, r.app])).toEqual([
      [10, "enrolled", "trio"],
      [11, "pending", "loop"],
      [12, "pending", null],
      [13, "pending", "trio"],
    ]);
    expect(rows[2]!.reason).toContain("Trio Builder template");
    expect(rows[3]!.reason).toContain("needs your review");
  });

  it("marks an approved non-fork as a copy", async () => {
    repos.set("a/half-loop", repo(11, "a/half-loop"));
    workflows.set("a/half-loop", [{ file: "build_loop.yml", name: "4. Build Loop" }]);
    const seen: { copy?: boolean }[] = [];
    const base = d.guardian;
    d.guardian = (id) => ({ ...base(id), enroll: async (e) => (seen.push({ copy: e.copy }), base(id).enroll(e)) });
    await install([{ id: 11, full_name: "a/half-loop" }]);
    await approve(d, 11, "loop");
    expect(seen).toEqual([{ copy: true }]);
  });

  it("queues another app for approval, emails, and lets the operator approve or deny", async () => {
    repos.set("a/iAPS", repo(3, "a/iAPS", { fork: true, parent: { id: 5, full_name: "Artificial-Pancreas/iAPS" } }));
    repos.set("a/Other", repo(4, "a/Other", { fork: true, parent: { id: 6, full_name: "x/Other" } }));
    workflows.set("a/iAPS", ["build_iAPS.yml", "build_trio.yml"]);
    workflows.set("a/Other", ["build_loop.yml"]);
    await install([{ id: 3, full_name: "a/iAPS" }, { id: 4, full_name: "a/Other" }]);
    expect(enrolled).toEqual([]);
    expect(mail).toEqual(["Guardian needs your approval: a/iAPS", "Guardian needs your approval: a/Other"]);
    expect(await approve(d, 3, "trio")).toContain("now protected as Trio");
    expect(enrolled).toEqual([{ repoId: 3, appKey: "trio" }]);
    expect(await deny(d, 4)).toContain("denied");
    expect(await approve(d, 99, "trio")).toContain("not waiting");
    expect(await approve(d, 4, "nope")).toContain("Pick Trio");
  });

  it("skips a fork of something unrelated without asking the operator", async () => {
    repos.set("a/os-aid-guardian", repo(7, "a/os-aid-guardian", { fork: true, parent: { id: 8, full_name: "m/os-aid-guardian" } }));
    workflows.set("a/os-aid-guardian", ["ci.yml", "deploy.yml"]);
    await install([{ id: 7, full_name: "a/os-aid-guardian" }]);
    expect(mail).toEqual([]);
    expect(enrolled).toEqual([]);
    const row = await d.db.prepare("SELECT state, reason FROM candidates WHERE repo_id = 7").first<{ state: string; reason: string }>();
    expect(row).toEqual({ state: "ignored", reason: "A fork with no Trio, Loop, LoopFollow or LoopCaregiver build workflow." });
  });

  it("asks the operator about a fork of a Trio variant, with Trio as the guess", async () => {
    repos.set("a/Tai-dev", repo(9, "a/Tai-dev", { fork: true, parent: { id: 10, full_name: "m/Tai" } }));
    workflows.set("a/Tai-dev", ["validate_secrets.yml", "build_trio.yml"]);
    await install([{ id: 9, full_name: "a/Tai-dev" }]);
    expect(mail).toEqual(["Guardian needs your approval: a/Tai-dev"]);
    const row = await d.db.prepare("SELECT state, app, reason FROM candidates WHERE repo_id = 9").first<{ state: string; app: string; reason: string }>();
    expect(row).toEqual({ state: "pending", app: "trio", reason: "A fork of m/Tai with a Trio build workflow." });
  });

  it("spreads a large install over several runs instead of one", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, full_name: `a/r${i}` }));
    for (const r of many) repos.set(r.full_name, repo(r.id, r.full_name));
    await install(many);
    const left = async () => (await d.db.prepare("SELECT COUNT(*) AS n FROM candidates WHERE state = 'new'").first<{ n: number }>())!.n;
    expect(await left()).toBe(7);
    await processNew(d, 10);
    expect(await left()).toBe(0);
  });

  it("removes protection when a repo or the whole install goes away", async () => {
    repos.set("a/Trio", repo(1, "a/Trio", { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } }));
    await install([{ id: 1, full_name: "a/Trio" }]);
    await handleWebhook(d, "installation_repositories", { action: "removed", installation: { id: 77 }, repositories_removed: [{ id: 1, full_name: "a/Trio" }] });
    expect(removed).toEqual([1]);
    await handleWebhook(d, "installation_repositories", { action: "added", installation: { id: 77 }, repositories_added: [{ id: 1, full_name: "a/Trio" }] });
    expect(enrolled).toHaveLength(2);
    await handleWebhook(d, "installation", { action: "deleted", installation: { id: 77 } });
    expect(removed).toEqual([1, 1]);
  });

  it("catches up on a missed webhook, a couple of installations per run", async () => {
    installs = [1, 2, 3].map((id) => ({ id, account: { login: `u${id}`, type: "User" } }));
    for (const id of [1, 2, 3]) {
      const r = repo(id * 10, `u${id}/Trio`, { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } });
      repos.set(r.full_name, r);
      listed.set(id, [r]);
    }
    let cursor = await reconcile(d, { page: 1, index: 0 });
    expect(cursor).toEqual({ page: 1, index: 2 });
    await processNew(d, 10);
    expect(enrolled.map((e) => e.repoId)).toEqual([10, 20]);
    cursor = await reconcile(d, cursor);
    expect(cursor).toEqual({ page: 1, index: 0 });
    await processNew(d, 10);
    expect(enrolled.map((e) => e.repoId)).toEqual([10, 20, 30]);
    // A repo no longer granted is removed on the next pass over its installation.
    listed.set(1, []);
    await reconcile(d, { page: 1, index: 0 });
    expect(removed).toEqual([10]);
  });

  it("saves an installation in the sweep only when something about it changed", async () => {
    const row = () => d.db.prepare("SELECT account_login, updated_at, removed_at, all_repos FROM installations WHERE installation_id = 1").first<{ account_login: string; updated_at: number; removed_at: number | null; all_repos: number | null }>();
    installs = [{ id: 1, account: { login: "u1", type: "User" }, repository_selection: "selected" }];
    await reconcile(d, { page: 1, index: 0 });
    const first = (await row())!;
    expect(first.all_repos).toBe(0);
    // Nothing changed: no write, so updated_at stays put.
    await d.db.prepare("UPDATE installations SET updated_at = 5 WHERE installation_id = 1").run();
    await reconcile(d, { page: 1, index: 0 });
    expect((await row())!.updated_at).toBe(5);
    // A rename, a switch to all repositories, or a removed install coming back each write.
    installs = [{ id: 1, account: { login: "u1-renamed", type: "User" }, repository_selection: "selected" }];
    await reconcile(d, { page: 1, index: 0 });
    expect((await row())!.account_login).toBe("u1-renamed");
    await d.db.prepare("UPDATE installations SET updated_at = 5 WHERE installation_id = 1").run();
    installs = [{ id: 1, account: { login: "u1-renamed", type: "User" }, repository_selection: "all" }];
    await reconcile(d, { page: 1, index: 0 });
    expect((await row())!.all_repos).toBe(1);
    expect((await row())!.updated_at).not.toBe(5);
    await d.db.prepare("UPDATE installations SET removed_at = 9 WHERE installation_id = 1").run();
    await reconcile(d, { page: 1, index: 0 });
    expect((await row())!.removed_at).toBeNull();
  });

  it("holds an install on all repositories until the person picks their apps, then protects only those", async () => {
    const fork = (id: number, full: string) => repo(id, full, { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } });
    repos.set("a/Trio", fork(1, "a/Trio"));
    repos.set("a/Trio-old", fork(2, "a/Trio-old"));
    repos.set("a/notes", repo(3, "a/notes"));
    const all = [{ id: 1, full_name: "a/Trio" }, { id: 2, full_name: "a/Trio-old" }, { id: 3, full_name: "a/notes" }];
    await handleWebhook(d, "installation", { action: "created", installation: { id: 77, account: { login: "a", type: "User" }, repository_selection: "all" }, repositories: all });
    expect(enrolled).toEqual([]);
    expect(mail).toEqual([]);
    expect((await d.db.prepare("SELECT all_repos FROM installations WHERE installation_id = 77").first<{ all_repos: number }>())?.all_repos).toBe(1);
    expect(await processNew(d, 10)).toBe(0); // the sweep leaves them alone too

    // They switch to Only select repositories and keep just a/Trio.
    await handleWebhook(d, "installation_repositories", {
      action: "removed",
      repository_selection: "selected",
      installation: { id: 77, account: { login: "a", type: "User" } },
      repositories_removed: [{ id: 2, full_name: "a/Trio-old" }, { id: 3, full_name: "a/notes" }],
    });
    expect(enrolled).toEqual([{ repoId: 1, appKey: "trio" }]);
    expect((await d.db.prepare("SELECT all_repos FROM installations WHERE installation_id = 77").first<{ all_repos: number }>())?.all_repos).toBe(0);
  });

  it("keeps protecting repos from an install found to be on all repositories, but adds no new ones", async () => {
    repos.set("a/Trio", repo(1, "a/Trio", { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } }));
    await install([{ id: 1, full_name: "a/Trio" }]);
    installs = [{ id: 77, account: { login: "a", type: "User" }, repository_selection: "all" }];
    const second = repo(2, "a/Trio-2", { fork: true, source: { id: TRIO, full_name: "nightscout/Trio" } });
    repos.set(second.full_name, second);
    listed.set(77, [repos.get("a/Trio")!, second]);
    await reconcile(d, { page: 1, index: 0 });
    await processNew(d, 10);
    expect(enrolled).toEqual([{ repoId: 1, appKey: "trio" }]);
    expect(removed).toEqual([]);
    // A webhook without repository_selection doesn't forget what's known.
    await handleWebhook(d, "installation", { action: "new_permissions_accepted", installation: { id: 77, account: { login: "a", type: "User" } } });
    expect((await d.db.prepare("SELECT all_repos FROM installations WHERE installation_id = 77").first<{ all_repos: number }>())?.all_repos).toBe(1);
  });

  it("drops a repo GitHub no longer lets Guardian read", async () => {
    await install([{ id: 9, full_name: "a/gone" }]);
    expect((await d.db.prepare("SELECT state FROM candidates WHERE repo_id = 9").first<{ state: string }>())?.state).toBe("removed");
  });
});

describe("sharing an alert address within an account", () => {
  it("copies the address another repo on the same installation uses, and only then", async () => {
    const { shareAlertAddress } = await import("../src/enroll");
    const db = makeD1();
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email) VALUES (1, 'o/LoopWorkspace', 7, 'loop', 'protected', 'live', 0, 'a@example.com'), (2, 'o/LoopFollow', 7, 'loopfollow', 'protected', 'live', 0, NULL), (3, 'x/Trio', 8, 'trio', 'protected', 'live', 0, NULL)").run();
    expect(await shareAlertAddress(db, 2, 7)).toBe(true);
    expect(await shareAlertAddress(db, 3, 8)).toBe(false);
    const rows = (await db.prepare("SELECT repo_id, notify_email FROM repos ORDER BY repo_id").all<{ repo_id: number; notify_email: string | null }>()).results;
    expect(rows).toEqual([{ repo_id: 1, notify_email: "a@example.com" }, { repo_id: 2, notify_email: "a@example.com" }, { repo_id: 3, notify_email: null }]);
  });
});

describe("sharing an address that was verified after a sibling signed up", () => {
  it("gives repos with no address the verified one from the same installation, and nothing else", async () => {
    const { shareAlertAddresses } = await import("../src/enroll");
    const db = makeD1();
    await db
      .prepare(
        `INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email, notify_pending) VALUES
         (1, 'n/LoopWorkspace', 7, 'loop', 'protected', 'live', 0, 'p@example.com', NULL),
         (2, 'n/Trio', 7, 'trio', 'attention', 'live', 0, NULL, NULL),
         (3, 'n/LoopFollow', 7, 'loopfollow', 'protected', 'live', 0, NULL, 'other@example.com'),
         (4, 'x/Trio', 8, 'trio', 'protected', 'live', 0, NULL, NULL),
         (5, 'y/Trio', 9, 'trio', 'protected', 'live', 0, NULL, 'q@example.com'),
         (6, 'y/Loop', 9, 'loop', 'protected', 'live', 0, NULL, NULL),
         (7, 'n/Old', 7, 'trio', 'removed', 'live', 0, NULL, NULL)`,
      )
      .run();
    expect(await shareAlertAddresses(db)).toEqual([2]);
    const rows = (await db.prepare("SELECT repo_id, notify_email, notify_pending FROM repos ORDER BY repo_id").all()).results;
    expect(rows).toEqual([
      { repo_id: 1, notify_email: "p@example.com", notify_pending: null },
      { repo_id: 2, notify_email: "p@example.com", notify_pending: null }, // the one that was missed
      { repo_id: 3, notify_email: null, notify_pending: "other@example.com" }, // waiting on its own address: left alone
      { repo_id: 4, notify_email: null, notify_pending: null }, // different account
      { repo_id: 5, notify_email: null, notify_pending: "q@example.com" },
      { repo_id: 6, notify_email: null, notify_pending: null }, // sibling only has an unverified address
      { repo_id: 7, notify_email: null, notify_pending: null }, // removed
    ]);
    expect(await shareAlertAddresses(db)).toEqual([]); // nothing more to do
  });
});
