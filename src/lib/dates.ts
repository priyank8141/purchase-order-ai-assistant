/** Tiny ISO date (YYYY-MM-DD) helpers in UTC, so results never depend on the machine timezone. */

const DAY_MS = 86_400_000;

function toUtcMs(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

function fromUtcMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(iso: string, days: number): string {
  return fromUtcMs(toUtcMs(iso) + days * DAY_MS);
}

/** b - a, in whole days. */
export function daysBetween(a: string, b: string): number {
  return Math.round((toUtcMs(b) - toUtcMs(a)) / DAY_MS);
}

export function minDate(a: string, b: string): string {
  return a < b ? a : b;
}

export function maxDate(a: string, b: string): string {
  return a > b ? a : b;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export function weekday(iso: string): string {
  return WEEKDAYS[new Date(toUtcMs(iso)).getUTCDay()]!;
}

/** "2026-11-20 (Fri)": the weekday lets a person spot a wrong date at a glance. */
export function formatDate(iso: string): string {
  return `${iso} (${weekday(iso).slice(0, 3)})`;
}
