// Every value a repo's lastOutcome can take, and what each one means to the
// rest of Guardian. When a new outcome is added, add it here and nowhere
// else: the sets below, the emails, the person's page and the admin page all
// take their rules from this table, and a test fails if one of them doesn't
// cover a problem.

export interface OutcomeRules {
  problem: boolean; // shown as "needs a look" (the repo's phase is attention)
  healthy: boolean; // all is well: the next problem emails again
  fixedByBuild: boolean; // a later successful build makes it moot
  buildOnCheck: boolean; // Check now starts a new build (I fixed it, try again / Build now)
  buildCanFix: boolean; // close to expiry, Guardian may start tries on its own
  quiet: boolean; // a problem for the admin to look into: the person gets no email about it
}

const none: OutcomeRules = { problem: false, healthy: false, fixedByBuild: false, buildOnCheck: false, buildCanFix: false, quiet: false };

export const OUTCOMES: Record<string, OutcomeRules> = {
  enrolled: { ...none, healthy: true, buildCanFix: true },
  not_due: { ...none, healthy: true, buildCanFix: true },
  built: { ...none, healthy: true, buildCanFix: true },
  building: { ...none, healthy: true, buildCanFix: true },
  would_dispatch: { ...none, healthy: true },
  asap_waiting: { ...none, buildCanFix: true },
  daily_cap: { ...none },
  build_failed: { ...none, problem: true, fixedByBuild: true, buildOnCheck: true },
  runner_retries_exhausted: { ...none, problem: true, fixedByBuild: true, buildOnCheck: true, buildCanFix: true },
  expiry_warning: { ...none, problem: true, fixedByBuild: true, buildOnCheck: true, buildCanFix: true },
  stuck: { ...none, problem: true, fixedByBuild: true, buildOnCheck: true },
  dispatch_unconfirmed: { ...none, problem: true, fixedByBuild: true, buildOnCheck: true },
  expiring_retrying: { ...none, problem: true, buildOnCheck: true, buildCanFix: true },
  asap_gave_up: { ...none, problem: true },
  access_lost: { ...none, problem: true },
  github_refused: { ...none, problem: true, quiet: true },
  repo_changed: { ...none, problem: true },
  config: { ...none, problem: true },
};

const where = (rule: keyof OutcomeRules) => new Set(Object.keys(OUTCOMES).filter((k) => OUTCOMES[k]![rule]));

// Problems a later successful build makes moot.
export const FIXED_BY_A_BUILD = where("fixedByBuild");
// Problems where Check now (I fixed it, try again / Build now) starts a new build.
export const BUILD_ON_CHECK = where("buildOnCheck");
// What a build can clear. An app close to expiry with one of these, or
// nothing wrong, gets tries started on its own. Anything else needs a fix
// from the person first, and another build would only fail the same way.
export const BUILD_CAN_FIX = where("buildCanFix");
// All is well: forget the last problem so a new one emails again.
export const HEALTHY = where("healthy");
// Problems only the admin hears about: no email to the person.
export const QUIET = where("quiet");
// Everything that can put a repo in "needs a look".
export const PROBLEM_OUTCOMES = where("problem");
