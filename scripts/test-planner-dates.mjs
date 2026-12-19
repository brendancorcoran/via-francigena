#!/usr/bin/env node
/**
 * Unit checks for planner date ↔ stage mapping (rest days, boundaries, invalid ranges).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WALK_START_ISO,
  WALK_END_ISO,
  stageForDate,
  selectionFromDateRange,
  describeJoinWindow,
  summarizeSelection,
  formatPlannerDay,
  placeStartLabel,
  placeFinishLabel,
  oneWeekEndIndex,
  isIsoWithinWalk,
  isValidIsoCalendarDate,
  clampIsoToWalk,
} from "./lib/planner-dates.mjs";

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

check("walk window constants", WALK_START_ISO === "2027-05-29" && WALK_END_ISO === "2027-07-27");
check("stages cover every day", stages.length === 60);

const first = stageForDate(stages, "2027-05-29");
const last = stageForDate(stages, "2027-07-27");
check("29 May maps to arrival rest A", first?.id === "A" && first?.rest === true);

const arrivalOnly = selectionFromDateRange(stages, "2027-05-29", "2027-05-29");
check("single arrival day ok", arrivalOnly.ok === true && arrivalOnly.startId === "A");
if (arrivalOnly.ok) {
  const msg = describeJoinWindow(arrivalOnly.start, arrivalOnly.end, 0);
  check(
    "arrival-only wording",
    /arrives in Aigle/.test(msg) && /arrival day/.test(msg) && /no walking/.test(msg),
    msg,
  );
  const sum = summarizeSelection({
    startDate: arrivalOnly.start.date,
    endDate: arrivalOnly.end.date,
    walkingDays: 0,
    restDays: 0,
    arrivalDays: 1,
    totalKm: 0,
    totalMiles: 0,
    totalAscent: 0,
    totalDescent: 0,
  });
  check("arrival-only summary", /arrival day/.test(sum.lead) && /no walking/.test(sum.lead), sum.lead);
}

const fullWalk = summarizeSelection({
  startDate: "2027-05-29",
  endDate: "2027-07-27",
  walkingDays: 50,
  restDays: 9,
  arrivalDays: 1,
  totalKm: 1085.8,
  totalMiles: 675,
  totalAscent: 1,
  totalDescent: 1,
});
check(
  "full-walk summary names arrival and 9 rest days",
  /an arrival day/.test(fullWalk.lead) &&
    /9 rest days/.test(fullWalk.lead) &&
    /50 days walking/.test(fullWalk.lead) &&
    !/10 rest days/.test(fullWalk.lead),
  fullWalk.lead,
);
check("27 July maps to stage 50 Rome", last?.id === "50" && last?.end === "Rome");
check("unknown date returns undefined", stageForDate(stages, "2027-05-28") === undefined);

const aostaWindow = selectionFromDateRange(stages, "2027-06-06", "2027-06-09");
check("Aosta rest→9 Jun ok", aostaWindow.ok === true);
if (aostaWindow.ok) {
  check("starts at rest B", aostaWindow.startId === "B");
  check("ends at stage 10", aostaWindow.endId === "10");
  const walking = stages
    .slice(
      stages.findIndex((s) => s.id === "B"),
      stages.findIndex((s) => s.id === "10") + 1,
    )
    .filter((s) => !s.rest);
  const msg = describeJoinWindow(aostaWindow.start, aostaWindow.end, walking.length);
  check(
    "join sentence names Aosta and Pont-Saint-Martin",
    /join at Aosta/.test(msg) && /finish at Pont-Saint-Martin/.test(msg),
    msg,
  );
}

const restOnly = selectionFromDateRange(stages, "2027-06-06", "2027-06-06");
check("single rest day ok", restOnly.ok === true && restOnly.startId === "B");
if (restOnly.ok) {
  const msg = describeJoinWindow(restOnly.start, restOnly.end, 0);
  check("rest-only wording", /resting in Aosta/.test(msg) && /no walking/.test(msg), msg);
  const sum = summarizeSelection({
    startDate: restOnly.start.date,
    endDate: restOnly.end.date,
    walkingDays: 0,
    restDays: 1,
    totalKm: 0,
    totalMiles: 0,
    totalAscent: 0,
    totalDescent: 0,
  });
  check("rest-only summary", /rest day/.test(sum.lead) && /no walking/.test(sum.lead), sum.lead);
  check("rest-only no climbing line", sum.climbing === "");
}

const restEnd = selectionFromDateRange(stages, "2027-06-10", "2027-06-12");
check("window ending on rest C", restEnd.ok && restEnd.startId === "11" && restEnd.endId === "C");
if (restEnd.ok) {
  const msg = describeJoinWindow(restEnd.start, restEnd.end, 2);
  check("finish town is Viverone on rest end", /finish at Viverone/.test(msg), msg);
}

check(
  "reversed dates",
  selectionFromDateRange(stages, "2027-06-10", "2027-06-06").reason === "reversed",
);
check(
  "before walk",
  selectionFromDateRange(stages, "2027-05-01", "2027-05-29").reason === "out_of_range",
);
check(
  "after walk",
  selectionFromDateRange(stages, "2027-07-27", "2027-08-01").reason === "out_of_range",
);
check("empty from", selectionFromDateRange(stages, "", "2027-06-01").reason === "empty");
check("bad shape", selectionFromDateRange(stages, "06-01-2027", "2027-06-02").reason === "invalid");
check("full walk", selectionFromDateRange(stages, WALK_START_ISO, WALK_END_ISO).ok === true);

const sumWalk = summarizeSelection({
  startDate: "2027-06-06",
  endDate: "2027-06-09",
  walkingDays: 3,
  restDays: 1,
  totalKm: 60,
  totalMiles: 37,
  totalAscent: 1200,
  totalDescent: 900,
});
check(
  "walking lead sentence",
  /3 days walking/.test(sumWalk.lead) &&
    /1 rest day/.test(sumWalk.lead) &&
    /60 km \(37 miles\)/.test(sumWalk.lead),
  sumWalk.lead,
);
check(
  "climbing wording",
  /Climbing: 1,200 m up, 900 m down/.test(sumWalk.climbing),
  sumWalk.climbing,
);
check("no ascent/descent words", !/ascent|descent/i.test(sumWalk.lead + sumWalk.climbing));

const stage8 = stages.find((s) => s.id === "8");
check("place start label", placeStartLabel(stage8).startsWith("Aosta –"));
check("place finish label", placeFinishLabel(stage8).startsWith("Châtillon –"));
check(
  "formatPlannerDay has weekday",
  /Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday/.test(formatPlannerDay("2027-06-06")),
);
check("one week from index 0", oneWeekEndIndex(60, 0) === 6);
check("one week near end", oneWeekEndIndex(60, 58) === 59);
check("isIsoWithinWalk", isIsoWithinWalk("2027-05-29") && !isIsoWithinWalk("2027-05-28"));
check("clamp below", clampIsoToWalk("2027-05-01") === WALK_START_ISO);
check("clamp above", clampIsoToWalk("2027-08-01") === WALK_END_ISO);
check("valid calendar date", isValidIsoCalendarDate("2027-06-10"));
check("reject 31 Feb", !isValidIsoCalendarDate("2027-02-31"));
check("reject incomplete shape", !isValidIsoCalendarDate("2027-06"));
check("reject bad shape", !isValidIsoCalendarDate("06-01-2027"));
check("year 2026 clamps into walk", clampIsoToWalk("2026-06-10") === WALK_START_ISO);
check("year 2028 clamps into walk", clampIsoToWalk("2028-06-10") === WALK_END_ISO);
check("same day range ok", selectionFromDateRange(stages, "2027-06-10", "2027-06-10").ok === true);
check(
  "screenshot reversed range rejected",
  selectionFromDateRange(stages, "2027-06-26", "2027-06-18").reason === "reversed",
);

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nAll planner-dates checks passed.");
