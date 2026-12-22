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
