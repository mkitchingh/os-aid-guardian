import { recordSent } from "./sent";
import { cfConfig, listDestinations, splitCc } from "./alerts";
import { DurableObject } from "cloudflare:workers";
import { appByKey } from "./apps";
import { Engine, initialState, nextWake, publicStatus, refreshSchedule, scheduleTime, type Mode, type RepoState } from "./engine";
import { GitHubApp } from "./github";
import { emailEvent, FROM, planEmail, renderEmail } from "./notify";
import { addEvents, macOdds, markRemoved, saveRepo } from "./store";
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
  EMAIL?: SendEmail;
  CF_ACCOUNT_ID?: string;
  CF_EMAIL_TOKEN?: string;
}

export interface Enrollment {
  repoId: number;
  fullName: string;
  installationId: number;
  appKey: string;
  copy?: boolean; // not a fork: a copy or import with the official workflows
}

// One instance per protected repo, named by the repo's numeric ID. It owns that
// repo's state and wakes itself with an alarm, so a thousand repos are a
// thousand small independent timers rather than one big loop.
// How long after Cloudflare verifies an address before Guardian emails it.
const SETTLE_MS = 10 * 60_000;

// Mail service errors that won't clear up by trying again soon.
const REFUSED = new Set(["E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED"]);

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
    else await this.ctx.storage.setAlarm(Math.min(s.nextAt, this.takeMailRetry()));
    const now = Date.now();
    await addEvents(this.env.DB, s.repoId, events, now);
    await saveRepo(this.env.DB, s, now);
  }

  private engine(): Engine {
    return new Engine({
      now: () => Date.now(),
      client: (id) => this.github().forInstallation(id),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      macOdds: () => macOdds(this.env.DB, Date.now()),
    });
  }

  private async run(reason: "alarm" | "check_now"): Promise<RepoState | undefined> {
    const s = await this.load();
    if (!s) return undefined;
    s.mode = this.mode();
    const engine = this.engine();
    let next: RepoState;
    try {
      next = await engine.wake(s, reason);
    } catch (err) {
      // Engine handles GitHub errors itself; this is a bug or a platform fault.
      // Log it and try again in 15 minutes rather than going silent.
      engine.events.push({ kind: "internal_error", detail: String(err).slice(0, 300) });
      next = { ...s, nextAt: Date.now() + 15 * 60_000 };
    }
    await this.notify(next, engine.events);
    await this.persist(next, engine.events);
    return next;
  }

  // One email per problem, to the repo's alert address. In dry mode it only
  // logs what it would send. A failed send is logged and never blocks the check.
  private async notify(next: RepoState, events: Engine["events"]): Promise<void> {
    const now = Date.now();
    const emailed = (await this.ctx.storage.get<string>("emailed")) ?? null;
    const plan = planEmail(next, emailed, now);
    if (!plan.send) {
      if (plan.emailed !== emailed) await this.ctx.storage.put("emailed", plan.emailed);
      return;
    }
    const row = await this.env.DB.prepare("SELECT notify_email, notify_cc FROM repos WHERE repo_id = ?1")
      .bind(next.repoId)
      .first<{ notify_email: string | null; notify_cc: string | null }>();
    const to = row?.notify_email ?? null;
    const extra = splitCc(row?.notify_cc).filter((e) => e !== to);
    const all = [...(to ? [to] : []), ...extra];
    if (!all.length) {
      // Not marked as sent, so it goes out once an address is added.
      events.push({ kind: "no_alert_address", detail: `Would email about ${plan.send.kind}, but no alert address is set yet. It will be sent once one is.` });
      return;
    }
    if (next.mode === "live" && this.env.EMAIL) {
      const ready = await this.readyAddresses(all, now, events);
      if (!ready) return; // nothing verified long enough yet; not marked sent, so it goes out later
      all.splice(0, all.length, ...ready);
    }
    if (plan.emailed !== emailed) await this.ctx.storage.put("emailed", plan.emailed);
    if (next.mode !== "live" || !this.env.EMAIL) {
      for (const addr of all) events.push(emailEvent(plan.send, addr, true));
      return;
    }
    const msg = renderEmail(plan.send.kind, next, now);
    // Addresses the mail service refused are tried again an hour later, not on
    // every check. Alert addresses are verified before they're used, so a refusal
    // usually means the mail service hadn't caught up with a fresh verification.
    const blocked = (await this.ctx.storage.get<Record<string, { key: string | null; until: number }>>("mailBlocked")) ?? {};
    const live = Object.fromEntries(Object.entries(blocked).filter(([, b]) => b.until > now));
    let anySent = false;
    for (const addr of all) {
      if (live[addr] && live[addr]!.key === plan.emailed) continue;
      try {
        await this.env.EMAIL.send({ from: FROM, to: addr, subject: msg.subject, text: msg.text, html: msg.html });
        events.push(emailEvent(plan.send, addr, false));
        anySent = true;
        await recordSent(this.env.DB, { repoId: next.repoId, to: addr, kind: plan.send.kind, ...msg });
      } catch (e) {
        const code = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
        events.push(emailEvent(plan.send, addr, false, code));
        await recordSent(this.env.DB, { repoId: next.repoId, to: addr, kind: plan.send.kind, ...msg, error: code });
        if (REFUSED.has(code)) live[addr] = { key: plan.emailed, until: now + 60 * 60_000 };
      }
    }
    if (Object.keys(live).length || Object.keys(blocked).length) await this.ctx.storage.put("mailBlocked", live);
    // If nobody got it, let the next problem check try again rather than marking this one sent.
    if (!anySent) await this.ctx.storage.put("emailed", emailed);
  }

  // Only send to addresses Cloudflare has verified, and not in the first few
  // minutes after verification: right after someone clicks the link, the mail
  // service can still refuse the address. Returns null when none is ready.
  private mailRetryAt: number | undefined;
  private takeMailRetry(): number {
    const at = this.mailRetryAt ?? Infinity;
    this.mailRetryAt = undefined;
    return at;
  }
  private async readyAddresses(all: string[], now: number, events: Engine["events"]): Promise<string[] | null> {
    const cf = cfConfig(this.env);
    if (!cf) return all;
    let when: Map<string, number | null>;
    try {
      when = new Map((await listDestinations(cf)).map((d) => [d.email, d.verified ? Date.parse(d.verified) : null]));
    } catch {
      return all; // can't check; send as before
    }
    const ready = all.filter((a) => (when.get(a) ?? Infinity) <= now - SETTLE_MS);
    const fresh = all.filter((a) => {
      const v = when.get(a);
      return v != null && v > now - SETTLE_MS;
    });
    if (fresh.length) this.mailRetryAt = Math.min(...fresh.map((a) => when.get(a)! + SETTLE_MS));
    const unverified = all.filter((a) => when.get(a) == null).sort();
    const key = unverified.join(",");
    if (key && key !== (await this.ctx.storage.get<string>("unverifiedLogged"))) {
      events.push({ kind: "address_unverified", detail: `Not emailing ${unverified.join(", ")} until the address is verified in Cloudflare.` });
      await this.ctx.storage.put("unverifiedLogged", key);
    }
    return ready.length ? ready : null;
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
      if (e.copy !== undefined) s.notFork = e.copy || undefined;
      if (existing) {
        await this.persist(s, []);
        return publicStatus(s);
      }
      const engine = this.engine();
      let next = s;
      try {
        next = await engine.firstLook(s);
      } catch (err) {
        engine.events.push({ kind: "internal_error", detail: String(err).slice(0, 300) });
      }
      const events = [{ kind: "enrolled", detail: `Now protecting ${app.name} in ${next.mode} mode.` }, ...engine.events];
      await this.notify(next, events);
      await this.persist(next, events);
      return publicStatus(next);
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

  // Brings the stored weekly check time up to date after a rules change,
  // without running a check.
  // Sends an alert that was held back because no address was set yet.
  async catchUpEmail(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      // Only problems wait for an address; a held-back success email isn't worth sending late.
      if (!s || (s.phase !== "attention" && !s.headsUp)) return;
      const events: Engine["events"] = [];
      await this.notify(s, events);
      if (events.length || this.mailRetryAt) await this.persist(s, events);
    });
  }

  async refresh(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      const app = appByKey(s.appKey);
      if (app && refreshSchedule(s, app, Date.now())) await this.persist(s, []);
    });
  }

  // A read-only look when the person signs in, so their page matches GitHub.
  async lookNow(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      s.mode = this.mode();
      const engine = this.engine();
      let next = s;
      try {
        next = await engine.lookNow(s);
      } catch (err) {
        engine.events.push({ kind: "internal_error", detail: String(err).slice(0, 300) });
      }
      if (next === s) return;
      await this.notify(next, engine.events);
      await this.persist(next, engine.events);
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

  // The opt-in Sunday note.
  async setWeeklyNote(on: boolean): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      s.weeklyNote = on || undefined;
      await this.persist(s, [{ kind: on ? "weekly_note_on" : "weekly_note_off", detail: on ? "Sunday note turned on." : "Sunday note turned off." }]);
    });
  }

  // Turns the builds Guardian starts on its own on or off. Only matters for a
  // fork whose build workflow has no schedule.
  async setAutoBuilds(on: boolean): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      s.autoBuilds = on ? undefined : false;
      await this.persist(s, [{ kind: on ? "auto_builds_on" : "auto_builds_off_set", detail: on ? "Automatic builds turned on." : "Automatic builds turned off." }]);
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

  // A one-off build at a time the person picks. One per repo; a new one
  // replaces the old.
  async scheduleBuild(requestedAt: number): Promise<{ ok: true; at: number } | { ok: false; error: string }> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s) return { ok: false as const, error: "This repo is not enrolled." };
      if (s.paused) return { ok: false as const, error: "Resume protection first." };
      const now = Date.now();
      const t = scheduleTime(requestedAt, now);
      if ("error" in t) return { ok: false as const, error: t.error };
      s.scheduled = { at: t.at, setAt: now };
      if (s.phase === "idle" || s.phase === "attention") s.nextAt = nextWake(s, now);
      else s.nextAt = Math.min(s.nextAt, t.at);
      await this.persist(s, [{ kind: "scheduled", detail: "You scheduled a build." }]);
      return { ok: true as const, at: t.at };
    });
  }

  async cancelScheduled(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s?.scheduled) return;
      s.scheduled = undefined;
      if (s.phase === "idle" || s.phase === "attention") s.nextAt = nextWake(s, Date.now());
      await this.persist(s, [{ kind: "scheduled_cancelled", detail: "Scheduled build cancelled." }]);
    });
  }

  async state(): Promise<RepoState | undefined> {
    return this.load();
  }
}
