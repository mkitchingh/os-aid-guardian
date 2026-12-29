import { describe, expect, it } from "vitest";
import { appsPage } from "../src/pages";
describe("no alert email warning", () => {
  it("shows an amber warning when no email is set", async () => {
    const row = { id: 1, full_name: "a/Trio", notify_email: null, notify_pending: null } as never;
    const html = await appsPage("a", [row], null, Date.now(), { selfService: true }).text();
    expect(html).toContain('class="alerts nomail"');
    expect(html).toContain("you won't get status notifications");
  });
  it("shows no warning once an email is set", async () => {
    const row = { id: 1, full_name: "a/Trio", notify_email: "x@example.com", notify_pending: null } as never;
    const html = await appsPage("a", [row], null, Date.now(), { selfService: true }).text();
    expect(html).not.toContain('class="alerts nomail"');
  });
});

describe("an app that has never been built", () => {
  it("says so instead of nothing to do", async () => {
    const row = { repo_id: 1, full_name: "a/LoopWorkspace", app: "loop", status: "protected", mode: "live", last_upload_at: null, notify_email: "x@example.com", notify_pending: null, auto_builds: 1 } as never;
    const html = await appsPage("a", [row], null, Date.now(), { selfService: true }).text();
    expect(html).toContain("Loop hasn&#39;t been built yet");
    expect(html).not.toContain("Nothing to do.");
  });
});

describe("Build as soon as possible", () => {
  const now = Date.parse("2026-12-23T15:00:00Z");
  const base = { repo_id: 1, full_name: "a/Trio", app: "trio", status: "protected", mode: "live", last_upload_at: now - 20 * 86400_000, next_check_at: now + 3 * 86400_000, notify_email: "x@example.com", notify_pending: null, auto_builds: 1 };

  it("offers the button, explains the overnight tries, and has no time picker", async () => {
    const html = await appsPage("a", [base as never], null, now, { selfService: true }).text();
    expect(html).toContain('action="/apps/1/build"');
    expect(html).toContain("Build as soon as possible");
    expect(html).toContain("least busy overnight US time, so that's when Guardian tries hardest");
    expect(html).not.toMatch(/Central/);
    expect(html).not.toContain("datetime-local");
    expect(html).not.toContain("Schedule a build");
    expect(html).not.toContain("\u2014");
  });

  it("once asked: says when the next try starts and offers Stop trying", async () => {
    const row = { ...base, asap_since: now, asap_next: Date.parse("2026-12-24T04:00:00Z"), asap_nights: 0 };
    const html = await appsPage("a", [row as never], null, now, { selfService: true }).text();
    expect(html).toContain("Trio build is coming up");
    expect(html).toContain("Guardian starts the build you asked for");
    expect(html).toContain('datetime="2026-12-24T04:00:00.000Z"');
    expect(html).toContain('action="/apps/1/stop"');
    expect(html).not.toContain('action="/apps/1/build"');
    expect(html).not.toContain("after no Mac came free last night");
  });

  it("after a night without a Mac: says so", async () => {
    const row = { ...base, asap_since: now - 86400_000, asap_next: Date.parse("2026-12-24T04:00:00Z"), asap_nights: 1 };
    const html = await appsPage("a", [row as never], null, now, { selfService: true }).text();
    expect(html).toContain("after no Mac came free last night");
  });

  it("while a try is running: no attempt count, just what Guardian is doing", async () => {
    const row = { ...base, status: "building", asap_since: now, asap_next: now, asap_nights: 0, progress: null, run_url: "https://gh/runs/5" };
    const html = await appsPage("a", [row as never], null, now, { selfService: true }).text();
    expect(html).toContain("Guardian is working on the build you asked for");
    expect(html).not.toMatch(/Attempt \d+ of/);
  });
});

describe("check why my build failed: the page", () => {
  const now = Date.parse("2026-12-23T15:00:00Z");
  const base = { repo_id: 3, full_name: "v/Trio", app: "trio", mode: "live", check_only: 1, notify_email: null, notify_pending: null, last_upload_at: now - 28 * 86400_000, run_url: "https://gh/runs/703" };
  const html = async (over: Record<string, unknown>) => (await appsPage("v", [{ ...base, ...over } as never], null, now, { selfService: true }).text());

  it("a failed build: the cause, the steps, and the offer to protect", async () => {
    const h = await html({ status: "attention", last_outcome: "build_failed", failure_cause: "Trio 1.1.0's Apple Watch app needs the Trio App Group.", failure_fix: JSON.stringify(["Add the App Group to the Trio Watch App identifier.", "Run the build action again."]) });
    expect(h).toContain("Why your last Trio build failed");
    expect(h).toContain("Most likely: Trio 1.1.0&#39;s Apple Watch app needs the Trio App Group.");
    expect(h).toContain("<li>Add the App Group to the Trio Watch App identifier.</li>");
    expect(h).toContain('action="/apps/3/protect"');
    expect(h).toContain('action="/apps/3/recheck"');
    expect(h).toContain("Right now Guardian is only checking.");
    // None of the protected card's buttons.
    expect(h).not.toContain('action="/apps/3/check"');
    expect(h).not.toContain('action="/apps/3/build"');
    expect(h).not.toContain('action="/apps/3/pause"');
  });

  it("no Mac: says the setup looks fine", async () => {
    const h = await html({ status: "protected", last_outcome: "not_due", last_no_mac: now - 3600_000 });
    expect(h).toContain("Your setup looks fine");
    expect(h).toContain("GitHub had no Mac free for it");
  });

  it("all good: says so, with the date rendered as a date, not as text", async () => {
    const h = await html({ status: "protected", last_outcome: "built" });
    expect(h).toContain("Your last Trio build worked");
    expect(h).toContain("works until about <time");
    expect(h).not.toContain("&lt;time");
  });

  it("never built", async () => {
    const h = await html({ status: "protected", last_outcome: "not_due", last_upload_at: null });
    expect(h).toContain("Trio hasn&#39;t been built yet");
  });

  it("is plain text: no em dashes", async () => {
    const h = await html({ status: "attention", last_outcome: "build_failed", failure_cause: "x", failure_fix: "[]" });
    expect(h).not.toContain("\u2014");
  });
});

describe("the home page", () => {
  it("says Guardian is for Browser Build apps, not Xcode Cloud or Xcode, before anything else on the page", async () => {
    const { homePage } = await import("../src/pages");
    const h = await homePage({ signupOpen: true, signedIn: null, notice: null }).text();
    expect(h).toContain("Guardian is a companion to OS-AID apps built with GitHub Browser Build.</strong> It doesn't work with apps you build with Xcode Cloud or Xcode.");
    expect(h.indexOf("Guardian is a companion")).toBeLessThan(h.indexOf("Keep your DIY diabetes app from expiring."));
  });
  it("offers both: check (nothing changes) and protect", async () => {
    const { homePage } = await import("../src/pages");
    const h = await homePage({ signupOpen: true, signedIn: null, notice: null }).text();
    expect(h).toContain('href="/check"');
    expect(h).toContain("Check why my build failed");
    expect(h).toContain('href="/start"');
    expect(h).toContain("Protect my app");
    expect(h).toContain("Checking changes nothing.");
    expect(h).toContain('class="cta go" href="/start"');
    expect(h.indexOf('href="/start"')).toBeLessThan(h.indexOf('href="/check"'));
    expect(h).not.toContain("\u2014");
  });
  it("names every app at the top, not just Trio", async () => {
    const { homePage } = await import("../src/pages");
    const h = await homePage({ signupOpen: true, signedIn: null, notice: null }).text();
    const top = h.slice(h.indexOf("<h1"), h.indexOf("How it works"));
    expect(top).toContain("For Trio, Loop, LoopFollow and LoopCaregiver built with GitHub Browser Build.");
  });
});

describe("check page details", () => {
  const now = Date.parse("2026-12-23T15:00:00Z");
  const row = { repo_id: 3, full_name: "v/Trio", app: "trio", mode: "live", check_only: 1, notify_email: null, notify_pending: null, last_upload_at: now - 28 * 86400_000, status: "attention", last_outcome: "build_failed", failure_cause: "x", failure_fix: JSON.stringify(["Read https://github.com/nightscout/Trio/blob/main/fastlane/testflight.md#app-group, then save.", "Run the build action again."]), failure_excerpt: "Assign the Trio App Group to these identifiers: Trio Watch Complication" };

  it("shows the error line the steps refer to, and makes links clickable", async () => {
    const h = await appsPage("v", [row as never], null, now, { selfService: true }).text();
    expect(h).toContain("From the build log:");
    expect(h).toContain("Assign the Trio App Group to these identifiers: Trio Watch Complication");
    expect(h).toContain('<a href="https://github.com/nightscout/Trio/blob/main/fastlane/testflight.md#app-group" target="_blank" rel="noopener">');
    expect(h).toContain("#app-group</a>, then save."); // the comma stays outside the link
  });

  it("no alert-email warning while everything is only being checked", async () => {
    const h = await appsPage("v", [row as never], null, now, { selfService: true }).text();
    expect(h).not.toContain('class="alerts nomail"');
    // Once one of their apps is protected, the warning is back.
    const both = await appsPage("v", [row as never, { ...row, repo_id: 4, full_name: "v/Loop", app: "loop", check_only: 0, status: "protected", last_outcome: "built" } as never], null, now, { selfService: true }).text();
    expect(both).toContain('class="alerts nomail"');
  });
});

describe("an app that has already expired", () => {
  it("says when it stopped working, not 0 days", async () => {
    const now = Date.parse("2026-12-23T15:00:00Z");
    const row = { repo_id: 1, full_name: "a/LoopWorkspace", app: "loop", status: "attention", mode: "live", last_upload_at: now - 94 * 86400_000, notify_email: "x@example.com", notify_pending: null, auto_builds: 1 } as never;
    const html = await appsPage("a", [row], null, now, { selfService: true }).text();
    expect(html).toContain("App stopped working about");
    expect(html).toContain("4 days ago");
    expect(html).not.toMatch(/\(0 days\)|-\d+ days/);
  });
});

describe("help links", () => {
  it("every page says where to ask, with links", async () => {
    const { homePage } = await import("../src/pages");
    const h = await homePage({ signupOpen: true, signedIn: null, notice: null }).text();
    expect(h).toContain('<a href="https://www.facebook.com/matthewkitchin">Matthew Kitchin</a>');
    expect(h).toContain('<a href="https://discord.com/users/294478657194295298">@mk_3000_</a>');
    expect(h).not.toContain("\u2014");
  });
});

describe("why I built this tool", () => {
  it("is on the home page in Matthew's words", async () => {
    const { homePage } = await import("../src/pages");
    const h = await homePage({ signupOpen: true, signedIn: null, notice: null }).text();
    expect(h).toContain("Why I built this tool");
    expect(h).toContain("My daughter uses Trio.");
    expect(h).toContain("I wanted to give back.");
  });
});

describe("alert email filled in from the GitHub profile", () => {
  const row = (extra: object = {}) => ({ repo_id: 1, full_name: "a/Trio", app: "trio", status: "protected", mode: "live", last_upload_at: null, auto_builds: 1, ...extra }) as never;
  it("fills it in on the apps page and says Cloudflare will send a link", async () => {
    const html = await appsPage("a", [row()], null, Date.now(), { selfService: true, prefill: "kid@example.com" }).text();
    expect(html).toContain('value="kid@example.com"');
    expect(html).toContain("public email from your GitHub profile");
    expect(html).toContain("Cloudflare, which runs Guardian, will email that address a one-time link");
  });
  it("leaves it out once they have an address", async () => {
    const html = await appsPage("a", [row({ notify_email: "me@example.com" })], null, Date.now(), { selfService: true, prefill: "kid@example.com" }).text();
    expect(html).not.toContain('value="kid@example.com"');
  });
  it("on the step right after installing: filled in, required, one Continue button, no skipping", async () => {
    const { emailStepPage } = await import("../src/pages");
    const html = await emailStepPage("a", 1, "kid@example.com").text();
    expect(html).toContain('value="kid@example.com"');
    expect(html).toMatch(/type="email" name="email" required/);
    expect(html).not.toContain('name="alerts"');
    expect(html).not.toContain('name="step"');
    expect(html).toContain("Cloudflare, which runs Guardian, will email that address a one-time link");
    expect(html).toContain(">Continue</button>");
    const plain = await emailStepPage("a", 1).text();
    expect(plain).not.toContain("value=");
    expect(plain).not.toContain("Skip for now");
  });
});

describe("the alerts page after install", () => {
  it("doesn't promise a Cloudflare link for an address that's already confirmed", async () => {
    const { alertsDefaultedPage } = await import("../src/pages");
    const confirmed = await alertsDefaultedPage("x", 1, "a@b.co", true).text();
    expect(confirmed).toContain("a@b.co");
    expect(confirmed).not.toContain("has sent that address");
    const pending = await alertsDefaultedPage("x", 1, "a@b.co").text();
    expect(pending).toContain("has sent that address");
  });
});

describe("the main button says what it does", () => {
  const now = Date.parse("2026-12-23T15:00:00Z");
  const row = (status: string, last_outcome: string | null) =>
    ({ repo_id: 4, full_name: "v/Trio", app: "trio", mode: "live", check_only: 0, notify_email: "a@b.co", notify_pending: null, last_upload_at: now - 70 * 86400_000, status, last_outcome }) as never;
  const label = async (status: string, outcome: string | null) => {
    const h = await appsPage("v", [row(status, outcome)], null, now, { selfService: true }).text();
    return h.match(/action="\/apps\/4\/check"[^>]*><button[^>]*>([^<]+)</)?.[1];
  };
  it("after a failed build", async () => expect(await label("attention", "build_failed")).toBe("I fixed it, try again"));
  it("after no Mac, or close to expiry", async () => {
    expect(await label("attention", "runner_retries_exhausted")).toBe("Build now");
    expect(await label("attention", "expiry_warning")).toBe("Build now");
  });
  it("when a check won't start a build", async () => {
    expect(await label("attention", "access_lost")).toBe("Check now");
    expect(await label("protected", "not_due")).toBe("Check now");
  });
});
