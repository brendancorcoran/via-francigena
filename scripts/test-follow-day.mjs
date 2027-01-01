#!/usr/bin/env node
/**
 * Unit checks for Follow calendar focus + progress (stages.json).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stages = JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));

// Lightweight reimplementation matching src/lib/follow-day.ts (no TS loader).
const WALK_START_ISO = "2027-05-29";
const WALK_END_ISO = "2027-07-27";

function resolveFollowFocus(todayIso) {
  const walking1 = stages.find((s) => !s.rest) || stages[0];
  const end = stages[stages.length - 1];
  if (todayIso < WALK_START_ISO) {
    return { phase: "pre", cardStage: walking1, mapStage: walking1 };
  }
  if (todayIso > WALK_END_ISO) {
    return { phase: "post", cardStage: end, mapStage: end };
  }
  const today = stages.find((s) => s.date === todayIso) || end;
  return { phase: "during", cardStage: today, mapStage: today };
}

function computeWalkProgress(todayIso) {
  const walking = stages.filter((s) => !s.rest);
  const kmTotal = walking.reduce((sum, s) => sum + (s.distance || 0), 0);
  let doneWalking;
  if (todayIso < WALK_START_ISO) doneWalking = [];
  else if (todayIso > WALK_END_ISO) doneWalking = walking;
  else {
    const todayEntry = stages.find((s) => s.date === todayIso);
    if (todayEntry && !todayEntry.rest) {
      doneWalking = walking.filter((s) => s.date <= todayIso);
    } else {
      doneWalking = walking.filter((s) => s.date < todayIso);
    }
  }
  const kmDone = doneWalking.reduce((sum, s) => sum + (s.distance || 0), 0);
  return {
    walkingStageNumber: doneWalking.length,
    walkingStagesTotal: walking.length,
    kmDone,
    kmTotal,
    label: `Stage ${doneWalking.length} of ${walking.length} · ${Math.round(kmDone).toLocaleString("en-GB")} of ${Math.round(kmTotal).toLocaleString("en-GB")} km`,
  };
}

let failed = 0;
function check(name, ok, detail = "") {
  if (ok) console.log(`ok - ${name}`);
  else {
    failed += 1;
    console.error(`not ok - ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const pre = resolveFollowFocus("2027-01-01");
check("pre-walk focuses Stage 1", pre.phase === "pre" && pre.cardStage.id === "1");

const mid = resolveFollowFocus("2027-06-22");
check(
  "22 Jun is Stage 21 Orio Litta → Piacenza",
  mid.phase === "during" &&
    mid.cardStage.id === "21" &&
    mid.cardStage.start === "Orio Litta" &&
    mid.cardStage.end === "Piacenza" &&
    mid.cardStage.distance === 23.9,
);

const prog = computeWalkProgress("2027-06-22");
check("22 Jun progress Stage 21 of 50", prog.walkingStageNumber === 21 && prog.walkingStagesTotal === 50);
check("total km rounds to 1086", Math.round(prog.kmTotal) === 1086, String(prog.kmTotal));
check("progress label includes 1,086 km", /Stage 21 of 50 · .+ of 1,086 km/.test(prog.label), prog.label);

const rest = resolveFollowFocus("2027-06-06");
check("rest day 6 Jun", rest.phase === "during" && rest.cardStage.rest === true);

const post = resolveFollowFocus("2027-08-01");
check("post-walk focuses Rome stage 50", post.phase === "post" && post.cardStage.id === "50" && post.cardStage.end === "Rome");

const full = computeWalkProgress("2027-08-01");
check("post-walk progress complete", full.walkingStageNumber === 50 && Math.round(full.kmDone) === 1086);

if (failed) {
  console.error(`\n${failed} follow-day check(s) failed`);
  process.exit(1);
}
console.log("\nAll follow-day checks passed");
