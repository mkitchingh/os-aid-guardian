import { describe, expect, it } from "vitest";
import type { RepoState } from "../src/state";
import { emailEvent, planEmail, renderEmail } from "../src/notify";
import { DAY } from "../src/time";

const now = Date.parse("2026-12-20T09:15:00Z");
const base: RepoState = {
  repoId: 1, fullName: "yourname/Trio", installationId: 1, appKey: "trio",
  check: { weekday: 0, hour: 8, minute: 43 }, offsetMinutes: 0, mode: "live", paused: false,
  phase: "idle", lastUploadAt: now - 7 * DAY, lastCheckAt: now, nextAt: now + 7 * DAY, lastOutcome: "not_due",
};
const attention = (outcome: string, extra: Partial<RepoState> = {}): RepoState => ({ ...base, phase: "attention", lastOutcome: outcome, ...extra });

describe("one email per problem", () => {
  it("sends nothing for routine outcomes", () => {
    for (const o of ["not_due", "built", "building", "would_dispatch"]) {
      expect(planEmail({ ...base, lastOutcome: o }, null, now).send).toBeNull();
    }
  });

  it("emails a new problem once, then stays quiet while it lasts", () => {
    const first = planEmail(attention("build_failed"), null, now);
    expect(first.send?.kind).toBe("build_failed");
    const again = planEmail(attention("build_failed"), first.emailed, now + 7 * DAY);
    expect(again.send).toBeNull();
  });

  it("emails again for a different problem", () => {
    const r = planEmail(attention("runner_retries_exhausted"), "problem:build_failed", now);
    expect(r.send?.kind).toBe("runner_retries_exhausted");
  });

  it("forgets the problem once things are healthy, so a repeat later emails", () => {
    const healed = planEmail({ ...base, lastOutcome: "built" }, "problem:build_failed", now);
    expect(healed.emailed).toBeNull();
    expect(planEmail(attention("build_failed"), healed.emailed, now).send).not.toBeNull();
  });

  it("warns about expiry at 20 days and once more at 10", () => {
    const at20 = planEmail(attention("expiry_warning", { lastUploadAt: now - 71 * DAY }), null, now);
    expect(at20.send?.key).toBe("expiry:20");
    expect(planEmail(attention("expiry_warning", { lastUploadAt: now - 75 * DAY }), at20.emailed, now).send).toBeNull();
    const at10 = planEmail(attention("expiry_warning", { lastUploadAt: now - 81 * DAY }), at20.emailed, now);
    expect(at10.send?.key).toBe("expiry:10");
  });

  it("sends nothing while paused", () => {
    expect(planEmail(attention("build_failed", { paused: true }), null, now).send).toBeNull();
  });
});

describe("one email per failed run", () => {
  const failure = { job: "Build", step: null, cause: "x", fix: [], excerpt: null, runUrl: "https://gh/runs/9" };
  it("doesn't email again about a run it already emailed about, even after a healthy spell", () => {
    const s = attention("build_failed", { failure, failEmailed: "https://gh/runs/9" });
    expect(planEmail(s, null, now).send).toBeNull();
  });
  it("emails about a new failed run", () => {
    const s = attention("build_failed", { failure: { ...failure, runUrl: "https://gh/runs/10" }, failEmailed: "https://gh/runs/9" });
    expect(planEmail(s, null, now).send?.kind).toBe("build_failed");
  });
});

describe("email content", () => {
  it("says what happened and what to do, in plain words", () => {
    const m = renderEmail("build_failed", attention("build_failed", { lastUploadAt: Date.parse("2026-10-11T12:00:00Z") }), now);
    expect(m.subject).toBe("Trio needs you: the build failed");
    expect(m.text).toContain("What to do:");
    expect(m.text).toContain("Jan 9");
    expect(m.html).toContain("https://guardian.mkitchin.com/apps");
    expect(m.text + m.html).not.toMatch(/\u2014|\u2013/);
  });

  it("escapes repo names in HTML", () => {
    const m = renderEmail("stuck", attention("stuck", { fullName: "x/<b>evil</b>" }), now);
    expect(m.html).not.toContain("<b>evil</b>");
  });

  it("logs dry-run and failures clearly", () => {
    const plan = { key: "problem:stuck", kind: "stuck" };
    expect(emailEvent(plan, "a@b.c", true).kind).toBe("would_email");
    expect(emailEvent(plan, "a@b.c", false).kind).toBe("emailed");
    expect(emailEvent(plan, "a@b.c", false, "E_RECIPIENT_PLAN_RESTRICTED").kind).toBe("email_failed");
  });
  it("says why a build failed when Guardian worked it out", () => {
    const failure = {
      job: "Build",
      step: "Fastlane Build & Archive",
      cause: "Apple needs you to accept a new agreement.",
      fix: ["Sign in at developer.apple.com and accept any pending agreements.", "Run the build action again."],
      excerpt: "[!] Please agree to the <latest> Program License Agreement",
      runUrl: "https://github.com/x/Trio/actions/runs/9",
    };
    const m = renderEmail("build_failed", attention("build_failed", { failure }), now);
    expect(m.text).toContain('failed at the step "Fastlane Build & Archive". Most likely: Apple needs you to accept a new agreement.');
    expect(m.text).toContain("From the build log:\n[!] Please agree to the <latest> Program License Agreement");
    expect(m.text).toContain("1. Sign in at developer.apple.com");
    expect(m.text).not.toContain("Run the build action again.");
    expect(m.text).toContain("Open the failed run on GitHub: https://github.com/x/Trio/actions/runs/9");
    expect(m.html).toContain("&lt;latest&gt;");
    expect(m.html).toContain("Open the failed run on GitHub");
  });
  it("tells the owner when Guardian had to start a build and it worked", () => {
    const at = Date.parse("2026-12-17T08:10:00Z");
    const s = attention("built", {
      phase: "idle",
      lastUploadAt: at,
      justBuilt: { at, runUrl: "https://github.com/x/Trio/actions/runs/29", reason: "monthly", attempts: 3, reenabled: 2, manual: false },
    });
    expect(planEmail(s, null, at)).toEqual({ send: { key: `built:${at}`, kind: "built_by_guardian" }, emailed: `built:${at}` });
    // Asked again, as when a sign-in look ran days later with the flag still set: no second email.
    expect(planEmail(s, `built:${at}`, at + 3 * 86400_000).send).toBeNull();
    const m = renderEmail("built_by_guardian", s, at);
    expect(m.subject).toBe("Trio: Guardian started your build and it reached TestFlight");
    expect(m.text).toContain("Your build workflow was turned off on GitHub, so Guardian turned it back on. Guardian started the build because it's the monthly build week.");
    expect(m.text).toContain("It took 3 tries because GitHub had no Mac free at first.");
    expect(m.text).toContain("See the build on GitHub: https://github.com/x/Trio/actions/runs/29");
    expect(m.text).not.toContain("What to do");
    // A build the fork started on its own gets no email.
    expect(planEmail({ ...s, justBuilt: undefined }, null, at).send).toBeNull();
  });
});



describe("a message from the admin page", () => {
  it("keeps paragraphs and numbers the steps", async () => {
    const { noteEmail } = await import("../src/notify");
    const m = noteEmail("Trio: about your builds", "Why your builds stopped", "First line\ncontinues.\n\nSecond paragraph.", "1. Do this\n\nDo that");
    expect(m.subject).toBe("Trio: about your builds");
    expect(m.text).toContain("First line continues.\n\nSecond paragraph.");
    expect(m.text).toContain("1. Do this\n2. Do that");
    expect(m.html.match(/<li>/g)?.length).toBe(2);
    expect(m.html).toContain("Second paragraph.</p>");
  });
});


describe("the expiry sentence", () => {
  it("reads correctly before, near and after expiry", () => {
    const base = attention("build_failed");
    const far = renderEmail("build_failed", { ...base, lastUploadAt: now - 30 * DAY }, now).text;
    expect(far).toMatch(/works until about \w+ \d+\. That gives you some time/);
    const near = renderEmail("build_failed", { ...base, lastUploadAt: now - 85 * DAY }, now).text;
    expect(near).toContain("so this needs fixing soon.");
    const past = renderEmail("build_failed", { ...base, lastUploadAt: now - 91 * DAY }, now).text;
    expect(past).toContain("expired around");
    expect(far + near + past).not.toContain(", That");
  });
});

describe("word explanations and the new warnings", () => {
  it("explains only the words an email uses", () => {
    const s = attention("build_failed", { failure: { job: "Build", step: "Build Trio", cause: "Your fork's GH_PAT secret is wrong.", fix: ["Re-enter the GH_PAT secret."], excerpt: null, secret: "GH_PAT" } as any });
    const m = renderEmail("build_failed", s, now);
    expect(m.text).toContain("What do these words mean?");
    expect(m.text).toContain("- GH_PAT:");
    expect(m.text).not.toContain("- App Group:");
    expect(m.text).toContain("https://guardian.mkitchin.com/words");
  });

  it("explains only words about the problem: not the expiry note or a quoted step name", () => {
    const failure = { job: "Check certificates / Validate / Fastlane", step: "Validate Fastlane Secrets", cause: "Apple has a new Developer Program License Agreement that hasn't been accepted yet.", fix: ["Sign in at developer.apple.com/account and accept the agreement.", "Run the build action again."], excerpt: null, secret: null };
    const m = renderEmail("build_failed", attention("build_failed", { failure, lastUploadAt: now - 80 * DAY } as any), now);
    expect(m.text).toContain('at the step "Validate Fastlane Secrets"');
    expect(m.text).toContain("Your current TestFlight build works until about");
    expect(m.text).not.toContain("What do these words mean?");
    expect(m.text).not.toMatch(/secrets are fine/i);
    // An expiry email is about TestFlight, so it still explains it.
    expect(renderEmail("expiry_warning", { ...attention("expiry_warning"), lastUploadAt: now - 80 * DAY }, now).text).toContain("- TestFlight:");
  });

  it("lists other causes found in the same build", () => {
    const s = attention("build_failed", { failure: { job: "Build", step: "Build Trio", cause: "Main cause.", fix: ["Fix it."], excerpt: null, also: [{ cause: "A second problem.", fix: ["Fix that too."] }] } as any });
    const m = renderEmail("build_failed", s, now);
    expect(m.text).toContain("Also found in this build:\n- A second problem.\n  Fix that too.");
    expect(m.html).toContain("Also found in this build");
  });

  it("sends a first expiry warning at 30 days left, then 20 and 10", () => {
    const keys = [31, 29, 19, 9].map((left) => planEmail({ ...attention("expiry_warning"), lastUploadAt: now - (90 - left) * DAY }, null, now).send?.key);
    expect(keys).toEqual(["expiry:30", "expiry:30", "expiry:20", "expiry:10"]);
  });
});

describe("a license-agreement failure", () => {
  it("doesn't also say the log names a secret", async () => {
    const { renderEmail } = await import("../src/notify");
    const { APPS } = await import("../src/apps");
    const { initialState } = await import("../src/state");
    const now = Date.parse("2026-12-23T15:00:00Z");
    const s = {
      ...initialState({ repoId: 1, fullName: "n/Trio", installationId: 1, app: APPS[0]!, check: { weekday: 0, hour: 6, minute: 48 }, offsetMinutes: 0, mode: "live", now }),
      phase: "attention" as const,
      lastOutcome: "build_failed",
      failure: { job: "Validate", step: "Validate Fastlane Secrets", cause: "Apple has a new Developer Program License Agreement that hasn't been accepted yet. Your secrets are fine.", fix: ["Accept it."], excerpt: "x", secret: "TEAMID", runUrl: "https://gh/runs/1" },
    };
    const m = renderEmail("build_failed", s as never, now);
    expect(m.text).toContain("Your secrets are fine.");
    expect(m.text).not.toContain("The log names your TEAMID secret");
  });
});

describe("an app that has already expired", () => {
  const gone = attention("expiry_warning", { lastUploadAt: now - 94 * DAY });
  it("says it has expired, never a negative number of days", () => {
    const m = renderEmail("expiry_warning", gone, now);
    expect(m.subject).toBe("Trio has expired");
    expect(m.text).toContain("Your Trio TestFlight build has expired");
    expect(m.text).toContain("stopped working around");
    expect(m.text + m.html).not.toMatch(/-\d+ day|\u2014/);
  });
  it("says the same in the still-trying email", () => {
    const m = renderEmail("expiring_retrying", attention("expiring_retrying", { lastUploadAt: now - 94 * DAY }), now);
    expect(m.subject).toBe("Trio has expired and GitHub has no Mac free");
    expect(m.text).toContain("expired around");
    expect(m.text).not.toContain("expires soon");
  });
  it("still counts down before it expires", () => {
    expect(renderEmail("expiry_warning", attention("expiry_warning", { lastUploadAt: now - 85 * DAY }), now).subject).toBe("Trio expires in 5 days");
    expect(renderEmail("expiry_warning", attention("expiry_warning", { lastUploadAt: now - 89 * DAY - DAY / 2 }), now).subject).toBe("Trio expires today");
  });
});

describe("the expiry email when Guardian is already building", () => {
  it("doesn't ask the person to press anything", () => {
    const s = attention("expiry_warning", { lastUploadAt: now - 85 * DAY, scheduled: { at: now, setAt: now, auto: true } });
    const m = renderEmail("expiry_warning", s, now);
    expect(m.text).toContain("Guardian has started a build for you");
    expect(m.text).not.toContain("press Build now");
  });
  it("asks for Build now otherwise", () => {
    const m = renderEmail("expiry_warning", attention("expiry_warning", { lastUploadAt: now - 85 * DAY }), now);
    expect(m.text).toContain("press Build now");
  });
});

describe("no-Mac emails after a build that did get a Mac and failed", () => {
  const failure = {
    job: "Build",
    step: "Check certificates after a failed build",
    cause: "Apple doesn't see an active Apple Developer membership for the Team ID in your TEAMID secret.",
    fix: ["Sign in at developer.apple.com/account and check that your membership is active.", "Run the build action again."],
    excerpt: "[!] The request could not be completed because: Unable to find a team with the given Team ID",
    runUrl: "https://gh/runs/118",
  };
  it("still trying: names the earlier failure instead of calling it a GitHub problem", () => {
    const m = renderEmail("expiring_retrying", attention("expiring_retrying", { lastUploadAt: now - 81 * DAY, failure }), now);
    expect(m.subject).toBe("Trio needs you: fix this while Guardian keeps trying");
    expect(m.text).toContain("Your last build that did get a Mac failed. Most likely: Apple doesn't see an active Apple Developer membership");
    expect(m.text).toContain("Sign in at developer.apple.com/account");
    expect(m.text).not.toContain("not a problem with your setup");
    expect(m.text).not.toContain("Run the build action again.");
    expect(m.text + m.html).not.toMatch(/\u2014/);
  });
  it("gave up for the week: the same", () => {
    const m = renderEmail("runner_retries_exhausted", attention("runner_retries_exhausted", { lastUploadAt: now - 40 * DAY, failure }), now);
    expect(m.subject).toBe("Trio needs you: the last build failed");
    expect(m.text).toContain("Most likely: Apple doesn't see an active Apple Developer membership");
    expect(m.text).not.toContain("not a problem with your setup");
    expect(m.text).toContain("I fixed it, try again");
  });
  it("the morning email after a night of Build as soon as possible: the same", () => {
    const m = renderEmail("asap_morning", { ...base, phase: "idle", lastOutcome: "asap_waiting", asapMorning: { at: now, tries: 9, nextAt: now + DAY / 2 }, failure }, now);
    expect(m.text).toContain("Your last build that did get a Mac failed, though. Most likely: Apple doesn't see an active Apple Developer membership");
    expect(m.text).not.toContain("not a problem with your setup");
    expect(m.text).toContain("If you've already fixed this, you don't need to do anything else.");
  });
  it("without a known earlier failure, the no-Mac emails are unchanged", () => {
    expect(renderEmail("runner_retries_exhausted", attention("runner_retries_exhausted"), now).text).toContain("not a problem with your setup");
    expect(renderEmail("expiring_retrying", attention("expiring_retrying", { lastUploadAt: now - 81 * DAY }), now).text).toContain("not a problem with your setup");
  });
});
