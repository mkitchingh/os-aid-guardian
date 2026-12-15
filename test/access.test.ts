import { createSign, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { accessConfig, resetAccessCache, verifyAdmin } from "../src/access";
import { sentence } from "../src/admin";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag-123";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const certsFetch = (async () => Response.json({ keys: [jwk] })) as unknown as typeof fetch;
const NOW = Date.parse("2026-12-15T22:00:00Z");

function token(payload: Record<string, unknown>, kid = "k1", key = privateKey) {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "RS256", kid, typ: "JWT" });
  const body = enc(payload);
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(key).toString("base64url");
  return `${head}.${body}.${sig}`;
}

const good = { aud: [AUD], iss: `https://${TEAM}`, email: "Admin@Example.com", exp: NOW / 1000 + 600, iat: NOW / 1000 };
const req = (t?: string) => new Request("https://guardian.example/admin", { headers: t ? { "cf-access-jwt-assertion": t } : {} });
const cfg = accessConfig({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_EMAILS: "admin@example.com" })!;

beforeEach(() => resetAccessCache());

describe("admin access", () => {
  it("is off entirely unless fully configured", () => {
    expect(accessConfig({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD })).toBeNull();
    expect(accessConfig({ ACCESS_AUD: AUD, ADMIN_EMAILS: "a@b.c" })).toBeNull();
  });

  it("accepts a valid Access token for an allowed admin", async () => {
    expect(await verifyAdmin(req(token(good)), cfg, certsFetch, NOW)).toBe("admin@example.com");
  });

  it("rejects everything else", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const cases = [
      undefined,
      "not.a.token",
      token({ ...good, email: "someone@else.com" }),
      token({ ...good, aud: ["other-app"] }),
      token({ ...good, iss: "https://evil.cloudflareaccess.com" }),
      token({ ...good, exp: NOW / 1000 - 1 }),
      token(good, "unknown-kid"),
      token(good, "k1", other),
    ];
    for (const t of cases) expect(await verifyAdmin(req(t), cfg, certsFetch, NOW)).toBeNull();
  });
});

describe("admin sentence", () => {
  const base = { repo_id: 1, full_name: "x/Trio", app: "trio", mode: "dry", last_check_at: null, last_outcome: null };
  it("says plainly what is going on", () => {
    expect(sentence({ ...base, status: "protected", next_check_at: Date.parse("2026-12-20T09:11:00Z"), last_upload_at: null })).toBe(
      "Trio is protected. Next check Sun, Dec 20, 4:11 AM EST. Last TestFlight build not known yet.",
    );
    expect(sentence({ ...base, status: "attention", next_check_at: null, last_upload_at: null, last_outcome: "build_failed" })).toContain(
      "needs a look: the last build failed and needs a person to fix it",
    );
  });
});
