/**
 * Arrival vs mid-route rest day helpers.
 * Arrival (id A) stays rest:true / 0 km so walking totals stay 50 — labels differ.
 */

type StageKindFields = {
  id: string | number;
  title: string;
  rest?: boolean;
  start?: string;
};

/** Arrival day (id A) — rest:true / 0 km, labelled Arrival not Rest day. */
export function isArrivalDay(stage: StageKindFields): boolean {
  if (!stage.rest) return false;
  return String(stage.id) === "A" || /^Arrival\b/i.test(stage.title);
}

/** Mid-route rest day (B–J), not Arrival. */
export function isRestDay(stage: StageKindFields): boolean {
  return Boolean(stage.rest) && !isArrivalDay(stage);
}

export function nonWalkingPlace(stage: Pick<StageKindFields, "title" | "start">): string {
  return (
    stage.title.replace(/^Arrival\s*[-–—]\s*/i, "").replace(/^Rest\s*day\s*[-–—]\s*/i, "").trim() ||
    String(stage.start || "")
  );
}

/** "Arrival" | "Rest day" | "" for walking stages. */
export function nonWalkingLabel(stage: StageKindFields): string {
  if (!stage.rest) return "";
  return isArrivalDay(stage) ? "Arrival" : "Rest day";
}

/** Map / list badge: letter id for arrival, "R" for rest, numeric id otherwise. */
export function stageBadgeText(stage: StageKindFields): string {
  if (!stage.rest) return String(stage.id);
  return isArrivalDay(stage) ? String(stage.id) : "R";
}

/** Parish-style schedule clause from live stage counts. */
export function formatScheduleClause(stats: {
  walkingStages: number;
  arrivalDays: number;
  restDays: number;
  totalEntries: number;
  startLabel: string;
  endLabel: string;
}): string {
  const arrivalPart =
    stats.arrivalDays === 1 ? "an arrival day" : `${stats.arrivalDays} arrival days`;
  const restPart = stats.restDays === 1 ? "1 rest day" : `${stats.restDays} rest days`;
  const dates =
    stats.startLabel && stats.endLabel
      ? ` from ${stats.startLabel} to ${stats.endLabel}`
      : "";
  return `${stats.walkingStages} walking stages, ${arrivalPart} and ${restPart} — ${stats.totalEntries} days${dates}`;
}
