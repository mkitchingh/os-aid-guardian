// Signed cookies for signed-in users. The signing key is derived from the
// GitHub App private key, so there is no extra secret to manage; rotating the
// App key signs everyone out, which is the right outcome anyway.

// An App installation that covers all of an account's repositories.
export interface AllReposInstall {
  installation_id: number;
  account_login: string;
  account_type: string | null;
}

export interface Session {
  uid: number; // GitHub user id
  login: string;
  email?: string; // the public email on their GitHub profile, if they show one
  repos: number[]; // repo ids this user can see through the App, checked at sign-in
  waiting?: number[]; // their repos still being looked at, waiting for approval, or turned down
  allRepos?: AllReposInstall[]; // installations they gave all of their repositories, as GitHub said at sign-in
  exp: number; // epoch ms
}

export const SESSION_COOKIE = "guardian_session";
export const STATE_COOKIE = "guardian_oauth";
export const SESSION_HOURS = 12;

const enc = new TextEncoder();
const keyCache = new Map<string, CryptoKey>();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export async function sessionKey(appPrivateKey: string, label = "guardian-session-v1"): Promise<CryptoKey> {
  const cacheId = label + ":" + appPrivateKey.length + ":" + appPrivateKey.slice(-40);
  const hit = keyCache.get(cacheId);
  if (hit) return hit;
  const base = await crypto.subtle.importKey("raw", enc.encode(appPrivateKey), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("os-aid-guardian"), info: enc.encode(label) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
  keyCache.set(cacheId, key);
  return key;
}

export async function seal(key: CryptoKey, value: unknown): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(value)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

export async function unseal<T>(key: CryptoKey, token: string | undefined): Promise<T | null> {
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify("HMAC", key, unb64url(sig), enc.encode(body));
  } catch {
    return null;
  }
  if (!ok) return null;
  try {
    return JSON.parse(new TextDecoder().decode(unb64url(body))) as T;
  } catch {
    return null;
  }
}

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie") ?? "";
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return undefined;
}

export function cookie(name: string, value: string, maxAgeSeconds: number, path = "/"): string {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export async function getSession(req: Request, key: CryptoKey, now = Date.now()): Promise<Session | null> {
  const s = await unseal<Session>(key, readCookie(req, SESSION_COOKIE));
  if (!s || typeof s.exp !== "number" || s.exp < now || !Array.isArray(s.repos)) return null;
  return s;
}

// A stable secret derived from the App private key, as hex. Used for the
// GitHub webhook secret, so there is no extra secret to store.
export async function derivedSecretHex(appPrivateKey: string, label: string): Promise<string> {
  const base = await crypto.subtle.importKey("raw", enc.encode(appPrivateKey), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("os-aid-guardian"), info: enc.encode(label) },
    base,
    256,
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacSha256Hex(secret: string, body: ArrayBuffer | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Compare without leaking where two strings differ.
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
