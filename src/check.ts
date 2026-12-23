// "Check why my build failed": which of a person's repos the check applies to.
// Only repos that signed up in the last two hours and aren't already
// check-only. Repos they had before keep whatever protection they had.
export const CHECK_FRESH = 2 * 3600_000;

// `since` is when the person pressed "Check why my build failed". Only repos
// added after that are part of this check: a repo they signed up to protect
// earlier, even minutes earlier, keeps its protection.
export function freshForCheck<T extends { check_only?: number | null; enrolled_at?: number | null }>(rows: T[], now: number, since: number = now - CHECK_FRESH): T[] {
  const from = Math.max(since - 60_000, now - CHECK_FRESH);
  return rows.filter((r) => !r.check_only && (r.enrolled_at ?? 0) >= from);
}
