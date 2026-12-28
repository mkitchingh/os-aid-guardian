import type { SetupStep } from "./state";

// First-time setup help (see Setup in state.ts): the steps, in order. All four
// apps use these workflow files. name is what the person sees; label is how
// emails and events refer to the action.
export const SETUP_ORDER: SetupStep[] = ["secrets", "identifiers", "certs"];
export const SETUP_STEPS: Record<SetupStep, { workflow: string; name: string; label: string }> = {
  secrets: { workflow: "validate_secrets.yml", name: "Check your secrets", label: "the Validate Secrets action" },
  identifiers: { workflow: "add_identifiers.yml", name: "Add identifiers", label: "the Add Identifiers action" },
  certs: { workflow: "create_certs.yml", name: "Create certificates", label: "the Create Certificates action" },
};

// Where each app's docs show the App Group step, which only the person can do.
export const APP_GROUP_HELP: Record<string, string> = {
  trio: "https://triodocs.org/install/build/browser/actions/prepare-app/",
  loop: "https://loopkit.github.io/loopdocs/browser/identifiers",
};
