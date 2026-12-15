import { DurableObject } from "cloudflare:workers";
import { appByKey } from "./apps";
import { Engine, initialState, publicStatus, type Mode, type RepoState } from "./engine";
import { GitHubApp } from "./github";
import { addEvents, markRemoved, saveRepo } from "./store";
import { defaultCheckTime, repoOffsetMinutes } from "./time";

export interface Env {
  DB: D1Database;
  REPO_GUARDIAN: DurableObjectNamespace<RepoGuardian>;
  MODE: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  ENROLL_ALLOWLIST?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_EMAILS?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SIGNUP_OPEN?: string;
}

export interface Enrollment {
  repoId: number;
  fullName: string;
  installationId: number;
  appKey: string;
}

// One instance per protected repo, named by the repo's numeric ID. It owns that
// repo's state and wakes itself with an alarm, so a thousand repos are a
// thousand small independent timers rather than one big loop.
export class RepoGuardian extends DurableObject<Env> {
  private app: GitHubApp | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  // Every change goes through here, one at a time, so an alarm and a manual
  // "check now" can never act on the same repo at once.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private github(): GitHubApp {
    this.app ??= new GitHubApp(this.env.GITHUB_APP_ID, this.env.GITHUB_APP_PRIVATE_KEY);
    return this.app;
  }

  private mode(): Mode {
    return this.env.MODE === "live" ? "live" : "dry";
  }

  private load(): Promise<RepoState | undefined> {
    return this.ctx.storage.get<RepoState>("state");
  }

  private async persist(s: RepoState, events: Engine["events"] = []): Promise<void> {
    await this.ctx.storage.put("state", s);
    if (s.paused) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(s.nextAt);
    const now = Date.now();
    await addEvents(this.env.DB, s.repoId, events, now);
    await saveRepo(this.env.DB, s, now);
  }

  private async run(reason: "alarm" | "check_now"): Promise<RepoState | undefined> {
    const s = await this.load();
    if (!s) return undefined;
    s.mode = this.mode();
    const engine = new Engine({
      now: () => Date.now(),
      client: (id) => this.github().forInstallation(id),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    let next: RepoState;
    try {
      next = await engine.wake(s, reason);
    } catch (err) {
      // Engine handles GitHub errors itself; this is a bug or a platform fault.
      // Log it and try again in 15 minutes rather than going silent.
      engine.events.push({ kind: "internal_error", detail: String(err).slice(0, 300) });
      next = { ...s, nextAt: Date.now() + 15 * 60_000 };
    }
    await this.persist(next, engine.events);
    return next;
  }

  async alarm(): Promise<void> {
    await this.serial(() => this.run("alarm"));
  }

  // Called by the sweep. Creates the repo's state on first sight and keeps its
  // name, installation and mode current. Never resets history.
  async enroll(e: Enrollment): Promise<string> {
    return this.serial(async () => {
      const app = appByKey(e.appKey);
      if (!app) throw new Error(`unknown app ${e.appKey}`);
      const now = Date.now();
      const existing = await this.load();
      const s =
        existing ??
        initialState({
          repoId: e.repoId,
          fullName: e.fullName,
          installationId: e.installationId,
          app,
          check: defaultCheckTime(app.slot),
          offsetMinutes: repoOffsetMinutes(e.repoId),
          mode: this.mode(),
          now,
        });
      s.fullName = e.fullName;
      s.installationId = e.installationId;
      s.mode = this.mode();
      await this.persist(s, existing ? [] : [{ kind: "enrolled", detail: `Now protecting ${app.name} in ${s.mode} mode.` }]);
      return publicStatus(s);
    });
  }

  // Called by the sweep for repos whose wake is overdue. Re-arms a lost alarm
  // and runs the missed wake now.
  async poke(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s || s.paused) return;
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm !== null && alarm > Date.now()) return;
      await this.run("alarm");
    });
  }

  async checkNow(): Promise<RepoState | undefined> {
    return this.serial(() => this.run("check_now"));
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      s.paused = paused;
      if (!paused && s.nextAt < Date.now()) s.nextAt = Date.now();
      await this.persist(s, [{ kind: paused ? "paused" : "resumed", detail: paused ? "Protection paused." : "Protection resumed." }]);
    });
  }

  async remove(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      if (s) await markRemoved(this.env.DB, s.repoId, Date.now());
    });
  }

  async state(): Promise<RepoState | undefined> {
    return this.load();
  }
}
