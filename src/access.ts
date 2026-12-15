// Verifies the Cloudflare Access token on admin requests. Access already blocks
// anyone who has not signed in; this check makes sure a request really came
// through Access and belongs to an allowed admin, so nothing else can reach
// the admin pages even if a route is misconfigured.

export interface AccessConfig {
  teamDomain: string; // e.g. "example.cloudflareaccess.com"
  aud: string; // the Access application's audience tag
  adminEmails: string[];
}

interface Jwk extends JsonWebKey {
  kid: string;
}

let certCache: { teamDomain: string; keys: Jwk[]; fetchedAt: number } | null = null;

async function certs(teamDomain: string, fetcher: typeof fetch, force = false): Promise<Jwk[]> {
  const fresh = certCache && certCache.teamDomain === teamDomain && Date.now() - certCache.fetchedAt < 60 * 60_000;
  if (fresh && !force) return certCache!.keys;
  const res = await fetcher(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs ${res.status}`);
  const body = (await res.json()) as { keys: Jwk[] };
  certCache = { teamDomain, keys: body.keys, fetchedAt: Date.now() };
  return body.keys;
}

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function accessConfig(env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; ADMIN_EMAILS?: string }): AccessConfig | null {
  const adminEmails = (env.ADMIN_EMAILS ?? "")
    .split(/[\s,]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || adminEmails.length === 0) return null;
  return { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, adminEmails };
}

// Returns the admin's email, or null if the request is not from an allowed admin.
export async function verifyAdmin(req: Request, cfg: AccessConfig, fetcher: typeof fetch = fetch, now = Date.now()): Promise<string | null> {
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let payload: { aud?: string | string[]; exp?: number; nbf?: number; iss?: string; email?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || !header.kid) return null;

  let keys = await certs(cfg.teamDomain, fetcher);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await certs(cfg.teamDomain, fetcher, true); // keys rotate
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) return null;

  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return null;

  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(cfg.aud)) return null;
  if (payload.iss !== `https://${cfg.teamDomain}`) return null;
  const secs = now / 1000;
  if (!payload.exp || payload.exp < secs) return null;
  if (payload.nbf && payload.nbf > secs + 60) return null;
  const email = payload.email?.toLowerCase();
  if (!email || !cfg.adminEmails.includes(email)) return null;
  return email;
}

export function resetAccessCache() {
  certCache = null;
}
