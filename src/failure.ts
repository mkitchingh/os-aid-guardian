import { isHelperJob } from "./decide";
// Works out why a build failed, from the failed job's step names and the end
// of its log, so the alert email can say what probably went wrong and how to
// fix it. Every rule comes from the apps' own docs, and only from them:
//   Trio:       https://triodocs.org/install/build/browser/browser-build-errors/
//               and the Trio 1.1.0 release notes (App Group on the watch identifiers)
//   Loop:       https://loopkit.github.io/loopdocs/browser/bb-errors/
//   LoopFollow: https://loopfollowdocs.org/build/lf-browser-build
// When nothing matches, the email still names the failed step and quotes the
// error line.

import type { Job } from "./github";

export interface Failure {
  job: string;
  step: string | null;
  cause: string | null; // plain-language reason, when recognized
  fix: string[]; // what to do about it
  excerpt: string | null; // the error line from the log
  secret?: string | null; // the secret the log names as wrong, when it names one
  also?: { cause: string; fix: string[] }[]; // other problems found in the same build
  addIds?: boolean; // missing identifiers that the Add Identifiers action creates
}

// The secrets the apps' build docs ask for. A log line naming one of them, next
// to an error, says which secret to fix.
const SECRET_NAMES = /\b(TEAMID|FASTLANE_ISSUER_ID|FASTLANE_KEY_ID|FASTLANE_KEY|GH_PAT|MATCH_PASSWORD)\b/;

interface Rule {
  match: RegExp;
  cause: string;
  fix: string[];
  // A catch-all line the workflow prints after any failed certificate step.
  // It only counts when no other rule explains the failure.
  fallback?: true;
  addIds?: boolean; // the Add Identifiers action creates what's missing (Guardian runs it)
}

const GH_PAT_REFUSED = "GitHub wouldn't accept your GH_PAT token. It has most likely expired, or it was deleted or pasted wrong.";

// Every build error Guardian can name, with its fix, for the Help page.
export function knownCauses(): { cause: string; fix: string[] }[] {
  const all = [...RULES.map((r) => ({ cause: r.cause, fix: r.fix })), { cause: GH_PAT_REFUSED, fix: GH_PAT_REPLACE }];
  return [...new Map(all.map((c) => [c.cause, c])).values()];
}

export const ERRORS_PAGE = "https://loopkit.github.io/loopdocs/browser/bb-errors/";
const REVOKE = "In your Apple Developer account, under Certificates, revoke the Distribution certificates. Leave Development certificates alone.";
export const RUN_AGAIN = "Run the build action again.";
// The fix step a protected repo doesn't need: Guardian runs Add Identifiers itself.
export const RUN_ADD_IDS = "Run the Add Identifiers action in your fork. It creates the new identifiers.";
const GH_PAT_REPLACE = [
  "Go to https://github.com/settings/tokens and check your token. If it expired or is gone, make a new classic token with the workflow scope.",
  "Paste the new token into the GH_PAT secret in your fork's settings, and in any other app repo that uses it.",
  RUN_AGAIN,
];

// Bump when RULES change, so failures on file are read again with the new rules.
export const RULES_VERSION = 13;

// Most specific first. The first rule that matches any line wins.
const RULES: Rule[] = [
  {
    match: /CONFLICT \(content\): Merge conflict in \.github\/workflows\//,
    cause: "Your fork has its own edits to the build workflow files, and they clash with the latest update, so your fork couldn't update itself.",
    fix: [
      "On GitHub, open your fork and look at the Sync fork button.",
      "If it offers Discard commits, that throws away the edits made in your fork and brings it up to date. Only do that if you don't need those edits.",
      "If you want to keep them, ask in the support group before going further.",
      RUN_AGAIN,
    ],
  },
  // Trio docs
  {
    match: /usernotifications\.time-sensitive/i,
    cause: "Your Trio identifier doesn't have Time Sensitive Notifications turned on. Trio 0.8.4.3 and later need it.",
    fix: ["In your Apple Developer account, under Identifiers, turn on Time Sensitive Notifications for your Trio identifier (see Enable Time Sensitive Notifications in TrioDocs).", RUN_AGAIN],
  },
  // Trio 1.1.0 release notes and its build script
  {
    match: /assign the trio app group|provisioning profile "match appstore [^"]*\.trio\.watchkitapp[^"]*" doesn'?t (include|support) the .*app group/i,
    cause: "Trio 1.1.0's Apple Watch app needs the Trio App Group, and it isn't on all of your Trio identifiers yet.",
    fix: [
      "On developer.apple.com, open Identifiers and add your Trio App Group to Trio Watch App and Trio Watch Complication (the error line from the build log names the ones that are missing), then Save. You only need to do this once.",
      "Steps: https://triodocs.org/install/build/browser/actions/prepare-app/#add-trio-app-group-to-identifiers",
      RUN_AGAIN,
    ],
  },
  // Trio, Loop and LoopFollow's Validate Secrets workflow, from its own messages
  {
    match: /unable to connect to github using the gh_pat secret/i,
    cause: "GitHub wouldn't accept your GH_PAT token. It has most likely expired, or it was deleted or pasted wrong.",
    fix: GH_PAT_REPLACE,
  },
  {
    match: /the gh_pat secret is unset or empty/i,
    cause: "Your fork's GH_PAT secret is empty.",
    fix: GH_PAT_REPLACE,
  },
  {
    match: /gh_pat secret is lacking at least the 'repo' permission/i,
    cause: "Your GH_PAT token doesn't have the repo permission it needs.",
    fix: ["On GitHub, open the token's settings at https://github.com/settings/tokens, tick the workflow scope (it includes repo), and press Update token.", RUN_AGAIN],
  },
  // fastlane, when Apple doesn't link the API key to the TEAMID team
  {
    match: /unable to find a team with the given team id/i,
    cause: "Apple doesn't see an active Apple Developer membership for the Team ID in your TEAMID secret. Usually the membership has expired, or the TEAMID secret is wrong.",
    fix: [
      "Sign in at developer.apple.com/account and check that your membership is active. If it has expired, renew it.",
      "If it's active, check that your TEAMID secret matches the Team ID shown there under Membership details.",
      RUN_AGAIN,
    ],
  },
  // Trio, Loop and LoopFollow's Validate Secrets step, from fastlane's own message
  {
    match: /license agreement has been accepted|accept any updated agreement|PLA Update available|must agree to the latest Program License Agreement/i,
    cause: "Apple has a new Developer Program License Agreement that hasn't been accepted yet.",
    fix: [
      "Sign in at developer.apple.com/account with the account that owns your Apple Developer membership, and accept the agreement shown at the top of the page.",
      "Wait a few minutes for Apple to catch up.",
      RUN_AGAIN,
    ],
  },
  // App Store Connect, when it doesn't say which agreement. Only when nothing
  // more specific, such as the license agreement above, explains the failure.
  {
    fallback: true,
    match: /required agreement/i,
    cause: "Apple says an agreement on your Apple Developer account hasn't been accepted, or your membership has expired.",
    fix: [
      "Sign in at developer.apple.com/account with the account that owns your Apple Developer membership.",
      "Accept any agreement shown at the top of the page, and check that your membership is active.",
      "Wait a few minutes for Apple to catch up.",
      RUN_AGAIN,
    ],
  },
  // LoopFollow docs
  {
    match: /apple watch app identifiers are not set up yet/i,
    cause: "The Apple Watch identifiers that LoopFollow 8 needs aren't set up.",
    fix: [RUN_ADD_IDS, "In your Apple Developer account, add the LoopFollow App Group to LoopFollow Watch App and LoopFollow Watch Complications (the identifiers ending in .watchkitapp and .watchkitapp.widgets), then Save and Confirm.", RUN_AGAIN],
    addIds: true,
  },
  {
    match: /notification service identifier is not set up yet/i,
    cause: "The Notification Service identifier that LoopFollow 9 needs isn't set up.",
    fix: [RUN_ADD_IDS, "In your Apple Developer account, add the LoopFollow App Group to the identifier ending in .LoopFollowNotificationService, then Save and Confirm.", RUN_AGAIN],
    addIds: true,
  },
  // LoopDocs: Create Certificates and build errors
  {
    // Apple won't make a profile while another with its name exists, an expired one included.
    match: /multiple profiles found with the name/i,
    cause: "Your Apple Developer account has more than one provisioning profile with the same name, so the build can't make the one it needs.",
    fix: [
      "Open your profiles at https://developer.apple.com/account/resources/profiles/list and delete every profile with the name in the error line below, expired ones too. The app on your phone isn't affected, and the build makes a new one.",
      `Steps: Delete Invalid Profiles on ${ERRORS_PAGE}#delete-invalid-profiles`,
      RUN_AGAIN,
    ],
  },
  {
    match: /reached the maximum number of available distribution certificates/i,
    cause: "Your Apple account already has the most Distribution certificates Apple allows.",
    fix: [REVOKE, RUN_AGAIN],
  },
  {
    match: /decrypt the repo|invalid password passed via .?MATCH_PASSWORD/i,
    cause: "The MATCH_PASSWORD secret is wrong.",
    fix: ["Re-enter the MATCH_PASSWORD secret in your fork's settings.", "If you're sure it's right, delete your Match-Secrets repo (not your app repo), then run Create Certificates."],
  },
  {
    match: /error cloning certificates/i,
    cause: "Your GH_PAT token doesn't have the access it needs.",
    fix: ["On GitHub, open the token's settings, tick only the workflow scope (it includes repo), and press Update token.", RUN_AGAIN],
  },
  {
    match: /no valid distribution certificate found|renewal of (the )?certificates? was skipped/i,
    cause: "Your Distribution certificate expired, and automatic renewal is off because the ENABLE_NUKE_CERTS variable isn't set to true.",
    fix: ["In your fork's settings, add the Actions variable ENABLE_NUKE_CERTS with the value true.", RUN_AGAIN],
  },
  {
    // The certificate check prints this whenever the step before it failed and
    // the certificate is still valid, whatever the real error was.
    match: /could not use the distribution certificate in your match-secrets/i,
    cause: "The certificate in your Match-Secrets repo can't be used, and it won't be renewed automatically.",
    fix: ["Delete your Match-Secrets repo (not your app repo).", RUN_AGAIN],
    fallback: true,
  },
  {
    match: /no code signing identity found.*readonly/i,
    cause: "Your Distribution certificate expired or is invalid.",
    fix: [REVOKE, "Make sure the ENABLE_NUKE_CERTS variable is set to true.", RUN_AGAIN],
  },
  {
    match: /no profile for team .* matching 'match appstore/i,
    cause: "The TEAMID secret is wrong, and the app was created with a bundle ID that doesn't contain your real Team ID.",
    fix: ["Copy and paste your Team ID into the TEAMID secret.", `Follow "No profile for team" on ${ERRORS_PAGE} to fix the identifiers and the app.`],
  },
  {
    match: /could not find an app on app store connect/i,
    cause: "The app hasn't been created in App Store Connect, or the TEAMID secret is wrong.",
    fix: ["Create the app in App Store Connect, or fix the TEAMID secret and delete any identifiers made with the wrong one.", "Then run Add Identifiers and Create Certificates."],
  },
  {
    match: /provisioning profile "match appstore/i,
    cause: "The App Group is misspelled, or missing from one or more of your identifiers.",
    fix: ["In your Apple Developer account, check the App Group's spelling and add it to every identifier the app needs.", RUN_AGAIN],
  },
  {
    match: /a new one cannot be created because you enabled .?readonly/i,
    cause: "The app's bundle ID was made with the wrong Team ID.",
    fix: ["Fix the TEAMID secret.", `Follow "A new one cannot be created" on ${ERRORS_PAGE}.`],
  },
  {
    match: /asset validation failed|could not download\/upload from app store connect/i,
    cause: "Your fork is out of date.",
    fix: ["On GitHub, open your fork and update it (Sync fork).", RUN_AGAIN],
  },
  {
    match: /bundle version must be higher than the previously uploaded/i,
    cause: "TestFlight already has a build with this build number. LoopDocs calls this an intermittent TestFlight error.",
    fix: [`Follow "The bundle version must be higher" on ${ERRORS_PAGE}. It walks you through building once from a patch branch.`],
  },
  {
    match: /could not install wwdr certificate/i,
    cause: "Apple didn't respond in time, or your Apple Developer account isn't in good standing.",
    fix: ["Check that all agreements are signed and your certificates haven't expired.", RUN_AGAIN],
  },
  {
    match: /FASTLANE_(ISSUER_ID|KEY_ID|KEY)\b/,
    cause: "The build says a FASTLANE secret is wrong. LoopDocs notes this message can also mean an Apple agreement is unsigned or the card on your Apple Developer account has expired.",
    fix: ["Sign in at developer.apple.com and accept any pending agreements, and check your payment card.", "If those are fine, re-enter the FASTLANE_ISSUER_ID, FASTLANE_KEY_ID and FASTLANE_KEY secrets.", "Changes can take 15 minutes to an hour to take effect."],
  },
];

// Lines that look like errors but appear in every healthy build.
const NOISE = /there are no local code signing identities found|secitemcopymatching|could not be found in the keychain/i;
const ERROR_LINE = /\[!\]|(^|\s)error:|##\[error\]|fatal:/i;

// GitHub prints each step's script and settings at the top of the step, between
// "##[group]Run ..." and "##[endgroup]", with the script lines in cyan. That text
// is the same in every build and holds the build's own error messages as source
// code (echo "::error::..."), so reading it would find problems that never
// happened. Only what the steps actually printed is kept.
const SCRIPT_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z\s?)?\u001b\[36;1m/;
export function withoutScripts(log: string): string {
  const out: string[] = [];
  let inRun = false;
  for (const line of log.split("\n")) {
    const body = line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "");
    if (body.startsWith("##[group]Run ")) {
      inRun = true;
      continue;
    }
    if (inRun) {
      if (body.startsWith("##[endgroup]")) inRun = false;
      continue;
    }
    if (SCRIPT_LINE.test(line)) continue;
    out.push(line);
  }
  return out.join("\n");
}

function clean(line: string): string {
  return line
    .replace(/\u001b\[[0-9;]*m/g, "") // terminal colors
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "") // GitHub's timestamp
    .replace(/^##\[error\]/, "")
    .trim();
}

const shorten = (s: string, n = 240) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

// The log line at i. A line that only introduces the reason, such as fastlane's
// "The request could not be completed because:", gets the next line with it.
function quote(lines: string[], i: number): string {
  const l = lines[i]!;
  return shorten(l.endsWith(":") && lines[i + 1] ? `${l} ${lines[i + 1]}` : l);
}

// The failed job and step. Prefers the build job; ignores jobs that never ran.
export function failedStep(jobs: Job[], buildJob: string): { job: Job; step: string | null } | null {
  const failed = jobs.filter((j) => ["failure", "timed_out", "cancelled"].includes(j.conclusion ?? "") && !isHelperJob(j));
  const job = failed.find((j) => j.name === buildJob) ?? failed[0];
  if (!job) return null;
  const step = job.steps?.find((s) => s.conclusion === "failure" || s.conclusion === "cancelled" || s.conclusion === "timed_out")?.name ?? null;
  return { job, step };
}

// `conclusion` is GitHub's verdict on the job: failure, cancelled or timed_out.
// The secret named on an error line, if exactly one secret is named there.
function namedSecret(lines: string[]): string | null {
  for (const l of lines) {
    if (!ERROR_LINE.test(l) && !/\u274C|wrong|invalid|incorrect|does not|doesn't|missing|not set|expired/i.test(l)) continue;
    const names = new Set(l.match(new RegExp(SECRET_NAMES.source, "g")) ?? []);
    if (names.size === 1) return [...names][0]!;
  }
  return null;
}

export function explainFailure(job: string, step: string | null, log: string | null, conclusion = "failure"): Failure {
  const lines = withoutScripts(log ?? "").split("\n").map(clean).filter((l) => l && !NOISE.test(l));
  const secret = namedSecret(lines);
  // Every rule that matches, most specific first. The first is the main cause;
  // up to two more are reported as also found.
  const found = RULES.map((rule) => ({ rule, at: lines.findIndex((l) => rule.match.test(l)) })).filter((h) => h.at >= 0);
  const specific = found.filter((h) => !h.rule.fallback);
  const hits = specific.length ? specific : found;
  if (hits.length) {
    const [main, ...rest] = hits;
    const also = rest.filter((h) => h.rule.cause !== main!.rule.cause).slice(0, 2).map((h) => ({ cause: h.rule.cause, fix: h.rule.fix }));
    return { job, step, cause: main!.rule.cause, fix: main!.rule.fix, excerpt: quote(lines, main!.at), secret, ...(also.length ? { also } : {}), ...(main!.rule.addIds ? { addIds: true } : {}) };
  }
  // The Access job's token check gets a 401 from GitHub: the token was refused.
  const accessStep = [job, step].some((x) => /(^|\/ ?)(access|validate access token)$/i.test((x ?? "").trim()));
  const refused = lines.find((l) => /returned error: 401\b/.test(l));
  if (accessStep && refused) {
    return { job, step, cause: GH_PAT_REFUSED, fix: GH_PAT_REPLACE, excerpt: shorten(refused), secret: "GH_PAT" };
  }
  // Nothing recognized: quote the last error line, which is usually the reason.
  let excerpt: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (ERROR_LINE.test(l) && !/process completed with exit code/i.test(l)) {
      excerpt = quote(lines, i);
      break;
    }
  }
  if (conclusion === "timed_out") {
    return {
      job,
      step,
      cause: "GitHub stopped the build because it ran past its time limit. This is a GitHub problem, usually a slow Mac, not something wrong with your setup.",
      fix: ["Nothing to fix. Try again, ideally at a quiet time such as early morning UTC or a weekend."],
      excerpt,
    };
  }
  if (conclusion === "cancelled") {
    return {
      job,
      step,
      cause: "The build was cancelled on GitHub before it finished, by a person or by a newer run.",
      fix: ["If you cancelled it on purpose, there is nothing to fix."],
      excerpt,
    };
  }
  if (/validate|secret/i.test(`${job} ${step ?? ""}`)) {
    if (secret) {
      return {
        job,
        step,
        cause: `Your fork's ${secret} secret is wrong.`,
        fix: [`Re-enter the ${secret} secret in your fork's settings, under Secrets and variables, then Actions.`, RUN_AGAIN],
        excerpt,
        secret,
      };
    }
    return {
      job,
      step,
      cause: "One of your fork's secrets is wrong.",
      fix: ["Open the failed run and read its annotation (press Show More if needed). It names the secret.", "Fix that secret in your fork's settings."],
      excerpt,
    };
  }
  return { job, step, cause: null, fix: [], excerpt };
}

// One short sentence for the event log.
export function failureSummary(f: Failure): string {
  const where = f.step ? ` at "${f.step}"` : "";
  return f.cause ? `The build failed${where}. ${f.cause}` : `The build failed${where}.${f.excerpt ? ` Log: ${f.excerpt}` : ""}`;
}
