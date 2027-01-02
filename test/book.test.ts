import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1-shim";
import { promoteVerified, requestAlertAddress } from "../src/alerts";
import { addressBook, cloudflareBook, confirmLink, copyFromCloudflare, forgetCopy, mailer, markConfirmed, readConfirmLink, readSuppressed, RESEND_MS, sesBook } from "../src/book";
import { setAlertEmail } from "../src/admin";
import { DEFAULTS, forgetSettings, saveSettings } from "../src/settings";
import { FROM } from "../src/notify";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker } = await import("../src/index");

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const KEYS = { SES_ACCESS_KEY_ID: "AKIDTEST", SES_SECRET_ACCESS_KEY: "secret" };

// A fake of the two SES calls, plus Cloudflare's address list for the copy.
function fakeAws() {
  const sent: { to: string; subject: string; text: string; html: string; config: string; from: string }[] = [];
  const suppressed: { EmailAddress: string; Reason: string; LastUpdateTime: number }[] = [];
  const queries: URL[] = [];
  let reject: string | null = null;
  const cfList: { tag: string; email: string; verified: string | null }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    if (url.hostname === "api.cloudflare.com") {
      const page = Number(url.searchParams.get("page"));
      return new Response(JSON.stringify({ success: true, result: cfList.slice((page - 1) * 50, page * 50) }));
    }
    expect(url.hostname).toBe("email.us-east-1.amazonaws.com");
    expect(h.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-east-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    if (url.pathname === "/v2/email/outbound-emails") {
      if (reject) return new Response(JSON.stringify({ message: "Email address is not verified." }), { status: 400, headers: { "x-amzn-ErrorType": `${reject}:http://internal.amazon.com/` } });
      const b = JSON.parse(String(init!.body));
      sent.push({
        to: b.Destination.ToAddresses[0],
        subject: b.Content.Simple.Subject.Data,
        text: b.Content.Simple.Body.Text.Data,
        html: b.Content.Simple.Body.Html.Data,
        config: b.ConfigurationSetName,
        from: b.FromEmailAddress,
      });
      return new Response(JSON.stringify({ MessageId: `m${sent.length}` }));
    }
    if (url.pathname === "/v2/email/suppression/addresses") {
      queries.push(url);
      return new Response(JSON.stringify({ SuppressedDestinationSummaries: suppressed }));
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetcher, sent, suppressed, queries, cfList, rejectWith: (c: string | null) => (reject = c) };
}

describe("email through Amazon SES", () => {
  let db: ReturnType<typeof makeD1>;
  let aws: ReturnType<typeof fakeAws>;
  let env: Record<string, unknown> & { DB: D1Database; GITHUB_APP_PRIVATE_KEY: string };
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    forgetSettings();
    db = makeD1();
    aws = fakeAws();
    globalThis.fetch = aws.fetcher;
    env = { DB: db, GITHUB_APP_PRIVATE_KEY: pem, CF_ACCOUNT_ID: "acct", CF_EMAIL_TOKEN: "tok", ...KEYS };
    await saveSettings(db, { ...DEFAULTS, emailProvider: "ses" });
    for (const id of [1, 2]) {
      db.raw.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (?, ?, 1, 'trio', 'protected', 'live', 0)").run(id, `u/r${id}`);
    }
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    forgetSettings();
  });

  it("sends through SES with the configuration set, from Guardian's address", async () => {
    await mailer(env, aws.fetcher)!.send({ from: FROM, to: "mom@example.com", subject: "Hi", text: "t", html: "<p>h</p>" });
    expect(aws.sent).toEqual([{ to: "mom@example.com", subject: "Hi", text: "t", html: "<p>h</p>", config: "guardian", from: '"OS-AID Guardian" <guardian@notify.mkitchin.com>' }]);
  });

  it("names SES's error when it refuses", async () => {
    aws.rejectWith("MessageRejected");
    await expect(mailer(env, aws.fetcher)!.send({ from: FROM, to: "a@example.com", subject: "s", text: "t" })).rejects.toMatchObject({ code: "SES_MessageRejected" });
  });

  it("keeps using Cloudflare when the SES keys aren't set", () => {
    const EMAIL = { send: async () => ({ messageId: "x" }) };
    const cf = { DB: db, GITHUB_APP_PRIVATE_KEY: pem, CF_ACCOUNT_ID: "acct", CF_EMAIL_TOKEN: "tok", EMAIL };
    expect(mailer(cf)).toBe(EMAIL);
    expect(addressBook(cf)?.kind).toBe("cloudflare");
  });

  it("asks a new address to confirm with Guardian's own email, once per 10 minutes", async () => {
    const book = sesBook(env, aws.fetcher);
    const r = await requestAlertAddress(db, book, [1], "Mom@Example.com");
    expect(r.notice).toBe("Guardian is emailing mom@example.com a link to confirm it. Click it to turn on alerts.");
    expect(db.raw.prepare("SELECT notify_email, notify_pending FROM repos WHERE repo_id = 2").get()).toEqual({ notify_email: null, notify_pending: "mom@example.com" });
    expect(aws.sent.map((m) => [m.to, m.subject])).toEqual([["mom@example.com", "Confirm your email for OS-AID Guardian"]]);
    expect(aws.sent[0]!.text).toMatch(/Confirm my address: https:\/\/guardian\.mkitchin\.com\/confirm\?t=\S+/);
    expect(aws.sent[0]!.text).not.toMatch(/\u2014|What do these words mean/);
    await book.add("mom@example.com");
    expect(aws.sent).toHaveLength(1);
    const sentRow = db.raw.prepare("SELECT kind, to_addr FROM sent_emails").get();
    expect(sentRow).toEqual({ kind: "confirm", to_addr: "mom@example.com" });
    // Later, a new link goes out if they ask again.
    db.raw.prepare("UPDATE email_addresses SET asked_at = asked_at - ?").run(RESEND_MS + 1);
    await book.add("mom@example.com");
    expect(aws.sent).toHaveLength(2);
  });

  it("turns alerts on once the link's button is pressed", async () => {
    const book = sesBook(env, aws.fetcher);
    await requestAlertAddress(db, book, [1], "mom@example.com");
    expect(await promoteVerified(db, book, [])).toBe(0);
    const t = new URL(aws.sent[0]!.text.match(/https:\S+/)![0]).searchParams.get("t");
    expect(await readConfirmLink(env, t)).toBe("mom@example.com");
    expect(await markConfirmed(db, "mom@example.com")).toBe(true);
    expect(await promoteVerified(db, book, [])).toBe(1);
    expect(db.raw.prepare("SELECT notify_email, notify_pending FROM repos WHERE repo_id = 1").get()).toEqual({ notify_email: "mom@example.com", notify_pending: null });
    expect((await book.list())[0]).toMatchObject({ email: "mom@example.com", verified: expect.any(Number) });
  });

  it("refuses a link that was changed or has expired", async () => {
    const link = await confirmLink(env, "mom@example.com", Date.now());
    const t = new URL(link).searchParams.get("t")!;
    expect(await readConfirmLink(env, `${t.slice(0, -2)}xx`)).toBeNull();
    expect(await readConfirmLink(env, t, Date.now() + 8 * 86400_000)).toBeNull();
    expect(await readConfirmLink(env, null)).toBeNull();
  });

  it("shows a button on the link's page and confirms only when it's pressed", async () => {
    const REPO_GUARDIAN = { idFromName: (n: string) => n, get: () => ({ catchUpEmail: async () => undefined }) };
    const full = { ...env, REPO_GUARDIAN };
    await requestAlertAddress(db, sesBook(env, aws.fetcher), [1], "mom@example.com");
    const link = aws.sent[0]!.text.match(/https:\S+/)![0].replace("https://guardian.mkitchin.com", "https://g.example");
    const get = await worker.fetch(new Request(link), full as never, {} as never);
    expect(await get.text()).toContain("Confirm my address");
    expect(db.raw.prepare("SELECT confirmed_at FROM email_addresses").get()).toEqual({ confirmed_at: null });
    const post = await worker.fetch(new Request(link, { method: "POST", headers: { origin: "https://g.example" } }), full as never, {} as never);
    expect(await post.text()).toContain("You're all set");
    expect(db.raw.prepare("SELECT notify_email FROM repos WHERE repo_id = 1").get()).toEqual({ notify_email: "mom@example.com" });
    const bad = await worker.fetch(new Request("https://g.example/confirm?t=nope"), full as never, {} as never);
    expect(await bad.text()).toContain("This link has expired");
  });

  it("after switching, counts Cloudflare-verified addresses as confirmed and sends a link to anyone still waiting, once", async () => {
    aws.cfList.push({ tag: "t1", email: "done@example.com", verified: "2026-12-01T00:00:00Z" }, { tag: "t2", email: "wait@example.com", verified: null });
    db.raw.prepare("UPDATE repos SET notify_pending = 'wait@example.com' WHERE repo_id = 2").run();
    expect(await copyFromCloudflare(env, aws.fetcher)).toBe(1);
    const book = sesBook(env, aws.fetcher);
    expect(await book.list()).toEqual([
      { email: "done@example.com", verified: Date.parse("2026-12-01T00:00:00Z") },
      { email: "wait@example.com", verified: null },
    ]);
    expect(aws.sent.map((m) => m.to)).toEqual(["wait@example.com"]);
    expect(await copyFromCloudflare(env, aws.fetcher)).toBeNull();
    expect(aws.sent).toHaveLength(1);
  });

  it("stops emailing an address SES suppressed, and notes it on the repo", async () => {
    db.raw.prepare("UPDATE repos SET notify_email = 'mom@example.com' WHERE repo_id = 1").run();
    db.raw.prepare("INSERT INTO email_addresses (email, confirmed_at, asked_at) VALUES ('mom@example.com', 1, 1)").run();
    aws.suppressed.push({ EmailAddress: "Mom@Example.com", Reason: "BOUNCE", LastUpdateTime: 1767225600 });
    const now = Date.parse("2027-01-02T12:00:00Z");
    expect(await readSuppressed(env, now, aws.fetcher)).toEqual(["mom@example.com"]);
    expect(aws.queries[0]!.searchParams.get("StartDate")).toBe(new Date(now - 30 * 86400_000).toISOString());
    expect(db.raw.prepare("SELECT kind, detail FROM events WHERE repo_id = 1").get()).toEqual({
      kind: "email_suppressed",
      detail: "Amazon SES stopped email to mom@example.com because it bounced. Guardian won't email it.",
    });
    expect((await sesBook(env, aws.fetcher).list())[0]).toEqual({ email: "mom@example.com", verified: null });
    await expect(mailer(env, aws.fetcher)!.send({ from: FROM, to: "mom@example.com", subject: "s", text: "t" })).rejects.toMatchObject({ code: "E_RECIPIENT_SUPPRESSED" });
    expect(aws.sent).toHaveLength(0);
    // Next time it reads from about an hour before the last look, and doesn't note it twice.
    expect(await readSuppressed(env, now + 3600_000, aws.fetcher)).toEqual([]);
    expect(aws.queries[1]!.searchParams.get("StartDate")).toBe(new Date(now - 3600_000).toISOString());
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 1 });
  });

  it("copies again after a trip back to Cloudflare, keeping what was already confirmed", async () => {
    aws.cfList.push({ tag: "t1", email: "done@example.com", verified: "2026-12-01T00:00:00Z" });
    await copyFromCloudflare(env, aws.fetcher);
    aws.cfList.push({ tag: "t2", email: "later@example.com", verified: "2027-01-05T00:00:00Z" });
    expect(await copyFromCloudflare(env, aws.fetcher)).toBeNull();
    await forgetCopy(db);
    expect(await copyFromCloudflare(env, aws.fetcher)).toBe(2);
    expect((await sesBook(env, aws.fetcher).list()).map((e) => e.email).sort()).toEqual(["done@example.com", "later@example.com"]);
  });

  it("takes a former user's address off Guardian's list", async () => {
    const book = sesBook(env, aws.fetcher);
    db.raw.prepare("INSERT INTO email_addresses (email, confirmed_at, asked_at) VALUES ('gone@example.com', 1, 1)").run();
    expect(await book.remove("gone@example.com")).toBe(true);
    expect(await book.remove("gone@example.com")).toBe(false);
  });
});

describe("with email on Cloudflare, nothing changes", () => {
  let db: ReturnType<typeof makeD1>;
  const realFetch = globalThis.fetch;
  let calls: string[];
  beforeEach(() => {
    forgetSettings();
    db = makeD1();
    calls = [];
    globalThis.fetch = (async (i: RequestInfo | URL) => {
      calls.push(String(i));
      return new Response(JSON.stringify({ success: true, result: [] }));
    }) as typeof fetch;
    db.raw.prepare("INSERT INTO repos (repo_id, full_name, installation_id, app, status, mode, updated_at) VALUES (1, 'u/r1', 1, 'trio', 'protected', 'live', 0)").run();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    forgetSettings();
  });
  // SES keys set, setting left on Cloudflare.
  const env = () => ({ DB: db, GITHUB_APP_PRIVATE_KEY: pem, CF_ACCOUNT_ID: "acct", CF_EMAIL_TOKEN: "tok", ...KEYS, EMAIL: { send: async () => ({ messageId: "x" }) } });

  it("uses Cloudflare's list and sender even with SES keys set", () => {
    const e = env();
    expect(addressBook(e)?.kind).toBe("cloudflare");
    expect(mailer(e)).toBe(e.EMAIL);
  });

  it("counts a Cloudflare verified time that doesn't parse as verified, as before", async () => {
    const f = (async () => new Response(JSON.stringify({ success: true, result: [{ tag: "t", email: "a@example.com", verified: "soon" }] }))) as unknown as typeof fetch;
    expect(await cloudflareBook({ accountId: "a", token: "t" }, f).list()).toEqual([{ email: "a@example.com", verified: 1 }]);
  });

  it("sets an admin-entered address without asking Cloudflare, with the same message", async () => {
    expect(await setAlertEmail(env() as never, 1, "Mom@Example.com")).toBe("Alerts will go to mom@example.com. It must be a verified destination address in Cloudflare, or sending fails.");
    expect(calls).toEqual([]);
  });

  it("never confirms anything from a Guardian link", async () => {
    const e = env();
    db.raw.prepare("INSERT INTO email_addresses (email, confirmed_at, asked_at) VALUES ('a@example.com', NULL, 1)").run();
    const link = (await confirmLink(e, "a@example.com")).replace("https://guardian.mkitchin.com", "https://g.example");
    const REPO_GUARDIAN = { idFromName: (n: string) => n, get: () => ({ catchUpEmail: async () => undefined }) };
    const r = await worker.fetch(new Request(link, { method: "POST", headers: { origin: "https://g.example" } }), { ...e, REPO_GUARDIAN } as never, {} as never);
    expect(await r.text()).toContain("This link has expired");
    expect(db.raw.prepare("SELECT confirmed_at FROM email_addresses").get()).toEqual({ confirmed_at: null });
  });
});
