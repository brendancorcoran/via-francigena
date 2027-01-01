/**
 * Calendar "today" for Follow / Map Today — UTC date, overridable for QA.
 *
 * Priority: ?date=YYYY-MM-DD → window.__VF_TODAY__ → setCalendarTodayOverride() → real UTC today.
 */

export type CalendarTodaySource = URLSearchParams | null | undefined;

declare global {
  interface Window {
    /** QA / Playwright: force calendar today without a query string. */
    __VF_TODAY__?: string;
  }
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

let injectedOverride: string | null = null;

/** Injectable clock for unit tests (null clears). */
export function setCalendarTodayOverride(iso: string | null): void {
  injectedOverride = iso && ISO_RE.test(iso) ? iso : null;
}

function utcTodayISO(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Resolve the calendar day used by Follow and Map "Today". */
export function calendarTodayISO(params?: CalendarTodaySource): string {
  const fromParams = params?.get("date")?.trim();
  if (fromParams && ISO_RE.test(fromParams)) return fromParams;

  if (typeof window !== "undefined") {
    const win = window.__VF_TODAY__?.trim();
    if (win && ISO_RE.test(win)) return win;
  }

  if (injectedOverride) return injectedOverride;
  return utcTodayISO();
}

/** Whole UTC days from `fromIso` until `toIso` (ceil). */
export function daysUntil(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T12:00:00Z`);
  const b = Date.parse(`${toIso}T12:00:00Z`);
  return Math.ceil((b - a) / 86_400_000);
}
