import { describe, expect, it } from "vitest";
import { explainFailure, failedStep, failureSummary } from "../src/failure";
import { job } from "./decide.test";

const ts = (l: string) => `2026-12-13T07:02:11.1234567Z ${l}`;
const log = (...lines: string[]) => lines.map(ts).join("\n");

describe("why a build failed", () => {
  it.each([
    ["[!] Could not create another Distribution certificate, reached the maximum number of available Distribution certificates.", "most Distribution certificates"],
    ["[!] Couldn't decrypt the repo, please make sure you enter the right password!", "MATCH_PASSWORD"],
    ["Error cloning certificates git repo, please make sure you have access to the repository", "GH_PAT"],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "GH_PAT"],
    ["No valid distribution certificate found, and it cannot be renewed because the repository variable ENABLE_NUKE_CERTS is not set to 'true'", "automatic renewal is turned off"],
    ["[!] No code signing identity found and can not create a new one because you enabled `readonly`", "expired or invalid"],
    ["error: No profile for team '***' matching 'match AppStore com.***.loopkit.Loop' found", "TEAMID"],
    ["[!] Could not find an app on App Store Connect with app_identifier: com.***.Trio", "doesn't exist in App Store Connect"],
    ["error: Provisioning profile \"match AppStore com.***.loopkit.Loop.statuswidget\" doesn't support the group.com.***.loopkit.LoopGroup App Group.", "App Group"],
    ["ERROR: The provided entity includes an attribute with a value that has already been used. The bundle version must be higher than the previously uploaded version.", "build number"],
    ["ERROR: Asset validation failed", "out of date"],
    ["[!] Could not install WWDR certificate", "temporary"],
    ["You currently don't have access to this membership resource. To resolve this issue, agree to the latest Program License Agreement", "new agreement"],
    ["[!] Authentication credentials are missing or invalid.", "API key"],
    ["xcode-select: error: invalid developer directory '/Applications/Xcode_26.2.app/Contents/Developer'", "Xcode"],
    ["** ARCHIVE FAILED **", "failed to compile"],
  ])("%s", (line, cause) => {
    const f = explainFailure("build", "Fastlane Build & Archive", log("Starting build", line, "##[error]Process completed with exit code 1."));
    expect(f.cause).toContain(cause);
    expect(f.fix.length).toBeGreaterThan(0);
    expect(f.excerpt).toBe(line);
  });

  it("ignores lines every healthy build prints", () => {
    const f = explainFailure("build", "x", log("[!] There are no local code signing identities found.", "SecItemCopyMatching: The specified item could not be found in the keychain."));
    expect(f.cause).toBeNull();
    expect(f.excerpt).toBeNull();
  });

  it("quotes the last error line when the cause is new", () => {
    const f = explainFailure("build", "Fastlane Build & Archive", log("error: first thing", "[!] Something brand new went wrong", "##[error]Process completed with exit code 1."));
    expect(f.cause).toBeNull();
    expect(f.excerpt).toBe("[!] Something brand new went wrong");
    expect(failureSummary(f)).toBe('The build failed at "Fastlane Build & Archive". Log: [!] Something brand new went wrong');
  });

  it("points at secrets when the Validate step failed", () => {
    expect(explainFailure("validate", "Validate Secrets", null).cause).toContain("secrets");
  });

  it("finds the failed job and step, preferring the build job", () => {
    const jobs = [
      job({ id: 1, name: "Check upstream", conclusion: "success" }),
      job({ id: 2, name: "Validate Secrets", conclusion: "failure", steps: [{ name: "Checkout", conclusion: "success" }, { name: "Validate", conclusion: "failure" }] }),
    ];
    expect(failedStep(jobs, "Build")).toMatchObject({ job: { id: 2 }, step: "Validate" });
    expect(failedStep([job({ conclusion: "success" })], "Build")).toBeNull();
  });
});
