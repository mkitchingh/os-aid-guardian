import { recordSent } from "./sent";
import { splitCc } from "./alerts";
import { addressBook, mailer } from "./book";
import { gate, REFUSED, updateBlocked, type Blocked } from "./mailgate";
import { DurableObject } from "cloudflare:workers";
import { appByKey } from "./apps";
import { Engine, takenOffDetail } from "./engine";
import { SETUP_STEPS } from "./setup";
import { addIdsAt, adoptForAsap, EMAIL_GRACE_DAYS, holidayRetry, holdForCheck, migrateScheduled, nextWake, publicStatus, refreshSchedule, requestAsap, wantsAddIds } from "./rules";
import { initialState, type Mode, type RepoState, type SetupStep } from "./state";
import { DAY, inNight, nextNightStart } from "./time";
import { loadSettings, settings } from "./settings";
import { GitHubApp } from "./github";
import { emailEvent, FROM, planEmail, renderEmail, STALE_NOTE } from "./notify";
import { addEvents, macOdds, markRemoved, markTakenOff, saveRepo } from "./store";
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
  EMAIL?: SendEmail;
  CF_ACCOUNT_ID?: string;
  CF_EMAIL_TOKEN?: string;
  SES_ACCESS_KEY_ID?: string;
  SES_SECRET_ACCESS_KEY?: string;
  SES_REGION?: string;
}

// When each alert address was confirmed (null = waiting, missing = not on
// the list), or null if the list can't be read.
async function verifiedAt(book: ReturnType<typeof addressBook>): Promise<Map<string, number | null> | null> {
  if (!book) return null;
  try {
    return new Map((await book.list()).map((d) => [d.email, d.verified]));
  } catch {
    return null;
  }
}

export interface Enrollment {
  repoId: number;
  fullName: string;
  installationId: number;
  appKey: string;
  copy?: boolean; // not a fork: a copy or import with the official workflows
}

// How long a new signup waits before Guardian changes anything on GitHub, so
// someone who came only to check can say so first.
const ENROLL_GRACE = 10 * 60_000;

// Notes about something that just happened. Each goes out once: the flag that
// asks for it is cleared as soon as it's sent, so a later look or catch-up
// can't send it again.
const ONE_TIME = new Set(["built_by_guardian", "asap_morning", "add_ids_done", "add_ids_failed", "add_ids_no_mac", "setup_done", "setup_failed", "setup_no_mac"]);
function sent(s: RepoState, kind: string) {
  if (kind.startsWith("setup_") && s.setup) s.setup.note = undefined;
  if (kind === "built_by_guardian") s.justBuilt = undefined;
  if (kind === "asap_morning") s.asapMorning = undefined;
  if (kind.startsWith("add_ids_")) s.addIdsNote = undefined;
  if (kind === "heads_up") s.headsUp = undefined;
  if (kind === "weekly_note") {
    s.weeklyNoteDue = undefined;
    s.weeklyNoteAt = Date.now();
  }
  // One email per failed run, however many times the same failure is found again.
  if ((kind === "build_failed" || kind === "heads_up") && s.failure?.runUrl) s.failEmailed = s.failure.runUrl;
}

// One instance per protected repo, named by the repo's numeric ID. It owns that
// repo's state and wakes itself with an alarm, so a thousand repos are a
// thousand small independent timers rather than one big loop.
export class RepoGuardian extends DurableObject<Env> {
  private app: GitHubApp | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  // Every change goes through here, one at a time, so an alarm and a manual
  // "check now" can never act on the same repo at once.
  // The admin settings are read first, so every step sees the current ones.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const step = () => loadSettings(this.env.DB).then(fn);
    const next = this.queue.then(step, step);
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
    // A setup step the person started runs even while protection is paused.
    const setupAt = s.setup?.current ? Math.max(s.setup.current.nextAt, Date.now()) : Infinity;
    const mailAt = this.takeMailRetry();
    if (s.paused) {
      if (setupAt < Infinity) await this.ctx.storage.setAlarm(Math.min(setupAt, mailAt));
      else await this.ctx.storage.deleteAlarm();
    } else await this.ctx.storage.setAlarm(Math.min(s.nextAt, mailAt, setupAt, s.asap && !s.run ? Math.max(s.asap.nextAt, Date.now()) : Infinity, wantsAddIds(s) ? Math.max(addIdsAt(s), Date.now()) : Infinity));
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
      refusalsBeforeStop: settings().refusalsBeforeStop,
    });
  }

  // Runs one engine step. The engine handles GitHub errors itself, so an error
  // here is a bug or a platform fault: it's logged, and the state is left as
  // it was (or as fallback says) rather than lost.
  private async safely(engine: Engine, step: () => Promise<RepoState>, fallback: RepoState): Promise<RepoState> {
    try {
      return await step();
    } catch (err) {
      engine.events.push({ kind: "internal_error", detail: String(err).slice(0, 300) });
      return fallback;
    }
  }

  private async run(reason: "alarm" | "check_now"): Promise<RepoState | undefined> {
    const s = await this.load();
    if (!s) return undefined;
    // Stopped from the admin page: nothing runs and the alarm isn't set again.
    // Once it's turned back on, the hourly sweep wakes every repo that's overdue.
    if (settings().stopAll) return s;
    s.mode = this.mode();
    const engine = this.engine();
    // On a fault, try again in 15 minutes rather than going silent.
    const next = await this.safely(engine, () => engine.wake(s, reason), { ...s, nextAt: Date.now() + 15 * 60_000 });
    if (next.gone) {
      await this.drop(next, engine.events);
      return undefined;
    }
    await this.notify(next, engine.events);
    await this.persist(next, engine.events);
    return next;
  }

  // One email per problem, to the repo's alert address. In dry mode it only
  // logs what it would send. A failed send is logged and never blocks the check.
  private async notify(next: RepoState, events: Engine["events"]): Promise<void> {
    const now = Date.now();
    // Only checking: no alerts until the person turns on protection, except
    // about a setup step they asked for.
    if (next.checkOnly && !next.setup?.note) return;
    // Just signed up: hold every email until the person has had time to say
    // they only came to check. Whatever is due then goes out.
    const graceUntil = (await this.ctx.storage.get<number>("graceUntil")) ?? 0;
    if (now < graceUntil) {
      this.mailRetryAt = Math.min(this.mailRetryAt ?? Infinity, graceUntil);
      return;
    }
    // Notes left over from an earlier wake are dropped, not sent late.
    if (next.justBuilt && now - next.justBuilt.at >= STALE_NOTE) next.justBuilt = undefined;
    if (next.asapMorning && now - next.asapMorning.at >= STALE_NOTE) next.asapMorning = undefined;
    if (next.headsUp && now - next.headsUp.at >= STALE_NOTE) next.headsUp = undefined;
    if (next.addIdsNote && now - next.addIdsNote.at >= STALE_NOTE) next.addIdsNote = undefined;
    if (next.setup?.note && now - next.setup.note.at >= STALE_NOTE) next.setup.note = undefined;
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
      if (ONE_TIME.has(plan.send.kind)) {
        // A note about something that already happened: no use sending it days later.
        events.push({ kind: "no_alert_address", detail: `Would email about ${plan.send.kind}, but no alert address is set.` });
        sent(next, plan.send.kind);
        return;
      }
      // Not marked as sent, so it goes out once an address is added.
      events.push({ kind: "no_alert_address", detail: `Would email about ${plan.send.kind}, but no alert address is set yet. It will be sent once one is.` });
      return;
    }
    const mail = mailer(this.env);
    if (next.mode !== "live" || !mail) {
      if (plan.emailed !== emailed) await this.ctx.storage.put("emailed", plan.emailed);
      for (const addr of all) events.push(emailEvent(plan.send, addr, true));
      sent(next, plan.send.kind);
      return;
    }
    // Only verified addresses, not in the first minutes after verification, and
    // not an address the mail service just refused. Held-back addresses get a
    // wake-up at the time they can be tried.
    const blocked = (await this.ctx.storage.get<Record<string, Blocked>>("mailBlocked")) ?? {};
    const book = addressBook(this.env);
    const g = gate(all, await verifiedAt(book), blocked, plan.emailed, now, book?.settleMs);
    if (g.retryAt !== null) this.mailRetryAt = g.retryAt;
    const unverifiedKey = g.unverified.join(",");
    if (unverifiedKey && unverifiedKey !== (await this.ctx.storage.get<string>("unverifiedLogged"))) {
      events.push({ kind: "address_unverified", detail: `Not emailing ${g.unverified.join(", ")} until the address is ${book?.kind === "ses" ? "confirmed" : "verified in Cloudflare"}.` });
      await this.ctx.storage.put("unverifiedLogged", unverifiedKey);
    }
    if (!g.ready.length) return; // not marked sent, so it goes out later
    const msg = renderEmail(plan.send.kind, next, now);
    let anySent = false;
    const refused: string[] = [];
    for (const addr of g.ready) {
      try {
        await mail.send({ from: FROM, to: addr, subject: msg.subject, text: msg.text, html: msg.html });
        events.push(emailEvent(plan.send, addr, false));
        anySent = true;
        await recordSent(this.env.DB, { repoId: next.repoId, to: addr, kind: plan.send.kind, ...msg });
      } catch (e) {
        const code = (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e));
        events.push(emailEvent(plan.send, addr, false, code));
        await recordSent(this.env.DB, { repoId: next.repoId, to: addr, kind: plan.send.kind, ...msg, error: code });
        if (REFUSED.has(code)) refused.push(addr);
      }
    }
    const nextBlocked = updateBlocked(blocked, refused, plan.emailed, now);
    if (Object.keys(nextBlocked).length || Object.keys(blocked).length) await this.ctx.storage.put("mailBlocked", nextBlocked);
    if (anySent) {
      await this.ctx.storage.put("emailed", plan.emailed);
      sent(next, plan.send.kind);
    } else if (refused.length) {
      // Nobody got it: try again once the refusal wait is over.
      const at = Math.min(...refused.map((a) => nextBlocked[a]!.until));
      this.mailRetryAt = Math.min(this.mailRetryAt ?? Infinity, at);
    }
  }

  // When the next held-back email can be tried; persist() arms the alarm for it.
  private mailRetryAt: number | undefined;
  private takeMailRetry(): number {
    const at = this.mailRetryAt ?? Infinity;
    this.mailRetryAt = undefined;
    return at;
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
      const next = await this.safely(engine, () => engine.firstLook(s), s);
      // The person may have come to check, not to protect. They say so when
      // they land back on their page, seconds from now, so nothing on GitHub
      // happens for the first 10 minutes.
      if (next.phase !== "following" && next.phase !== "retry_wait") next.nextAt = Math.max(next.nextAt, now + ENROLL_GRACE);
      next.emailDueAt = now + EMAIL_GRACE_DAYS * DAY;
      const events = [{ kind: "enrolled", detail: `Now protecting ${app.name} in ${next.mode} mode.` }, ...engine.events];
      // What the first look found is emailed after the same wait, so someone
      // who came only to check gets no alert.
      this.mailRetryAt = now + ENROLL_GRACE;
      await this.ctx.storage.put("graceUntil", now + ENROLL_GRACE);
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

  // Called once an address is set. Resumes a repo paused for want of one, and
  // sends an alert that was held back.
  async catchUpEmail(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      const events: Engine["events"] = [];
      if (s.noEmail && (await this.hasAddress(s.repoId))) {
        s.paused = false;
        s.noEmail = undefined;
        s.nextAt = Math.max(s.nextAt, Date.now());
        events.push({ kind: "email_resumed", detail: "Alert email added. Protection resumed." });
      }
      // Only problems wait for an address; a held-back success email isn't worth sending late.
      if (s.phase === "attention" || s.headsUp) await this.notify(s, events);
      if (events.length || this.mailRetryAt) await this.persist(s, events);
    });
  }

  // Called by the sweep when a repo's deadline for an alert address has passed.
  // Pauses it until one is added (see catchUpEmail).
  async pauseForEmail(): Promise<boolean> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s || s.paused || s.checkOnly || !s.emailDueAt || Date.now() < s.emailDueAt || (await this.hasAddress(s.repoId))) return false;
      s.paused = true;
      s.noEmail = true;
      await this.persist(s, [{ kind: "email_paused", detail: `Protection paused: no alert email was added within ${EMAIL_GRACE_DAYS} days.` }]);
      return true;
    });
  }

  private async hasAddress(repoId: number): Promise<boolean> {
    return Boolean(await this.env.DB.prepare("SELECT 1 FROM repos WHERE repo_id = ?1 AND (notify_email IS NOT NULL OR notify_pending IS NOT NULL)").bind(repoId).first());
  }

  // Called by the sweep, once per repo, after a rules change (REFRESH_VERSION
  // in index.ts). Brings the repo up to date without running a check: its
  // weekly check time, a failure cause or upload date older rules got wrong,
  // and any tries the new rules start now.
  async refresh(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      const before = JSON.stringify(s);
      const app = appByKey(s.appKey);
      if (app) refreshSchedule(s, app, Date.now());
      migrateScheduled(s, Date.now());
      // Also fill in a failure cause that couldn't be read when it was recorded.
      const engine = this.engine();
      const next = await engine.fillCause(s);
      // An app close to expiry with nothing building gets tries now, not on Sunday.
      next.mode = this.mode();
      const kicked = engine.expiringTries(next);
      // A quiet holiday at GitHub: a build that got no Mac overnight tries again now.
      const holiday = holidayRetry(next, Date.now());
      if (holiday) engine.events.push({ kind: "holiday_retry", detail: holiday });
      // Saved whenever anything changed, so a new rule never needs adding here.
      if (kicked || holiday || engine.events.length || JSON.stringify(next) !== before) await this.persist(next, engine.events);
    });
  }

  // A read-only look when the person signs in, so their page matches GitHub.
  // The admin's Refresh is the same look, without the 10-minute wait. It never
  // starts or retries a build. Returns the state afterward.
  async lookNow(force = false): Promise<RepoState | undefined> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s) return undefined;
      s.mode = this.mode();
      const engine = this.engine();
      const next = await this.safely(engine, () => engine.lookNow(s, force), s);
      if (next === s) return s;
      await this.notify(next, engine.events);
      await this.persist(next, engine.events);
      return next;
    });
  }

  async checkNow(): Promise<RepoState | undefined> {
    return this.serial(() => this.run("check_now"));
  }

  // Back-to-back tries for this repo until the given time, or off (null).
  // Turning them on restarts a build that's waiting between tries now.
  async setPush(until: number | null): Promise<boolean> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s) return false;
      const now = Date.now();
      s.push = until ? { until } : undefined;
      if (until && s.phase === "retry_wait" && s.run) {
        s.run.retryAt = now;
        s.nextAt = now;
      }
      const detail = until ? `You turned on back-to-back tries until ${new Date(until).toISOString()}.` : "You turned off back-to-back tries.";
      await this.persist(s, [{ kind: until ? "push_on" : "push_off", detail }]);
      return true;
    });
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s) return;
      s.paused = paused;
      s.noEmail = undefined;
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

  // Found taken off the app: keep the history, forget the rest, stop the timer.
  private async drop(s: RepoState, events: Engine["events"]): Promise<void> {
    const now = Date.now();
    await addEvents(this.env.DB, s.repoId, events, now);
    await markTakenOff(this.env.DB, s.repoId, s.gone === "install" ? s.installationId : null, now);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await markRemoved(this.env.DB, s.repoId, now);
  }

  // GitHub said the repo was taken off the app, or the app was removed.
  async remove(what: "repo" | "install" = "repo"): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      if (!s) return;
      const now = Date.now();
      await addEvents(this.env.DB, s.repoId, [{ kind: "taken_off", detail: takenOffDetail(what) }], now);
      await markRemoved(this.env.DB, s.repoId, now);
    });
  }

  // The admin turns first-time setup help on or off. Only for an app that has
  // never been built; it ends by itself with the first build.
  async setSetupHelp(on: boolean): Promise<string> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s) return "Repo not found.";
      if (on) {
        if (s.lastUploadAt) return "This app has already been built, so it doesn't need setup help.";
        if (s.setup) return "Setup help is already on.";
        s.setup = { done: {} };
        await this.persist(s, [{ kind: "setup_help_on", detail: "First-time setup help turned on for you." }]);
        return "Setup help is on. They'll see the setup steps on their page.";
      }
      if (!s.setup) return "Setup help is already off.";
      s.setup = undefined;
      await this.persist(s, [{ kind: "setup_help_off", detail: "First-time setup help turned off." }]);
      return "Setup help is off.";
    });
  }

  // The person pressed a setup step on their page. A build can't work before
  // setup is done, so Guardian stops working on one: a Build ASAP request is
  // dropped and a build it was trying is no longer followed or restarted. A
  // build already on GitHub is left to end on its own.
  async startSetup(step: SetupStep): Promise<string> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s?.setup || s.lastUploadAt) return "Setup help isn't on for this app.";
      if (s.setup.current) return "Guardian is already running a setup step. Wait for it to finish.";
      const events: { kind: string; detail: string }[] = [];
      if (s.asap || s.run) {
        events.push({ kind: "setup_stopped_build", detail: "Stopped trying to build until setup is done. Press Build as soon as possible after setup." });
        s.asap = undefined;
        s.run = undefined;
        if (s.phase === "following" || s.phase === "retry_wait") s.phase = "idle";
      }
      s.setup.current = { step, tries: 0, nextAt: Date.now(), startedAt: Date.now() };
      s.setup.note = undefined;
      events.push({ kind: "setup_asked", detail: `You asked Guardian to run ${SETUP_STEPS[step].label}.` });
      await this.persist(s, events);
      return "Got it. Guardian is starting it now and will keep trying if GitHub has no Mac free.";
    });
  }

  // The person asked for a build as soon as possible. Guardian picks the
  // hours: it starts now if the overnight window is open, otherwise tonight.
  async buildAsap(): Promise<{ ok: true; startsAt: number; already: boolean } | { ok: false; error: string }> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s) return { ok: false as const, error: "This repo is not enrolled." };
      if (s.paused) return { ok: false as const, error: "Resume protection first." };
      const now = Date.now();
      const fresh = requestAsap(s, now);
      if (fresh) {
        if (s.phase !== "following" && s.phase !== "retry_wait") s.nextAt = Math.min(s.nextAt, s.asap!.nextAt);
        // A build Guardian is already retrying becomes the build they asked for:
        // its next try follows the overnight rules instead of the slower ladder.
        else if (s.run && !s.run.othersRetry && inNight(now)) adoptForAsap(s, now);
        await this.persist(s, [{ kind: "asap", detail: "You asked Guardian to build as soon as possible." }]);
      }
      return { ok: true as const, startsAt: inNight(now) ? now : nextNightStart(now), already: !fresh };
    });
  }

  async stopAsap(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s?.asap) return;
      s.asap = undefined;
      // A try that's waiting to start again is dropped. One already running is
      // watched to the end, but not tried again.
      if (s.run?.asap) {
        if (s.phase === "retry_wait") {
          s.run = undefined;
          s.phase = "idle";
        } else s.run.stop = true;
      }
      if (s.phase === "idle" || s.phase === "attention") s.nextAt = nextWake(s, Date.now());
      await this.persist(s, [{ kind: "asap_cancelled", detail: "You stopped the build you asked for." }]);
    });
  }

  // Signed up to check, not to protect: keep what the first look found,
  // change nothing on GitHub, send no alerts. Only for a repo that just
  // signed up and that nobody has acted on yet.
  async setCheckOnly(): Promise<boolean> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s || s.checkOnly || s.protectionChosen) return false;
      const now = Date.now();
      holdForCheck(s, now);
      s.emailDueAt = undefined; // the deadline starts when they turn on protection
      await this.persist(s, [{ kind: "check_only", detail: "Checking only. Guardian won't change anything on GitHub or send alerts until you turn on protection." }]);
      return true;
    });
  }

  // The person turned on protection after a check. From here on it's a
  // protected repo like any other, starting with a fresh look.
  // quiet: turned on from the admin page for someone who asked. Sends nothing
  // now; any alert goes out through the normal checks at the next wake.
  async protect(quiet = false): Promise<boolean> {
    return this.serial(async () => {
      const s = await this.load();
      if (!s?.checkOnly) return false;
      s.checkOnly = undefined;
      s.protectionChosen = true;
      s.mode = this.mode();
      await this.ctx.storage.delete("graceUntil"); // they've decided: no more waiting
      const engine = this.engine();
      const next = await this.safely(engine, () => engine.firstLook(s), s);
      next.emailDueAt = Date.now() + EMAIL_GRACE_DAYS * DAY;
      const events = [{ kind: "protection_on", detail: quiet ? "Protection turned on for you." : "You turned on protection." }, ...engine.events];
      if (!quiet) await this.notify(next, events);
      await this.persist(next, events);
      return true;
    });
  }

  // Check again, for a repo that's only being checked. Read-only.
  async recheck(): Promise<void> {
    await this.serial(async () => {
      const s = await this.load();
      if (!s?.checkOnly) return;
      const engine = this.engine();
      const next = await engine.checkOnlyLook(s);
      await this.persist(next, [{ kind: "check", detail: "Checked again." }, ...engine.events]);
    });
  }

  async state(): Promise<RepoState | undefined> {
    return this.load();
  }
}
