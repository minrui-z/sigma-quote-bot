/** Taiwan has no daylight-saving offset changes. All persisted dates use YYYY-MM-DD. */
export const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1_000;
export const DAY_MS = 24 * 60 * 60 * 1_000;

function localDate(nowMs: number): Date {
  if (!Number.isFinite(nowMs)) throw new RangeError('Invalid timestamp');
  return new Date(nowMs + TAIPEI_OFFSET_MS);
}

export function dayKey(nowMs: number): string {
  return localDate(nowMs).toISOString().slice(0, 10);
}

/** The local Monday identifying the containing week. */
export function weekKey(nowMs: number): string {
  const date = localDate(nowMs);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - sinceMonday);
  return date.toISOString().slice(0, 10);
}

export function previousWeekKey(nowMs: number): string {
  return weekKey(nowMs - 7 * DAY_MS);
}

/** Run once on the current local day after 20:00; never replay earlier missed days. */
export function isDailyDue(nowMs: number, lastDay?: string | null): boolean {
  return localDate(nowMs).getUTCHours() >= 20 && lastDay !== dayKey(nowMs);
}
