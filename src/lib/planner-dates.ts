/**
 * Date ↔ stage helpers for the Pilgrimage Planner.
 * Pure functions so unit tests can exercise rest days and boundaries.
 *
 * Keep scripts/lib/planner-dates.mjs in sync when changing behaviour.
 */
import { WALK_END_ISO as WALK_END, WALK_START_ISO as WALK_START } from "./site-config";
import { isArrivalDay } from "./stage-kind";
import type { Stage } from "./types";

export const WALK_START_ISO = WALK_START;
export const WALK_END_ISO = WALK_END;

export type DateRangeResult =
  | { ok: true; start: Stage; end: Stage; startId: string; endId: string }
  | { ok: false; reason: "invalid" | "out_of_range" | "empty" | "reversed" };

export type SelectionSummary = { lead: string; climbing: string };

const plannerDayFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
  timeZone: "UTC",
});
const integerFmt = new Intl.NumberFormat("en-GB");

/** Weekday + day + month, e.g. "Saturday 6 June" (UTC calendar day). */
export function formatPlannerDay(iso: string): string {
  if (!iso) return "";
  return plannerDayFmt.format(new Date(`${iso}T12:00:00Z`));
}

export function stageForDate(stages: Stage[], iso: string): Stage | undefined {
  return stages.find((s) => s.date === iso);
}

export function isIsoWithinWalk(iso: string): boolean {
  return Boolean(iso) && iso >= WALK_START_ISO && iso <= WALK_END_ISO;
}

/**
 * True only for a real calendar day (rejects 2027-02-31, half-typed values, NaN).
 * Shape must be YYYY-MM-DD.
 */
export function isValidIsoCalendarDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Clamp an ISO date string into the walk window (or return "" if empty/invalid). */
export function clampIsoToWalk(iso: string): string {
  if (!isValidIsoCalendarDate(iso)) return "";
  if (iso < WALK_START_ISO) return WALK_START_ISO;
  if (iso > WALK_END_ISO) return WALK_END_ISO;
  return iso;
}

/**
 * Map a free-from / free-until date window onto Fr Nicholas's stages.
 * Rest days are first-class calendar entries and are included when they fall in range.
 */
export function selectionFromDateRange(
  stages: Stage[],
  fromIso: string,
  toIso: string,
): DateRangeResult {
  if (!fromIso || !toIso) return { ok: false, reason: "empty" };
  if (!isValidIsoCalendarDate(fromIso) || !isValidIsoCalendarDate(toIso)) {
    return { ok: false, reason: "invalid" };
  }
  if (!isIsoWithinWalk(fromIso) || !isIsoWithinWalk(toIso)) {
    return { ok: false, reason: "out_of_range" };
  }
  if (fromIso > toIso) return { ok: false, reason: "reversed" };

  const start = stageForDate(stages, fromIso);
  const end = stageForDate(stages, toIso);
  if (!start || !end) return { ok: false, reason: "invalid" };

  return {
    ok: true,
    start,
    end,
    startId: String(start.id),
    endId: String(end.id),
  };
}

/** Town shown for "Where will you start?" — arrival / start town that day. */
export function placeStartLabel(stage: Stage): string {
  return `${stage.start} – ${formatPlannerDay(stage.date)}`;
}

/** Town shown for "Where will you finish?" — destination / stay town that day. */
export function placeFinishLabel(stage: Stage): string {
  return `${stage.end} – ${formatPlannerDay(stage.date)}`;
}

/**
 * Plain English for the date-mode confirmation line.
 * Rest-only / arrival-only windows are handled without implying walking days.
 */
export function describeJoinWindow(start: Stage, end: Stage, walkingCount: number): string {
  if (walkingCount === 0) {
    if (String(start.id) === String(end.id)) {
      if (isArrivalDay(start)) {
        return `Fr Nicholas arrives in ${start.start} on ${formatPlannerDay(start.date)}. That day is an arrival day with no walking.`;
      }
      return `Fr Nicholas is resting in ${start.start} on ${formatPlannerDay(start.date)}. That day is a rest day with no walking.`;
    }
    return `Those dates fall on non-walking days (${start.start} to ${end.end}). There is no walking between them.`;
  }
  return `You would join at ${start.start} on ${formatPlannerDay(start.date)} and finish at ${end.end} on ${formatPlannerDay(end.date)}.`;
}

function pluralDays(n: number, singular: string, plural: string): string {
  return n === 1 ? `1 ${singular}` : `${n} ${plural}`;
}

function nonWalkingSummaryPart(restDays: number, arrivalDays: number): string {
  const parts: string[] = [];
  if (arrivalDays === 1) parts.push("an arrival day");
  else if (arrivalDays > 1) parts.push(`${arrivalDays} arrival days`);
  if (restDays === 1) parts.push("1 rest day");
  else if (restDays > 1) parts.push(`${restDays} rest days`);
  if (!parts.length) return "no rest days";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} and ${parts[1]}`;
}

/** Lead sentence + optional climbing line for the results panel. */
export function summarizeSelection(input: {
  startDate: string;
  endDate: string;
  walkingDays: number;
  restDays: number;
  arrivalDays?: number;
  totalKm: number;
  totalMiles: number;
  totalAscent: number;
  totalDescent: number;
}): SelectionSummary {
  const {
    startDate,
    endDate,
    walkingDays,
    restDays,
    arrivalDays = 0,
    totalKm,
    totalMiles,
    totalAscent,
    totalDescent,
  } = input;
  const dateSpan =
    startDate === endDate
      ? formatPlannerDay(startDate)
      : `${formatPlannerDay(startDate)} to ${formatPlannerDay(endDate)}`;

  if (walkingDays === 0) {
    const nonWalk =
      arrivalDays > 0 && restDays === 0
        ? pluralDays(Math.max(arrivalDays, 1), "arrival day", "arrival days")
        : arrivalDays === 0
          ? pluralDays(Math.max(restDays, 1), "rest day", "rest days")
          : nonWalkingSummaryPart(restDays, arrivalDays);
    return {
      lead: `${dateSpan}: ${nonWalk}, no walking.`,
      climbing: "",
    };
  }

  const walkPart = pluralDays(walkingDays, "day walking", "days walking");
  const restPart = nonWalkingSummaryPart(restDays, arrivalDays);
  const km = Number.isInteger(totalKm) ? String(totalKm) : String(totalKm);
  const miles = Number.isInteger(totalMiles) ? String(totalMiles) : String(totalMiles);
  const lead = `${dateSpan}: ${walkPart}, ${restPart}, ${km} km (${miles} miles).`;
  const climbing = `Climbing: ${integerFmt.format(totalAscent)} m up, ${integerFmt.format(totalDescent)} m down`;
  return { lead, climbing };
}

/** End index for a "one week" stretch starting at startIdx (7 calendar entries). */
export function oneWeekEndIndex(stagesLength: number, startIdx: number): number {
  const i0 = startIdx >= 0 ? startIdx : 0;
  return Math.min(stagesLength - 1, i0 + 6);
}
