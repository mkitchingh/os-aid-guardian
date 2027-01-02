// The two Amazon SES calls Guardian makes: send one email, and list addresses
// SES has stopped sending to because they bounced or complained.
// https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html
// https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_ListSuppressedDestinations.html
import { amzDate, sign, type AwsCreds } from "./sigv4";

type Fetcher = typeof fetch;

export const CONFIG_SET = "guardian";

export interface SesConfig extends AwsCreds {}

export function sesConfig(env: { SES_ACCESS_KEY_ID?: string; SES_SECRET_ACCESS_KEY?: string; SES_REGION?: string }): SesConfig | null {
  const accessKeyId = env.SES_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.SES_SECRET_ACCESS_KEY?.trim();
  return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, region: env.SES_REGION?.trim() || "us-east-1" } : null;
}

// Thrown when SES says no. code is SES's error name, like "MessageRejected".
export class SesError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

async function call<T>(c: SesConfig, method: string, path: string, body: unknown, fetcher: Fetcher, now = Date.now()): Promise<T> {
  const url = `https://email.${c.region}.amazonaws.com${path}`;
  const payload = body ? JSON.stringify(body) : "";
  const headers: Record<string, string> = { "content-type": "application/json" };
  Object.assign(headers, await sign(c, "ses", { method, url, headers, body: payload }, amzDate(now)));
  const res = await fetcher(url, { method, headers, body: body ? payload : undefined });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    // Like "MessageRejected:http://internal.amazon.com/" or "com.amazon#MessageRejected".
    const type = String(res.headers.get("x-amzn-errortype") ?? json.__type ?? `HTTP${res.status}`).split(":")[0]!.split("#").pop()!;
    throw new SesError(res.status, type, String(json.message ?? json.Message ?? `HTTP ${res.status}`));
  }
  return json as T;
}

export interface Outgoing {
  from: { email: string; name: string };
  to: string;
  subject: string;
  text: string;
  html?: string;
}

// Returns SES's message id.
export async function sesSend(c: SesConfig, m: Outgoing, fetcher: Fetcher = fetch): Promise<string> {
  const r = await call<{ MessageId: string }>(
    c,
    "POST",
    "/v2/email/outbound-emails",
    {
      FromEmailAddress: `"${m.from.name}" <${m.from.email}>`,
      Destination: { ToAddresses: [m.to] },
      Content: {
        Simple: {
          Subject: { Data: m.subject, Charset: "UTF-8" },
          Body: { Text: { Data: m.text, Charset: "UTF-8" }, ...(m.html ? { Html: { Data: m.html, Charset: "UTF-8" } } : {}) },
        },
      },
      ConfigurationSetName: CONFIG_SET,
    },
    fetcher,
  );
  return r.MessageId;
}

export interface Suppressed {
  email: string;
  reason: "BOUNCE" | "COMPLAINT";
  at: number;
}

// Addresses added to the account's suppression list since `since` (ms), a few pages at most.
export async function listSuppressed(c: SesConfig, since: number, fetcher: Fetcher = fetch): Promise<Suppressed[]> {
  type Page = { SuppressedDestinationSummaries?: { EmailAddress: string; Reason: "BOUNCE" | "COMPLAINT"; LastUpdateTime: number | string }[]; NextToken?: string };
  const out: Suppressed[] = [];
  let token: string | undefined;
  for (let i = 0; i < 5; i++) {
    const q = new URLSearchParams({ StartDate: new Date(since).toISOString(), PageSize: "100", ...(token ? { NextToken: token } : {}) });
    const page = await call<Page>(c, "GET", `/v2/email/suppression/addresses?${q}`, null, fetcher);
    for (const s of page.SuppressedDestinationSummaries ?? []) {
      const t = s.LastUpdateTime;
      out.push({ email: s.EmailAddress.toLowerCase(), reason: s.Reason, at: typeof t === "number" ? t * 1000 : Date.parse(t) });
    }
    token = page.NextToken;
    if (!token) break;
  }
  return out;
}
