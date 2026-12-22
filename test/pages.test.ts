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
