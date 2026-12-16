// Works out why a build failed, from the failed job's step names and the end
// of its log, so the alert email can say what probably went wrong and how to
// fix it. The causes and fixes follow LoopDocs' "Errors with Browser Build",
// which covers Trio, Loop and LoopFollow alike. When nothing matches, the
// email still names the failed step and quotes the error line.

import type { Job } from "./github";

export interface Failure {
  job: string;
  step: string | null;
  cause: string | null; // plain-language reason, when recognized
  fix: string[]; // what to do about it
  excerpt: string | null; // the error line from the log
}

interface Rule {
  match: RegExp;
  cause: string;
  fix: string[];
}

const REVOKE = "In your Apple Developer account, under Certificates, revoke the Distribution certificates.";
const CREATE = "In your fork on GitHub, run the Create Certificates action.";

// Most specific first. The first rule that matches any line wins.
const RULES: Rule[] = [
  {
    match: /reached the maximum number of available distribution certificates/i,
    cause: "Your Apple account already has the most Distribution certificates Apple allows (two).",
    fix: [REVOKE, CREATE],
  },
  {
    match: /couldn'?t decrypt the repo/i,
    cause: "The MATCH_PASSWORD secret does not match the one used to create your certificates.",
    fix: ["Re-enter the MATCH_PASSWORD secret in your fork's settings, carefully.", "If you're sure it's right, follow LoopDocs to reset your Match-Secrets repo, then run Create Certificates."],
  },
  {
    match: /error cloning certificates|could not read (username|password) for 'https:\/\/github\.com'|remote: (invalid username or password|permission to \S+ denied)/i,
    cause: "Your GH_PAT token can't reach your Match-Secrets repo. It has probably expired or is missing the workflow scope.",
    fix: ["On GitHub, open Settings, Developer settings, Personal access tokens (classic).", "Regenerate or update the token with the workflow scope ticked, and set no expiration.", "Paste the new token into the GH_PAT secret, then build again."],
  },
  {
    match: /ENABLE_NUKE_CERTS/,
    cause: "Your Distribution certificate expired, and automatic renewal is turned off for this fork.",
    fix: ["In your fork's settings, add the Actions variable ENABLE_NUKE_CERTS with the value true.", "Build again."],
  },
  {
    match: /could not use the distribution certificate in your match-secrets/i,
    cause: "The certificate stored in your Match-Secrets repo can't be used, and it can't be renewed automatically.",
    fix: ["Follow LoopDocs to reset your Match-Secrets repo.", CREATE],
  },
  {
    match: /no code signing identity found.*readonly|can ?not create a new one because you enabled .?readonly.?.*(identity|certificate)/i,
    cause: "The Distribution certificate on file is expired or invalid.",
    fix: [REVOKE, "Build again. A new certificate is created automatically."],
  },
  {
    match: /no profile for team .* matching 'match appstore/i,
    cause: "The TEAMID secret looks wrong.",
    fix: ["Check the TEAMID secret against the Team ID in your Apple Developer account.", "Then run Add Identifiers, Create Certificates, and build again."],
  },
  {
    match: /could not find (an )?app on app store connect|couldn'?t find app .* on app store connect/i,
    cause: "The app doesn't exist in App Store Connect, or the TEAMID secret is wrong.",
    fix: ["Check that the app exists in App Store Connect with the right bundle ID.", "Then run Add Identifiers, Create Certificates, and build again."],
  },
  {
    match: /provisioning profile "match appstore/i,
    cause: "An App Group is missing or misspelled on one or more of your Identifiers.",
    fix: ["In your Apple Developer account, under Identifiers, add the correct App Group to each identifier the app uses.", CREATE],
  },
  {
    match: /a new one cannot be created because you enabled .?readonly/i,
    cause: "The signing profiles don't match your account, usually a bundle ID or TEAMID problem.",
    fix: ["Check the TEAMID secret.", "Run Add Identifiers, then Create Certificates, then build again."],
  },
  {
    match: /bundle version must be higher than the previously uploaded/i,
    cause: "TestFlight already has a build with this build number. This is usually a one-off.",
    fix: ["Build again.", "If it happens twice in a row, see Errors with Browser Build in LoopDocs."],
  },
  {
    match: /asset validation failed|could not (download|upload)(\/upload)? (from|to) app store connect/i,
    cause: "Your fork is out of date with the app's main repo.",
    fix: ["On GitHub, open your fork and press Sync fork.", "Build again."],
  },
  {
    match: /could not install wwdr certificate/i,
    cause: "Apple's signing service had a problem. This is often temporary.",
    fix: ["Build again later today.", "If it keeps failing, check that your Apple Developer membership is active and all agreements are signed."],
  },
  {
    match: /program license agreement|required agreement|pla update|you must agree/i,
    cause: "Apple needs you to accept a new agreement.",
    fix: ["Sign in at developer.apple.com and accept any pending agreements. Check App Store Connect too.", "Wait 15 minutes, then build again."],
  },
  {
    match: /authentication credentials are missing or invalid|FASTLANE_(ISSUER_ID|KEY_ID|KEY)\b|invalid (api )?key|NOT_AUTHORIZED/i,
    cause: "Apple refused the App Store Connect API key. This often means an agreement is unsigned or the membership has lapsed, even when the key is correct.",
    fix: ["Sign in at developer.apple.com and accept any pending agreements, and check the membership and payment card are current.", "If all of that is fine, re-enter the FASTLANE_ISSUER_ID, FASTLANE_KEY_ID and FASTLANE_KEY secrets.", "Build again."],
  },
  {
    match: /xcode-select: error|unable to find (a )?(destination|xcode)|requires xcode|xcode [\d.]+ (is|was) not (found|installed)|sdk .* (cannot|could not) be located/i,
    cause: "The version of Xcode on GitHub's build machines changed, and your fork expects a different one.",
    fix: ["On GitHub, open your fork and press Sync fork. App developers usually fix this quickly.", "Build again. If it still fails, check the app's community for news."],
  },
  {
    match: /\*\* (archive|build) failed \*\*|error: .*\.swift:\d+/i,
    cause: "The app's code failed to compile.",
    fix: ["If you changed any code, check your changes.", "Otherwise press Sync fork on GitHub to get the latest code, then build again."],
  },
];

// Lines that look like errors but appear in every healthy build.
const NOISE = /there are no local code signing identities found|secitemcopymatching|could not be found in the keychain/i;
const ERROR_LINE = /\[!\]|(^|\s)error:|##\[error\]|fatal:/i;

function clean(line: string): string {
  return line
    .replace(/\u001b\[[0-9;]*m/g, "") // terminal colors
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "") // GitHub's timestamp
    .replace(/^##\[error\]/, "")
    .trim();
}

const shorten = (s: string, n = 240) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

// The failed job and step. Prefers the build job; ignores jobs that never ran.
export function failedStep(jobs: Job[], buildJob: string): { job: Job; step: string | null } | null {
  const failed = jobs.filter((j) => j.conclusion === "failure");
  const job = failed.find((j) => j.name === buildJob) ?? failed[0];
  if (!job) return null;
  const step = job.steps?.find((s) => s.conclusion === "failure")?.name ?? null;
  return { job, step };
}

export function explainFailure(job: string, step: string | null, log: string | null): Failure {
  const lines = (log ?? "").split("\n").map(clean).filter((l) => l && !NOISE.test(l));
  for (const rule of RULES) {
    const hit = lines.find((l) => rule.match.test(l));
    if (hit) return { job, step, cause: rule.cause, fix: rule.fix, excerpt: shorten(hit) };
  }
  // Nothing recognized: quote the last error line, which is usually the reason.
  let excerpt: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (ERROR_LINE.test(l) && !/process completed with exit code/i.test(l)) {
      excerpt = shorten(l);
      break;
    }
  }
  if (step && /validate|secret/i.test(step)) {
    return {
      job,
      step,
      cause: "One of your fork's secrets is missing, misspelled or wrong.",
      fix: ["Open the failed run and read the Validate step, which names the secret.", "Fix that secret in your fork's settings, then build again."],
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
