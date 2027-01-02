import { wordsIn } from "./words";
import { appByKey } from "./apps";
import { ERRORS_PAGE, RUN_ADD_IDS, RUN_AGAIN, type Failure } from "./failure";
import type { GuardianEvent, RepoState, SetupStep } from "./state";
import { APP_GROUP_HELP, SETUP_STEPS } from "./setup";
import { DAY } from "./time";
import { daysLeft, expiryWords, TESTFLIGHT_DAYS } from "./decide";
import { HEALTHY, QUIET } from "./outcomes";
import { esc } from "./html";

// The Sunday note never goes out twice within this long.
export const WEEKLY_NOTE_GAP = 6 * DAY;

// Alert emails. One email per problem, never a reminder for the same one,
// except that an expiring app gets a second note when it gets closer.
// When Guardian started a build itself and it reached TestFlight, the owner
// gets one note saying what Guardian did.

export const SITE = "https://guardian.mkitchin.com";
export const FROM = { email: "guardian@notify.mkitchin.com", name: "OS-AID Guardian" };

// How long a note about something that just happened stays worth sending.
export const STALE_NOTE = 12 * 60 * 60_000;

export interface EmailPlan {
  key: string; // what this email is about; the same key is never sent twice in a row
  kind: string;
}

function daysLeftOf(s: RepoState, now: number): number | null {
  return s.lastUploadAt ? daysLeft(s.lastUploadAt, now) : null;
}

// Decide whether this wake deserves an email. `emailed` is the key of the last
// email sent for this repo, or null.
export function planEmail(next: RepoState, emailed: string | null, now: number): { send: EmailPlan | null; emailed: string | null } {
  // A setup step the person asked for finished: one note, even while paused.
  const n = next.setup?.note;
  if (n && now - n.at < STALE_NOTE) {
    const key = `setup:${n.step}:${n.result}:${n.at}`;
    if (key !== emailed) return { send: { key, kind: `setup_${n.result}` }, emailed: key };
  }
  if (next.paused) return { send: null, emailed };
  // Never the same success note twice, whatever woke the repo, and never a
  // stale one: a note more than 12 hours old is news nobody needs.
  if (next.justBuilt && now - next.justBuilt.at < STALE_NOTE) {
    const key = `built:${next.justBuilt.at}`;
    if (key !== emailed) return { send: { key, kind: "built_by_guardian" }, emailed: key };
  }
  // A night of tries for the build the person asked for ended without a Mac: one note that morning.
  if (next.asapMorning && now - next.asapMorning.at < STALE_NOTE) {
    const key = `asap_morning:${new Date(next.asapMorning.at).toISOString().slice(0, 10)}`;
    if (key !== emailed) return { send: { key, kind: "asap_morning" }, emailed: key };
  }
  // Guardian's run of the Add Identifiers action finished: one note with the next step.
  if (next.addIdsNote && now - next.addIdsNote.at < STALE_NOTE) {
    const key = `addids:${next.addIdsNote.runUrl}:${next.addIdsNote.result}`;
    if (key !== emailed) return { send: { key, kind: `add_ids_${next.addIdsNote.result}` }, emailed: key };
  }
  // The same failed run is never emailed about twice, even when it's found
  // again after the repo looked healthy in between.
  const sameFailure = Boolean(next.failure?.runUrl && next.failEmailed === next.failure.runUrl);
  if (next.headsUp && next.failure && !sameFailure) {
    const key = `headsup:${next.failure.runUrl ?? next.headsUp.at}`;
    if (key !== emailed) return { send: { key, kind: "heads_up" }, emailed: key };
  }
  if (next.phase === "attention" && next.lastOutcome === "build_failed" && sameFailure) return { send: null, emailed: "problem:build_failed" };
  if (next.phase === "attention" && next.lastOutcome && QUIET.has(next.lastOutcome)) return { send: null, emailed };
  if (next.phase === "attention" && next.lastOutcome) {
    let key = `problem:${next.lastOutcome}`;
    if (next.lastOutcome === "expiry_warning") {
      const d = daysLeftOf(next, now);
      key = `expiry:${d !== null && d <= 10 ? 10 : d !== null && d <= 20 ? 20 : 30}`;
    }
    if (key === emailed) return { send: null, emailed };
    return { send: { key, kind: next.lastOutcome }, emailed: key };
  }
  // The opt-in Sunday note, only when nothing else needs saying, and once a
  // week: a check that looks again a few hours later doesn't send it twice.
  const noteThisWeek = next.weeklyNoteAt !== undefined && now - next.weeklyNoteAt < WEEKLY_NOTE_GAP;
  if (next.weeklyNoteDue && next.weeklyNote && next.phase === "idle" && !noteThisWeek) {
    const day = new Date(now).toISOString().slice(0, 10);
    return { send: { key: `weekly:${day}`, kind: "weekly_note" }, emailed: next.lastOutcome && HEALTHY.has(next.lastOutcome) ? null : emailed };
  }
  // Another try for an app about to expire is still the same problem: one email, not one per try.
  if (emailed === "problem:expiring_retrying" && next.lastOutcome === "building") return { send: null, emailed };
  // Back to normal: forget the last problem so a new one emails again.
  if (next.lastOutcome && HEALTHY.has(next.lastOutcome)) return { send: null, emailed: null };
  return { send: null, emailed };
}

const fmtDate = (ms: number) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(ms);

interface Copy {
  subject: string;
  headline: string;
  what: string;
  todo: string[];
  log?: string; // the error line from the build log
  runUrl?: string;
  runLabel?: string; // link text for runUrl
  footer?: string;
  todoLabel?: string; // heading over the numbered list, "What to do" by default
  help?: boolean; // end with a line pointing to the FAQ page
  list?: { heading: string; items: string[] }; // a short bulleted list after the opening paragraphs
  extra?: { heading: string; text: string; steps: string[] }; // a second, smaller issue after the main one
  also?: { cause: string; fix: string[] }[]; // other problems found in the same failed build
  button?: { label: string; url: string }; // in place of the link to their Guardian page
}

const TOKEN_NOTE = (app: string) => ({
  heading: "One more thing to fix",
  text: `Your fork's GH_PAT secret has the repo permission but not workflow, so your fork won't pick up new ${app} versions on its own. Builds still work, but they'll keep building the version you have now.`,
  steps: [
    "Go to https://github.com/settings/tokens and open the token you use as GH_PAT.",
    "Tick the workflow box and press Update token. The token itself doesn't change, so you don't need to update the secret.",
  ],
});

const TRY_AGAIN = "On your Guardian page, press I fixed it, try again.";

// What to do about a build missing identifiers that the Add Identifiers action
// creates, by where Guardian's run of that action stands. Null when Guardian
// isn't running it: only checking, a dry run, or another kind of failure.
function identifierSteps(s: RepoState | undefined): string[] | null {
  const f = s?.failure;
  const a = s?.addIds;
  if (!f?.addIds || !a || a.forRun !== f.runUrl || a.result === "skipped") return null;
  const rest = [...f.fix.filter((t) => t !== RUN_ADD_IDS && t !== RUN_AGAIN), TRY_AGAIN];
  switch (a.result) {
    case "done":
      return rest;
    case "failed":
      return ["Open the Add Identifiers run on GitHub, fix what the first red step says, then run Add Identifiers again.", ...rest];
    case "no_mac":
      return ["Run the Add Identifiers action yourself on GitHub. GitHub is least busy overnight, US time.", ...rest];
    default:
      return ["Wait for Guardian's next email. It's running the Add Identifiers action for you now, which creates the new identifiers. When GitHub is busy that can take a few hours.", ...rest];
  }
}

// A build that got no Mac says nothing about the person's setup. When the last
// build that did get a Mac failed for a known reason and nothing has reached
// TestFlight since, the no-Mac emails say that instead of "not your setup".
function earlierFailure(s: RepoState | undefined): (Failure & { runUrl: string }) | null {
  const f = s?.failure;
  return f?.cause ? f : null;
}
// "Not a problem with your setup" is only true when there's no earlier failure.
function busyLine(s: RepoState | undefined): string {
  const f = earlierFailure(s);
  return f ? `That's GitHub being busy. Your last build that did get a Mac failed, though. Most likely: ${f.cause}` : "That's GitHub being busy, not a problem with your setup.";
}
const IF_FIXED = "If you've already fixed this, you don't need to do anything else. Guardian keeps trying, and you'll get an email when a build reaches TestFlight.";

// The sentence many emails end with, saying how long the current build lasts.
function expiryLineOf(days: number | null, expires: string | null): string {
  return !expires
    ? ""
    : days !== null && days <= 0
      ? ` Your current TestFlight build expired around ${expires}, so the app may no longer open until a new build lands.`
      : days !== null && days <= 10
        ? ` Your current TestFlight build works until about ${expires}, so this needs fixing soon.`
        : ` Your current TestFlight build works until about ${expires}. That gives you some time, but it won't fix itself.`;
}

function copyFor(kind: string, app: string, repo: string, days: number | null, expires: string | null, s?: RepoState): Copy {
  const expiryLine = expiryLineOf(days, expires);
  switch (kind) {
    case "heads_up": {
      const f = s?.failure;
      const where = f?.step ? ` at the step "${f.step}"` : "";
      return {
        subject: `${app}: fix this before your build finishes`,
        headline: `Your ${app} build will likely stop on this`,
        what: `A build of ${repo} is running now, but your last build that got a Mac from GitHub failed${where}.${f?.cause ? ` Most likely: ${f.cause}` : ""} The running build will probably stop on the same thing, so it's worth fixing now. Guardian keeps watching the build either way.${expiryLine}`,
        todo: f?.cause ? f.fix.filter((t) => t !== RUN_AGAIN) : ["Open the failed run on GitHub and look at the first red step.", `Look up the error on ${ERRORS_PAGE} and fix the cause.`],
        log: f?.excerpt ?? undefined,
        runUrl: f?.runUrl,
        runLabel: "See the build that failed",
        also: f?.also,
      };
    }
    case "build_failed": {
      const f = s?.failure;
      if (f) {
        const where = f.step ? ` at the step "${f.step}"` : "";
        return {
          subject: `${app} needs you: the build failed`,
          headline: `Your ${app} build failed`,
          what: f.cause
            ? `Guardian checked ${repo} and the latest build failed${where}. Most likely: ${f.cause}${f.secret && !f.cause.includes(f.secret) && !/agreement/i.test(f.cause) ? ` The log names your ${f.secret} secret.` : ""}${expiryLine}`
            : `Guardian checked ${repo} and the latest build failed${where}. Guardian couldn't tell why from the log.${expiryLine}`,
          todo: f.cause
            ? (identifierSteps(s) ?? [...f.fix.filter((t) => t !== RUN_AGAIN), TRY_AGAIN])
            : ["Open the failed run on GitHub and look at the first red step.", `Look up the error on ${ERRORS_PAGE} and fix the cause.`, TRY_AGAIN],
          log: f.excerpt ?? undefined,
          runUrl: f.runUrl,
          also: f.also,
          extra: s?.tokenNoWorkflow ? TOKEN_NOTE(app) : undefined,
        };
      }
      return {
        subject: `${app} needs you: the build failed`,
        headline: `Your ${app} build failed`,
        what: `Guardian checked ${repo} and the latest build failed. This usually means your Apple certificates or one of your secrets needs fixing.${expiryLine}`,
        todo: ["Open the failed run on GitHub and look at the first red step.", "Fix the cause, often by renewing certificates.", "On your Guardian page, press I fixed it, try again."],
        extra: s?.tokenNoWorkflow ? TOKEN_NOTE(app) : undefined,
      };
    }
    case "built_by_guardian": {
      const b = s?.justBuilt;
      const steps: string[] = [];
      if (b && b.reenabled > 0) steps.push("Your build workflow was turned off on GitHub, so Guardian turned it back on");
      const why: Record<string, string> = {
        monthly: "it's the monthly build week",
        monthly_overdue: "your last build was more than 35 days old",
        upstream_updates: `${app} has updates your fork didn't have yet`,
        expiring_soon: "your app was close to expiring",
        fixed_retry: "you said you fixed the problem",
        no_mac_overnight: "GitHub had no Mac for it overnight",
      };
      const reason = b?.reason ? why[b.reason] : undefined;
      steps.push(
        b?.restarted
          ? "You started this build, and Guardian kept restarting it until GitHub gave it a Mac"
          : b?.asap
            ? "Guardian started the build you asked for"
            : b?.manual
              ? "Guardian started the build you scheduled"
              : `Guardian started the build${reason ? ` because ${reason}` : ""}`,
      );
      const tries = b && b.attempts > 1 ? ` It took ${b.attempts} tries because GitHub had no Mac free at first.` : "";
      const until = expires ? ` The new build works until about ${expires}.` : "";
      if (b?.syncBlocked) {
        return {
          subject: `${app} built, but it didn't get the update`,
          headline: `Your ${app} build worked, but your fork didn't update`,
          what: `Guardian started a build of ${repo} because ${app} has updates your fork didn't have. The build reached TestFlight, but it didn't pull in the updates, so it's still the older version.${until} This usually means the GH_PAT secret in your fork is missing the workflow permission, which the build needs to update your fork.`,
          todo: [
            "Go to https://github.com/settings/tokens and open the token you use as GH_PAT.",
            "Tick the workflow box (it also ticks repo) and save. If the token has expired, make a new one with workflow ticked and put it in your fork's GH_PAT secret.",
            "On your Guardian page, press Check now to build again.",
          ],
          runUrl: b.runUrl,
          runLabel: "See the build on GitHub",
          footer: "Until this is fixed, Guardian won't rebuild every week just for updates. Monthly builds and expiry warnings carry on.",
        };
      }
      return {
        subject: b?.restarted ? `${app}: your build reached TestFlight` : `${app}: Guardian started your build and it reached TestFlight`,
        headline: `Your ${app} build reached TestFlight`,
        what: `${steps.join(". ")}. It finished and the new build is on TestFlight.${tries}${until}`,
        todo: [],
        runUrl: b?.runUrl,
        runLabel: "See the build on GitHub",
        footer: "You get this when Guardian had to start or restart a build for you. Problems get their own email.",
        extra: s?.tokenNoWorkflow ? TOKEN_NOTE(app) : undefined,
      };
    }
    case "weekly_note": {
      const last = s?.lastUploadAt ? fmtDate(s.lastUploadAt) : null;
      return {
        subject: `${app}: all good this week`,
        headline: `Your ${app} is in good shape`,
        what: last
          ? `Guardian checked ${repo} this morning and nothing needs you. Your last TestFlight build is from ${last}, and it works until about ${expires}.`
          : `Guardian checked ${repo} this morning and nothing needs you.`,
        todo: [],
        footer: "You get this every Sunday because you asked for it. You can turn it off on your Guardian page.",
      };
    }
    case "expiring_retrying": {
      const gone = days !== null && days < 0;
      const f = earlierFailure(s);
      if (f) {
        return {
          subject: `${app} needs you: fix this while Guardian keeps trying`,
          headline: `Guardian is still trying to build ${app}`,
          what: `${gone ? `Your ${app} TestFlight build expired around ${expires ?? "a few days ago"}` : `Your ${app} TestFlight build expires around ${expires ?? "soon"}`}, and GitHub hasn't given the build a Mac after several tries. Guardian will keep starting new tries, a round every few hours at most.\n\nYour last build that did get a Mac failed. Most likely: ${f.cause}`,
          todo: [...f.fix.filter((t) => t !== RUN_AGAIN), IF_FIXED],
          log: f.excerpt ?? undefined,
          runUrl: f.runUrl,
        };
      }
      return {
        subject: gone ? `${app} has expired and GitHub has no Mac free` : `${app} expires soon and GitHub has no Mac free`,
        headline: `Guardian is still trying to build ${app}`,
        what: `${gone ? `Your ${app} TestFlight build expired around ${expires ?? "a few days ago"}` : `Your ${app} TestFlight build expires around ${expires ?? "soon"}`}, and GitHub hasn't given the build a Mac after several tries. This is a GitHub problem, not a problem with your setup. Because your app ${gone ? "has expired" : "expires soon"}, Guardian won't wait for the weekly check. It will keep starting new tries, a round every few hours at most, aiming for the hours when GitHub has most often had a Mac free lately, until a build reaches TestFlight.`,
        todo: [
          "Nothing, unless you'd like to start a build yourself. If you do, try late at night or early morning US time.",
          "You'll get an email when a build reaches TestFlight. You won't get one for each try.",
        ],
      };
    }
    case "add_ids_done":
    case "add_ids_failed":
    case "add_ids_no_mac": {
      const n = s?.addIdsNote;
      const what =
        kind === "add_ids_done"
          ? `The Add Identifiers action ran in ${repo} and it worked, so the new identifiers your build needs now exist. One step is left, and only you can do it, in your Apple Developer account.`
          : kind === "add_ids_failed"
            ? `Guardian ran the Add Identifiers action in ${repo} to create the identifiers your build needs, but it failed.`
            : `Guardian tried the Add Identifiers action in ${repo} ${s?.addIds?.tries ?? "several"} times to create the identifiers your build needs, but GitHub never gave it a Mac. That's GitHub being busy, not a problem with your setup.`;
      return {
        subject: kind === "add_ids_done" ? `${app}: one step left to fix your build` : kind === "add_ids_failed" ? `${app}: the Add Identifiers action failed` : `${app}: GitHub had no Mac for the Add Identifiers action`,
        headline: kind === "add_ids_done" ? `One step left to fix your ${app} build` : `Your ${app} build still needs the Add Identifiers action`,
        what: `${what}${expiryLine}`,
        todo: identifierSteps(s) ?? [],
        runUrl: n?.runUrl,
        runLabel: "Open Add Identifiers on GitHub",
      };
    }
    case "setup_done":
    case "setup_failed":
    case "setup_no_mac": {
      const n = s?.setup?.note;
      const step = SETUP_STEPS[n?.step ?? "secrets"];
      const next: Record<SetupStep, string[]> = {
        secrets: ["On your Guardian page, press Start next to Add identifiers."],
        identifiers: [
          `In your Apple Developer account, add the App Group to your ${app} identifiers. Only you can do this step.${APP_GROUP_HELP[s?.appKey ?? ""] ? ` How: ${APP_GROUP_HELP[s!.appKey]}` : ""}`,
          "Then, on your Guardian page, press Start next to Create certificates.",
        ],
        certs: ["Setup is done. On your Guardian page, press Build as soon as possible. If protection is paused, press Resume first."],
      };
      const what =
        kind === "setup_done"
          ? `Guardian ran ${step.label} in ${repo} and it worked.`
          : kind === "setup_failed"
            ? `Guardian ran ${step.label} in ${repo}, but it failed. That usually means something in your setup needs fixing.`
            : `Guardian tried ${step.label} in ${repo} for 24 hours, but GitHub never gave it a Mac. That's GitHub being busy, not a problem with your setup.`;
      return {
        subject: kind === "setup_done" ? `${app} setup: ${step.name.toLowerCase()} worked` : kind === "setup_failed" ? `${app} setup: ${step.name.toLowerCase()} failed` : `${app} setup: GitHub had no Mac to ${step.name.toLowerCase()}`,
        headline: kind === "setup_done" ? `${step.name}: done` : kind === "setup_failed" ? `${step.name} didn't work` : `GitHub had no Mac for ${step.name.toLowerCase()}`,
        what,
        todo:
          kind === "setup_done"
            ? next[n?.step ?? "secrets"]
            : kind === "setup_failed"
              ? ["Open the run on GitHub and read the first red step. It says what to fix.", "Fix it, then press Start again on your Guardian page."]
              : ["Press Start again on your Guardian page. Late at night or early in the morning, US time, works best."],
        runUrl: n?.url,
        runLabel: "Open the run on GitHub",
        footer: "You get this when a setup step you started finishes.",
      };
    }
    case "asap_morning": {
      const m = s?.asapMorning;
      const tries = m ? `${m.tries} ${m.tries === 1 ? "time" : "times"}` : "all night";
      return {
        subject: `${app}: no Mac last night, trying again tonight`,
        headline: `GitHub didn't have a Mac for your ${app} build last night`,
        what: `Guardian tried your ${app} build ${tries} overnight, and GitHub never gave it a Mac. ${busyLine(s)} Guardian tries again tonight, or sooner on a day GitHub is usually quiet, like a holiday. It keeps trying each night for up to two weeks.${expiryLine}`,
        todo: earlierFailure(s)
          ? [...earlierFailure(s)!.fix.filter((t) => t !== RUN_AGAIN), "If you've already fixed this, you don't need to do anything else. You'll get an email as soon as your build is on TestFlight."]
          : ["Nothing. You'll get an email as soon as your build is on TestFlight."],
        footer: "You get one of these each morning Guardian is still trying. To stop, press Stop trying on your Guardian page.",
      };
    }
    case "asap_gave_up":
      return {
        subject: `${app}: still no Mac after two weeks of tries`,
        headline: `Guardian stopped trying your ${app} build`,
        what: `Guardian tried the ${app} build you asked for every night for two weeks, and GitHub never gave it a Mac. ${busyLine(s)}${expiryLine}`,
        todo: ["To keep going, press Build as soon as possible on your Guardian page.", "If you'd like help, ask in your app's support group."],
      };
    case "runner_retries_exhausted": {
      const f = earlierFailure(s);
      if (f) {
        return {
          subject: `${app} needs you: the last build failed`,
          headline: `Your ${app} build needs a fix`,
          what: `Guardian tried your ${app} build several times and GitHub never gave it a Mac. Guardian will try again at the next weekly check.\n\nYour last build that did get a Mac failed. Most likely: ${f.cause}${expiryLine}`,
          todo: [...f.fix.filter((t) => t !== RUN_AGAIN), TRY_AGAIN],
          log: f.excerpt ?? undefined,
          runUrl: f.runUrl,
        };
      }
      return {
        subject: `${app}: GitHub couldn't find a Mac to build on`,
        headline: `GitHub couldn't find a Mac for your ${app} build`,
        what: `Guardian tried your ${app} build several times and GitHub never gave it a Mac. This is a GitHub problem, not a problem with your setup. Guardian will try again at the next weekly check.${expiryLine}`,
        todo: ["Nothing, unless you need a build sooner.", "If you do, press Build as soon as possible on your Guardian page. Guardian will keep trying overnight, US time, until it lands."],
      };
    }
    case "stuck":
      return {
        subject: `${app}: a build has been running for over 10 hours`,
        headline: `Your ${app} build seems stuck`,
        what: `A build of ${repo} has been running for more than 10 hours. Builds normally take about an hour.`,
        todo: ["Open the Actions tab of your fork on GitHub.", "Cancel the stuck run.", "On your Guardian page, press Build now."],
      };
    case "dispatch_unconfirmed":
      return {
        subject: `${app}: please check that your build started`,
        headline: `Guardian couldn't confirm your ${app} build started`,
        what: `Guardian asked GitHub to start a build of ${repo} but could not confirm it began. To be safe it did not ask twice.`,
        todo: ["Open the Actions tab of your fork on GitHub and look for a run started in the last hour.", "If there is none, press Build now on your Guardian page."],
      };
    case "access_lost":
      return {
        subject: `${app}: Guardian lost access to your repo`,
        headline: `Guardian can no longer see ${repo}`,
        what: `GitHub refused Guardian's access to ${repo}. The GitHub App may have been removed from it.${expiryLine}`,
        todo: ["If you meant to stop using Guardian, you can ignore this.", "Otherwise, add the repo back to the OS-AID Guardian app in your GitHub settings."],
      };
    case "repo_changed":
      return {
        subject: `${app}: your repo was renamed, archived or disabled`,
        headline: `Something changed about ${repo}`,
        what: `Guardian found that ${repo} was renamed, archived or disabled, so it stopped acting on it.`,
        todo: ["If this was on purpose, you can ignore this.", "Otherwise, check the repo on GitHub."],
      };
    case "expiry_warning": {
      // Close to expiry Guardian starts the builds itself; say so instead of asking.
      const trying = Boolean(s?.run || s?.scheduled?.auto);
      const todo = trying
        ? ["Nothing for now. Guardian has started a build for you and keeps trying until one reaches TestFlight.", "You'll get an email if the build needs you."]
        : ["Open your Guardian page and press Build now.", "If the build fails, the page will say why."];
      if (days !== null && days < 0)
        return {
          subject: `${app} has expired`,
          headline: `Your ${app} TestFlight build has expired`,
          what: `No new build of ${repo} has reached TestFlight recently. Your last build stopped working around ${expires ?? "a few days ago"}, so the app may not open until a new build lands.`,
          todo,
        };
      return {
        subject: `${app} ${days === null ? "expires in a few days" : expiryWords(days)}`,
        headline: `Your ${app} TestFlight build ${days === null ? "expires in a few days" : expiryWords(days)}`,
        what: `No new build of ${repo} has reached TestFlight recently. Your current build works until about ${expires ?? "soon"}. After that the app stops opening.`,
        todo,
      };
    }
    default:
      return {
        subject: `${app} needs a look`,
        headline: `Your ${app} needs a look`,
        what: `Guardian found something it could not fix on ${repo}.`,
        todo: ["Open your Guardian page to see what happened."],
      };
  }
}

export function renderEmail(kind: string, s: RepoState, now: number) {
  const app = appByKey(s.appKey)?.name ?? s.appKey;
  const days = daysLeftOf(s, now);
  const expires = s.lastUploadAt ? fmtDate(s.lastUploadAt + TESTFLIGHT_DAYS * DAY) : null;
  const c = copyFor(kind, app, s.fullName, days, expires, s);
  return layout(c, expiryLineOf(days, expires));
}

// aside: a side note in the text, such as the expiry sentence, whose words aren't explained.
function layout(c: Copy, aside = "") {
  // Explain only the words about this email's problem and what to do, with a
  // link to the full list. Side notes and quoted labels, such as a step name,
  // don't count.
  const about = [aside ? c.what.replace(aside, "") : c.what, ...c.todo, ...(c.also ?? []).flatMap((a) => [a.cause, ...a.fix]), ...(c.extra ? [c.extra.text, ...c.extra.steps] : [])];
  const used = wordsIn(about.join("\n").replace(/"[^"]*"/g, "")).slice(0, 6);
  const footer = c.footer ?? "You get this only when a build needs you or your app is close to expiring. One email per problem.";
  const runLabel = c.runLabel ?? "Open the failed run on GitHub";

  const text = [
    c.headline,
    "",
    c.what,
    ...(c.list?.items.length ? ["", `${c.list.heading}:`, ...c.list.items.map((t) => `- ${t}`)] : []),
    ...(c.log ? ["", "From the build log:", c.log] : []),
    ...(c.todo.length ? ["", `${c.todoLabel ?? "What to do"}:`, ...c.todo.map((t, i) => `${i + 1}. ${t}`)] : []),
    ...(c.help ? ["", `Questions? See ${SITE}/help`] : []),
    ...(c.runUrl ? ["", `${runLabel}: ${c.runUrl}`] : []),
    ...(c.also?.length ? ["", "Also found in this build:", ...c.also.flatMap((a) => [`- ${a.cause}`, ...a.fix.filter((t) => t !== RUN_AGAIN).map((t) => `  ${t}`)])] : []),
    ...(c.extra ? ["", `${c.extra.heading}:`, c.extra.text, ...c.extra.steps.map((t, i) => `${i + 1}. ${t}`)] : []),
    ...(used.length ? ["", "What do these words mean?", ...used.map((w) => `- ${w.term}: ${w.means}`), `More words: ${SITE}/words`] : []),
    "",
    c.button ? `${c.button.label}: ${c.button.url}` : `Your Guardian page: ${SITE}/apps`,
    "",
    footer,
  ].join("\n");

  const html = `<!doctype html><html><body style="margin:0;background:#EEF0F3;font-family:Inter,system-ui,-apple-system,'Segoe UI',sans-serif;color:#14181F">
<div style="max-width:560px;margin:0 auto;padding:24px">
<div style="background:#ffffff;border:1px solid #DDE1E7;border-radius:12px;padding:32px">
<h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${esc(c.headline)}</h1>
${c.what.split("\n\n").map((p) => `<p style="margin:0 0 20px;font-size:16px;line-height:1.6;color:#3C4450">${esc(p)}</p>`).join("")}
${c.list?.items.length ? `<p style="margin:0 0 8px;font-size:16px;font-weight:600">${esc(c.list.heading)}</p>
<ul style="margin:0 0 24px;padding-left:22px;font-size:16px;line-height:1.7;color:#3C4450">${c.list.items.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
${c.log ? `<p style="margin:0 0 6px;font-size:14px;font-weight:600;color:#3C4450">From the build log</p><pre style="margin:0 0 20px;padding:10px 12px;background:#F4F5F7;border-radius:8px;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-word;color:#14181F">${esc(c.log)}</pre>` : ""}
${c.todo.length ? `<p style="margin:0 0 8px;font-size:16px;font-weight:600">${esc(c.todoLabel ?? "What to do")}</p>
<ol style="margin:0 0 24px;padding-left:22px;font-size:16px;line-height:1.7;color:#3C4450">${c.todo.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>` : ""}
${c.help ? `<p style="margin:0 0 20px;font-size:16px;line-height:1.6;color:#3C4450">Questions? See <a href="${SITE}/help" style="color:#1F5FBF">${SITE}/help</a></p>` : ""}
${c.runUrl ? `<p style="margin:0 0 20px;font-size:15px"><a href="${esc(c.runUrl)}" style="color:#1F5FBF">${esc(runLabel)}</a></p>` : ""}
${c.also?.length ? `<p style="margin:0 0 8px;font-size:16px;font-weight:600">Also found in this build</p>
<ul style="margin:0 0 24px;padding-left:22px;font-size:15px;line-height:1.6;color:#3C4450">${c.also.map((a) => `<li style="margin-bottom:6px">${esc(a.cause)}${a.fix.filter((t) => t !== RUN_AGAIN).map((t) => `<br>${esc(t)}`).join("")}</li>`).join("")}</ul>` : ""}
${c.extra ? `<div style="margin:0 0 24px;padding:16px 18px;background:#FFF7EB;border:1px solid #F2D3A6;border-radius:10px">
<p style="margin:0 0 8px;font-size:16px;font-weight:600">${esc(c.extra.heading)}</p>
<p style="margin:0 0 10px;font-size:15px;line-height:1.6;color:#3C4450">${esc(c.extra.text)}</p>
<ol style="margin:0;padding-left:22px;font-size:15px;line-height:1.7;color:#3C4450">${c.extra.steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol></div>` : ""}
${used.length ? `<div style="margin:0 0 24px;padding:14px 18px;background:#F5F6F8;border-radius:10px">
<p style="margin:0 0 8px;font-size:15px;font-weight:600">What do these words mean?</p>
${used.map((w) => `<p style="margin:0 0 8px;font-size:14px;line-height:1.55;color:#3C4450"><strong>${esc(w.term)}</strong>: ${esc(w.means)}</p>`).join("")}
<p style="margin:0;font-size:14px"><a href="${SITE}/words" style="color:#1F5FBF">More words</a></p></div>` : ""}
<a href="${esc(c.button?.url ?? `${SITE}/apps`)}" style="display:inline-block;background:#14181F;color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;padding:12px 22px;border-radius:10px">${esc(c.button?.label ?? "Open my Guardian page")}</a>
<p style="margin:28px 0 0;font-size:13px;line-height:1.6;color:#4A5361">${esc(footer)}</p>
</div></div></body></html>`;

  return { subject: c.subject, text, html };
}

// A one-off message the operator writes on the admin page, in the same look as the alerts.
// Paragraphs are separated by a blank line; steps are one per line.
export function noteEmail(subject: string, headline: string, message: string, steps: string) {
  const paras = message.split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
  return layout({
    subject,
    headline,
    what: paras.join("\n\n"),
    todo: steps.split("\n").map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean),
    footer: "This is a one-off message from OS-AID Guardian about your app.",
  });
}

// Sent once to each new person, when their alert address is confirmed.
// apps: what Guardian protects for them, like "Trio (my-org/Trio)".
export function welcomeEmail(apps: string[] = []) {
  return layout({
    subject: "You're set up with OS-AID Guardian",
    headline: "Guardian is protecting your app",
    what: "Thanks for signing up. Guardian keeps restarting your build until GitHub gives it a Mac, so you don't have to.",
    list: { heading: apps.length === 1 ? "Your app" : "Your apps", items: apps },
    todoLabel: "What to expect",
    todo: [
      "If your app expires in about 10 days or less, Guardian starts a build right away. Otherwise it checks every Sunday morning and builds when one is due.",
      "Your Guardian page shows what's happening now.",
      "You don't need to start builds yourself.",
      "You only get an email when something needs you, when a build lands in TestFlight, or when your app is close to expiring.",
      "If a build fails, the email tells you why and how to fix it.",
    ],
    help: true,
    footer: "You get this once, when your alert address is confirmed.",
  });
}

// Sent when someone adds an alert address, while email goes through Amazon SES.
export function confirmEmail(link: string) {
  return layout({
    subject: "Confirm your email for OS-AID Guardian",
    headline: "Confirm your email address",
    what: "Press the button to get Guardian's emails about your apps at this address.",
    todo: [],
    button: { label: "Confirm my address", url: link },
    footer: "If you didn't ask for this, you can ignore this email. The link works for 7 days.",
  });
}

export function testEmail() {
  return {
    subject: "OS-AID Guardian test email",
    text: `This is a test from OS-AID Guardian. If you can read this, alert emails reach you.\n\nYour Guardian page: ${SITE}/apps`,
    html: `<p style="font-family:system-ui,sans-serif;font-size:16px">This is a test from OS-AID Guardian. If you can read this, alert emails reach you.</p><p style="font-family:system-ui,sans-serif"><a href="${SITE}/apps">Open my Guardian page</a></p>`,
  };
}

export function emailEvent(plan: EmailPlan, to: string, dry: boolean, error?: string): GuardianEvent {
  if (error) return { kind: "email_failed", detail: `Could not email ${to}: ${error}` };
  return dry
    ? { kind: "would_email", detail: `Would email ${to} about ${plan.kind} (dry run, not sent).` }
    : { kind: "emailed", detail: `Emailed ${to} about ${plan.kind}.` };
}
