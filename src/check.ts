// "Check why my build failed": which of a person's repos the check applies to.
// Only repos that signed up in the last two hours and aren't already
// check-only. Repos they had before keep whatever protection they had.
export const CHECK_FRESH = 2 * 3600_000;

export function freshForCheck<T extends { check_only?: number | null; enrolled_at?: number | null }>(rows: T[], now: number): T[] {
  return rows.filter((r) => !r.check_only && (r.enrolled_at ?? 0) >= now - CHECK_FRESH);
}
