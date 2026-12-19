/**
 * Canonical route totals from public/data/stages.json.
 * Use everywhere site copy shows the Aigle→Rome distance so rounded figures cannot drift.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatScheduleClause,
  isArrivalDay,
  isRestDay,
} from "./stage-kind.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const longDateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

function formatLongDate(iso) {
  if (!iso) return "";
  return longDateFmt.format(new Date(`${iso}T12:00:00Z`));
}

/**
 * @param {Array<{ id?: string|number, title?: string, rest?: boolean, distance?: number, distanceMiles?: number, date?: string }>} [stages]
 */
export function computeRouteTotals(stages) {
  const list =
    stages ||
    JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
  const walking = list.filter((s) => !s.rest);
  const arrivalDays = list.filter(isArrivalDay).length;
  const restDays = list.filter(isRestDay).length;
  const totalKmRaw = walking.reduce((n, s) => n + (Number(s.distance) || 0), 0);
  const totalKm = Math.round(totalKmRaw * 10) / 10;
  // Prefer listed stage miles (floor of the sum) so brochure miles match stage cards.
  const totalMiles = Math.floor(
    walking.reduce((n, s) => n + (Number(s.distanceMiles) || 0), 0),
  );
  const totalKmRounded = Math.round(totalKm);
  const fmt = new Intl.NumberFormat("en-GB");
  const firstDate = list[0]?.date || "";
  const lastDate = list[list.length - 1]?.date || "";
  const startLabel = formatLongDate(firstDate);
  const endLabel = formatLongDate(lastDate);
  const scheduleClause = formatScheduleClause({
    walkingStages: walking.length,
    arrivalDays,
    restDays,
    totalDays: list.length,
    startLabel,
    endLabel,
  });
  return {
    totalKm,
    totalMiles,
    totalKmRounded,
    walkingStages: walking.length,
    arrivalDays,
    restDays,
    totalDays: list.length,
    startDate: firstDate,
    endDate: lastDate,
    startLabel,
    endLabel,
    scheduleClause,
    kmExact: fmt.format(totalKm),
    kmRounded: fmt.format(totalKmRounded),
    kmApprox: `~${fmt.format(totalKmRounded)}`,
    miles: String(totalMiles),
  };
}

export function rootDir() {
  return root;
}

export { formatScheduleClause, isArrivalDay, isRestDay };
