import { describe, expect, it } from "vitest";
import { explainFailure, failedStep, failureSummary, RUN_ADD_IDS, withoutScripts } from "../src/failure";
import { job } from "./decide.test";
import { errorsFirst } from "../src/engine";

const ts = (l: string) => `2026-12-13T07:02:11.1234567Z ${l}`;
const log = (...lines: string[]) => lines.map(ts).join("\n");

describe("why a build failed", () => {
  it.each([
    // TrioDocs
    ['error: Provisioning profile "match AppStore org.nightscout.***.trio" doesn\'t include the com.apple.developer.usernotifications.time-sensitive entitlement.', "Time Sensitive Notifications"],
    // Trio 1.1.0
    ["::error::\u274C Assign the Trio App Group (group.org.nightscout.***.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch App (org.nightscout.***.trio.watchkitapp). You only need to do this once. Then run the build again.", "Trio App Group"],
    ['error: Provisioning profile "match AppStore org.nightscout.***.trio.watchkitapp.TrioWatchComplication" doesn\'t include the App Group', "Trio App Group"],
    // Validate Secrets, GH_PAT
    ["::error::Unable to connect to GitHub using the GH_PAT secret. Verify that the token exists and has not expired at https://github.com/settings/tokens. If necessary, regenerate or create a new token (and update the secret), then try again.", "wouldn't accept your GH_PAT"],
    ["::error::The GH_PAT secret is unset or empty. Set it and try again.", "GH_PAT secret is empty"],
    ["::error::The GH_PAT secret is lacking at least the 'repo' permission scope required to access the Match-Secrets repository.", "repo permission"],
    // Validate Secrets, unsigned Apple agreement
    ["::error::\u2757\ufe0f Verify that the latest developer program license agreement has been accepted at https://developer.apple.com/account (review and accept any updated agreement), then wait a few minutes for changes to take effect and try again.", "License Agreement"],
    ["[!] A required agreement is missing or has expired. This request requires an in-effect agreement that has not been signed or has expired.", "an agreement on your Apple Developer account hasn't been accepted, or your membership has expired"],
    ["Unable to process request - PLA Update available - You currently don't have access to this membership resource. To resolve this issue, your team's Account Holder, Jane Doe, must agree to the latest Program License Agreement.", "License Agreement"],
    // LoopFollow docs
    ["The Apple Watch app identifiers are not set up yet", "Apple Watch identifiers"],
    ["The LoopFollow Notification Service identifier is not set up yet", "Notification Service identifier"],
    // LoopDocs
    ['"detail" : "Multiple profiles found with the name \'match AppStore org.nightscout.***.trio\'.  Please remove the duplicate profiles and try again."', "more than one provisioning profile"],
    ["[!] Could not create another Distribution certificate, reached the maximum number of available Distribution certificates.", "most Distribution certificates"],
    ["[!] Couldn't decrypt the repo, please make sure you enter the right password!", "MATCH_PASSWORD"],
    ["[!] Error cloning certificates repo, please make sure you have read access to the repository you want to use", "GH_PAT"],
    ["No valid distribution certificate found. Automated renewal of the certificate was skipped because the repository variable ENABLE_NUKE_CERTS is not set to 'true'.", "ENABLE_NUKE_CERTS"],
    ["Fastlane Match could not use the Distribution certificate in your Match-Secrets repository", "won't be renewed"],
    ["[!] No code signing identity found and can not create a new one because you enabled `readonly`", "expired or is invalid"],
    ["error: No profile for team '***' matching 'match AppStore com.***.loopkit.Loop' found", "TEAMID"],
    ["[!] Could not find an app on App Store Connect with app_identifier: com.***.loopkit.Loop", "App Store Connect"],
    ['error: Provisioning profile "match AppStore com.***.loopkit.Loop.statuswidget" doesn\'t include the App Group', "App Group"],
    ["[!] A new one cannot be created because you enabled `readonly`", "wrong Team ID"],
    ["ERROR: Asset validation failed", "out of date"],
    ["Could not download/upload from App Store Connect!", "out of date"],
    ["Error: The provided entity includes an attribute with a value that has already been used. The bundle version must be higher than the previously uploaded version: 57", "build number"],
    ["[!] Could not install WWDR certificate", "good standing"],
    ["[!] FASTLANE_ISSUER_ID is not valid", "agreement"],
  ])("%s", (line, cause) => {
    const f = explainFailure("build", "Fastlane Build & Archive", log("Starting build", line, "##[error]Process completed with exit code 1."));
    expect(f.cause).toContain(cause);
    expect(f.fix.length).toBeGreaterThan(0);
    expect(f.excerpt).toBe(line);
  });

  describe("the certificate check's catch-all line", () => {
    const catchAll = "##[error]\u274C Fastlane Match could not use the Distribution certificate in your Match-Secrets repository, and automated renewal will not run because another valid certificate exists. Delete https://github.com/someone/Match-Secrets and run action again: https://loopkit.github.io/loopdocs/browser/bb-errors/#delete-match-secrets";

    it("is not the cause, or an extra problem, when another error explains the failure", () => {
      const f = explainFailure(
        "Check certificates / Certificates",
        "Set output and annotations based on Fastlane result",
        log(
          "[!] The Apple Watch app identifiers are not set up yet. Run the Add Identifiers action, add the LoopFollow App Group to the LoopFollow Watch App and LoopFollow Watch Complications identifiers, then build again.",
          "[21:49:43]: Distribution certificate ABC123 is valid. No action required.",
          catchAll,
          "##[error]Process completed with exit code 1.",
        ),
      );
      expect(f.cause).toContain("Apple Watch identifiers");
      expect(f.also).toBeUndefined();
      expect(JSON.stringify(f)).not.toMatch(/Match-Secrets/);
    });

    it("gives way to a wrong MATCH_PASSWORD", () => {
      const f = explainFailure(
        "Build",
        "Check certificates after a failed build",
        log("[!] Invalid password passed via 'MATCH_PASSWORD'", "##[error]Process completed with exit code 1.", "[21:52:29]: Distribution certificate ABC123 is valid. No action required.", catchAll),
      );
      expect(f.cause).toBe("The MATCH_PASSWORD secret is wrong.");
      expect(f.fix[0]).toContain("Re-enter the MATCH_PASSWORD secret");
      expect(f.also).toBeUndefined();
    });

    it("gives way to duplicate provisioning profiles", () => {
      const f = explainFailure(
        "Build",
        "Check certificates after a failed build",
        log(
          '"detail" : "Multiple profiles found with the name \'match AppStore org.nightscout.***.trio\'.  Please remove the duplicate profiles and try again."',
          "[06:19:54]: Distribution certificate 62BN34NQX8 is valid. No action required.",
          catchAll,
          "##[error]Process completed with exit code 1.",
        ),
      );
      expect(f.cause).toContain("more than one provisioning profile");
      expect(f.fix[1]).toContain("#delete-invalid-profiles");
      expect(JSON.stringify(f)).not.toMatch(/Match-Secrets/);
    });

    it("is still the cause when nothing else is recognized", () => {
      const f = explainFailure(
        "Build",
        "Check certificates after a failed build",
        log("[!] Something brand new went wrong", catchAll, "##[error]Process completed with exit code 1."),
      );
      expect(f.cause).toContain("won't be renewed");
    });
  });

  it("marks the identifiers that the Add Identifiers action creates, and only those", () => {
    for (const line of ["The Apple Watch app identifiers are not set up yet", "The LoopFollow Notification Service identifier is not set up yet"]) {
      const f = explainFailure("build", "x", log(line));
      expect(f.addIds).toBe(true);
      expect(f.fix[0]).toBe(RUN_ADD_IDS);
    }
    // Trio's App Group is the person's step alone: the action doesn't add it.
    const trio = explainFailure("build", "x", log("::error::\u274C Assign the Trio App Group (group.x) to these identifiers on developer.apple.com: Trio Watch App (x)."));
    expect(trio.cause).toContain("Trio App Group");
    expect(trio.addIds).toBeUndefined();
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

  it("quotes the reason on the line after fastlane's lead-in", () => {
    const f = explainFailure("build", "x", log("[!] The request could not be completed because:", "\tSomething Apple has never said before.", "##[error]Process completed with exit code 1."));
    expect(f.cause).toBeNull();
    expect(f.excerpt).toBe("[!] The request could not be completed because: Something Apple has never said before.");
  });

  it("explains a Team ID Apple doesn't recognize", () => {
    const f = explainFailure(
      "build",
      "Check certificates after a failed build",
      log("[!] The request could not be completed because:", "\tThis request is forbidden for security reasons - Unable to find a team with the given Team ID '***' to which you belong.  Please contact Apple Developer Program Support. https://developer.apple.com/support"),
    );
    expect(f.cause).toContain("active Apple Developer membership");
    expect(f.excerpt).toContain("Unable to find a team with the given Team ID");
  });

  it("explains a build GitHub stopped for running too long", () => {
    const f = explainFailure("build", "Fastlane Build & Archive", log("Compiling..."), "timed_out");
    expect(f.cause).toContain("time limit");
    expect(f.fix[0]).toContain("Nothing to fix");
  });

  it("explains a cancelled build", () => {
    expect(explainFailure("build", null, null, "cancelled").cause).toContain("cancelled");
  });

  it("still prefers a documented error over the job's verdict", () => {
    expect(explainFailure("build", null, log("ERROR: Asset validation failed"), "cancelled").cause).toContain("out of date");
  });

  it("finds a timed-out job", () => {
    expect(failedStep([job({ id: 3, conclusion: "timed_out", steps: [{ name: "Build", conclusion: "cancelled" }] })], "Build")).toMatchObject({ job: { id: 3 }, step: "Build" });
  });

  it("points at secrets when the Validate step failed", () => {
    expect(explainFailure("validate", "Validate Secrets", null).cause).toContain("secrets");
    expect(explainFailure("Validate secrets after a failed build", "Run", null).cause).toContain("secrets");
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


describe("the Access job's token check", () => {
  it("reads a 401 there as a refused GH_PAT", () => {
    const f = explainFailure("Access", "Validate Access Token", log("curl: (22) The requested URL returned error: 401", "##[error]Process completed with exit code 22."));
    expect(f.cause).toContain("wouldn't accept your GH_PAT");
    expect(f.fix.join(" ")).toContain("https://github.com/settings/tokens");
  });
  it("doesn't read a 401 in another step that way", () => {
    const f = explainFailure("Build", "Fastlane Build & Archive", log("curl: (22) The requested URL returned error: 401"));
    expect(f.cause).toBeNull();
  });
});

describe("reading the whole log", () => {
  it("finds the App Group message above the certificate check that ends the log", async () => {
    const { errorsFirst } = await import("../src/engine");
    const log = [
      "2026-12-22T04:50:01Z ##[error]\u274C Assign the Trio App Group (group.org.nightscout.***.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch Complication (org.nightscout.***.trio.watchkitapp.TrioWatchComplication). You only need to do this once. Then run the build again.",
      ...Array.from({ length: 2000 }, (_, i) => `2026-12-22T04:5${i % 10}:00Z some build output ${i}`),
      "2026-12-22T04:58:00Z ##[error]\u274C The build failed, and the Distribution certificate is valid. See the \"Fastlane Build & Archive\" step for details.",
      "2026-12-22T04:58:01Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    const f = explainFailure("Build", "Check certificates after a failed build", errorsFirst(log));
    expect(f.cause).toContain("Trio App Group");
  });
});

describe("every cause and the named secret", () => {
  it("reports the main cause and others found in the same log", () => {
    const log = [
      "##[error]\u274C Assign the Trio App Group (group.org.nightscout.***.trio.trio-app-group) to these identifiers on developer.apple.com: Trio Watch App (org.nightscout.***.trio.watchkitapp).",
      "##[error]Verify that the latest developer program license agreement has been accepted at https://developer.apple.com/account",
    ].join("\n");
    const f = explainFailure("Build", "Build Trio", log);
    expect(f.cause).toContain("Trio App Group");
    expect(f.also?.map((a) => a.cause).join(" ")).toContain("License Agreement");
  });

  it("names the one secret an error line points to", () => {
    const f = explainFailure("Validate / Fastlane", "Validate Fastlane Secrets", "##[error]\u274C The FASTLANE_KEY_ID secret does not match a key in App Store Connect.");
    expect(f.secret).toBe("FASTLANE_KEY_ID");
  });

  it("doesn't guess when a line names several secrets", () => {
    const f = explainFailure("Validate / Fastlane", "Validate Fastlane Secrets", "##[error]Check FASTLANE_ISSUER_ID, FASTLANE_KEY_ID and FASTLANE_KEY.");
    expect(f.secret ?? null).toBeNull();
  });
});

describe("the step a failed build points to", () => {
  it("names the build step when the certificate check says the build failed there", async () => {
    const { pointedStep } = await import("../src/engine");
    const log = [
      '2026-12-22T04:57:00Z echo "::error::\u274C The build failed, and the Distribution certificate is valid. See the \\"Fastlane Build & Archive\\" step for details."',
      '2026-12-22T04:58:00Z ##[error]\u274C The build failed, and the Distribution certificate is valid. See the "Fastlane Build & Archive" step for details.',
      "2026-12-22T04:58:01Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    expect(pointedStep(log)).toBe("Fastlane Build & Archive");
  });
  it("keeps the certificate step when the certificate really is the problem", async () => {
    const { pointedStep } = await import("../src/engine");
    const log = '##[error]\u274C No valid distribution certificate found. Automated renewal of certificates was skipped because the repository variable ENABLE_NUKE_CERTS is not set to \'true\'.';
    expect(pointedStep(log)).toBeNull();
    expect(pointedStep(null)).toBeNull();
  });
});

describe("a fork whose own workflow edits clash with the update", () => {
  // Lines from a real Sync upstream changes step, Dec 2026.
  const log = [
    "2026-12-22T20:43:20.1Z  * branch              main       -> FETCH_HEAD",
    "2026-12-22T20:43:20.2Z Auto-merging .github/workflows/add_identifiers.yml",
    "2026-12-22T20:43:20.2Z CONFLICT (content): Merge conflict in .github/workflows/add_identifiers.yml",
    "2026-12-22T20:43:20.2Z Auto-merging .github/workflows/build_trio.yml",
    "2026-12-22T20:43:20.2Z CONFLICT (content): Merge conflict in .github/workflows/build_trio.yml",
    "2026-12-22T20:43:20.3Z Automatic merge failed; fix conflicts and then commit the result.",
    "2026-12-22T20:43:20.3Z ERROR:  exit 1",
    "2026-12-22T20:43:20.3Z New commits could not be pulled.",
    "2026-12-22T20:43:20.4Z ##[error]The process '/usr/bin/sh' failed with exit code 1",
  ].join("\n");

  it("says the fork's own edits clash, and warns before Discard commits", () => {
    const f = explainFailure("Check status to decide whether to build", "Sync upstream changes", log);
    expect(f.cause).toMatch(/own edits to the build workflow files/);
    expect(f.fix.join(" ")).toMatch(/Discard commits/);
    expect(f.fix.join(" ")).toMatch(/Only do that if you don't need those edits/);
    expect(f.excerpt).toMatch(/CONFLICT/);
    expect(JSON.stringify(f)).not.toMatch(/\u2014/);
  });

  it("still finds it when the conflict is far from the end of a long log", () => {
    const long = `${log}\n${Array.from({ length: 2000 }, (_, i) => `2026-12-22T20:44:00.0Z later line ${i}`).join("\n")}`;
    const f = explainFailure("Check status to decide whether to build", "Sync upstream changes", errorsFirst(long));
    expect(f.cause).toMatch(/own edits to the build workflow files/);
  });
});

describe("the step scripts GitHub prints into every log", () => {
  // Trimmed from a real Build Trio log, Dec 2026. GitHub prints the script of
  // "Check certificates after a failed build" (cyan lines) and its settings
  // before running it. The script holds its own error messages as source code.
  const C = "\u001b[36;1m";
  const E = "\u001b[0m";
  const t = (l: string) => `2026-12-23T08:23:17.0920530Z ${l}`;
  const script = [
    t("##[group]Run stage=$(cat fastlane/build_stage.txt 2>/dev/null | tr -d '\\r\\n')"),
    t(`${C}  echo "::error::\u274C The build failed before reaching the certificate step (stage: $stage). See the \\"Fastlane Build & Archive\\" step for details."${E}`),
    t(`${C}  enable_nuke=$(echo "$ENABLE_NUKE_CERTS" | tr '[:upper:]' '[:lower:]')${E}`),
    t(`${C}    echo "::error::\u274C No valid distribution certificate found. Automated renewal of certificates was skipped because the repository variable ENABLE_NUKE_CERTS is not set to 'true'."${E}`),
    t(`${C}  echo "::error::\u274C Fastlane Match could not use the Distribution certificate in your Match-Secrets repository, and automated renewal will not run because another valid certificate exists. Delete https://github.com/someone/Match-Secrets and run action again"${E}`),
    t("shell: /bin/bash -e {0}"),
    t("env:"),
    t("  FASTLANE_KEY_ID: ***"),
    t("  ENABLE_NUKE_CERTS: "),
    t("##[endgroup]"),
  ];
  const appMissing = [
    "2026-12-23T08:23:16.6560750Z [08:23:16]: \u001b[31mfastlane finished with errors\u001b[0m",
    "2026-12-23T08:23:16.6562070Z [!] Could not find an app on App Store Connect with app_identifier: org.nightscout.***.trio\u001b[0m",
    "2026-12-23T08:23:17.0847110Z ##[error]Process completed with exit code 1.",
    ...script,
    t('##[error]\u274C The build failed before reaching the certificate step (stage: setup). See the "Fastlane Build & Archive" step for details.'),
    t("##[error]Process completed with exit code 1."),
  ].join("\n");

  it("finds the real cause, not the certificate messages inside the script", async () => {
    const { pointedStep } = await import("../src/engine");
    const log = errorsFirst(appMissing);
    const f = explainFailure("Build", pointedStep(log) ?? "Check certificates after a failed build", log);
    expect(f.cause).toMatch(/hasn't been created in App Store Connect/);
    expect(f.step).toBe("Fastlane Build & Archive");
    expect(JSON.stringify(f)).not.toMatch(/ENABLE_NUKE_CERTS|Match-Secrets|FASTLANE/);
  });

  it("finds it without errorsFirst too", () => {
    expect(explainFailure("Build", null, appMissing).cause).toMatch(/App Store Connect/);
  });

  it("still finds an expired certificate when the step really printed it", () => {
    const log = [...script, t("##[error]\u274C No valid distribution certificate found. Automated renewal of certificates was skipped because the repository variable ENABLE_NUKE_CERTS is not set to 'true'."), t("##[error]Process completed with exit code 1.")].join("\n");
    expect(explainFailure("Build", null, errorsFirst(log)).cause).toMatch(/ENABLE_NUKE_CERTS/);
  });

  it("drops script lines when the log tail starts inside the step's script", () => {
    const tail = [...script.slice(2, 5), t("##[error]Process completed with exit code 1.")].join("\n");
    expect(explainFailure("Build", null, errorsFirst(tail)).cause ?? "").not.toMatch(/ENABLE_NUKE_CERTS|Match-Secrets/);
  });

  it("keeps everything outside a step's script", () => {
    const log = ["a", t("##[group]Run x"), t(`${C}x${E}`), t("##[endgroup]"), "b", t("##[group]Installing gems"), "c", t("##[endgroup]")].join("\n");
    expect(withoutScripts(log).split("\n")).toEqual(["a", "b", t("##[group]Installing gems"), "c", t("##[endgroup]")]);
  });
});

describe("a real Validate Fastlane Secrets log with an unsigned Apple agreement", () => {
  // Trimmed from a real log (Dec 2026 email). The step's script names every
  // secret and every error it can print; only the agreement really happened.
  const C = "\u001b[36;1m";
  const E = "\u001b[0m";
  const t = (l: string) => `2026-10-11T13:33:33.9414040Z ${l}`;
  const log = [
    t("##[group]Run actions/checkout@v5"),
    t("env:"),
    t("  FASTLANE_ISSUER_ID: ***"),
    t("  FASTLANE_KEY_ID: ***"),
    t("  MATCH_PASSWORD: ***"),
    t("  TEAMID: ***"),
    t("##[endgroup]"),
    t("##[group]Run # Validate Fastlane Secrets"),
    t(`${C}  echo "::error::The TEAMID secret is set but invalid. Verify that it is set correctly (only uppercase letters and numbers) and try again."${E}`),
    t(`${C}  echo "::error::The FASTLANE_KEY_ID secret is set but has wrong length."${E}`),
    t(`${C}    echo "::error::Unable to decrypt the Match-Secrets repository using the MATCH_PASSWORD secret. Verify that it is set correctly and try again."${E}`),
    t(`${C}    echo "::error::\u2757\ufe0f Verify that the latest developer program license agreement has been accepted at https://developer.apple.com/account (review and accept any updated agreement), then wait a few minutes for changes to take effect and try again."${E}`),
    t("shell: /bin/bash -e {0}"),
    t("env:"),
    t("  FASTLANE_KEY: ***"),
    t("##[endgroup]"),
    t("[13:33:35]: \u001b[31mA required agreement is missing or has expired. - This request requires an in-effect agreement that has not been signed or has expired.\u001b[0m"),
    t("[!] The request could not be completed because:"),
    t("\tA required agreement is missing or has expired. - This request requires an in-effect agreement that has not been signed or has expired.\u001b[0m"),
    t("##[error]\u2757\ufe0f Verify that the latest developer program license agreement has been accepted at https://developer.apple.com/account (review and accept any updated agreement), then wait a few minutes for changes to take effect and try again."),
    t("##[error]Process completed with exit code 2."),
  ].join("\n");

  it("reads Apple's PLA wording at Certificates, under fastlane's release notes, and quotes the reason line", () => {
    const pla = "Unable to process request - PLA Update available - You currently don't have access to this membership resource. To resolve this issue, your team's Account Holder, Jane Doe, must agree to the latest Program License Agreement.";
    const lines = [
      `[13:55:01]: ${pla}`,
      "[13:55:01]: fastlane finished with errors",
      "[!] The request could not be completed because:",
      `\t${pla}`,
      "#######################################################################",
      "# fastlane 2.243.0 is available. You are on 2.237.0.",
      ...Array.from({ length: 150 }, (_, i) => `* [core] Change ${i} (#30${i}) via Someone (@someone)`),
      "Please update using `bundle update fastlane`",
      "##[error]Process completed with exit code 1.",
    ];
    const f = explainFailure("Check certificates / Certificates", "Check Distribution certificate and launch Nuke certificates if needed", lines.join("\n"));
    expect(f.cause).toMatch(/License Agreement/);
    expect(f.excerpt).toContain("PLA Update available");
  });

  it("an agreement message that doesn't say which one: an agreement or the membership, not the license agreement", () => {
    const f = explainFailure("Build", "Fastlane Build & Archive", ["[!] The request could not be completed because:", "\tA required agreement is missing or has expired. - This request requires an in-effect agreement that has not been signed or has expired.", "##[error]Process completed with exit code 1."].join("\n"));
    expect(f.cause).toBe("Apple says an agreement on your Apple Developer account hasn't been accepted, or your membership has expired.");
    expect(f.fix.join(" ")).toContain("check that your membership is active");
    expect(f.also).toBeUndefined();
  });

  it("says the agreement and nothing else: no secret blamed, no script line quoted", () => {
    for (const l of [log, errorsFirst(log)]) {
      const f = explainFailure("Check certificates / Validate / Fastlane", "Validate Fastlane Secrets", l);
      expect(f.cause).toMatch(/License Agreement/);
      expect(f.also).toBeUndefined();
      expect(f.secret).toBeNull();
      expect(f.excerpt).not.toMatch(/echo/);
      expect(JSON.stringify(f)).not.toMatch(/MATCH_PASSWORD|FASTLANE_|TEAMID/);
    }
  });
});
