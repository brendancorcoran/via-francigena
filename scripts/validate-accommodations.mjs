#!/usr/bin/env node
/**
 * Deterministic accommodation data + card-hygiene checks.
 * Fails CI when classification, raw field leaks, coords, or URLs regress.
 *
 * Usage: npm run validate:accommodations
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAccommodationsDoc, loadStages } from "./lib/accommodations-sheet.mjs";
import {
  VALID_STAY_CATEGORIES,
  auditStay,
  EXPECTED_REST_STAY_SOURCE,
  extractStars,
  formatSleepsLabel,
  inferStayCategory,
  looksLikeRawKv,
  sanitizeCostNote,
  sanitizeStayNotes,
  stayHasCoords,
  staySourceStageId,
  textHasBedCount,
} from "./lib/stay-quality.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAIL_CATEGORIES = new Set([
  "type_classification",
  "invalid_category",
  "raw_stars",
  "raw_field_leak",
  "missing_name",
  "coords",
  "distance",
  "url",
  "whitespace",
  "capitalisation",
]);

function check(name, cond, detail = "") {
  if (cond) {
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
    return true;
  }
  console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  return false;
}

const stages = loadStages(root);
const stagesById = new Map(stages.map((s) => [String(s.id), s]));
const doc = loadAccommodationsDoc(root);
const stays = doc.accommodations || [];

let failed = 0;
if (!check("accommodations loaded", stays.length > 0, String(stays.length))) failed += 1;

const cheval = stays.find((s) => /hostellerie du cheval blanc/i.test(s.name));
if (
  !check(
    "Hostellerie du Cheval Blanc is classified hotel (not hostel)",
    cheval?.category === "hotel",
    `category=${cheval?.category} id=${cheval?.id}`,
  )
) {
  failed += 1;
}
if (
  !check(
    "Hostellerie du Cheval Blanc has a 4-star rating field (not raw notes)",
    Number(cheval?.stars) === 4 && !/\bstars?\s*[:=]/i.test(String(cheval?.notes || "")),
    `stars=${cheval?.stars} notes=${JSON.stringify(cheval?.notes || "")}`,
  )
) {
  failed += 1;
}

const hostellerieHostel = stays.filter(
  (s) => /\bhostellerie\b/i.test(s.name) && s.category === "hostel",
);
if (
  !check(
    "no Hostellerie tagged hostel (substring 'host' trap)",
    hostellerieHostel.length === 0,
    hostellerieHostel.map((s) => s.name).join(" | "),
  )
) {
  failed += 1;
}

const hotelAsHostel = stays.filter(
  (s) => /\b(hotel|albergo)\b/i.test(s.name) && s.category === "hostel",
);
if (
  !check(
    "no Hotel/Albergo tagged hostel",
    hotelAsHostel.length === 0,
    hotelAsHostel.map((s) => `${s.id} ${s.name}`).join(" | "),
  )
) {
  failed += 1;
}

const inferMiss = stays.filter((s) => {
  const inferred = inferStayCategory(s);
  return inferred && inferred !== s.category && VALID_STAY_CATEGORIES.has(inferred);
});
// After improveStay, remaining mismatches should be none for high-confidence name rules.
const highMiss = inferMiss.filter((s) => inferStayCategory(s) !== s.category);
if (
  !check(
    "stored category matches inferred category",
    highMiss.length === 0,
    highMiss
      .slice(0, 8)
      .map((s) => `${s.id}:${s.category}→${inferStayCategory(s)}`)
      .join(" | "),
  )
) {
  failed += 1;
}

const rawStars = stays.filter((s) =>
  ["notes", "cost_note", "beds", "opening_hours"].some((f) => extractStars(s[f]) && looksLikeRawKv(s[f])),
);
if (
  !check(
    "no raw stars: N leaking in notes/cost/beds/hours",
    rawStars.length === 0,
    rawStars.map((s) => s.id).join(" | "),
  )
) {
  failed += 1;
}

const displayLeaks = stays.filter((s) => looksLikeRawKv(sanitizeStayNotes(s.notes, { beds: s.beds })));
if (
  !check(
    "sanitized notes have no key:value leaks",
    displayLeaks.length === 0,
    displayLeaks.map((s) => s.id).join(" | "),
  )
) {
  failed += 1;
}

/** Rendered stay copy must not contain bed headcounts; only "Sleeps N" is allowed. */
const bedCountLeaks = stays.filter((s) => {
  const notes = sanitizeStayNotes(s.notes, { beds: s.beds });
  const cost = sanitizeCostNote(s.cost_note);
  const sleeps = formatSleepsLabel(s.beds);
  const rendered = [sleeps, cost, notes].filter(Boolean).join(" · ");
  // Strip the allowed Sleeps label before testing for leftover bed counts.
  const withoutSleeps = rendered.replace(/\bSleeps \d+\b/g, "");
  return textHasBedCount(withoutSleeps) || textHasBedCount(notes) || textHasBedCount(cost);
});
if (
  !check(
    "no rendered stay text contains a bed count (only Sleeps N)",
    bedCountLeaks.length === 0,
    bedCountLeaks
      .slice(0, 12)
      .map((s) => s.id)
      .join(" | "),
  )
) {
  failed += 1;
}

const nullish = stays.filter((s) =>
  ["name", "town", "address", "notes", "cost_note", "beds"].some((f) =>
    /\b(null|undefined|NaN)\b/.test(String(s[f] || "")),
  ),
);
if (!check("no null/undefined/NaN in display fields", nullish.length === 0, nullish.map((s) => s.id).join(" | "))) {
  failed += 1;
}

let issueFails = 0;
const byCat = {};
for (const stay of stays) {
  const issues = auditStay(stay, { stagesById });
  for (const issue of issues) {
    byCat[issue.category] = (byCat[issue.category] || 0) + 1;
    if (FAIL_CATEGORIES.has(issue.category)) {
      issueFails += 1;
      if (issueFails <= 25) {
        console.error(
          `FAIL  ${issue.category} ${issue.id} ${issue.field}: ${JSON.stringify(issue.current_value).slice(0, 80)}`,
        );
      }
    }
  }
}
if (
  !check(
    "auditStay reports no blocking issues",
    issueFails === 0,
    issueFails ? `${issueFails} blocking (${JSON.stringify(byCat)})` : JSON.stringify(byCat),
  )
) {
  failed += 1;
}

const pubPath = join(root, "public/data/accommodations.json");
if (existsSync(pubPath)) {
  const pub = JSON.parse(readFileSync(pubPath, "utf8"));
  const pubCheval = (pub.accommodations || []).find((s) => s.id === cheval?.id);
  if (
    !check(
      "public JSON Hostellerie is hotel with stars",
      pubCheval?.category === "hotel" && Number(pubCheval?.stars) === 4,
      `category=${pubCheval?.category} stars=${pubCheval?.stars}`,
    )
  ) {
    failed += 1;
  }
  const stagePath = join(root, "public/data/accommodations/stage-7.json");
  if (existsSync(stagePath)) {
    const stage7 = JSON.parse(readFileSync(stagePath, "utf8"));
    const s7 = (stage7.accommodations || []).find((s) => s.id === cheval?.id);
    if (
      !check(
        "stage-7.json Hostellerie is hotel",
        s7?.category === "hotel" && !/\bstars?\s*[:=]/i.test(String(s7?.notes || "")),
        `category=${s7?.category} notes=${JSON.stringify(s7?.notes || "")}`,
      )
    ) {
      failed += 1;
    }
  }
}

const restIds = stages.filter((s) => s.rest).map((s) => String(s.id));
if (
  !check(
    "arrival A and rest days B–J are present",
    restIds.join(",") === "A,B,C,D,E,F,G,H,I,J",
    restIds.join(","),
  )
) {
  failed += 1;
}

for (const [restId, expected] of Object.entries(EXPECTED_REST_STAY_SOURCE)) {
  const stage = stagesById.get(restId);
  const got = stage ? staySourceStageId(stage, stages) : "(missing)";
  const kind = restId === "A" ? "arrival" : "rest";
  if (!check(`${kind} ${restId} stay sheet is inbound stage ${expected}`, got === expected, `got=${got}`)) {
    failed += 1;
  }
}

function loadStageSheet(sheetId) {
  const p = join(root, "public/data/accommodations", `stage-${sheetId}.json`);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

let pinListMismatches = 0;
const mismatchDetails = [];
for (const stage of stages) {
  const pageId = String(stage.id);
  const sourceId = staySourceStageId(stage, stages);
  const sheet = loadStageSheet(sourceId);
  if (!sheet) {
    pinListMismatches += 1;
    mismatchDetails.push(`${pageId}: missing stage-${sourceId}.json`);
    continue;
  }
  const list = Array.isArray(sheet.accommodations) ? sheet.accommodations : [];
  const pinCount = list.filter(stayHasCoords).length;
  const listCount = list.length;
  if (stage.rest && listCount === 0) {
    pinListMismatches += 1;
    mismatchDetails.push(`${pageId}: rest-day list is empty (source ${sourceId})`);
  }
  // Pin count == list count: every listed stay is geocoded, so the map and
  // the list are the same set.
  if (pinCount !== listCount) {
    pinListMismatches += 1;
    mismatchDetails.push(`${pageId}: pins=${pinCount} list=${listCount} source=${sourceId}`);
  }
}

const lucca = loadStageSheet(EXPECTED_REST_STAY_SOURCE.G);
const puccini = (lucca?.accommodations || []).find((s) => /piccolo hotel puccini/i.test(s.name || ""));
if (
  !check(
    "Rest G (Lucca) lists Piccolo Hotel Puccini from stage 32",
    Boolean(puccini && stayHasCoords(puccini)),
    puccini ? puccini.id : "missing",
  )
) {
  failed += 1;
}

if (
  !check(
    "pin count equals list count for every stage, arrival, and rest day (geocoded cards)",
    pinListMismatches === 0,
    mismatchDetails.slice(0, 12).join(" | "),
  )
) {
  failed += 1;
}

const ungeocoded = [];
for (const stage of stages) {
  const sourceId = staySourceStageId(stage, stages);
  if (String(stage.id) !== sourceId && stage.rest) continue;
  const sheet = loadStageSheet(sourceId);
  for (const stay of sheet?.accommodations || []) {
    if (!stayHasCoords(stay)) ungeocoded.push(`${sourceId}:${stay.id}`);
  }
}
if (
  !check(
    "every published stay has coordinates (including vf-116)",
    ungeocoded.length === 0,
    ungeocoded.join(" | "),
  )
) {
  failed += 1;
}

const stage15 = loadStageSheet("15");
const pescarolo = (stage15?.accommodations || []).find((s) => s.id === "vf-116");
if (
  !check(
    "vf-116 Agriturismo Pescarolo is pinned at Cascina Miradolo",
    stayHasCoords(pescarolo) &&
      Math.abs(pescarolo.lat - 45.2825888) < 0.0002 &&
      Math.abs(pescarolo.lon - 8.5920972) < 0.0002,
    pescarolo ? `${pescarolo.lat},${pescarolo.lon}` : "missing",
  )
) {
  failed += 1;
}

if (failed) {
  console.error(`\n${failed} accommodations validation check(s) failed`);
  process.exit(1);
}
console.log("\nAll accommodations validation checks passed");
