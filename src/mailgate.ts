// Which alert addresses an email can go to right now. Kept free of mail
// service and storage calls so the rules can be tested on their own.

// How long after Cloudflare verifies an address before Guardian emails it.
// Right after someone clicks the link, the mail service can still refuse it.
export const SETTLE_MS = 10 * 60_000;

// How long to wait before trying an address the mail service refused.
export const REFUSED_RETRY_MS = 60 * 60_000;

// Mail service errors that mean "not this address, not now".
export const REFUSED = new Set(["E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED"]);

export interface Blocked {
  key: string | null; // the email it was refused for
  until: number;
}

export interface Gate {
  ready: string[]; // send to these now
  unverified: string[]; // not confirmed yet, or not on the list at all
  retryAt: number | null; // when to wake to try the ones held back, if any
}

// verifiedAt: when each address was confirmed (null = not yet, missing = not
// on the list). Pass null when the list couldn't be read;
// then only refusals hold anything back.
export function gate(
  all: string[],
  verifiedAt: Map<string, number | null> | null,
  blocked: Record<string, Blocked>,
  key: string | null,
  now: number,
  settleMs = SETTLE_MS,
): Gate {
  const ready: string[] = [];
  const unverified: string[] = [];
  const waits: number[] = [];
  for (const a of all) {
    const b = blocked[a];
    if (b && b.until > now && b.key === key) {
      waits.push(b.until);
      continue;
    }
    if (verifiedAt) {
      const v = verifiedAt.get(a);
      if (v == null) {
        unverified.push(a);
        continue;
      }
      if (v > now - settleMs) {
        waits.push(v + settleMs);
        continue;
      }
    }
    ready.push(a);
  }
  return { ready, unverified: unverified.sort(), retryAt: waits.length ? Math.min(...waits) : null };
}

// Drop expired entries and record new refusals.
export function updateBlocked(blocked: Record<string, Blocked>, refused: string[], key: string | null, now: number): Record<string, Blocked> {
  const next = Object.fromEntries(Object.entries(blocked).filter(([, b]) => b.until > now));
  for (const a of refused) next[a] = { key, until: now + REFUSED_RETRY_MS };
  return next;
}
