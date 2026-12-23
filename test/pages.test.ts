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
    expect(html).toContain("from about 10 PM to 7 AM Central");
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
