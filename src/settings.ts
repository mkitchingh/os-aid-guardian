// Service-wide settings, changed on the admin Settings page. Each starts at the
// value Guardian used before it became a setting, so nothing changes until
// someone changes it. Stored as one JSON row in meta and cached for a few
// minutes, so reading them costs almost nothing.
import { setNightHours } from "./time";

export interface Settings {
  signupOpen: boolean;
  stopAll: boolean;
  welcomeEmails: boolean;
  nightStart: number; // hour of the day, Central standard time
  nightEnd: number;
  refusalsBeforeStop: number;
  leaveDays: number;
  emailProvider: EmailProvider;
}

export type EmailProvider = "cloudflare" | "ses";
export const PROVIDERS: EmailProvider[] = ["cloudflare", "ses"];

export const DEFAULTS: Settings = {
  signupOpen: true,
  stopAll: false,
  welcomeEmails: true,
  nightStart: 22,
  nightEnd: 7,
  refusalsBeforeStop: 3,
  leaveDays: 65,
  emailProvider: "cloudflare",
};

// The only values the admin page accepts. Night hours are picked from a list,
// so the window always starts in the evening and ends in the morning.
export const NIGHT_STARTS = [17, 18, 19, 20, 21, 22, 23, 0, 1, 2];
export const NIGHT_ENDS = [3, 4, 5, 6, 7, 8, 9, 10, 11];
export const LIMITS = { refusalsBeforeStop: [1, 10], leaveDays: [1, 365] } as const;

// Central standard time is UTC-6. The night window is fixed in UTC, so it runs
// an hour later on the clock during daylight saving time.
const toUtc = (h: number) => (h + 6) % 24;

const KEY = "settings";
const CACHE_MS = 5 * 60_000;
let cache: { at: number; value: Settings } | null = null;

// The settings as last read. Code that runs right after loadSettings uses this.
export function settings(): Settings {
  return cache?.value ?? DEFAULTS;
}

export async function loadSettings(db: D1Database, now = Date.now()): Promise<Settings> {
  if (cache && now - cache.at < CACHE_MS) return cache.value;
  try {
    const row = await db.prepare("SELECT value FROM meta WHERE key = ?1").bind(KEY).first<{ value: string }>();
    return remember(clean(row ? JSON.parse(row.value) : {}), now);
  } catch (err) {
    // Keep what was last read rather than falling back to the defaults, which
    // could quietly undo a change like stopping everything.
    console.log(JSON.stringify({ msg: "settings read failed", error: String(err) }));
    return settings();
  }
}

// Saves the settings and returns a line for each one that changed.
export async function saveSettings(db: D1Database, next: Settings, now = Date.now()): Promise<string[]> {
  const before = await loadSettings(db, now);
  const changes = (Object.keys(DEFAULTS) as (keyof Settings)[])
    .filter((k) => before[k] !== next[k])
    .map((k) => `${LABELS[k]} changed from ${show(k, before[k])} to ${show(k, next[k])}`);
  if (!changes.length) return [];
  await db.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(KEY, JSON.stringify(next)).run();
  remember(next, now);
  return changes;
}

// Reads the admin form. Anything missing or out of range is refused, not guessed.
export function fromForm(f: FormData): Settings | string {
  const n = (k: string) => Number(f.get(k));
  const s: Settings = {
    signupOpen: f.get("signupOpen") === "on",
    stopAll: f.get("stopAll") === "on",
    welcomeEmails: f.get("welcomeEmails") === "on",
    nightStart: n("nightStart"),
    nightEnd: n("nightEnd"),
    refusalsBeforeStop: n("refusalsBeforeStop"),
    leaveDays: n("leaveDays"),
    emailProvider: f.get("emailProvider") as EmailProvider,
  };
  if (!PROVIDERS.includes(s.emailProvider)) return "Pick how email goes out.";
  if (!NIGHT_STARTS.includes(s.nightStart) || !NIGHT_ENDS.includes(s.nightEnd)) return "Pick night hours from the lists.";
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    const v = s[k as keyof typeof LIMITS];
    if (!Number.isInteger(v) || v < lo || v > hi) return `${LABELS[k as keyof Settings]} must be a whole number from ${lo} to ${hi}.`;
  }
  return s;
}

export const LABELS: Record<keyof Settings, string> = {
  signupOpen: "Sign-up open",
  stopAll: "Stop everything",
  welcomeEmails: "Welcome emails",
  nightStart: "Night starts",
  nightEnd: "Night ends",
  refusalsBeforeStop: "Refusals in a row before Guardian stops retrying a repo",
  leaveDays: "Days before a former user's alert address comes off Cloudflare's list",
  emailProvider: "Email goes through",
};

export const PROVIDER_LABELS: Record<EmailProvider, string> = { cloudflare: "Cloudflare", ses: "Amazon SES" };

export function hourLabel(h: number): string {
  return `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
}

function show(k: keyof Settings, v: Settings[keyof Settings]): string {
  if (typeof v === "boolean") return v ? "on" : "off";
  if (k === "emailProvider") return PROVIDER_LABELS[v as EmailProvider];
  return k === "nightStart" || k === "nightEnd" ? hourLabel(v as number) : String(v);
}

// A stored value that's missing or no longer allowed falls back to its default.
function clean(raw: Partial<Record<keyof Settings, unknown>>): Settings {
  const bool = (k: "signupOpen" | "stopAll" | "welcomeEmails") => (typeof raw[k] === "boolean" ? (raw[k] as boolean) : DEFAULTS[k]);
  const pick = (k: "nightStart" | "nightEnd", allowed: number[]) => (allowed.includes(raw[k] as number) ? (raw[k] as number) : DEFAULTS[k]);
  const num = (k: keyof typeof LIMITS) => {
    const v = raw[k];
    return Number.isInteger(v) && (v as number) >= LIMITS[k][0] && (v as number) <= LIMITS[k][1] ? (v as number) : DEFAULTS[k];
  };
  return {
    signupOpen: bool("signupOpen"),
    stopAll: bool("stopAll"),
    welcomeEmails: bool("welcomeEmails"),
    nightStart: pick("nightStart", NIGHT_STARTS),
    nightEnd: pick("nightEnd", NIGHT_ENDS),
    refusalsBeforeStop: num("refusalsBeforeStop"),
    leaveDays: num("leaveDays"),
    emailProvider: PROVIDERS.includes(raw.emailProvider as EmailProvider) ? (raw.emailProvider as EmailProvider) : DEFAULTS.emailProvider,
  };
}

function remember(value: Settings, now: number): Settings {
  cache = { at: now, value };
  setNightHours(toUtc(value.nightStart), toUtc(value.nightEnd));
  return value;
}

// For tests: forget what was read, so the next load reads again.
export function forgetSettings(): void {
  cache = null;
  setNightHours(toUtc(DEFAULTS.nightStart), toUtc(DEFAULTS.nightEnd));
}
