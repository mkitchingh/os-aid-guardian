import type { AllReposInstall } from "./session";
import { WORDS } from "./words";
import { esc } from "./html";
import { ICON_LINKS } from "./icons";
import { appByKey } from "./apps";
import { BUILD_ON_CHECK } from "./outcomes";
import type { Progress } from "./rules";
import { DAY } from "./time";
import { APP_GROUP_HELP, SETUP_ORDER, SETUP_STEPS } from "./setup";
import type { SetupStep } from "./state";
import { TESTFLIGHT_DAYS } from "./decide";
import { settings } from "./settings";

// Who sends the link that confirms an alert address.
const ses = () => settings().emailProvider === "ses";
const linkFrom = () => (ses() ? "Guardian" : "Cloudflare, which runs Guardian,");

// Public and signed-in pages, in the look of the approved mockup. Server
// rendered, no framework. Times are sent as ISO and shown in the reader's own
// time zone by a few lines of script, with US Eastern as the fallback text.


const SHIELD = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#1F5FBF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"></path><path d="M9 12l2 2 4-4"></path></svg>`;
const GITHUB = `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 00-3.2 19.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.5-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.5 2.4 1.1 2.9.8.1-.6.4-1.1.7-1.3-2.2-.3-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.8 1a9.6 9.6 0 015 0c1.9-1.3 2.8-1 2.8-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.4 4.7-4.6 5 .4.3.7.9.7 1.9V21c0 .3.2.6.7.5A10 10 0 0012 2z"></path></svg>`;

const CSS = `
*{box-sizing:border-box}body{margin:0;background:#F7F8FA;color:#14181F;font:16px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:#1F5FBF}a:hover{color:#174A96}
.wrap{max-width:1040px;margin:0 auto;padding:0 32px}
header.top{display:flex;flex-wrap:wrap;gap:0 16px;align-items:center;justify-content:space-between;padding:12px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;color:#14181F;text-decoration:none}
.muted{color:#4A5361}
.card{background:#fff;border:1px solid #E2E6EC;border-radius:16px;padding:24px 28px}
.card.warn{background:#FFF8EF;border-color:#F1C99A}
.card.warn a{color:#8A3F06}
.row{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
.dot{width:12px;height:12px;border-radius:50%;flex:none;display:inline-block}
h1{letter-spacing:-0.02em}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px;padding:16px 0;border-top:1px solid #EDF0F4;border-bottom:1px solid #EDF0F4}
.warn .facts{border-color:#F3DDC2}
.facts .k{font-size:13px;color:#4A5361}.warn .facts .k{color:#5C4630}
.facts .v{font-size:17px;font-weight:600;margin-top:4px}
.btns{display:flex;flex-wrap:wrap;gap:12px;margin-top:18px}
.btns form{margin:0}
button,.btn{font:inherit;font-size:15px;padding:10px 18px;min-height:44px;border-radius:10px;border:1px solid #C5CCD6;background:#fff;color:#3C4450;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center}
button.primary{border-color:#14181F;color:#14181F;font-weight:600}
button:disabled{color:#666;border-color:#bbb;cursor:wait}
button.link{display:inline;border:0;padding:0;min-height:0;background:none;color:#1F5FBF;text-decoration:underline;font-size:inherit}
.cta{display:inline-flex;align-items:center;gap:10px;background:#14181F;color:#fff;text-decoration:none;font-weight:600;font-size:17px;padding:14px 24px;border-radius:10px;min-height:48px}
.cta:hover{color:#fff;background:#2A313C}
.cta.off{background:#5B6470;cursor:default}
.cta.alt{background:#fff;color:#14181F;border:1px solid #C5CCD6}.cta.alt:hover{background:#F3F5F8;color:#14181F}
.cta.go{background:#1A7F37}.cta.go:hover{background:#116329}
details.sched{margin-top:16px;border-top:1px solid #EDF0F4;padding-top:14px}.warn details.sched{border-color:#F3DDC2}
details.sched summary{cursor:pointer;font-weight:600;font-size:15px;color:#1F5FBF;min-height:32px}
.sched .f{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:10px}
.hint{font-size:14px;color:#4A5361;margin:10px 0 0}
.alerts{background:#fff;border:1px solid #DDE1E7;border-radius:14px;padding:18px 20px;margin:0 0 24px}
.alerts.nomail{background:#FFF8EF;border-color:#F1C99A}.alerts.nomail details.sched{border-color:#F3DDC2}
.alerts .f{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px}
.alerts input[type=email]{font:inherit;font-size:16px;padding:9px 12px;border:1px solid #C5CCD6;border-radius:10px;min-height:44px;flex:1 1 240px;max-width:360px}
.welcome{background:#EEF6F1;border:1px solid #B7DCC5;border-radius:14px;padding:18px 20px;margin:0 0 24px}
.notice{background:#F3F6FF;border:1px solid #C9D6FF;padding:12px 16px;border-radius:10px;margin:0 0 20px}
.grid3{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:20px}
@media (max-width:600px){.wrap{padding:0 18px}header.top{padding:8px 0}.card{padding:20px}h1{font-size:30px!important}}
footer.bottom{border-top:1px solid #E2E6EC;padding:24px 32px;text-align:center;font-size:14px;color:#4A5361;margin-top:72px}
`;

const LOCAL_TIMES = `<script>
document.querySelectorAll("time[datetime]").forEach(function(t){
  var d=new Date(t.getAttribute("datetime"));if(isNaN(d))return;
  var o=t.dataset.f==="date"?{weekday:"short",month:"short",day:"numeric"}:t.dataset.f==="time"?{hour:"numeric",minute:"2-digit"}:{weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"};
  t.textContent=d.toLocaleString(undefined,o);
});
document.querySelectorAll("form[data-busy]").forEach(function(f){
  f.addEventListener("submit",function(){var b=f.querySelector("button");b.disabled=true;b.textContent=f.dataset.busy;});
});
</script>`;

// Visit counts in GoatCounter, on the same site as Matthew's other pages.
// Paths get a /guardian prefix and never include the query string. No cookies.
const STATS = `<script>window.goatcounter={path:function(){return "/guardian"+location.pathname}};</script>
<script data-goatcounter="https://mkitchin.goatcounter.com/count" async src="https://gc.zgo.at/count.js"></script>`;

export function layout(title: string, body: string, signedIn: string | null): Response {
  const right = signedIn
    ? `<div style="display:flex;align-items:center;gap:16px;font-size:15px" class="muted"><span>${esc(signedIn)}</span><a href="/auth/logout" style="padding:10px 4px">Sign out</a></div>`
    : `<a href="/auth/login" style="font-size:15px;font-weight:500;text-decoration:none;padding:10px 4px">Sign in</a>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${ICON_LINKS}<style>${CSS}</style></head><body>
<div class="wrap"><header class="top"><a class="brand" href="/">${SHIELD}OS-AID Guardian</a><div style="display:flex;align-items:center;gap:20px"><a href="/help" style="font-size:15px;font-weight:600;text-decoration:none;padding:10px 4px">FAQ &amp; Troubleshooting</a>${right}</div></header></div>
${body}
<footer class="bottom">A free community service. <a href="/help">FAQ &amp; Troubleshooting</a> · <a href="https://github.com/mkitchingh/os-aid-guardian">About</a> · <a href="https://github.com/mkitchingh/os-aid-guardian/issues">Report a problem</a><br>Questions? Tag <a href="https://www.facebook.com/matthewkitchin">Matthew Kitchin</a> in any OS-AID Facebook group (Trio, Loop and others), or tag <a href="https://discord.com/users/294478657194295298">@mk_3000_</a> in the app's Discord.<br>Want to give back? Donate to the <a href="https://donate.nightscoutfoundation.org/">Nightscout Foundation</a>. Guardian and its developer aren't affiliated with the Nightscout Foundation, but people often ask how they can help.</footer>
${LOCAL_TIMES}${STATS}</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const t = (ms: number, f: "date" | "datetime" | "time") => {
  const fallback = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    ...(f === "time" ? {} : { weekday: "short", month: "short", day: "numeric" }),
    ...(f !== "date" ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } : {}),
  }).format(ms);
  return `<time datetime="${new Date(ms).toISOString()}" data-f="${f}">${esc(fallback)}</time>`;
};

// ---------- Home ----------

export const INSTALL_URL = "https://github.com/apps/os-aid-guardian/installations/new";

export function homePage(opts: { signupOpen: boolean; signedIn: string | null; notice: string | null }): Response {
  const cta = opts.signupOpen
    ? `<a class="cta go" href="/start" data-goatcounter-click="guardian-setup-click" data-goatcounter-title="Clicked Protect my app">Protect my app</a><a class="cta alt" href="/check" data-goatcounter-click="guardian-check-click" data-goatcounter-title="Clicked Check why my build failed">${GITHUB}Check why my build failed</a><span class="muted" style="font-size:15px;flex-basis:100%">Free. Nothing to type: pick your fork on GitHub and Guardian shows you what's wrong. Checking changes nothing. Already set up? <a href="/auth/login">Sign in</a>.</span>`
    : `<span class="cta off">${GITHUB}Signup opening soon</span><span class="muted" style="font-size:15px">Free. Already set up? <a href="/auth/login">Sign in</a>.</span>`;
  const body = `<main class="wrap" style="padding-top:12px">
${opts.notice ? `<p class="notice">${esc(opts.notice)}</p>` : ""}
<p role="note" style="margin:0 0 24px;padding:12px 16px;border:1px solid #E9C95B;border-radius:12px;background:#FFF6D6;font-size:17px"><strong>Guardian is a companion to OS-AID apps built with GitHub Browser Build.</strong> It doesn't work with apps you build with Xcode Cloud or Xcode. <a href="/help">Switching to Xcode Cloud?</a></p>
<section style="display:flex;flex-wrap:wrap;gap:32px 48px;align-items:flex-start">
  <div style="flex:1 1 460px;min-width:0">
    <h1 style="margin:0 0 20px;font-size:48px;line-height:1.1">Keep your DIY diabetes app from expiring.</h1>
    <p style="margin:0 0 12px;font-size:20px;font-weight:600">For Trio, Loop, LoopFollow and LoopCaregiver built with GitHub Browser Build.</p>
    <p class="muted" style="margin:0 0 28px;font-size:20px">Guardian checks your fork every week and starts a Browser Build when one is due, so you get a new TestFlight build before the old one expires. As of Trio 1.1.0, automatic builds have been removed, and GitHub often turns off the automatic build in older versions and in Loop.</p>
    <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center">${cta}</div>
    <p style="margin:20px 0 0;font-size:16px"><a href="https://youtu.be/HIBHQzwIcD8" target="_blank" rel="noopener" data-goatcounter-click="guardian-video-click" data-goatcounter-title="Clicked walkthrough video">Watch how it works in a 2 minute video</a></p>
    <p style="margin:10px 0 0;font-size:16px"><a href="/help" style="font-weight:600" data-goatcounter-click="guardian-faq-click" data-goatcounter-title="Clicked FAQ">FAQ &amp; Troubleshooting</a></p>
  </div>
  <div class="card" style="flex:1 1 380px;min-width:0">
    <p class="muted" style="margin:0 0 16px;font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase">What you will see</p>
    <div style="display:flex;gap:12px;align-items:flex-start;padding:16px;border-radius:12px;background:#EEF6F1">
      <span class="dot" style="background:#1E7A46;width:10px;height:10px;margin-top:7px"></span>
      <div><div style="font-weight:600;font-size:17px">Trio is protected</div><div style="font-size:15px;color:#3C4450;margin-top:4px">Last TestFlight build Dec 13. Good until about Mar 13. Next check Sunday morning.</div></div>
    </div>
    <div style="display:flex;gap:12px;align-items:flex-start;padding:16px;border-radius:12px;background:#EEF6F1;margin-top:12px">
      <span class="dot" style="background:#1E7A46;width:10px;height:10px;margin-top:7px"></span>
      <div><div style="font-weight:600;font-size:17px">LoopFollow is protected</div><div style="font-size:15px;color:#3C4450;margin-top:4px">Last TestFlight build Dec 6. Good until about Mar 6. Next check Sunday morning.</div></div>
    </div>
    <p class="muted" style="margin:16px 0 0;font-size:15px">Each app shows a short status. If something needs you, it says what.</p>
  </div>
</section>
<section style="margin-top:72px"><h2 style="margin:0 0 24px;font-size:28px">How it works</h2>
<div class="grid3">
  <div class="card"><div style="font-size:14px;font-weight:700;color:#1F5FBF">1</div><h3 style="margin:8px 0;font-size:19px">Install on GitHub</h3><p class="muted" style="margin:0">On GitHub's first screen, pick the account your fork is in. If your fork's address is github.com/my-org/Trio, pick my-org, not your own name. Then choose <strong>Only select repositories</strong> and pick your apps. You can pick more than one. Don't choose All repositories.</p><img src="/img/faq-github-only-select.webp" alt="GitHub's repository choice with Only select repositories picked" width="590" height="270" loading="lazy" style="display:block;max-width:100%;height:auto;margin:12px 0 0;border:1px solid #E2E6EC;border-radius:10px"></div>
  <div class="card"><div style="font-size:14px;font-weight:700;color:#1F5FBF">2</div><h3 style="margin:8px 0;font-size:19px">Guardian checks once a week</h3><p class="muted" style="margin:0">Every Sunday morning it checks your fork. If there's an update, it's the monthly build week, or your last build is getting old, it starts a build.</p></div>
  <div class="card"><div style="font-size:14px;font-weight:700;color:#1F5FBF">3</div><h3 style="margin:8px 0;font-size:19px">Email when it matters</h3><p class="muted" style="margin:0">You get an email if a build needs fixing, your app is about to expire, or Guardian had to start a build for you.</p></div>
</div></section>
<section style="margin-top:56px;display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:20px">
  <div class="card"><h2 style="margin:0 0 12px;font-size:20px">Guardian never</h2><ul style="margin:0;padding-left:20px;line-height:1.7;color:#3C4450"><li>changes your code, files or settings</li><li>sees your Apple keys or GitHub token</li><li>runs builds you didn't need</li></ul></div>
  <div class="card"><h2 style="margin:0 0 12px;font-size:20px">Works with</h2><p style="margin:0 0 8px;color:#3C4450">Your own fork of Trio, Loop, LoopFollow or LoopCaregiver, built with GitHub Actions (Browser Build).</p><p class="muted" style="margin:0;font-size:15px"><a href="https://github.com/mkitchingh/os-aid-guardian">How it works in detail</a> · <a href="/help">FAQ &amp; Troubleshooting</a></p></div>
</section>
<section style="margin-top:56px"><div class="card"><h2 style="margin:0 0 12px;font-size:20px">Why I built this tool</h2><p style="margin:0;color:#3C4450;line-height:1.6">My daughter uses Trio. It is her second round with a DIY system, and I wanted her to own it this time. The one issue she couldn't really overcome was GitHub resources rarely being available. It got much worse when GitHub started aggressively disabling workflows for Trio (Loop too). I first built a one-off system to take care of this for her. It worked well. As I saw others in the community suffering the same issue, I wanted to give back.</p></div></section></main>`;
  return layout("OS-AID Guardian", body, opts.signedIn);
}

// ---------- Words ----------

export function wordsPage(signedIn: string | null): Response {
  const body = `<main class="wrap" style="padding-top:16px;max-width:760px">
<h1 style="margin:0 0 12px;font-size:36px">What these words mean</h1>
<p class="muted" style="margin:0 0 28px;font-size:18px">Words you'll see in Guardian's emails and on your apps page.</p>
<div class="card">${WORDS.map((w) => `<h2 style="margin:0 0 6px;font-size:18px">${esc(w.term)}</h2><p style="margin:0 0 20px;color:#3C4450">${esc(w.means)}</p>`).join("")}</div>
</main>`;
  return layout("What these words mean · OS-AID Guardian", body, signedIn);
}

// ---------- Help ----------

// Each answer is a sentence or two, or a few steps. Plain HTML, written here.
const HELP: { q: string; a: string }[] = [
  { q: "I just signed up. Is Guardian doing anything?", a: "<p>Open your Guardian page. It shows if a build is running, waiting for a Mac, or not due yet.</p><p>If your app expires in about 10 days or less, Guardian starts a build right away. Otherwise it waits until a build is due. See <strong>When does Guardian start a build?</strong> below.</p>" },
  { q: 'My page says "waiting for a Mac." Is something wrong?', a: `<p>No. GitHub is busy and hasn't given your build a Mac yet. Guardian keeps trying, mostly overnight US time when Macs are free. You don't need to do anything.</p><p>On GitHub, a build that never got a Mac looks like this:</p><img src="/img/faq-github-too-busy.webp" alt="GitHub saying it was too busy to run the build" width="714" height="239" loading="lazy" class="shot">` },
  {
    q: "Does Guardian work with Xcode Cloud or Xcode?",
    a: '<p>No. Guardian is a companion to OS-AID apps built with GitHub Browser Build. It doesn\'t work with apps you build with Xcode Cloud or Xcode.</p><p>Switching an app to Xcode Cloud? Press <strong>Pause</strong> on your Guardian page for that app first. Guardian then leaves it alone: it won\'t start builds or turn the GitHub build back on.</p><p>Not using Guardian for that app anymore? You can <a href="https://github.com/settings/installations">remove it from Guardian on GitHub</a> instead.</p><p>If you leave Guardian on, it turns the GitHub build back on and the two builds clash.</p><p>Going back to browser build later? Press <strong>Resume</strong> on your Guardian page.</p>',
  },
  {
    q: "GitHub says my build workflow is disabled.",
    a: `<p>That's normal. GitHub keeps turning build workflows off on its own. That's one of the main reasons Guardian exists. GitHub may say it was disabled manually, even though you didn't do it. You don't need to turn it back on. Guardian turns it on each time it starts a build, so it may show as disabled again between builds.</p><img src="/img/faq-github-disabled.webp" alt="GitHub saying a build workflow was disabled" width="682" height="148" loading="lazy" class="shot">`,
  },
  {
    q: "Where do I see what's happening?",
    a: `<p>Your Guardian page shows the latest: if a build is running or waiting for a Mac, when Guardian tries next, and when your app stops working.</p><img src="/img/faq-guardian-page.webp" alt="A sample Guardian page for an app waiting for a Mac" width="656" height="633" loading="lazy" class="shot"><p>You can still see your builds on GitHub, in your fork's Actions tab. When GitHub has no Mac, Guardian restarts the same build instead of starting a new one, so GitHub lists it once. Open it to see every try.</p>`,
  },
  { q: "Can I still start builds on GitHub?", a: "<p>Yes. You can still run any workflow on GitHub yourself, the same as before.</p><p>If your page says Guardian is already trying a build, let it. Starting another one doesn't get you a Mac sooner. It just puts a second build in line.</p>" },
  { q: "I'm building for the first time. Can Guardian help?", a: '<p>Guardian keeps an app that already builds running. If you\'re stuck on first-time setup steps like Add Identifiers because GitHub has no Mac, tag <a href="https://www.facebook.com/matthewkitchin">Matthew Kitchin</a> and he can turn on setup help for your app.</p>' },
  { q: "When does Guardian start a build?", a: "<p>Every Sunday morning Guardian checks your fork. It starts a build if:</p><ul><li>there's a new version of your app, or</li><li>it's the monthly build week (the Sunday between the 8th and the 14th), or</li><li>your last TestFlight build is more than about a month old.</li></ul><p>If your app expires in about 10 days or less, Guardian doesn't wait for Sunday. It starts a build right away.</p>" },
  { q: 'How does "Build as soon as possible" work?', a: "<ol><li>Press <strong>Build as soon as possible</strong> on your app.</li><li>Guardian starts trying tonight, overnight US time, when GitHub has the most Macs free. It keeps restarting the build until it gets one.</li><li>No Mac all night? Guardian emails you in the morning and tries again the next night, for up to two weeks.</li><li>When the build lands in TestFlight, or fails and needs a fix, Guardian stops and emails you.</li></ol>" },
  { q: "What is holiday mode?", a: "<p>On days GitHub is usually quiet, like major holidays, Guardian turns on holiday mode. It tries builds all day instead of only overnight, so builds can land sooner. It turns off on its own afterward.</p>" },
  { q: "My build failed. What do I do?", a: "<ol><li>Open your Guardian page or the email Guardian sent. It says why the build failed and how to fix it.</li><li>Fix it.</li><li>Press <strong>I fixed it, try again</strong>.</li></ol>" },
  { q: "I didn't get an email from Guardian.", a: "<ol><li>Check your spam folder.</li><li>Make sure you clicked the link in {CONFIRMER}'s email. It confirms your address.</li><li>On your Guardian page, check the address. Press <strong>Use a different email</strong> to change it.</li></ol>" },
  { q: 'My page says "Guardian can\'t protect your app yet."', a: `<p>You picked "All repositories" on GitHub. Press <strong>Fix this on GitHub</strong>, choose <strong>Only select repositories</strong>, pick your apps, and press Save.</p><img src="/img/faq-github-only-select.webp" alt="GitHub's repository choice with Only select repositories picked" width="590" height="270" loading="lazy" class="shot">` },
  { q: "Can Guardian protect more than one app?", a: "<p>Yes. On GitHub, pick every app you want protected, like Trio, LoopWorkspace and LoopFollow.</p><p>To add one later:</p><ol><li>Press <strong>Add it on GitHub</strong> at the bottom of your page.</li><li>Pick the account your app is in.</li><li>Add the app and press Save.</li></ol>" },
  { q: "My page says protection is paused.", a: "<p>If there's a <strong>Resume</strong> button, press it. If not, Guardian paused it because there's no alert email. Add one at the top of the page, and protection starts again right away.</p>" },
  { q: "My app isn't on my page.", a: "<p>You probably picked a different account on GitHub. If your app is at github.com/my-org/Trio, Guardian has to be installed on my-org. Press <strong>Add it on GitHub</strong> at the bottom of your page and pick that account.</p>" },
  { q: "I got a LoopFollow email saying one step is left.", a: "<p>Guardian ran Add Identifiers for you. Now add the LoopFollow App Group to the identifiers the email names, on developer.apple.com, then run the build again.</p>" },
  {
    q: "Does Guardian change my repo or see my keys?",
    a: "<p>No. Guardian never changes your code, files or data, and never sees your Apple keys or GitHub token. All it does is start your build workflows, and turn them back on when GitHub turns them off. A failed build is fixed the same way as always.</p>",
  },
  { q: "How do I stop using Guardian?", a: '<p><a href="https://github.com/settings/installations">Uninstall it on GitHub</a>. It loses access right away.</p>' },
  { q: "Still stuck?", a: '<p>Tag <a href="https://www.facebook.com/matthewkitchin">Matthew Kitchin</a> in any OS-AID Facebook group, or tag <a href="https://discord.com/users/294478657194295298">@mk_3000_</a> in the app\'s Discord.</p>' },
];

// common: the build errors Guardian has seen most lately, most first.
export function helpPage(signedIn: string | null, common: { cause: string; fix: string[] }[] = []): Response {
  const item = (q: string, a: string) => `<h2 style="margin:0 0 6px;font-size:18px">${esc(q)}</h2><div style="margin:0 0 22px;color:#3C4450">${a}</div>`;
  const errors = common.length
    ? `<h2 style="margin:36px 0 8px;font-size:24px">Common build errors</h2>
<p class="muted" style="margin:0 0 16px">The errors Guardian has seen most in the last few months, and how to fix them. Your Guardian page and email tell you which one you have.</p>
<div class="card">${common.map((c) => item(c.cause, `<ol>${c.fix.map((x) => `<li>${linkify(esc(x))}</li>`).join("")}</ol>`)).join("\n")}</div>`
    : "";
  const body = `<style>.help .card p{margin:0}.help .card ol,.help .card ul{margin:0;padding-left:22px}.help .card p+ul,.help .card ul+p,.help .card p+p{margin-top:8px}.help .shot{display:block;max-width:100%;height:auto;margin:12px 0;border:1px solid #E2E6EC;border-radius:10px}</style>
<main class="wrap help" style="padding-top:16px;max-width:760px">
<h1 style="margin:0 0 28px;font-size:36px">FAQ &amp; Troubleshooting</h1>
<div class="card">${HELP.map((h) => item(h.q, h.a.replace("{CONFIRMER}", ses() ? "Guardian" : "Cloudflare"))).join("\n")}</div>
${errors}
</main>`;
  return layout("FAQ & Troubleshooting · OS-AID Guardian", body, signedIn);
}

// ---------- Your apps ----------

export interface RepoRow {
  repo_id: number;
  full_name: string;
  app: string;
  status: string;
  mode: string;
  next_check_at: number | null;
  last_check_at: number | null;
  last_upload_at: number | null;
  last_outcome: string | null;
  failure_cause?: string | null;
  run_url?: string | null;
  scheduled_at?: number | null;
  notify_email?: string | null;
  notify_pending?: string | null;
  progress?: string | null; // JSON Progress while a build is under way
  no_schedule?: number | null; // 1: the fork's build workflow has no schedule
  auto_builds?: number | null; // 0: the person turned off builds Guardian starts
  sync_blocked?: number | null; // 1: the last update build didn't bring the fork up to date
  token_no_workflow?: number | null; // 1: the last build log said GH_PAT lacks the workflow permission
  weekly_note?: number | null; // 1: the person asked for the Sunday note
  asap_since?: number | null; // the person asked for a build as soon as possible, at this time
  asap_next?: number | null; // when its next try starts
  asap_nights?: number | null; // nights that ended without a Mac
  check_only?: number | null; // 1: signed up to check; Guardian changes nothing until they turn on protection
  failure_fix?: string | null; // JSON: steps to fix the last failed build
  failure_excerpt?: string | null; // the error line from that build's log
  enrolled_at?: number | null;
  last_no_mac?: number | null; // the latest finished build never got a Mac
  waiting_mac?: number | null; // 1: a build is under way but GitHub hasn't given it a Mac yet
  email_due_at?: number | null; // protection pauses then if there's still no alert address
  email_paused?: number | null; // 1: paused because none came in time
  setup?: string | null; // JSON SetupView: first-time setup help, when the admin turned it on
  activity?: { at: number; detail: string; run_url: string | null }[];
}

export const PROBLEMS: Record<string, string> = {
  build_failed: "The last build failed. This usually means your Apple certificates or secrets need fixing.",
  runner_retries_exhausted: "GitHub could not find a Mac to build on, even after several tries. Guardian will try again at the next check. If you need a build sooner, press Build as soon as possible and Guardian will keep trying overnight until it lands.",
  asap_gave_up: "GitHub didn't have a Mac free on any night for two weeks, so Guardian stopped trying the build you asked for. Press Build as soon as possible to start again.",
  stuck: "A build has been running for more than 10 hours. It may need to be cancelled on GitHub.",
  dispatch_unconfirmed: "Guardian asked GitHub to start a build but could not confirm it began. Check the Actions tab on GitHub.",
  access_lost: "Guardian lost access to this repo. Make sure the GitHub App is still installed on it.",
  github_refused: "GitHub isn't letting Guardian turn on or start your build in this repo. Guardian will try again at the next weekly check.",
  repo_changed: "The repo was renamed, archived or disabled.",
  expiry_warning: "Your TestFlight build expires soon and no new build has landed.",
  config: "Guardian does not recognize this app.",
  expiring_retrying: "Your app expires soon and GitHub hasn't had a Mac free. Guardian keeps starting new tries, a round every few hours at most, until a build lands.",
};

// The next Sunday that falls on the 8th to the 14th: when forks do their monthly build.
export function nextMonthlySunday(now: number): number {
  const d = new Date(now);
  d.setUTCHours(12, 0, 0, 0);
  for (let i = 0; i < 70; i++) {
    const x = new Date(d.getTime() + i * DAY);
    if (x.getUTCDay() === 0 && x.getUTCDate() >= 8 && x.getUTCDate() <= 14) return x.getTime();
  }
  return d.getTime();
}

// When the app stops opening. Once that has passed, say it stopped.
function worksUntil(expires: number | null, now: number, unknown: string): string {
  if (!expires) return `<div><div class="k">App works until about</div><div class="v">${unknown}</div></div>`;
  const days = Math.floor((expires - now) / DAY);
  if (days < 0) return `<div><div class="k">App stopped working about</div><div class="v">${t(expires, "date")} (${-days === 1 ? "1 day" : `${-days} days`} ago)</div></div>`;
  return `<div><div class="k">App works until about</div><div class="v">${t(expires, "date")} (${days === 1 ? "1 day" : `${days} days`})</div></div>`;
}

// A build that got no Mac says nothing about the setup. "Not a problem with your
// setup" is only true when the last build that did get a Mac didn't fail.
const NO_MAC_OUTCOMES = new Set(["runner_retries_exhausted", "expiring_retrying", "asap_gave_up"]);
function busyWhy(r: RepoRow): string {
  return r.failure_cause
    ? `That's GitHub being busy. Your last build that did get a Mac failed, though. Most likely: ${esc(r.failure_cause)}`
    : "That's GitHub being busy, not a problem with your setup.";
}
function earlierFailed(r: RepoRow): string {
  return r.failure_cause ? ` Your last build that did get a Mac failed, though. Most likely: ${esc(r.failure_cause)}` : "";
}

export function cardModel(r: RepoRow, now: number) {
  const app = appByKey(r.app)?.name ?? r.app;
  const expires = r.last_upload_at ? r.last_upload_at + TESTFLIGHT_DAYS * DAY : null;
  const daysLeft = expires ? Math.max(0, Math.floor((expires - now) / DAY)) : null;
  let tone: "ok" | "busy" | "warn" | "paused" = "ok";
  let headline = `${app} is protected`;
  let sentence = r.next_check_at ? `Nothing to do. Guardian checks again ${t(r.next_check_at, "datetime")}.` : "Nothing to do.";
  if (r.status === "building") {
    tone = "busy";
    let p: Progress | null = null;
    try {
      p = r.progress ? (JSON.parse(r.progress) as Progress) : null;
    } catch {
      p = null;
    }
    if (p?.state === "waiting_retry" && p.retryAt) {
      headline = `${app} is waiting for a Mac`;
      sentence =
        `Attempt ${p.attempt} didn't get a Mac from GitHub. ${busyWhy(r)} ` +
        `Guardian tries again at ${t(p.retryAt, "time")} (attempt ${p.attempt + 1} of ${p.attempts})` +
        (p.giveUpBy ? ` and keeps trying until about ${t(p.giveUpBy, "time")}.` : ".") +
        (r.run_url ? ` <a href="${esc(r.run_url)}" target="_blank" rel="noopener">See the last attempt</a>` : "");
    } else if (r.waiting_mac) {
      headline = `${app} is waiting for a Mac`;
      const watch = r.run_url ? ` <a href="${esc(r.run_url)}" target="_blank" rel="noopener">Watch it on GitHub</a>` : "";
      sentence = r.asap_since
        ? `Guardian is working on the build you asked for, but GitHub hasn't given it a Mac yet. ${busyWhy(r)} When a try doesn't get one, Guardian starts the next a few minutes later and keeps going until one does.${watch}`
        : `${p && p.attempt > 1 ? `Attempt ${p.attempt} of ${p.attempts}` : "Your build"} is waiting for GitHub to give it a Mac. ${busyWhy(r)} Once it gets one, a full build takes about 30 to 40 minutes.${watch}`;
    } else if (r.asap_since) {
      headline = `${app} is building now`;
      sentence = `Guardian is working on the build you asked for. Each try waits for GitHub to free up a Mac. When one doesn't get a Mac, Guardian starts the next a few minutes later, through the night.${r.run_url ? ` <a href="${esc(r.run_url)}" target="_blank" rel="noopener">Watch it on GitHub</a>` : ""}`;
    } else {
      headline = `${app} is building now`;
      const which = p && p.attempt > 1 ? `Attempt ${p.attempt} of ${p.attempts} is running` : "A build is running";
      sentence = `${which} and Guardian is watching it. A full build takes about 30 to 40 minutes once it has a Mac.${r.run_url ? ` <a href="${esc(r.run_url)}" target="_blank" rel="noopener">Watch it on GitHub</a>` : ""}`;
    }
  } else if (r.status === "attention") {
    tone = "warn";
    headline = `${app} needs a look`;
    const cause = r.last_outcome === "build_failed" && r.failure_cause ? `The last build failed. Most likely: ${r.failure_cause} The alert email has the steps to fix it.` : null;
    sentence = esc(cause ?? PROBLEMS[r.last_outcome ?? ""] ?? "Something needs checking. See the latest run on GitHub.") +
      (NO_MAC_OUTCOMES.has(r.last_outcome ?? "") ? earlierFailed(r) : "") +
      (r.run_url ? ` <a href="${esc(r.run_url)}" target="_blank" rel="noopener">See it on GitHub</a>` : "") +
      ` <a href="/words">What do these words mean?</a>`;
  } else if (r.status === "protected" && !r.last_upload_at) {
    tone = "warn";
    headline = `${app} hasn't been built yet`;
    sentence = `Guardian hasn't found a build of this fork on TestFlight yet. If you're still setting it up, finish the four steps in your fork's Actions tab: 1. Validate Secrets, 2. Add Identifiers, 3. Create Certificates, then 4. Build ${esc(app)}. Once a build reaches TestFlight, Guardian keeps it from expiring.`;
  } else if (r.status === "paused") {
    tone = "paused";
    headline = `${app} protection is paused`;
    sentence = r.email_paused ? "Paused until you add an alert email." : "Guardian is not checking this app until you resume it.";
  }
  if (r.asap_since && r.asap_next && tone !== "paused" && r.status !== "building") {
    if (tone === "ok") {
      tone = "busy";
      headline = `${app} build is coming up`;
      sentence = "";
    } else sentence += " ";
    sentence += `Guardian starts the build you asked for ${t(r.asap_next, "datetime")}${r.asap_nights ? ", after no Mac came free last night" : ""}. It keeps trying through the night, and every night after, until the build lands.`;
  }
  return { app, headline, sentence, tone, expires, daysLeft };
}

// What Guardian has done on this build so far, newest first.
function activityList(r: RepoRow): string {
  if (!r.activity?.length || (r.status !== "building" && r.status !== "attention")) return "";
  const items = r.activity
    .map((e) => `<li><span class="muted">${t(e.at, "time")}</span> ${esc(e.detail)}${e.run_url ? ` <a href="${esc(e.run_url)}" target="_blank" rel="noopener">run</a>` : ""}</li>`)
    .join("");
  return `<details class="sched" style="margin:-8px 0 16px"><summary>What Guardian has done</summary><ul style="margin:10px 0 0;padding-left:20px;font-size:15px;line-height:1.7">${items}</ul></details>`;
}

// For a fork whose build workflow has no schedule: say that Guardian starts
// the builds, with a way to turn that off (or back on).
function noScheduleNote(r: RepoRow, app: string, tone: string): string {
  if (!r.no_schedule || tone === "paused") return "";
  const off = r.auto_builds === 0;
  const text = off
    ? "Automatic builds are off. Guardian will still email you before your app expires."
    : `Your ${esc(app)} version doesn't start builds on its own, so Guardian checks every Sunday morning and starts a build when one is due.`;
  const path = off ? "autobuild-on" : "autobuild-off";
  const label = off ? "Turn on" : "Turn off";
  return `<form method="post" action="/apps/${r.repo_id}/${path}" class="note" style="margin:-8px 0 20px;font-size:15px;color:#3C4450">${text} <button class="link">${label}</button></form>`;
}

// Makes the https links in already-escaped text clickable.
function linkify(escaped: string): string {
  return escaped.replace(/https:\/\/[^\s<]+[^\s<.,;:)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}

// A repo signed up through "Check why my build failed": what Guardian found,
// then the offer to turn on protection. Nothing here changes anything on GitHub.
export function checkCard(r: RepoRow, now: number): string {
  const app = appByKey(r.app)?.name ?? r.app;
  const expires = r.last_upload_at ? r.last_upload_at + TESTFLIGHT_DAYS * DAY : null;
  let fix: string[] = [];
  try {
    fix = r.failure_fix ? (JSON.parse(r.failure_fix) as string[]) : [];
  } catch {
    fix = [];
  }
  let warn = true;
  let headline: string;
  let text: string;
  if (r.status === "attention" && r.last_outcome === "build_failed") {
    headline = `Why your last ${app} build failed`;
    text = r.failure_cause
      ? `${r.last_no_mac ? "Your latest build didn't get a Mac from GitHub, but the one before it did, and it failed. " : ""}Most likely: ${esc(r.failure_cause)}`
      : "Your last build failed, but Guardian couldn't tell why from the build log. Open the run on GitHub to see the error.";
  } else if (r.status === "attention") {
    headline = `${app} needs a look`;
    text = esc(PROBLEMS[r.last_outcome ?? ""] ?? "Something needs checking. See the latest run on GitHub.") + (NO_MAC_OUTCOMES.has(r.last_outcome ?? "") ? earlierFailed(r) : "");
    fix = [];
  } else if (!r.last_upload_at) {
    headline = `${app} hasn't been built yet`;
    text = `Guardian didn't find a build of this fork on TestFlight. If you're still setting it up, finish the four steps in your fork's Actions tab: 1. Validate Secrets, 2. Add Identifiers, 3. Create Certificates, then 4. Build ${esc(app)}.`;
  } else if (r.failure_cause) {
    headline = `Your last ${app} build that got a Mac failed`;
    text = `${r.last_no_mac ? "Your latest build didn't get a Mac from GitHub. The one before it did, and it failed. " : ""}Most likely: ${esc(r.failure_cause)}`;
  } else if (r.last_no_mac) {
    headline = "Your setup looks fine";
    text = `Your last ${esc(app)} build didn't run because GitHub had no Mac free for it. That's GitHub being busy, not a problem with your setup. GitHub has the most Macs free overnight US time.`;
    warn = false;
  } else {
    headline = `Your last ${app} build worked`;
    text = expires ? `Nothing looks wrong. The build on TestFlight works until about ${t(expires, "date")}.` : "Nothing looks wrong.";
    warn = false;
  }
  const steps = fix.length ? `<ol style="margin:0 0 16px;padding-left:22px;font-size:16px;line-height:1.6">${fix.map((x) => `<li>${linkify(esc(x))}</li>`).join("")}</ol>` : "";
  const log = r.failure_excerpt && fix.length ? `<p class="muted" style="margin:0 0 6px;font-size:14px">From the build log:</p><pre style="margin:0 0 16px;white-space:pre-wrap;word-break:break-word;font-size:13px;background:#F3F5F8;border-radius:8px;padding:10px 12px">${esc(r.failure_excerpt)}</pre>` : "";
  const token = r.token_no_workflow
    ? `<p class="note" style="margin:0 0 16px;font-size:15px;color:#8A4B00">Also: your fork's GH_PAT secret is missing the workflow permission, so it won't pick up new ${esc(app)} versions on its own. At github.com/settings/tokens, open that token, tick workflow and press Update token.</p>`
    : "";
  const run = r.run_url ? ` <a href="${esc(r.run_url)}" target="_blank" rel="noopener">See it on GitHub</a>` : "";
  return `<article class="card${warn ? " warn" : ""}">
  <div class="row"><h2 style="margin:0;font-size:22px">${esc(headline)}</h2><span class="muted" style="font-size:14px">${esc(r.full_name)}</span></div>
  <p style="margin:12px 0 16px;font-size:17px;color:#3C4450">${text}${run}</p>${steps}${log}${token}
  <div class="facts">
    <div><div class="k">Last TestFlight build</div><div class="v">${r.last_upload_at ? t(r.last_upload_at, "date") : "Not found"}</div></div>
    ${worksUntil(expires, now, "Not known")}
  </div>
  <div class="protect" style="margin-top:20px;padding:16px;border-radius:12px;background:#EEF4FC">
    <h3 style="margin:0 0 6px;font-size:18px">Want Guardian to keep ${esc(app)} building?</h3>
    <p style="margin:0 0 12px;font-size:15px;color:#3C4450">Right now Guardian is only checking. Turn on protection and it turns your build back on when GitHub switches it off, starts a build when one is due, keeps trying when GitHub has no Mac, and emails you when something needs you.</p>
    <div class="btns"><form method="post" action="/apps/${r.repo_id}/protect" data-busy="Turning on..."><button class="primary">Turn on protection</button></form><form method="post" action="/apps/${r.repo_id}/recheck" data-busy="Checking..."><button>Check again</button></form></div>
  </div>${setupBlock(r)}
</article>`;
}

// The main button. All three run a check; for a problem a build fixes, the
// check starts a new build, so the label says that.
function checkLabel(r: RepoRow, tone: string): string {
  if (tone !== "warn" || r.status !== "attention" || !BUILD_ON_CHECK.has(r.last_outcome ?? "")) return "Check now";
  return r.last_outcome === "build_failed" ? "I fixed it, try again" : "Build now";
}

// What saveRepo stores for the page.
interface SetupView {
  done: Partial<Record<SetupStep, number>>;
  current: { step: SetupStep; tries: number } | null;
  last: { step: SetupStep; result: "failed" | "no_mac"; at: number; url: string } | null;
}

// First-time setup help: each step with where it stands, and a Start button
// when nothing is running. The App Group step sits between identifiers and
// certificates, because only the person can do it.
function setupBlock(r: RepoRow): string {
  if (!r.setup) return "";
  const v = JSON.parse(r.setup) as SetupView;
  const app = appByKey(r.app)?.name ?? r.app;
  const busy = Boolean(v.current);
  const start = (step: SetupStep, label: string) =>
    busy ? "" : `<form method="post" action="/apps/${r.repo_id}/setup-${step}" data-busy="Starting..." style="margin-top:6px"><button${label === "Start" ? ' class="primary"' : ""}>${label}</button></form>`;
  const item = (step: SetupStep) => {
    const name = `<strong>${esc(SETUP_STEPS[step].name)}</strong>`;
    if (v.current?.step === step) {
      const status = v.current.tries <= 1 ? "Running now. If GitHub has no Mac free, Guardian keeps trying." : `GitHub had no Mac free. Guardian is on try ${v.current.tries}.`;
      return `<li>${name}<br><span class="muted">${status}</span></li>`;
    }
    if (v.last?.step === step) {
      const why = v.last.result === "failed" ? `Didn't work. <a href="${esc(v.last.url)}" target="_blank" rel="noopener">See what went wrong</a>, fix it, then start it again.` : "GitHub never had a Mac free. Start it again later. Late at night works best.";
      return `<li>${name}<br><span style="color:#9A4708">${why}</span>${start(step, "Start again")}</li>`;
    }
    const done = v.done[step];
    if (done) return `<li>${name}<br><span style="color:#1E7A46">Done ${t(done, "datetime")}</span>${start(step, "Run again")}</li>`;
    return `<li>${name}${start(step, "Start")}</li>`;
  };
  const help = APP_GROUP_HELP[r.app];
  const appGroup = `<li><strong>Add the App Group in your Apple account</strong><br><span class="muted">Only you can do this one.${help ? ` <a href="${esc(help)}" target="_blank" rel="noopener">How to add the App Group</a>` : ""}</span></li>`;
  const [secrets, identifiers, certs] = SETUP_ORDER.map(item);
  return `<section style="margin-top:20px;padding:16px;border-radius:12px;background:#EEF4FC" id="setup-${r.repo_id}">
  <h3 style="margin:0 0 4px;font-size:18px">First-time setup help</h3>
  <p class="muted" style="margin:0 0 14px;font-size:15px">Run each step in order. If GitHub has no Mac free, Guardian keeps trying for you.</p>
  <ol style="margin:0;padding-left:22px;display:flex;flex-direction:column;gap:14px;font-size:16px">${secrets}${identifiers}${appGroup}${certs}</ol>
  <p class="muted" style="margin:14px 0 0;font-size:15px">When setup is done, press Build as soon as possible to build ${esc(app)}. If protection is paused, press Resume first.</p>
</section>`;
}

function card(r: RepoRow, now: number): string {
  if (r.check_only) return checkCard(r, now);
  const m = cardModel(r, now);
  const color = { ok: "#1E7A46", busy: "#1F5FBF", warn: "#9A4708", paused: "#6B7380" }[m.tone];
  const marker =
    m.tone === "warn"
      ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#9A4708" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Needs attention"><path d="M12 3l9.5 17h-19L12 3z"></path><path d="M12 10v4M12 17.5v.5"></path></svg>`
      : `<span class="dot" style="background:${color}"></span>`;
  const action = (path: string, label: string, busy: string, primary = false) =>
    `<form method="post" action="/apps/${r.repo_id}/${path}" data-busy="${busy}"><button${primary ? ' class="primary"' : ""}>${label}</button></form>`;
  const buttons =
    m.tone === "paused"
      ? r.email_paused
        ? ""
        : action("resume", "Resume", "Resuming...", true)
      : m.tone === "busy"
        ? action("pause", "Pause", "Pausing...")
        : action("check", checkLabel(r, m.tone), "Checking...", true) + action("pause", "Pause", "Pausing...");
  return `<article class="card${m.tone === "warn" ? " warn" : ""}">
  <div class="row"><div style="display:flex;gap:12px;align-items:center">${marker}<h2 style="margin:0;font-size:22px">${esc(m.headline)}</h2></div>
  <span class="muted" style="font-size:14px">${esc(r.full_name)}${r.mode === "live" ? "" : " · dry run"}</span></div>
  <p style="margin:12px 0 20px;font-size:17px;color:#3C4450">${m.sentence}</p>${noScheduleNote(r, m.app, m.tone)}${r.sync_blocked ? `<p class="note" style="margin:-8px 0 20px;font-size:15px;color:#8A4B00">Your last build didn't pull in ${esc(m.app)}'s updates. Your fork's GH_PAT secret probably needs the workflow permission (at github.com/settings/tokens). After fixing it, press Check now.</p>` : r.token_no_workflow ? `<p class="note" style="margin:-8px 0 20px;font-size:15px;color:#8A4B00">Your fork's GH_PAT secret is missing the workflow permission, so it won't pick up new ${esc(m.app)} versions on its own. At github.com/settings/tokens, open that token, tick workflow and press Update token.</p>` : ""}${activityList(r)}
  <div class="facts">
    <div><div class="k">Last TestFlight build</div><div class="v">${r.last_upload_at ? t(r.last_upload_at, "date") : "Not known yet"}</div></div>
    ${worksUntil(m.expires, now, "Not known yet")}
    <div><div class="k">Next monthly build</div><div class="v">${t(nextMonthlySunday(now), "date")}</div></div>
  </div>
  <div class="btns">${buttons}</div>
  ${m.tone === "paused" ? "" : buildBlock(r)}${setupBlock(r)}
</article>`;
}

function alertLine(rows: RepoRow[]): string {
  const emails = [...new Set(rows.map((r) => r.notify_email).filter((e): e is string => Boolean(e)))];
  if (!rows.length) return "Guardian only emails you when you need to do something.";
  if (!emails.length) return "No alert email is set yet. Guardian only emails you when you need to do something.";
  return `Alerts go to ${emails.map(esc).join(", ")} when something needs you or Guardian starts a build for you.`;
}

// The opt-in Sunday note. Off unless the person turns it on.
function weeklyNoteForm(rows: RepoRow[]): string {
  const on = rows.some((r) => r.weekly_note === 1);
  return on
    ? `<form method="post" action="/apps/alerts/weekly-off" class="note" style="margin:12px 0 0;font-size:15px;color:#3C4450">You get a short note every Sunday, even when nothing's wrong. <button class="link">Turn off</button></form>`
    : `<form method="post" action="/apps/alerts/weekly-on" class="note" style="margin:12px 0 0;font-size:15px;color:#3C4450">Want a short note every Sunday saying all is well, even when nothing's wrong? <button class="link">Turn on</button></form>`;
}

// The alert email field. With prefill, the public email from their GitHub profile
// is filled in: they can change it, or not save it.
function emailField(prefill?: string): string {
  return `<input type="email" name="email" required autocomplete="email" placeholder="you@example.com" aria-label="Alert email"${prefill ? ` value="${esc(prefill)}"` : ""}>`;
}
function emailHint(prefill?: string): string {
  return prefill
    ? `<p class="hint">We filled in the public email from your GitHub profile. Change it if you want alerts to go somewhere else. After you press Save, ${linkFrom()} will email that address a one-time link to confirm it. Click the link to turn on alerts. Guardian only emails you about your apps.</p>`
    : `<p class="hint">${linkFrom()} will email you a one-time link to confirm the address. Guardian only emails you about your apps.</p>`;
}

// Where alerts go, and a way to change it. Applies to all of this person's apps.
function alertsBlock(rows: RepoRow[], selfService: boolean, prefill?: string): string {
  // Only checking: nothing to alert about yet. They're asked when they turn on protection.
  if (!rows.length || rows.every((r) => r.check_only)) return "";
  if (!selfService) return `<p class="muted" style="margin:0 0 28px">${alertLine(rows)}</p>`;
  const emails = [...new Set(rows.map((r) => r.notify_email).filter((e): e is string => Boolean(e)))];
  const pending = [...new Set(rows.map((r) => r.notify_pending).filter((e): e is string => Boolean(e)))];
  // Repos protected since the email rule have a date to add one by.
  const due = Math.min(...rows.filter((r) => r.email_due_at && !r.check_only).map((r) => r.email_due_at!));
  const current = emails.length
    ? `Alerts go to <strong>${emails.map(esc).join(", ")}</strong> when something needs you or Guardian starts a build for you.`
    : pending.length
      ? "One step left to turn on alert emails."
      : rows.some((r) => r.email_paused)
        ? "<strong>Protection is paused. Add an alert email to turn it back on.</strong>"
        : due < Infinity
          ? `<strong>Add an alert email by ${t(due, "date")}, or Guardian will pause protection.</strong>`
          : "<strong>No alert email set.</strong> Without one, you won't get status notifications. Guardian can't tell you when a build fails or your app is about to expire, and the first sign of trouble could be your app not opening. Add one below. Guardian only emails you when something needs you.";
  const wait = pending.length
    ? ses()
      ? `<p class="hint" style="margin:10px 0 0">Confirm <strong>${pending.map(esc).join(", ")}</strong>: Guardian sent a link to that inbox (check spam too). Click it to turn on alerts.</p>`
      : `<p class="hint" style="margin:10px 0 0">Confirm <strong>${pending.map(esc).join(", ")}</strong>: Cloudflare sent a link to that inbox (check spam too). Click it, then come back here.</p>
<form method="post" action="/apps/alerts/check" data-busy="Checking..." class="f"><button class="primary">I've verified it</button></form>`
    : "";
  const noEmail = !emails.length && !pending.length;
  return `<section class="alerts${noEmail ? " nomail" : ""}"${noEmail ? ' role="alert"' : ""}><p style="margin:0">${current}</p>${wait}
<details${emails.length || pending.length ? "" : " open"} class="sched" style="margin-top:12px"><summary>${emails.length || pending.length ? "Use a different email" : "Add alert email"}</summary>
<form method="post" action="/apps/alerts" data-busy="Saving..." class="f">
${emailField(noEmail ? prefill : undefined)}
<button class="primary">Save</button></form>
${emailHint(noEmail ? prefill : undefined)}
</details>${emails.length ? weeklyNoteForm(rows) : ""}</section>`;
}

function buildBlock(r: RepoRow): string {
  if (r.asap_since) {
    return `<details class="sched" open><summary>Build as soon as possible</summary>
<p class="hint" style="margin-top:8px">Guardian is on it. It tries hardest overnight US time, starting one try after another. If the build doesn't land by morning, you'll get an email and Guardian keeps going the next night. You don't need to do anything.</p>
<form method="post" action="/apps/${r.repo_id}/stop" data-busy="Stopping..." class="f"><button>Stop trying</button></form></details>`;
  }
  return `<details class="sched"><summary>Need a build?</summary>
<p class="hint" style="margin-top:8px">Press the button and Guardian takes it from there. GitHub's Macs are least busy overnight US time, so that's when Guardian tries hardest, one try after another. If the build doesn't land by morning, you'll get an email and Guardian tries again the next night, until it does.</p>
<form method="post" action="/apps/${r.repo_id}/build" data-busy="Starting..." class="f"><button class="primary">Build as soon as possible</button></form></details>`;
}

export interface WaitingRow {
  full_name: string;
  state: string; // new, pending or denied
}

export interface AppsOptions {
  selfService?: boolean; // people can set their own alert address
  welcome?: number | null; // just installed: how many times the page has refreshed waiting for repos
  waiting?: WaitingRow[]; // repos still being looked at, or waiting for the operator
  denied?: WaitingRow[]; // repos the operator turned down
  prefill?: string; // public GitHub email to fill in when no alert address is set
  allRepos?: AllReposInstall[]; // installed on all of an account's repositories
}

// Where the person changes which repos the App can see.
function installSettings(i: AllReposInstall): string {
  return i.account_type === "Organization"
    ? `https://github.com/organizations/${encodeURIComponent(i.account_login)}/settings/installations/${i.installation_id}`
    : `https://github.com/settings/installations/${i.installation_id}`;
}

// Installed on all repositories: nothing new is protected until they pick their apps.
function allReposBlock(list: AllReposInstall[]): string {
  return list
    .map(
      (i) => `<section class="alerts nomail" role="alert"><p style="margin:0"><strong>Guardian can't protect your app yet.</strong></p>
<p style="margin:8px 0 0">You picked "All repositories" on GitHub${list.length > 1 ? ` for ${esc(i.account_login)}` : ""}. Guardian needs you to pick just your apps.</p>
<ol style="margin:8px 0 0;padding-left:22px"><li>Press the button below.</li><li>Choose "Only select repositories".</li><li>Pick every app you want protected, like Trio, LoopWorkspace or LoopFollow. You can pick more than one.</li><li>Press Save.</li></ol>
<p style="margin:12px 0 0"><a class="btn primary" href="${esc(installSettings(i))}">Fix this on GitHub</a></p></section>`,
    )
    .join("\n");
}

export function appsPage(login: string, rows: RepoRow[], notice: string | null, now = Date.now(), o: AppsOptions = {}): Response {
  const waiting = o.waiting ?? [];
  const denied = o.denied ?? [];
  const allRepos = o.allRepos ?? [];
  const settingUp = o.welcome !== undefined && o.welcome !== null && !rows.length && !allRepos.length && o.welcome < 6;
  const list = rows.length
    ? rows.map((r) => card(r, now)).join("\n")
    : settingUp
      ? `<div class="card"><h2 style="margin:0 0 8px;font-size:20px">Setting up your apps</h2><p class="muted" style="margin:0">Guardian is looking at the repos you picked. This usually takes under a minute, and this page refreshes on its own.</p></div>`
      : denied.length || allRepos.length
        ? ""
        : `<div class="card"><h2 style="margin:0 0 8px;font-size:20px">No apps yet</h2><p class="muted" style="margin:0">Guardian isn't protecting any repo you can reach yet. If you just installed it, give it a few minutes, then <a href="/auth/login">sign in again</a>.</p><p class="muted" style="margin:8px 0 0">If your fork is in an organization, make sure you installed Guardian on that organization, not your own account. You can <a href="${INSTALL_URL}">add it on GitHub</a>.</p></div>`;
  const waitingHtml = waiting.length
    ? `<div class="card"><h2 style="margin:0 0 8px;font-size:20px">Waiting for review</h2><p class="muted" style="margin:0 0 8px">Guardian protects Trio, Loop, LoopFollow and LoopCaregiver forks right away. These repos have to be reviewed first. They'll show up here once they're approved.</p><ul style="margin:0;padding-left:20px">${waiting.map((w) => `<li>${esc(w.full_name)}</li>`).join("")}</ul></div>`
    : "";
  const deniedHtml = denied.length
    ? `<div class="card"><h2 style="margin:0 0 8px;font-size:20px">Not protected</h2><p class="muted" style="margin:0 0 8px">Guardian only protects forks of Trio, Loop, LoopFollow and LoopCaregiver, so it isn't watching ${denied.length === 1 ? "this repo" : "these repos"}. You can remove ${denied.length === 1 ? "it" : "them"} from the OS-AID Guardian app in your GitHub settings.</p><ul style="margin:0;padding-left:20px">${denied.map((w) => `<li>${esc(w.full_name)}</li>`).join("")}</ul></div>`
    : "";
  const welcome =
    o.welcome !== undefined && o.welcome !== null && rows.length
      ? `<script>window.addEventListener("load",function(){if(window.goatcounter&&goatcounter.count)goatcounter.count({path:"guardian-installed",title:"Finished installing",event:true});});</script><section class="welcome"><h2 style="margin:0 0 6px;font-size:20px">You're set up</h2><p style="margin:0">Guardian is now protecting ${rows.length === 1 ? "your app" : `your ${rows.length} apps`}. It checks once a week, and emails you if something needs you or it had to start a build.${o.selfService && !rows.some((r) => r.notify_email || r.notify_pending) ? " <strong>Next, add an alert email below.</strong> It's how Guardian tells you when a build fails or your app is about to expire." : ""}</p></section>`
      : "";
  const refresh = settingUp ? `<meta http-equiv="refresh" content="10;url=/auth/login?welcome=${(o.welcome ?? 0) + 1}">` : "";
  const body = `${refresh}<main class="wrap" style="padding-top:16px">
<h1 style="margin:0 0 8px;font-size:34px">Your apps</h1>
${welcome}
${allReposBlock(allRepos)}
${alertsBlock(rows, Boolean(o.selfService), o.prefill)}
${notice ? `<p class="notice">${esc(notice)}</p>` : ""}
<div style="display:flex;flex-direction:column;gap:20px">${list}${waitingHtml}${deniedHtml}</div>
${rows.length ? `<p class="muted" style="margin:40px 0 0;font-size:15px">Want Guardian to protect another app? <a href="${INSTALL_URL}">Add it on GitHub</a>.</p>` : ""}
<p class="muted" style="margin:${rows.length ? 12 : 40}px 0 0;font-size:15px">To stop using Guardian, <a href="https://github.com/settings/installations">uninstall it on GitHub</a>. It loses access immediately.</p>
</main>`;
  return layout("Your apps · OS-AID Guardian", body, login);
}

// ---------- Email at signup ----------

const WHY_EMAIL = "Guardian emails you when a build fails, when your app is about to expire, or when it had to start a build for you. Without an email address, the first sign of trouble could be your app not opening.";

// What to do on GitHub's install screen, shown right before it.
function githubSteps(): string {
  return `<p style="margin:16px 0 0"><strong>On the next screen (GitHub):</strong></p>
<ol style="margin:6px 0 0;padding-left:22px"><li>Pick the account your app is in. If your app is at github.com/my-org/Trio, pick my-org.</li><li>Choose <strong>Only select repositories</strong>.</li><li>Pick every app you want protected, like Trio, LoopWorkspace or LoopFollow. You can pick more than one.</li><li>Press Install.</li></ol>`;
}

// The page the link in Guardian's confirmation email opens (Amazon SES only).
export function confirmPage(step: "ask" | "done" | "expired"): Response {
  const inner =
    step === "ask"
      ? `<h1 style="margin:0 0 12px;font-size:34px">Confirm your email address</h1>
<p style="margin:0 0 20px">Press the button to get Guardian's emails about your apps.</p>
<form method="post" data-busy="Confirming..."><button class="primary">Confirm my address</button></form>`
      : step === "done"
        ? `<h1 style="margin:0 0 12px;font-size:34px">You're all set</h1>
<p style="margin:0 0 20px">Guardian will email you about your apps at this address.</p>
<p style="margin:0"><a class="btn primary" href="/apps">Open my Guardian page</a></p>`
        : `<h1 style="margin:0 0 12px;font-size:34px">This link has expired</h1>
<p style="margin:0 0 20px">Open your Guardian page and enter your email again to get a new link.</p>
<p style="margin:0"><a class="btn primary" href="/apps">Open my Guardian page</a></p>`;
  return layout("Confirm your email · OS-AID Guardian", `<main class="wrap" style="padding-top:16px;max-width:640px">\n${inner}\n</main>`, null);
}

// "Check why my build failed": the GitHub steps, then on to the install.
export function checkStartPage(): Response {
  const body = `<main class="wrap" style="padding-top:16px;max-width:640px">
<h1 style="margin:0 0 12px;font-size:34px">Check why my build failed</h1>
<p style="margin:0 0 20px">Guardian looks at your app's builds and tells you what's wrong. It doesn't change anything.</p>
<section class="alerts">
<form method="post" action="/check" data-busy="Continuing...">
${githubSteps()}
<button class="primary" style="margin-top:14px">Continue to GitHub</button></form>
</section>
</main>`;
  return layout("Check my build · OS-AID Guardian", body, null);
}

// Before the GitHub install: where alerts should go.
export function startPage(error: string | null = null): Response {
  const body = `<main class="wrap" style="padding-top:16px;max-width:640px">
<h1 style="margin:0 0 12px;font-size:34px">Where should Guardian email you?</h1>
<p style="margin:0 0 20px">${WHY_EMAIL}</p>
${error ? `<p class="notice">${esc(error)}</p>` : ""}
<section class="alerts">
<form method="post" action="/start" data-busy="Continuing...">
<input type="email" name="email" required autocomplete="email" placeholder="you@example.com" aria-label="Alert email" style="width:100%">
${githubSteps()}
<button class="primary" style="margin-top:14px">Continue to GitHub</button></form>
<p class="hint">After that, ${linkFrom()} will email you a one-time link to confirm this address. Guardian only emails you about your apps.</p>
</section>
</main>`;
  return layout("Set up · OS-AID Guardian", body, null);
}

// Right after the install, when their public GitHub email was set as the alert
// address by default. They can use another address.
export function alertsDefaultedPage(login: string, apps: number, email: string, verified = false): Response {
  const body = `<main class="wrap" style="padding-top:16px;max-width:640px">
<script>window.addEventListener("load",function(){if(window.goatcounter&&goatcounter.count)goatcounter.count({path:"guardian-installed",title:"Finished installing",event:true});});</script>
<h1 style="margin:0 0 12px;font-size:34px">You're set up</h1>
<p style="margin:0 0 20px">Guardian is now protecting ${apps === 1 ? "your app" : `your ${apps} apps`}.</p>
<section class="alerts">
<p style="margin:0">Alerts will go to <strong>${esc(email)}</strong>, the public email on your GitHub profile. Guardian emails you when a build fails, when your app is about to expire, or when it had to start a build for you.</p>
${verified ? "" : `<p style="margin:12px 0 0"><strong>${linkFrom()} has sent that address a one-time link to confirm it.</strong> Click the link to turn on alerts (check spam too). Until you do, Guardian can't email you.</p>`}
<details class="sched" style="margin-top:16px"><summary>Use a different email</summary>
<form method="post" action="/apps/alerts" data-busy="Saving..." class="f">
${emailField()}
<button class="primary">Save</button></form>
${emailHint()}
</details>
</section>
<p style="margin:20px 0 0"><a class="btn primary" href="/apps">Continue to my apps</a></p>
</main>`;
  return layout("You're set up · OS-AID Guardian", body, login);
}

// Right after the install, for someone who didn't give an address before it.
export function emailStepPage(login: string, apps: number, prefill?: string): Response {
  const body = `<main class="wrap" style="padding-top:16px;max-width:640px">
<script>window.addEventListener("load",function(){if(window.goatcounter&&goatcounter.count)goatcounter.count({path:"guardian-installed",title:"Finished installing",event:true});});</script>
<h1 style="margin:0 0 12px;font-size:34px">One last step</h1>
<p style="margin:0 0 8px">Guardian is now protecting ${apps === 1 ? "your app" : `your ${apps} apps`}. Where should it email you?</p>
<p style="margin:0 0 20px">${WHY_EMAIL}</p>
<section class="alerts">
${
  prefill
    ? `<form method="post" action="/apps/alerts" data-busy="Saving...">
<input type="email" name="email" required autocomplete="email" placeholder="you@example.com" aria-label="Alert email" value="${esc(prefill)}" style="width:100%">
<p class="hint">We filled in the public email from your GitHub profile. Change it if you want alerts to go somewhere else. When you press Continue, ${linkFrom()} will email that address a one-time link to confirm it. Click the link to turn on alerts. Guardian only emails you about your apps.</p>
<button class="primary" style="margin-top:12px">Continue</button></form>
</section>`
    : `<form method="post" action="/apps/alerts" data-busy="Saving..." class="f">
${emailField()}
<button class="primary">Save</button></form>
${emailHint()}
</section>`
}
</main>`;
  return layout("One last step · OS-AID Guardian", body, login);
}
