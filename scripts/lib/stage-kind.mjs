/**
 * Arrival vs mid-route rest day helpers.
 * Arrival (id A) stays rest:true / 0 km so walking totals stay 50 — labels differ.
 */

/** @param {{ id?: string|number, title?: string, rest?: boolean }} stage */
export function isArrivalDay(stage) {
  if (!stage?.rest) return false;
  return String(stage.id) === "A" || /^Arrival\b/i.test(String(stage.title || ""));
}

/** Mid-route rest day (B–J), not Arrival. */
export function isRestDay(stage) {
  return Boolean(stage?.rest) && !isArrivalDay(stage);
}

/** @param {{ id?: string|number, title?: string, rest?: boolean, start?: string }} stage */
export function nonWalkingPlace(stage) {
  return (
    String(stage.title || "")
      .replace(/^Arrival\s*[-–—]\s*/i, "")
      .replace(/^Rest\s*day\s*[-–—]\s*/i, "")
      .trim() ||
    String(stage.start || "")
  );
}

/** Display label: "Arrival" | "Rest day" | "". */
export function nonWalkingLabel(stage) {
  if (!stage?.rest) return "";
  return isArrivalDay(stage) ? "Arrival" : "Rest day";
}

/** Map / list badge: letter id for arrival, "R" for rest, stage id otherwise. */
export function stageBadgeText(stage) {
  if (!stage?.rest) return String(stage.id);
  return isArrivalDay(stage) ? String(stage.id) : "R";
}

/**
 * Parish-style schedule clause derived from stage counts.
 * e.g. "50 walking stages, an arrival day and 9 rest days — 60 days from 29 May to 27 July 2027"
 */
export function formatScheduleClause({
  walkingStages,
  arrivalDays,
  restDays,
  totalDays,
  startLabel,
  endLabel,
}) {
  const arrivalPart =
    arrivalDays === 1 ? "an arrival day" : `${arrivalDays} arrival days`;
  const restPart = restDays === 1 ? "1 rest day" : `${restDays} rest days`;
  const dates =
    startLabel && endLabel ? ` from ${startLabel} to ${endLabel}` : "";
  return `${walkingStages} walking stages, ${arrivalPart} and ${restPart} — ${totalDays} days${dates}`;
}
