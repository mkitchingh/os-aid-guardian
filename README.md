# OS-AID Guardian

OS-AID Guardian keeps your DIY diabetes app from expiring. It checks your fork every week and starts a build when one is due, so a new TestFlight build lands before the old one runs out.

It works with your own fork of **Trio**, **Loop**, **LoopFollow** or **LoopCaregiver** that you build with GitHub Actions (Browser Build). It's free.

**Website:** [guardian.mkitchin.com](https://guardian.mkitchin.com)

**Video:** [How it works, in 2 minutes](https://youtu.be/HIBHQzwIcD8)

> **Guardian is a companion to OS-AID apps built with GitHub Browser Build.** It doesn't work with apps you build with Xcode Cloud or Xcode. If you switch an app to Xcode Cloud, press Pause for that app on your Guardian page, or remove it from Guardian on GitHub.

<p align="center"><img src="docs/images/apps.png" alt="The Your apps page, with a card for each app showing its status, the last TestFlight build, when the app expires, and buttons to check now, pause, or build as soon as possible." width="800"></p>

## Why it exists

As of Trio 1.1.0, automatic builds have been removed, so the app only gets built when someone starts the build by hand.

In older versions of Trio, and in Loop, LoopFollow and LoopCaregiver, the build workflow is supposed to run every week and build once a month so the app doesn't expire. But GitHub often turns the workflow off, skips the scheduled run, or can't find a Mac to build on. Nothing tells you when a build didn't happen. You find out when the app stops opening.

## Getting started

1. Go to [guardian.mkitchin.com](https://guardian.mkitchin.com) and press **Protect my app**. To only see why a build failed first, press **Check why my build failed**. Guardian changes nothing until you turn on protection.
2. On GitHub, pick the account your fork is in, choose **Only select repositories**, pick your fork, and press Install. Don't choose All repositories. If you do, Guardian won't protect anything until you pick your fork, and your page shows you how.
3. GitHub sends you back to your Guardian page, and your fork is protected right away.
4. Add an alert email on that page. Guardian needs one to reach you. If there's still none after 7 days, Guardian pauses protection until you add one. Cloudflare, which runs Guardian, will email you a link to confirm it.

<p align="center"><img src="docs/images/all-repos.png" alt="The Your apps page after choosing All repositories: Guardian can't protect your app yet, four steps to fix it, and a Fix this on GitHub button." width="800"></p>

Right after you add a repo, Guardian looks at its recent builds. If the last one failed, your page says why. This first look only reads your builds. It doesn't start anything.

You don't need a terminal or anything installed. It all happens on GitHub and the Guardian website.

<p align="center"><img src="docs/images/home.png" alt="The Guardian home page with Check why my build failed and Protect my app buttons." width="800"></p>

## How it works

Every Sunday morning Guardian checks your fork.

- **If a build already ran**, Guardian watches it and does nothing else.
- **If a build is due**, Guardian starts one, turning the workflow back on first if GitHub turned it off. A build is due during the monthly build week, when the main project has updates your fork doesn't have yet, or when your last build is getting old.
- **If GitHub can't find a Mac**, Guardian keeps trying. GitHub most often has Macs free overnight US time, so that's when Guardian tries hardest, a few minutes apart, all night. In the day it tries a few more times, spread out.
- **If the build itself fails**, for example because a certificate expired, Guardian doesn't keep retrying. Someone has to fix it, so it emails you what went wrong and how to fix it.
- **If a LoopFollow build fails because its new identifiers aren't set up yet**, Guardian runs the Add Identifiers action for you, and keeps trying if GitHub has no Mac. Then it emails you the one step left: adding the App Group in your Apple Developer account.

If your app is close to expiring, Guardian doesn't wait for Sunday. It starts trying right away and keeps starting new rounds of tries until a build lands.

If your fork still has its own weekly schedule, Guardian gives that run a chance first and only steps in if it doesn't happen.

## Your apps page

Sign in with GitHub at [guardian.mkitchin.com](https://guardian.mkitchin.com) to see each app Guardian looks after for you:

- **Its status**: protected, building now, needs a look, or paused. If something needs you, it says what.
- **When your last TestFlight build was**, and about when it expires. TestFlight builds last 90 days.
- **Check now**. After a failed build it says **I fixed it, try again** and starts a new build.
- **Pause** and **Resume**.
- **Build as soon as possible**, for when you need a build now.

### Build as soon as possible

Manual builds often fail because GitHub has no Mac free. Press **Build as soon as possible** and Guardian takes it from there. It tries overnight US time, when Macs are most often free, one try after another. If the build doesn't land by morning, you get one email and Guardian tries again the next night, until it lands. You can press **Stop trying** at any time.

## Email alerts

Guardian emails you only when something needs you:

- a build failed,
- GitHub couldn't find a Mac after all the tries,
- a build has been stuck for hours,
- Guardian lost access to your repo,
- your app is getting close to expiring with no new build,
- Guardian ran Add Identifiers for you and one step is left, or it couldn't finish.

You get one email per problem, saying what happened and what to do. No repeat reminders. When Guardian had to start or restart a build for you and it reached TestFlight, you get one email saying so. You can also turn on a short note every Sunday saying all is well.

Emails come from `guardian@notify.mkitchin.com`. Your alert address is set on your Guardian page and used for all your apps. You can change it there at any time.

### When a build fails

Guardian reads the end of the build's log. The email tells you which step failed, the most likely reason, the error line from the log, and how to fix it. Your Guardian page shows the reason too.

It recognizes the errors listed in [TrioDocs](https://triodocs.org/install/build/browser/browser-build-errors/), [LoopDocs](https://loopkit.github.io/loopdocs/browser/bb-errors/) and the [LoopFollow docs](https://loopfollowdocs.org/build/lf-browser-build), plus the App Group step in the [Trio 1.1.0 release notes](https://github.com/nightscout/Trio/releases/tag/v1.1.0). The causes and fixes come from those pages.

| What the log shows | Most likely reason | From |
|---|---|---|
| `usernotifications.time-sensitive` entitlement | Time Sensitive Notifications is off for the Trio identifier (needed from Trio 0.8.4.3) | TrioDocs |
| The Trio App Group is missing from the watch identifiers | Trio 1.1.0's watch app needs the App Group on Trio Watch App and Trio Watch Complication | Trio 1.1.0 release notes |
| The Apple Watch app identifiers are not set up yet | The LoopFollow App Group is missing from the Watch identifiers (Guardian runs Add Identifiers for you) | LoopFollow docs |
| The Notification Service identifier is not set up yet | The LoopFollow App Group is missing from the Notification Service identifier (Guardian runs Add Identifiers for you) | LoopFollow docs |
| Multiple profiles found with the name | More than one provisioning profile with the same name; delete them all, expired ones too | LoopDocs |
| Reached the maximum number of available Distribution certificates | Apple's certificate limit is reached; revoke the Distribution certificates | LoopDocs |
| Couldn't decrypt the repo | `MATCH_PASSWORD` is wrong | LoopDocs |
| Error cloning certificates | `GH_PAT` needs the `workflow` scope | LoopDocs |
| `ENABLE_NUKE_CERTS` is not set to 'true' | The certificate expired and automatic renewal is off | LoopDocs |
| Fastlane Match could not use the Distribution certificate | The stored certificate is unusable; delete Match-Secrets | LoopDocs |
| No code signing identity found, `readonly` | The Distribution certificate expired or is invalid | LoopDocs |
| No profile for team ... matching 'match AppStore | `TEAMID` is wrong | LoopDocs |
| Could not find an app on App Store Connect | The app wasn't created, or `TEAMID` is wrong | LoopDocs |
| Provisioning profile "match AppStore ..." | The App Group is misspelled or missing from an identifier | LoopDocs |
| A new one cannot be created because you enabled `readonly` | The bundle ID was made with the wrong Team ID | LoopDocs |
| Asset validation failed, or could not download/upload from App Store Connect | The fork is out of date | LoopDocs |
| The bundle version must be higher | An intermittent TestFlight build number clash | LoopDocs |
| Could not install WWDR certificate | Apple timed out, or the developer account isn't in good standing | LoopDocs |
| Accept the latest developer program license agreement | Apple has a new agreement waiting to be accepted; the secrets are fine | Validate Secrets step |
| A `FASTLANE_*` secret reported as wrong | Often an unsigned Apple agreement or expired card, otherwise the secret | LoopDocs |
| A Validate secrets job failed | A secret is wrong; the run's annotation names it | LoopDocs |
| The build ran past GitHub's time limit | A slow GitHub Mac; nothing to fix, try again | GitHub |
| The run was cancelled before it finished | Cancelled by a person or a newer run | GitHub |

If Guardian doesn't recognize the error, the email still names the failed step, quotes the last error line, and links to the LoopDocs errors page.

## Your fork's own settings still apply

If you've turned off automatic updates or monthly builds in your fork, Guardian follows that:

| Variable in your fork | Value | What Guardian does |
|---|---|---|
| `SCHEDULED_BUILD` | `false` | Does not start the monthly build. |
| `SCHEDULED_SYNC` | `false` | Does not build just because the main project has updates. |

A build you start yourself always runs regardless of these.

## Privacy and access

Guardian never changes your code, files, branches or secrets, and never sees your Apple keys or your GitHub token. They stay in your fork's secrets.

Guardian is a GitHub App. You choose which repos it can see, and you can remove it at any time on GitHub under **Settings › Applications › Installed GitHub Apps**. It needs these permissions:

| Permission | Why |
|---|---|
| Actions: read and write | See your build runs, turn the build workflow back on, start a build, retry a build that never got a Mac, and run Add Identifiers when a LoopFollow build needs it. |
| Variables: read | Read `SCHEDULED_BUILD` and `SCHEDULED_SYNC` so Guardian follows your choices. |
| Metadata: read | Required by GitHub for every App. Lets Guardian see the repo's name and that it is a fork. |

Signing in only tells Guardian who you are and which repos you can reach through it. Guardian then discards GitHub's sign-in token.

## Questions and problems

Guardian is a free community project.

- **For questions or help,** tag [Matthew Kitchin](https://www.facebook.com/matthewkitchin) in any OS-AID Facebook group (Trio, Loop and others), or tag [@mk_3000_](https://discord.com/users/294478657194295298) in the app's Discord.
- **If something looks wrong with Guardian,** [open an issue](https://github.com/mkitchingh/os-aid-guardian/issues).
- **To stop using Guardian,** uninstall the app on GitHub. It loses access immediately.

For security and technical details, see [this page](docs/TECHNICAL.md).

## Want to help?

People often ask how they can give back. You can donate to the [Nightscout Foundation](https://donate.nightscoutfoundation.org/). Guardian and its developer aren't affiliated with the Nightscout Foundation.

## License

[MIT](LICENSE)
