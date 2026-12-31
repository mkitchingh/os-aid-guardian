import { describe, expect, it } from "vitest";
import { adminActivity, adminHome } from "../src/admin";
import type { Env } from "../src/guardian";
import { makeD1 } from "./d1-shim";

describe("admin table", () => {
  it("shows a last sign-in for an org-owned fork, from the repos the person could reach", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'Some-org', 'Organization', 0, 0)`);
    const signedIn = Date.parse("2026-12-20T15:00:00Z");
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, last_signin) VALUES (9, 'Some-org/Trio', 5, 'trio', 'protected', 'live', 0, ${signedIn})`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin?show=1"))).text();
    expect(html).toContain("Dec 20, 26");
  });

  it("opens with the totals and anything waiting for approval, and loads everyone only when asked", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'zed', 'User', 0, 0), (6, 'nobody', 'User', 0, 0)`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'zed/Trio', 5, 'trio', 'protected', 'live', 0)`);
    db.raw.exec(`INSERT INTO candidates (repo_id, full_name, installation_id, state, reason, created_at, updated_at) VALUES (10, 'zed/LoopCopy', 5, 'pending', 'A copy.', 0, 0)`);
    const env = { DB: db } as unknown as Env;
    const home = await (await adminHome(env, "me@example.com", new URL("https://x/admin"))).text();
    expect(home).toContain("Repos protected");
    expect(home).toContain("Waiting for your approval");
    expect(home).toContain("zed/LoopCopy");
    expect(home).toContain("<h2>Everyone</h2>");
    expect(home).toContain('name="show" value="1"');
    expect(home).toContain("<button>Show</button>");
    expect(home).not.toContain("Show everyone");
    expect(home).not.toContain("<table><tr><th><a class=\"sort\"");
    expect(home).not.toContain('href="/admin/repos/9"');
    expect(home).not.toContain("Installed, nothing protected");
    const all = await (await adminHome(env, "me@example.com", new URL("https://x/admin?show=1"))).text();
    expect(all).toContain('href="/admin/repos/9"');
    expect(all).toContain("Installed, nothing protected");
    // Column widths are fixed shares, so long emails wrap instead of pushing Last sign-in off the page.
    expect(all).toContain('<table class="everyone"><colgroup>');
    expect((all.match(/<col style="width:[\d.]+%">/g) ?? []).length).toBe(9);
    expect(all).toContain('name="show" value="1"');
    // A tile link or a search shows the list too.
    expect(await (await adminHome(env, "me@example.com", new URL("https://x/admin?status=protected"))).text()).toContain('href="/admin/repos/9"');
  });
});

describe("waiting for a Mac", () => {
  it("labels a build that has no Mac yet as waiting, in the table and on its page", async () => {
    const { adminRepo, sentence } = await import("../src/admin");
    const db = makeD1();
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, waiting_mac) VALUES (9, 'someone/Trio', 5, 'trio', 'building', 'live', 0, 1), (10, 'other/Trio', 5, 'trio', 'building', 'live', 0, 0)`);
    const env = { DB: db } as unknown as Env;
    const html = await (await adminHome(env, "me@example.com", new URL("https://x/admin?show=1"))).text();
    expect(html).toContain(">waiting for a Mac</span>");
    expect(html).toContain(">building</span>");
    expect(html).toContain("Building or waiting");
    const page = await (await adminRepo(env, "me@example.com", 9, null))!.text();
    expect(page).toContain("Trio is waiting for GitHub to give its build a Mac.");
    expect(page).toContain("Try back to back until 7 AM");
    db.raw.exec(`UPDATE repos SET push_until = ${Date.now() + 3_600_000} WHERE repo_id = 9`);
    expect(await (await adminRepo(env, "me@example.com", 9, null))!.text()).toContain("Stop back-to-back tries");
    expect(sentence({ repo_id: 10, full_name: "other/Trio", app: "trio", status: "building", mode: "live", next_check_at: null, last_check_at: null, last_upload_at: null, last_outcome: null, waiting_mac: 0 })).toContain("Trio is building now");
  });
});

describe("sent emails", () => {
  it("keeps a copy of each email, lists it, shows it safely, and drops old ones", async () => {
    const { recordSent, pruneSent } = await import("../src/sent");
    const { adminEmails, adminEmail } = await import("../src/admin");
    const db = makeD1();
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'someone/Trio', 5, 'trio', 'protected', 'live', 0)`);
    const now = Date.parse("2026-12-21T23:00:00Z");
    await recordSent(db, { repoId: 9, to: "a@example.com", kind: "build_failed", subject: "Trio build failed", text: "plain", html: "<p>hi<script>x</script></p>" }, now);
    await recordSent(db, { repoId: null, to: "me@example.com", kind: "operator", subject: "Old one", text: "old" }, now - 91 * 86_400_000);
    const env = { DB: db } as unknown as Env;
    let list = await (await adminEmails(env, "me@example.com", new URL("https://x/admin/emails"))).text();
    expect(list).toContain("Trio build failed");
    expect(list).toContain("Old one");
    const one = await (await adminEmail(env, "me@example.com", 1)).text();
    // Scripts stay off (no allow-scripts); links open in a new tab.
    expect(one).toContain('<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" title="The email" srcdoc="&lt;base target=&quot;_blank&quot;&gt;&lt;p&gt;hi&lt;script&gt;');
    expect(one).not.toContain("allow-scripts");
    await pruneSent(db, now);
    list = await (await adminEmails(env, "me@example.com", new URL("https://x/admin/emails?repo=9"))).text();
    expect(list).toContain("Trio build failed");
    expect(list).not.toContain("Old one");
  });
});

describe("installed, nothing protected", () => {
  it("lists accounts that count as people but have no protected repo", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'has-trio', 'User', 0, 0), (6, 'only-denied', 'User', 0, 0), (7, 'picked-nothing', 'User', 0, 0)`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'has-trio/Trio', 5, 'trio', 'protected', 'live', 0)`);
    db.raw.exec(`INSERT INTO candidates (repo_id, full_name, installation_id, state, reason, created_at, updated_at) VALUES (10, 'only-denied/os-aid-guardian', 6, 'denied', 'A fork, but not of Trio, Loop or LoopFollow.', 0, 0)`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin?show=1"))).text();
    const part = html.slice(html.indexOf("Installed, nothing protected"));
    expect(part).toContain("only-denied/os-aid-guardian");
    expect(part).toContain("you turned it down");
    expect(part).toContain('action="/admin/candidates/10/approve"');
    expect(part).toContain("picked-nothing");
    expect(part).not.toContain("has-trio");
  });
});

describe("Mac odds", () => {
  it("records builds that never got a Mac and turns them into odds", async () => {
    const { addEvents, macOdds } = await import("../src/store");
    const db = makeD1();
    const at = Date.parse("2026-12-22T03:00:00Z");
    const ev = (got: boolean, hour: number) => ({ kind: got ? "runner_wait" : "runner_miss", detail: "", data: { wait_s: got ? 60 : -1, hour_utc: hour, dow_utc: 2, queued_at: at } });
    const events = [...Array.from({ length: 20 }, () => ev(true, 3)), ...Array.from({ length: 20 }, () => ev(false, 15))];
    await addEvents(db, 9, events as any, at);
    const shown = db.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'runner_miss'").get() as { n: number };
    expect(shown.n).toBe(0);
    const o = await macOdds(db, at + 1000);
    expect(o!.odds[3]!).toBeGreaterThan(0.9);
    expect(o!.odds[15]!).toBeLessThan(0.1);
  });
});

describe("sorting and activity", () => {
  async function setup() {
    const db = makeD1();
    const now = Date.now();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at) VALUES (5, 'zed', 'User', 0, 0), (6, 'amy', 'User', 0, 0)`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, last_upload_at, enrolled_at, last_signin) VALUES
      (1, 'zed/Trio', 5, 'trio', 'protected', 'live', 0, ${now - 10 * 86400000}, ${now - 3 * 86400000}, ${now - 86400000}),
      (2, 'amy/LoopFollow', 6, 'loopfollow', 'attention', 'live', 0, NULL, ${now - 1 * 86400000}, NULL)`);
    db.raw.exec(`INSERT INTO events (repo_id, at, kind, detail, run_url) VALUES
      (1, ${now - 3600000}, 'dispatched', 'Started a build (monthly_overdue).', 'https://github.com/zed/Trio/actions/runs/1'),
      (1, ${now - 3000000}, 'runner_start', 'No Mac.', NULL),
      (1, ${now - 2000000}, 'rerun', 'Started attempt 2 of 4.', NULL),
      (2, ${now - 5 * 86400000}, 'enrolled', 'Now protecting LoopFollow in live mode.', NULL)`);
    db.raw.exec(`INSERT INTO sent_emails (repo_id, at, to_addr, kind, subject, text) VALUES (1, ${now - 1000}, 'z@example.com', 'build_failed', 'x', 'y'), (NULL, ${now - 1000}, 'me@example.com', 'operator', 'x', 'y')`);
    return { DB: db } as unknown as Env;
  }
  const rowsOf = (html: string) => [...html.matchAll(/href="\/admin\/repos\/\d+">([^<]+)<\/a>/g)].map((m) => m[1]);

  it("sorts the Everyone table by any column, both ways, with empty values last", async () => {
    const env = await setup();
    const page = async (q: string) => (await adminHome(env, "me@example.com", new URL(`https://x/admin?${q}`))).text();
    expect(rowsOf(await page("sort=account&dir=asc"))).toEqual(["amy/LoopFollow", "zed/Trio"]);
    expect(rowsOf(await page("sort=account&dir=desc"))).toEqual(["zed/Trio", "amy/LoopFollow"]);
    expect(rowsOf(await page("sort=built&dir=asc"))).toEqual(["zed/Trio", "amy/LoopFollow"]);
    expect(rowsOf(await page("sort=built&dir=desc"))).toEqual(["zed/Trio", "amy/LoopFollow"]);
    const html = await page("sort=signed&dir=desc");
    expect(rowsOf(html)).toEqual(["amy/LoopFollow", "zed/Trio"]);
    expect(html).toContain("Signed up ▼");
    expect(html).toContain('href="/admin?show=1&sort=signed&dir=asc"');
    // Last sign-in sorts too, from the stored time, empty last both ways.
    expect(rowsOf(await page("sort=signin&dir=desc"))).toEqual(["zed/Trio", "amy/LoopFollow"]);
    expect(rowsOf(await page("sort=signin&dir=asc"))).toEqual(["zed/Trio", "amy/LoopFollow"]);
  });

  it("reports what Guardian did in a period, by kind and by repo", async () => {
    const env = await setup();
    const day = await (await adminActivity(env, "me@example.com", new URL("https://x/admin/activity"))).text();
    expect(day).toMatch(/Builds Guardian started<\/div><div class="v"><a [^>]+>1</);
    expect(day).toMatch(/Retries<\/div><div class="v"><a [^>]+>1</);
    expect(day).toMatch(/New signups<\/div><div class="v"><a [^>]+>0</);
    expect(day).toMatch(/Emails to users<\/div><div class="v"><a [^>]+>1</);
    expect(day).toContain("Started a build (monthly_overdue).");
    expect(day).not.toContain("Now protecting LoopFollow");
    const week = await (await adminActivity(env, "me@example.com", new URL("https://x/admin/activity?range=7d&kind=enrolled"))).text();
    expect(week).toMatch(/New signups<\/div><div class="v"><a [^>]+>1</);
    expect(week).toContain("Now protecting LoopFollow");
    expect(week).not.toContain("Started attempt 2 of 4.");
  });
});

describe("a repo's admin page", () => {
  it("shows why the last build failed, the log line and the steps, escaped", async () => {
    const { adminRepo } = await import("../src/admin");
    const db = makeD1();
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, last_outcome, failure_cause, failure_fix, failure_excerpt) VALUES (9, 'someone/Trio', 5, 'trio', 'attention', 'live', 0, 'build_failed', 'The app hasn''t been created in App Store Connect.', '["Create the app <now>.","Run it again."]', '[!] Could not find an app')`);
    const html = await (await adminRepo({ DB: db } as unknown as Env, "me@example.com", 9, null))!.text();
    expect(html).toContain("Why the last build failed");
    expect(html).toContain("App Store Connect");
    expect(html).toContain("[!] Could not find an app");
    expect(html).toContain("<li>Create the app &lt;now&gt;.</li>");
  });
  it("shows no failure box when nothing failed", async () => {
    const { adminRepo } = await import("../src/admin");
    const db = makeD1();
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'someone/Trio', 5, 'trio', 'protected', 'live', 0)`);
    const html = await (await adminRepo({ DB: db } as unknown as Env, "me@example.com", 9, null))!.text();
    expect(html).not.toContain("Why the last build failed");
  });
});

describe("GH_PAT warning on the admin page", () => {
  it("says when the person is being shown it, and not otherwise", async () => {
    const { adminRepo } = await import("../src/admin");
    for (const [flag, shown] of [[1, true], [0, false]] as const) {
      const db = makeD1();
      db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, token_no_workflow) VALUES (9, 'someone/Trio', 5, 'trio', 'protected', 'live', 0, ${flag})`);
      const html = await (await adminRepo({ DB: db } as unknown as Env, "me@example.com", 9, null))!.text();
      expect(html.includes("Showing the person the GH_PAT warning")).toBe(shown);
    }
  });
});

describe("report", () => {
  it("reads an Eastern date or date and time in winter and summer", async () => {
    const { easternTime } = await import("../src/admin");
    expect(easternTime("2026-12-27")).toBe(Date.parse("2026-12-27T05:00:00Z"));
    expect(easternTime("2026-07-04")).toBe(Date.parse("2026-07-04T04:00:00Z"));
    expect(easternTime("2026-12-27T14:30")).toBe(Date.parse("2026-12-27T19:30:00Z"));
    expect(easternTime("2026-07-04T23:59")).toBe(Date.parse("2026-07-05T03:59:00Z"));
    expect(easternTime("2026-12-27T25:00")).toBeNull();
    expect(easternTime("not a date")).toBeNull();
  });

  it("counts what Guardian did between two dates and groups builds by why they started", async () => {
    const { adminReport } = await import("../src/admin");
    const db = makeD1();
    const at = (iso: string) => Date.parse(iso);
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at, removed_at) VALUES
      (1, 'a', 'User', ${at("2026-12-20T15:00:00Z")}, 0, NULL), (2, 'b', 'User', ${at("2026-12-10T15:00:00Z")}, 0, NULL), (3, 'c', 'User', ${at("2026-12-20T15:00:00Z")}, 0, ${at("2026-12-21T15:00:00Z")})`);
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, enrolled_at) VALUES
      (1, 'a/Trio', 1, 'trio', 'protected', 'live', 0, ${at("2026-12-20T15:00:00Z")}),
      (2, 'a/LoopFollow', 1, 'loopfollow', 'building', 'live', 0, ${at("2026-12-21T15:00:00Z")}),
      (3, 'b/Trio', 2, 'trio', 'paused', 'live', 0, ${at("2026-12-10T15:00:00Z")}),
      (4, 'c/Trio', 3, 'trio', 'removed', 'live', 0, ${at("2026-12-20T15:00:00Z")})`);
    db.raw.exec(`INSERT INTO events (repo_id, at, kind, detail) VALUES
      (1, ${at("2026-12-20T16:00:00Z")}, 'dispatched', 'Started a build (you asked for a build).'),
      (1, ${at("2026-12-20T17:00:00Z")}, 'dispatched', 'Started a build (monthly_overdue).'),
      (2, ${at("2026-12-21T16:00:00Z")}, 'dispatched', 'Started a build (another try, because the app expires soon).'),
      (1, ${at("2026-12-20T18:00:00Z")}, 'built', 'Build and TestFlight upload succeeded.'),
      (1, ${at("2026-12-20T15:30:00Z")}, 'asap', 'You asked Guardian to build as soon as possible.'),
      (3, ${at("2026-12-10T16:00:00Z")}, 'dispatched', 'Started a build (upstream_updates).'),
      (3, ${at("2026-12-22T04:59:00Z")}, 'built', 'Build and TestFlight upload succeeded.'),
      (3, ${at("2026-12-22T05:00:00Z")}, 'built', 'Build and TestFlight upload succeeded.')`);
    const env = { DB: db } as unknown as Env;
    const tileOf = (html: string, label: string) => html.match(new RegExp(`<div class="rv">([\\d,]+)</div><div class="rk">${label}</div>`))?.[1];

    // Dec 20 and 21, Eastern time: Dec 22 04:59Z is still Dec 21 in New York.
    const html = await (await adminReport(env, "me@example.com", new URL("https://x/admin/report?from=2026-12-20&to=2026-12-21"))).text();
    expect(tileOf(html, "People who joined")).toBe("1");
    expect(tileOf(html, "Apps protected")).toBe("2");
    expect(tileOf(html, "Builds that reached TestFlight")).toBe("2");
    expect(tileOf(html, "Builds Guardian started for people")).toBe("3");
    expect(tileOf(html, "Build ASAP requests")).toBe("1");
    expect(html).not.toContain("retries");
    expect(html).not.toContain("Emails");
    expect(html).toContain("<span>Someone pressed Build ASAP</span><b>1</b>");
    expect(html).toContain("<span>Monthly build was due</span><b>1</b>");
    expect(html).toContain("<span>App was about to expire</span><b>1</b>");
    expect(html).not.toContain("New version upstream");
    expect(html).toContain("<span>Trio</span><b>1</b>");
    expect(html).toContain("<span>LoopFollow</span><b>1</b>");
    // Today's standing ignores the dates.
    expect(html).toContain("<span>Paused by the user</span><b>1</b>");
    expect(html).toContain('value="2026-12-20T00:00"');
    expect(html).toContain('value="2026-12-21T23:59"');
    expect(html).toContain("Dec 20, 26, 12:00 AM to Dec 21, 26, 11:59 PM. Times are Eastern.");

    // A time narrows it: Dec 20 from 11 AM to 12:59 PM Eastern (16:00 to 17:59 UTC)
    // has the first two builds Guardian started and not the ASAP press at 10:30 AM.
    const narrow = await (await adminReport(env, "me@example.com", new URL("https://x/admin/report?from=2026-12-20T11:00&to=2026-12-20T12:59"))).text();
    expect(tileOf(narrow, "Builds Guardian started for people")).toBe("2");
    expect(tileOf(narrow, "Build ASAP requests")).toBe("0");
    expect(tileOf(narrow, "Builds that reached TestFlight")).toBe("0");
    expect(narrow).toContain('value="2026-12-20T12:59"');

    const all = await (await adminReport(env, "me@example.com", new URL("https://x/admin/report"))).text();
    expect(tileOf(all, "People who joined")).toBe("2");
    expect(tileOf(all, "Apps protected")).toBe("3");
    expect(tileOf(all, "Builds Guardian started for people")).toBe("4");
    expect(all).toContain("<span>New version upstream</span><b>1</b>");
    expect(all).toContain('<a href="/admin/report" class="on">All time</a>');
  });
});

describe("help page", () => {
  it("explains a disabled workflow and shows where to see status, with pictures that ship with the site", async () => {
    const { helpPage } = await import("../src/pages");
    const { existsSync } = await import("node:fs");
    const html = await helpPage(null).text();
    expect(html).toContain("GitHub says my build workflow is disabled.");
    expect(html).toContain("Does Guardian work with Xcode Cloud or Xcode?");
    expect(html.indexOf("Does Guardian work with Xcode Cloud or Xcode?")).toBeLessThan(html.indexOf("GitHub says my build workflow is disabled."));
    expect(html).toContain("Where do I see what");
    expect(html).toContain("Can I still start builds on GitHub?");
    expect(html).toContain("Does Guardian change my repo or see my keys?");
    const imgs = [...html.matchAll(/<img src="(\/img\/[^"]+)"/g)].map((m) => m[1]!);
    expect(imgs).toHaveLength(4);
    for (const src of imgs) expect(existsSync(`public${src}`)).toBe(true);
  });
});

describe("Check now message", () => {
  const run = async (before: Record<string, unknown>, after: Record<string, unknown>) => {
    const { checkNow } = await import("../src/admin");
    const db = makeD1();
    db.raw.exec(`INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (9, 'someone/Trio', 5, 'trio', 'paused', 'live', 0)`);
    const stub = { state: async () => before, checkNow: async () => after };
    const env = { DB: db, REPO_GUARDIAN: { idFromName: (n: string) => n, get: () => stub } } as unknown as Env;
    return checkNow(env, 9);
  };
  // lastOutcome "building" is left over from an earlier build in every case below.
  const old = { lastOutcome: "building", phase: "idle" };

  it("says nothing was checked while setup help runs a step, or protection is paused", async () => {
    expect(await run(old, { ...old, paused: true, setup: { done: [], current: { step: "secrets" } } })).toBe("Setup help is running the Validate Secrets action, so Guardian didn't check for a build.");
    expect(await run(old, { ...old, paused: true })).toBe("Protection is paused, so Guardian didn't check anything or start a build.");
  });

  it("says when it only looked, or kept following a build already under way", async () => {
    expect(await run(old, { ...old, checkOnly: true })).toBe("This repo is only being checked. Guardian looked at its recent builds and started nothing.");
    const r = { id: 42 };
    expect(await run({ ...old, phase: "following", run: r }, { ...old, phase: "following", run: r })).toBe("A build is already under way, so Guardian kept working on it and started nothing new.");
  });

  it("reports a real check's result as before", async () => {
    expect(await run(old, { lastOutcome: "building", phase: "following", run: { id: 43 } })).toBe("Check finished. A build is due, so Guardian started it.");
    expect(await run(old, { lastOutcome: "not_due", phase: "idle" })).toBe("Check finished. No build is due right now.");
  });
});

describe("repos still being looked at", () => {
  it("counts only repos the sweep will look at, not ones from an install on all repositories", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, account_type, created_at, updated_at, all_repos) VALUES (5, 'picked', 'User', 0, 0, 0), (6, 'everything', 'User', 0, 0, 1)`);
    db.raw.exec(`INSERT INTO candidates (repo_id, full_name, installation_id, state, created_at, updated_at) VALUES (10, 'picked/Trio', 5, 'new', 0, 0), (11, 'everything/a', 6, 'new', 0, 0), (12, 'everything/b', 6, 'new', 0, 0)`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin"))).text();
    expect(html).toContain("1 newly added repo is still being looked at.");
    db.raw.exec(`DELETE FROM candidates WHERE repo_id = 10`);
    expect(await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin"))).text()).not.toContain("still being looked at");
  });
});

describe("Xcode Cloud seen", () => {
  it("counts each repo once and links to its events", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO events (repo_id, at, kind, detail) VALUES (1, 1, 'xcode_cloud', 'x'), (1, 2, 'xcode_cloud', 'y'), (2, 3, 'xcode_cloud', 'z'), (3, 4, 'dispatched', 'w')`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin"))).text();
    expect(html).toContain('<div class="k">Xcode Cloud seen</div><div class="v"><a href="/admin/activity?kind=xcode_cloud&range=all" style="color:inherit">2</a>');
  });
});

describe("former users", () => {
  it("are counted on their own, not as People", async () => {
    const db = makeD1();
    db.raw.exec(`INSERT INTO installations (installation_id, account_login, created_at, updated_at, left_at) VALUES (5, 'here', 0, 0, NULL), (6, 'left', 0, 0, 10)`);
    const html = await (await adminHome({ DB: db } as unknown as Env, "me@example.com", new URL("https://x/admin"))).text();
    expect(html).toContain('<div class="k">People</div><div class="v">1</div>');
    expect(html).toContain('<div class="k">Former users</div><div class="v"><a href="/admin/activity?kind=taken_off&range=all" style="color:inherit">1</a>');
  });
});
