// Admin settings: stored values, the form's limits, night hours that cross
// midnight UTC, Stop everything and welcome emails off.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { APPS } from "../src/apps";
import { initialState } from "../src/state";
import { DEFAULTS, forgetSettings, fromForm, loadSettings, saveSettings, settings } from "../src/settings";
import { defaultCheckTime, inRegularNight, nextNightStart, nightEnd } from "../src/time";
import { queueWelcome, sendDueWelcomes } from "../src/welcome";
import { adminSettings } from "../src/admin";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
const { RepoGuardian } = await import("../src/guardian");

const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const good = { signupOpen: "on", welcomeEmails: "on", nightStart: "22", nightEnd: "7", refusalsBeforeStop: "3", leaveDays: "65", emailProvider: "cloudflare" };

describe("admin settings", () => {
  let db: D1Database;
  beforeEach(() => {
    forgetSettings();
    db = makeD1() as unknown as D1Database;
  });
  afterEach(() => forgetSettings());

  it("starts at the values Guardian used before, and logs each change in plain words", async () => {
    expect(await loadSettings(db)).toEqual(DEFAULTS);
    const changes = await saveSettings(db, { ...DEFAULTS, signupOpen: false, nightStart: 21, leaveDays: 90 });
    expect(changes).toEqual([
      "Sign-up open changed from on to off",
      "Night starts changed from 10 PM to 9 PM",
      "Days before a former user's alert address comes off Cloudflare's list changed from 65 to 90",
    ]);
    expect(await saveSettings(db, settings())).toEqual([]);
    forgetSettings();
    expect((await loadSettings(db)).leaveDays).toBe(90);
  });

  it("falls back to the default for a stored value that's missing or no longer allowed", async () => {
    await db.prepare("INSERT INTO meta (key, value) VALUES ('settings', ?1)").bind(JSON.stringify({ stopAll: true, leaveDays: 0, nightEnd: 15 })).run();
    expect(await loadSettings(db)).toEqual({ ...DEFAULTS, stopAll: true });
  });

  it("keeps the last settings it read when the database can't be read", async () => {
    await saveSettings(db, { ...DEFAULTS, stopAll: true });
    const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 down"); } }) }) } as unknown as D1Database;
    expect((await loadSettings(broken, Date.now() + 10 * 60_000)).stopAll).toBe(true);
  });

  it("reads the form, treats an unticked box as off, and refuses anything out of range", () => {
    expect(fromForm(form(good))).toEqual(DEFAULTS);
    expect(fromForm(form({ ...good, signupOpen: "" }))).toMatchObject({ signupOpen: false, stopAll: false });
    expect(fromForm(form({ ...good, nightEnd: "15" }))).toBe("Pick night hours from the lists.");
    expect(fromForm(form({ ...good, refusalsBeforeStop: "0" }))).toBe("Refusals in a row before Guardian stops retrying a repo must be a whole number from 1 to 10.");
    expect(fromForm(form({ ...good, leaveDays: "0" }))).toMatch(/from 1 to 365/);
    expect(fromForm(form({ ...good, leaveDays: "30" }))).toMatchObject({ leaveDays: 30 });
    expect(fromForm(form({ ...good, leaveDays: "70.5" }))).toMatch(/whole number/);
    expect(fromForm(form({ ...good, emailProvider: "ses" }))).toMatchObject({ emailProvider: "ses" });
    expect(fromForm(form({ ...good, emailProvider: "postmark" }))).toBe("Pick how email goes out.");
  });

  it("moves the night window, even when it starts before midnight UTC", async () => {
    await saveSettings(db, { ...DEFAULTS, nightStart: 17, nightEnd: 5 }); // 11 PM to 11 AM UTC
    expect(inRegularNight(Date.parse("2026-12-29T23:30:00Z"))).toBe(true);
    expect(inRegularNight(Date.parse("2026-12-30T10:59:00Z"))).toBe(true);
    expect(inRegularNight(Date.parse("2026-12-30T11:00:00Z"))).toBe(false);
    expect(inRegularNight(Date.parse("2026-12-30T22:00:00Z"))).toBe(false);
    expect(nightEnd(Date.parse("2026-12-29T23:30:00Z"))).toBe(Date.parse("2026-12-30T11:00:00Z"));
    expect(nextNightStart(Date.parse("2026-12-30T12:00:00Z"))).toBe(Date.parse("2026-12-30T23:00:00Z"));
    forgetSettings();
    expect(inRegularNight(Date.parse("2026-12-29T23:30:00Z"))).toBe(false);
  });

  it("shows every setting on the admin page with its current value", async () => {
    await saveSettings(db, { ...DEFAULTS, stopAll: true, refusalsBeforeStop: 4 });
    const html = await adminSettings("me@example.com", null).text();
    expect(html).toContain('<input type="checkbox" id="stopAll" name="stopAll" checked>');
    expect(html).toContain('<option value="22" selected>10 PM</option>');
    expect(html).toContain('name="refusalsBeforeStop" min="1" max="10" step="1" required value="4"');
    expect(html).toContain("Guardian is stopped.");
    expect(html).not.toMatch(/\u2014/);
  });

  it("sends no welcome emails while they're off, and drops ones queued too long ago", async () => {
    await db.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email, enrolled_at) VALUES (7, 'v/Trio', 1, 'trio', 'protected', 'live', 0, 'v@example.com', ?1)").bind(Date.now()).run();
    const sent: string[] = [];
    const mail = { send: async (m: { to: string }) => (sent.push(m.to), { messageId: "m" }) } as unknown as SendEmail;
    await saveSettings(db, { ...DEFAULTS, welcomeEmails: false });
    await queueWelcome(db, [7]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM welcomed").first("n")).toBe(0);
    await saveSettings(db, DEFAULTS);
    await queueWelcome(db, [7], Date.now() - 15 * 86400_000);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM welcomed").first("n")).toBe(1);
    await sendDueWelcomes(db, mail);
    expect(sent).toEqual([]);
    // A fresh one goes out as usual.
    await db.prepare("DELETE FROM welcomed").run();
    await queueWelcome(db, [7], Date.now() - 30 * 60_000);
    await sendDueWelcomes(db, mail);
    expect(sent).toEqual(["v@example.com"]);
  });

  it("Stop everything: a repo's timer does nothing and isn't set again", async () => {
    const storage = new Map<string, unknown>();
    let alarm: number | null = null;
    const ctx = {
      storage: {
        get: async (k: string) => storage.get(k),
        put: async (k: string, v: unknown) => void storage.set(k, v),
        setAlarm: async (t: number) => void (alarm = t),
        getAlarm: async () => alarm,
        deleteAlarm: async () => void (alarm = null),
      },
    };
    const trio = APPS.find((a) => a.key === "trio")!;
    const s = initialState({ repoId: 7, fullName: "v/Trio", installationId: 1, app: trio, check: defaultCheckTime(trio.slot), offsetMinutes: 0, mode: "live", now: 0 });
    storage.set("state", s);
    const g = new RepoGuardian(ctx as never, { DB: db, MODE: "live" } as never);
    const calls: string[] = [];
    (g as unknown as { app: unknown }).app = { forInstallation: async () => (calls.push("github"), {}) };
    await saveSettings(db, { ...DEFAULTS, stopAll: true });
    await g.alarm();
    expect(calls).toEqual([]);
    expect(alarm).toBeNull();
    expect(storage.get("state")).toBe(s);
  });
});
