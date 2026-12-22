// Plain explanations of the words Guardian's emails and pages use. An email
// explains only the words that appear in it; the full list is at /words.

export interface Word {
  term: string;
  match: RegExp; // how to spot the word in a message
  means: string;
}

export const WORDS: Word[] = [
  { term: "Fork", match: /\bforks?\b/i, means: "Your own copy of the app's code on GitHub. Builds run from your fork." },
  { term: "Actions", match: /\bActions\b/, means: "The tab at the top of your fork where GitHub runs the steps that build your app." },
  { term: "Workflow", match: /\bworkflows?\b/i, means: "A set of build steps in the Actions tab, such as \"4. Build Trio\". Each time it runs is called a run." },
  { term: "Secret", match: /\bsecrets?\b/i, means: "A saved value your fork uses during a build, like a password. You set secrets under Settings, then Secrets and variables, then Actions." },
  { term: "GH_PAT", match: /\bGH_PAT\b/, means: "The secret holding your GitHub personal access token. It lets the build reach your Match-Secrets repo and, with the workflow permission, update your fork." },
  { term: "TEAMID", match: /\bTEAMID\b/, means: "The secret holding your Apple Developer Team ID, a 10-character code shown in your Apple Developer account." },
  { term: "FASTLANE secrets", match: /\bFASTLANE_(ISSUER_ID|KEY_ID|KEY)\b|\bFASTLANE secret/, means: "FASTLANE_ISSUER_ID, FASTLANE_KEY_ID and FASTLANE_KEY: the App Store Connect API key that lets the build sign in to Apple for you." },
  { term: "MATCH_PASSWORD", match: /\bMATCH_PASSWORD\b/, means: "A password you made up when you first set up the build. It locks the certificates stored in your Match-Secrets repo." },
  { term: "Match-Secrets", match: /\bMatch-Secrets\b/, means: "A private repo on your GitHub account where the build keeps your Apple certificates, locked with MATCH_PASSWORD." },
  { term: "Identifier", match: /\bidentifiers?\b/i, means: "An app ID registered in your Apple Developer account, under Identifiers. Your app and its extensions, such as the watch app, each have one." },
  { term: "App Group", match: /\bApp Group\b/, means: "A setting that lets your app and its extensions share data. It's created once in your Apple Developer account and added to each identifier that needs it." },
  { term: "Certificate", match: /\bcertificates?\b/i, means: "Apple's proof that a build really comes from you. The Distribution certificate is the one builds use, and it lasts a year." },
  { term: "App Store Connect", match: /\bApp Store Connect\b/, means: "Apple's website for your apps. Your app has to be created there once before builds can upload to TestFlight." },
  { term: "TestFlight", match: /\bTestFlight\b/, means: "Apple's app for installing apps that aren't in the App Store. Each build you install from it works for 90 days." },
  { term: "Mac", match: /\bMacs?\b/, means: "GitHub builds iPhone apps on Mac computers it lends out. When they're all busy, a build waits or never starts. That's a GitHub problem, not yours." },
];

// The words a message uses, in list order.
export function wordsIn(text: string): Word[] {
  return WORDS.filter((w) => w.match.test(text));
}
