// A new person gets one welcome email, about 20 minutes after their alert
// address is confirmed, retried hourly if Cloudflare refuses it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1-shim";
import { queueWelcome, sendDueWelcomes, WELCOME_DELAY, WELCOME_RETRY, WELCOME_TRIES, WELCOME_WINDOW } from "../src/welcome";
import { welcomeEmail } from "../src/notify";

const NOW = Date.parse("2026-12-27T03:00:00Z");
const DAY = 86400_000;

function fakeMail(fail = false) {
  const sent: { to: string; subject: string }[] = [];
  const texts: string[] = [];
  return {
    sent,
    texts,
    send: async (m: { to: string; subject: string; text: string }) => {
      if (fail) throw Object.assign(new Error("nope"), { code: "E_RECIPIENT_PLAN_RESTRICTED" });
      sent.push({ to: m.to, subject: m.subject });
      texts.push(m.text);
      return { messageId: "x" };
    },
  } as unknown as SendEmail & { sent: { to: string; subject: string }[]; texts: string[] };
}

function repo(db: ReturnType<typeof makeD1>, id: number, email: string | null, opts: { enrolled?: number; checkOnly?: boolean; mode?: string; status?: string } = {}) {
  db.prepare(
    "INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at, notify_email, enrolled_at, check_only) VALUES (?1, ?2, 5, 'trio', ?3, ?4, 0, ?5, ?6, ?7)",
  )
    .bind(id, `someone/App${id}`, opts.status ?? "protected", opts.mode ?? "live", email, opts.enrolled ?? NOW - DAY, opts.checkOnly ? 1 : 0)
    .run();
}

describe("the welcome email", () => {
  it("waits about 20 minutes, then goes once per person, even with several apps, and is logged", async () => {
    const db = makeD1();
    repo(db, 1, "Pat@Example.com");
    repo(db, 2, "pat@example.com");
    const mail = fakeMail();
    await queueWelcome(db, [1, 2], NOW);
    await queueWelcome(db, [1, 2], NOW + 1000); // confirmed again, or another page load
    await sendDueWelcomes(db, mail, NOW + WELCOME_DELAY - 1000);
    expect(mail.sent).toEqual([]);
    await sendDueWelcomes(db, mail, NOW + WELCOME_DELAY);
    await sendDueWelcomes(db, mail, NOW + WELCOME_DELAY + WELCOME_RETRY);
    expect(mail.sent).toEqual([{ to: "pat@example.com", subject: "You're set up with OS-AID Guardian" }]);
    expect(mail.texts[0]).toContain("Your apps:\n- Trio (someone/App1)\n- Trio (someone/App2)");
    const sent = await db.prepare("SELECT kind, to_addr FROM sent_emails").all<{ kind: string; to_addr: string }>();
    expect(sent.results).toEqual([{ kind: "welcome", to_addr: "pat@example.com" }]);
    const ev = await db.prepare("SELECT kind, detail FROM events").all<{ kind: string; detail: string }>();
    expect(ev.results).toEqual([{ kind: "emailed", detail: "Emailed pat@example.com a welcome." }]);
  });

  it("retries hourly when Cloudflare refuses it, and gives up after a few tries", async () => {
    const db = makeD1();
    repo(db, 1, "pat@example.com");
    await queueWelcome(db, [1], NOW);
    let t = NOW + WELCOME_DELAY;
    await sendDueWelcomes(db, fakeMail(true), t);
    await sendDueWelcomes(db, fakeMail(true), t + WELCOME_RETRY / 2); // not due yet
    let tries = await db.prepare("SELECT tries FROM welcomed").first<{ tries: number }>();
    expect(tries?.tries).toBe(1);
    const mail = fakeMail();
    await sendDueWelcomes(db, mail, (t += WELCOME_RETRY));
    expect(mail.sent.map((s) => s.to)).toEqual(["pat@example.com"]);
    const failed = await db.prepare("SELECT error FROM sent_emails WHERE error IS NOT NULL").all<{ error: string }>();
    expect(failed.results).toEqual([{ error: "E_RECIPIENT_PLAN_RESTRICTED" }]);

    const db2 = makeD1();
    repo(db2, 1, "kim@example.com");
    await queueWelcome(db2, [1], NOW);
    t = NOW + WELCOME_DELAY;
    for (let i = 0; i < WELCOME_TRIES + 2; i++, t += WELCOME_RETRY) await sendDueWelcomes(db2, fakeMail(true), t);
    tries = await db2.prepare("SELECT tries FROM welcomed").first<{ tries: number }>();
    expect(tries?.tries).toBe(WELCOME_TRIES);
  });

  it("isn't queued for repos with no confirmed address, checking only, removed, dry run, or signed up long ago", async () => {
    const db = makeD1();
    repo(db, 1, null);
    repo(db, 2, "a@example.com", { checkOnly: true });
    repo(db, 3, "b@example.com", { status: "removed" });
    repo(db, 4, "c@example.com", { mode: "dry" });
    repo(db, 5, "d@example.com", { enrolled: NOW - WELCOME_WINDOW - DAY });
    await queueWelcome(db, [1, 2, 3, 4, 5], NOW);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM welcomed").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("isn't sent to anyone already welcomed", async () => {
    const db = makeD1();
    db.prepare("INSERT INTO welcomed (email, at) VALUES ('old@example.com', 1)").run();
    repo(db, 1, "old@example.com");
    const mail = fakeMail();
    await queueWelcome(db, [1], NOW);
    await sendDueWelcomes(db, mail, NOW + DAY);
    expect(mail.sent).toEqual([]);
  });

  it("lists only the apps Guardian protects, not ones it only checks", async () => {
    const db = makeD1();
    repo(db, 1, "pat@example.com");
    repo(db, 2, "pat@example.com", { checkOnly: true });
    const mail = fakeMail();
    await queueWelcome(db, [1], NOW);
    await sendDueWelcomes(db, mail, NOW + WELCOME_DELAY);
    expect(mail.texts[0]).toContain("Your app:\n- Trio (someone/App1)\n\nWhat to expect:");
  });

  it("is dropped if the person removed Guardian before it went out", async () => {
    const db = makeD1();
    repo(db, 1, "pat@example.com");
    await queueWelcome(db, [1], NOW);
    db.raw.exec("UPDATE repos SET status = 'removed'");
    const mail = fakeMail();
    await sendDueWelcomes(db, mail, NOW + WELCOME_DELAY);
    expect(mail.sent).toEqual([]);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM welcomed").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("says what to expect and links to the FAQ and the person's page", () => {
    const m = welcomeEmail(["Trio (someone/Trio)"]);
    expect(m.text).toContain("What to expect:\n1. If your app expires in about 10 days or less, Guardian starts a build right away. Otherwise it checks every Sunday morning and builds when one is due.\n2. Your Guardian page shows what's happening now.\n3. You don't need to start builds yourself.");
    expect(m.text).toContain("Questions? See https://guardian.mkitchin.com/help");
    expect(m.text).toContain("Your Guardian page: https://guardian.mkitchin.com/apps");
    expect(m.html).toContain('<a href="https://guardian.mkitchin.com/help"');
    expect(m.text + m.html).not.toMatch(/\u2014/);
  });
});

describe("the welcome migrations", () => {
  const sql = (f: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", f), "utf8");

  it("mark everyone who already had a confirmed address as done, and queue anyone confirmed since", async () => {
    const db = makeD1();
    repo(db, 1, "Old@Example.com");
    repo(db, 2, null);
    db.raw.exec("DELETE FROM welcomed");
    const first = sql("0024_welcomed.sql");
    db.raw.exec(first.slice(first.indexOf("INSERT")));
    // Someone confirms after the welcome went live, and their first send was refused.
    repo(db, 3, "new@example.com", { enrolled: Date.now() - DAY });
    const second = sql("0025_welcome_queue.sql");
    db.raw.exec(second.slice(second.lastIndexOf("INSERT")));
    const rows = await db.prepare("SELECT email, sent FROM welcomed ORDER BY email").all<{ email: string; sent: number }>();
    expect(rows.results).toEqual([
      { email: "new@example.com", sent: 0 },
      { email: "old@example.com", sent: 1 },
    ]);
  });
});
