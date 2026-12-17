/**
 * Canonical route totals from public/data/stages.json.
 * Use everywhere site copy shows the Aigle→Rome distance so rounded figures cannot drift.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * @param {Array<{ rest?: boolean, distance?: number, distanceMiles?: number }>} [stages]
 */
export function computeRouteTotals(stages) {
  const list =
    stages ||
    JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
  const walking = list.filter((s) => !s.rest);
  const totalKmRaw = walking.reduce((n, s) => n + (Number(s.distance) || 0), 0);
  const totalKm = Math.round(totalKmRaw * 10) / 10;
  // Prefer listed stage miles (floor of the sum) so brochure miles match stage cards.
  const totalMiles = Math.floor(
    walking.reduce((n, s) => n + (Number(s.distanceMiles) || 0), 0),
  );
  const totalKmRounded = Math.round(totalKm);
  const fmt = new Intl.NumberFormat("en-GB");
  return {
    totalKm,
    totalMiles,
    totalKmRounded,
    walkingStages: walking.length,
    kmExact: fmt.format(totalKm),
    kmRounded: fmt.format(totalKmRounded),
    kmApprox: `~${fmt.format(totalKmRounded)}`,
    miles: String(totalMiles),
  };
}

export function rootDir() {
  return root;
}
