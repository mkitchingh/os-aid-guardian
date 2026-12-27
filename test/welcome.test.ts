// A new person gets one welcome email when their alert address is confirmed.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1-shim";
import { sendWelcome, WELCOME_WINDOW } from "../src/welcome";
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
  it("goes once per person, even with several apps, and is logged", async () => {
    const db = makeD1();
    repo(db, 1, "Pat@Example.com");
    repo(db, 2, "pat@example.com");
    const mail = fakeMail();
    await sendWelcome(db, mail, [1, 2], NOW);
    await sendWelcome(db, mail, [1, 2], NOW + 1000); // the address confirmed again, or another page load
    expect(mail.sent).toEqual([{ to: "pat@example.com", subject: "You're set up with OS-AID Guardian" }]);
    expect(mail.texts[0]).toContain("Your apps:\n- Trio (someone/App1)\n- Trio (someone/App2)");
    const sent = await db.prepare("SELECT kind, to_addr FROM sent_emails").all<{ kind: string; to_addr: string }>();
    expect(sent.results).toEqual([{ kind: "welcome", to_addr: "pat@example.com" }]);
    const ev = await db.prepare("SELECT kind, detail FROM events").all<{ kind: string; detail: string }>();
    expect(ev.results).toEqual([{ kind: "emailed", detail: "Emailed pat@example.com a welcome." }]);
  });

  it("skips repos with no confirmed address, checking only, removed, dry run, or signed up long ago", async () => {
    const db = makeD1();
    repo(db, 1, null);
    repo(db, 2, "a@example.com", { checkOnly: true });
    repo(db, 3, "b@example.com", { status: "removed" });
    repo(db, 4, "c@example.com", { mode: "dry" });
    repo(db, 5, "d@example.com", { enrolled: NOW - WELCOME_WINDOW - DAY });
    const mail = fakeMail();
    await sendWelcome(db, mail, [1, 2, 3, 4, 5], NOW);
    expect(mail.sent).toEqual([]);
  });

  it("isn't sent to anyone who already had a confirmed address before it existed", async () => {
    const db = makeD1();
    db.prepare("INSERT INTO welcomed (email, at) VALUES ('old@example.com', 1)").run();
    repo(db, 1, "old@example.com");
    const mail = fakeMail();
    await sendWelcome(db, mail, [1], NOW);
    expect(mail.sent).toEqual([]);
  });

  it("tries again later if it couldn't be sent", async () => {
    const db = makeD1();
    repo(db, 1, "pat@example.com");
    await sendWelcome(db, fakeMail(true), [1], NOW);
    const failed = await db.prepare("SELECT error FROM sent_emails").first<{ error: string }>();
    expect(failed?.error).toBe("E_RECIPIENT_PLAN_RESTRICTED");
    const mail = fakeMail();
    await sendWelcome(db, mail, [1], NOW + DAY);
    expect(mail.sent.map((s) => s.to)).toEqual(["pat@example.com"]);
  });

  it("lists only the apps Guardian protects, not ones it only checks", async () => {
    const db = makeD1();
    repo(db, 1, "pat@example.com");
    repo(db, 2, "pat@example.com", { checkOnly: true });
    const mail = fakeMail();
    await sendWelcome(db, mail, [1], NOW);
    expect(mail.texts[0]).toContain("Your app:\n- Trio (someone/App1)\n\nWhat to expect:");
  });

  it("says what to expect and links to the FAQ and the person's page", () => {
    const m = welcomeEmail(["Trio (someone/Trio)"]);
    expect(m.text).toContain("What to expect:\n1. Every Sunday morning Guardian checks your app and starts a build when one is due.");
    expect(m.text).toContain("Questions? See https://guardian.mkitchin.com/help");
    expect(m.text).toContain("Your Guardian page: https://guardian.mkitchin.com/apps");
    expect(m.html).toContain('<a href="https://guardian.mkitchin.com/help"');
    expect(m.text + m.html).not.toMatch(/\u2014/);
  });
});

describe("the welcomed table", () => {
  it("starts with everyone who already had a confirmed address", async () => {
    const db = makeD1();
    repo(db, 1, "Old@Example.com");
    repo(db, 2, null);
    db.raw.exec("DELETE FROM welcomed");
    // Run the migration's backfill again, now that there are repos.
    const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", "0024_welcomed.sql"), "utf8");
    db.raw.exec(sql.slice(sql.indexOf("INSERT")));
    const rows = await db.prepare("SELECT email FROM welcomed").all<{ email: string }>();
    expect(rows.results).toEqual([{ email: "old@example.com" }]);
  });
});
