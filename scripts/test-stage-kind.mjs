#!/usr/bin/env node
/**
 * Unit checks: Arrival (A) vs mid-route rest days (B–J) labels and counts.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatScheduleClause,
  isArrivalDay,
  isRestDay,
  nonWalkingLabel,
  stageBadgeText,
} from "./lib/stage-kind.mjs";
import { computeRouteTotals } from "./lib/route-totals.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stages = JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));

let failed = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const arrival = stages.find((s) => s.id === "A");
const restB = stages.find((s) => s.id === "B");
const walk1 = stages.find((s) => s.id === "1");

check("A is arrival", isArrivalDay(arrival) && !isRestDay(arrival));
check("B is rest day", isRestDay(restB) && !isArrivalDay(restB));
check("stage 1 is neither", !isArrivalDay(walk1) && !isRestDay(walk1));
check("A label Arrival", nonWalkingLabel(arrival) === "Arrival");
check("B label Rest day", nonWalkingLabel(restB) === "Rest day");
check("A badge A", stageBadgeText(arrival) === "A");
check("B badge R", stageBadgeText(restB) === "R");
check("1 badge 1", stageBadgeText(walk1) === "1");
check("A stays rest:true / 0 km", arrival.rest === true && arrival.distance === 0);

const arrivals = stages.filter(isArrivalDay);
const rests = stages.filter(isRestDay);
const walking = stages.filter((s) => !s.rest);
check(
  "counts: 1 arrival, 9 rest, 50 walking, 60 total",
  arrivals.length === 1 && rests.length === 9 && walking.length === 50 && stages.length === 60,
  `a=${arrivals.length} r=${rests.length} w=${walking.length} t=${stages.length}`,
);

const t = computeRouteTotals(stages);
check("route totals match", t.arrivalDays === 1 && t.restDays === 9 && t.walkingStages === 50);
check(
  "schedule clause",
  t.scheduleClause ===
    formatScheduleClause({
      walkingStages: 50,
      arrivalDays: 1,
      restDays: 9,
      totalDays: 60,
      startLabel: t.startLabel,
      endLabel: t.endLabel,
    }),
  t.scheduleClause,
);

if (failed) {
  console.error(`\n${failed} stage-kind check(s) failed`);
  process.exit(1);
}
console.log("\nAll stage-kind checks passed.");
