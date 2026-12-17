#!/usr/bin/env node
/**
 * Fast unit checks for accommodations sheet export / sync / publish / validation.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  SHEET_COLUMNS,
  applySheetRowToStay,
  isPublishYes,
  rowsFromCsv,
  sheetRowFromStay,
  slimStayForPublic,
  toCsv,
} from "./lib/accommodations-sheet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;

/** Published stays currently in the repo (publish=No rows stay sheet-only). */
const PUBLISHED_COUNT = 520;

function check(name, cond, detail = "") {
  if (cond) {
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function runNode(script, args = [], env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

// 0) Schema: 27 columns with provenance after check_notes
{
  check("SHEET_COLUMNS length is 27", SHEET_COLUMNS.length === 27, String(SHEET_COLUMNS.length));
  check(
    "details_source follows check_notes",
    SHEET_COLUMNS.indexOf("details_source") === SHEET_COLUMNS.indexOf("check_notes") + 1,
  );
  check(
    "details_gathered_at follows details_source",
    SHEET_COLUMNS.indexOf("details_gathered_at") === SHEET_COLUMNS.indexOf("details_source") + 1,
  );
  check(
    "details_source / details_gathered_at round-trip via sheet helpers",
    (() => {
      const stages = [{ id: "1", end: "Martigny", start: "Aosta", rest: false }];
      const stay = applySheetRowToStay(
        {
          id: "vf-test-provenance",
          publish: "Yes",
          stage: "1",
          name: "Test Hostel",
          category: "pilgrim_hostel",
          town: "Martigny",
          address: "",
          phone: "",
          email: "",
          website: "https://example.com/",
          booking_url: "",
          beds: "12",
          price_tier: "€25",
          credential_required: "",
          open_season: "Apr–Oct",
          notes: "Pilgrim kitchen",
          lat: "46.1",
          lon: "7.07",
          source: "Manual",
          last_checked: "2026-12-13",
          website_status: "live",
          booking_status: "none",
          verification_status: "verified",
          check_notes: "unit test",
          details_source: "https://example.com/rates; https://example.com/hours",
          details_gathered_at: "2026-12-13",
        },
        undefined,
      );
      const row = sheetRowFromStay(stay, stages);
      const slim = slimStayForPublic(stay);
      return (
        stay.details_source === "https://example.com/rates; https://example.com/hours" &&
        stay.details_gathered_at === "2026-12-13" &&
        stay.cost_note === "€25" &&
        stay.opening_hours === "Apr–Oct" &&
        row.details_source === stay.details_source &&
        row.details_gathered_at === stay.details_gathered_at &&
        row.price_tier === "€25" &&
        row.open_season === "Apr–Oct" &&
        slim.details_source === stay.details_source &&
        slim.details_gathered_at === stay.details_gathered_at &&
        !("check_notes" in slim)
      );
    })(),
  );
}

// 1) Export current JSON → CSV
{
  const res = runNode("scripts/export-accommodations-csv.mjs");
  check("export exits 0", res.status === 0, res.stderr.slice(0, 200));
  const csvPath = join(root, "data/accommodations-sheet.csv");
  const text = readFileSync(csvPath, "utf8");
  const { headers, rows } = rowsFromCsv(text);
  check("export has UTF-8 BOM or clean header", text.charCodeAt(0) === 0xfeff || headers[0] === "id");
  check("export column order", headers.join(",") === SHEET_COLUMNS.join(","), headers.join(","));
  check(
    `export row count is ${PUBLISHED_COUNT}`,
    rows.length === PUBLISHED_COUNT,
    `rows=${rows.length}`,
  );
  check(
    "export all publish=Yes",
    rows.every((r) => isPublishYes(r.publish)),
    `yes=${rows.filter((r) => isPublishYes(r.publish)).length}`,
  );
  check(
    "export includes source before last_checked",
    headers.indexOf("source") === headers.indexOf("last_checked") - 1,
    `source@${headers.indexOf("source")} last_checked@${headers.indexOf("last_checked")}`,
  );
  check(
    "export includes audit + provenance columns",
    [
      "source",
      "last_checked",
      "website_status",
      "booking_status",
      "verification_status",
      "check_notes",
      "details_source",
      "details_gathered_at",
    ].every((c) => headers.includes(c)),
  );
  const sourceCounts = rows.reduce((acc, r) => {
    const s = String(r.source || "");
    acc[s] = (acc[s] || 0) + 1;
    return acc;
  }, {});
  check(
    "export source labels are human-readable",
    Object.keys(sourceCounts).every((k) =>
      ["Original website", "EAVF", "OpenStreetMap", "Manual"].includes(k),
    ),
    JSON.stringify(sourceCounts),
  );
  check(
    "export maps existing/existing+osm → Original website",
    (sourceCounts["Original website"] || 0) === 38,
    JSON.stringify(sourceCounts),
  );
  check(
    "export maps viefrancigene.org → EAVF",
    (sourceCounts.EAVF || 0) === 232,
    JSON.stringify(sourceCounts),
  );
  check(
    "export maps osm → OpenStreetMap",
    (sourceCounts.OpenStreetMap || 0) === 250,
    JSON.stringify(sourceCounts),
  );
}

// 2) Round-trip sync (no geocode) preserves published stays + frontend fields
{
  const before = JSON.parse(readFileSync(join(root, "public/data/accommodations.json"), "utf8"));
  const res = runNode("scripts/sync-accommodations-sheet.mjs", [
    "--file",
    "data/accommodations-sheet.csv",
    "--no-geocode",
  ]);
  check("round-trip sync exits 0", res.status === 0, res.stderr.slice(0, 300));
  const after = JSON.parse(readFileSync(join(root, "public/data/accommodations.json"), "utf8"));
  check(
    `round-trip count stays ${PUBLISHED_COUNT}`,
    after.accommodations.length === PUBLISHED_COUNT,
    String(after.accommodations.length),
  );
  const sample = after.accommodations.find((s) => s.id === "vf-001") || after.accommodations[0];
  check("round-trip stay has id/name/category/stage", Boolean(sample?.id && sample?.name && sample?.category && sample?.primary_stage));
  check(
    "round-trip keeps distance_from_trail_m field present",
    after.accommodations.some((s) => s.distance_from_trail_m != null),
  );
  check(
    "round-trip keeps booking_url on known stay",
    Boolean(after.accommodations.find((s) => s.id === "vf-001")?.booking_url),
  );
  // Prefer live after-state for subsequent tests; snapshot ids.
  const beforeIds = new Set(before.accommodations.map((s) => s.id));
  const afterIds = new Set(after.accommodations.map((s) => s.id));
  check(
    "round-trip preserves all ids",
    beforeIds.size === afterIds.size && [...beforeIds].every((id) => afterIds.has(id)),
  );
  const byId = new Map(after.accommodations.map((s) => [s.id, s]));
  const beforeById = new Map(before.accommodations.map((s) => [s.id, s]));
  let sourceOk = 0;
  let provenanceOk = 0;
  let provenanceTotal = 0;
  for (const [id, stay] of beforeById) {
    const next = byId.get(id);
    if (!next) continue;
    // Human sheet labels round-trip back to the same internal family.
    const prev = String(stay.source || "");
    const got = String(next.source || "");
    const same =
      got === prev ||
      (prev === "existing+osm" && got === "existing+osm") ||
      (prev === "existing" && got === "existing") ||
      (prev === "osm" && got === "osm") ||
      (prev === "viefrancigene.org" && got === "viefrancigene.org");
    if (same) sourceOk += 1;
    if (stay.details_source || stay.details_gathered_at) {
      provenanceTotal += 1;
      if (
        String(next.details_source || "") === String(stay.details_source || "") &&
        String(next.details_gathered_at || "") === String(stay.details_gathered_at || "")
      ) {
        provenanceOk += 1;
      }
    }
  }
  check("round-trip preserves internal source codes", sourceOk === beforeById.size, `${sourceOk}/${beforeById.size}`);
  check(
    "round-trip preserves details_source / details_gathered_at",
    provenanceTotal === 0 || provenanceOk === provenanceTotal,
    `${provenanceOk}/${provenanceTotal}`,
  );
  check(
    "source never required for public Stay card fields",
    Boolean(sample?.name && sample?.category && sample?.primary_stage),
  );
  const cheval = after.accommodations.find((s) => /hostellerie du cheval blanc/i.test(s.name));
  check(
    "round-trip Hostellerie du Cheval Blanc stays hotel",
    cheval?.category === "hotel" && Number(cheval?.stars) === 4,
    `category=${cheval?.category} stars=${cheval?.stars}`,
  );
}

{
  const stay = applySheetRowToStay(
    {
      id: "vf-hostellerie-test",
      publish: "Yes",
      stage: "7",
      name: "Hostellerie du Cheval Blanc",
      category: "HOSTEL",
      town: "Aosta",
      address: "Via Clavalité 20",
      notes: "stars: 4",
      lat: "45.738932",
      lon: "7.336796",
    },
    undefined,
  );
  check(
    "sheet HOSTEL + Hostellerie + stars: 4 → hotel with stars=4 and cleaned notes",
    stay.category === "hotel" && stay.stars === 4 && !/\bstars?\s*[:=]/i.test(stay.notes),
    `category=${stay.category} stars=${stay.stars} notes=${JSON.stringify(stay.notes)}`,
  );
}

{
  // mobile_phone is not a sheet column — sync preserves the repo value, then
  // accommodation-overrides.json must still win so Italian +39 fixes stick.
  const stay = applySheetRowToStay(
    {
      id: "vf-100",
      publish: "Yes",
      stage: "13",
      name: "Ostello Amici della VF Santhià",
      category: "pilgrim_hostel",
      town: "Santhià",
      address: "Via della Madonnetta 2",
      phone: "+39 388 633 3865",
      email: "info@example.com",
      website: "https://example.com/",
      beds: "25",
      notes: "",
      lat: "45.366417",
      lon: "8.174443",
    },
    { mobile_phone: "388.6333865", whatsapp: "" },
    {
      overrides: {
        "vf-100": { mobile_phone: "+39 388 6333865", beds: "25" },
      },
    },
  );
  check(
    "sheet sync honours mobile_phone override for vf-100",
    stay.mobile_phone === "+39 388 6333865",
    stay.mobile_phone,
  );
}

// 3) publish=No excludes a row
{
  const csvPath = join(root, "data/accommodations-sheet.csv");
  const original = readFileSync(csvPath, "utf8");
  const { headers, rows } = rowsFromCsv(original);
  const target = rows.find((r) => r.id === "vf-001") || rows[0];
  const targetId = target.id;
  target.publish = "No";
  const tmpCsv = join(root, "data/_tmp-publish-no.csv");
  writeFileSync(tmpCsv, toCsv(headers, rows, { bom: true }));

  // Backup live JSON
  const bakDir = mkdtempSync(join(tmpdir(), "vf-acc-"));
  copyFileSync(join(root, "public/data/accommodations.json"), join(bakDir, "accommodations.json"));
  copyFileSync(join(root, "src/data/accommodations.json"), join(bakDir, "src-accommodations.json"));
  copyFileSync(join(root, "public/data/accommodations.csv"), join(bakDir, "accommodations.csv"));
  copyFileSync(join(root, "src/data/accommodations.csv"), join(bakDir, "src-accommodations.csv"));

  try {
    const res = runNode("scripts/sync-accommodations-sheet.mjs", [
      "--file",
      "data/_tmp-publish-no.csv",
      "--no-geocode",
    ]);
    check("publish=No sync exits 0", res.status === 0, res.stderr.slice(0, 200));
    const after = JSON.parse(readFileSync(join(root, "public/data/accommodations.json"), "utf8"));
    check(
      "publish=No excludes the stay from JSON",
      !after.accommodations.some((s) => s.id === targetId),
      `count=${after.accommodations.length}`,
    );
    check(
      `publish=No yields ${PUBLISHED_COUNT - 1} stays`,
      after.accommodations.length === PUBLISHED_COUNT - 1,
      String(after.accommodations.length),
    );
  } finally {
    copyFileSync(join(bakDir, "accommodations.json"), join(root, "public/data/accommodations.json"));
    copyFileSync(join(bakDir, "src-accommodations.json"), join(root, "src/data/accommodations.json"));
    copyFileSync(join(bakDir, "accommodations.csv"), join(root, "public/data/accommodations.csv"));
    copyFileSync(join(bakDir, "src-accommodations.csv"), join(root, "src/data/accommodations.csv"));
    writeFileSync(csvPath, original);
    rmSync(tmpCsv, { force: true });
    rmSync(bakDir, { recursive: true, force: true });
  }
}

// 4) Invalid published row fails with clear row number
{
  const csvPath = join(root, "data/accommodations-sheet.csv");
  const original = readFileSync(csvPath, "utf8");
  const { headers, rows } = rowsFromCsv(original);
  const target = rows[3];
  const rowNum = target.__row;
  target.category = "not-a-real-category";
  target.publish = "Yes";
  const tmpCsv = join(root, "data/_tmp-invalid.csv");
  writeFileSync(tmpCsv, toCsv(headers, rows, { bom: true }));
  try {
    const res = runNode("scripts/sync-accommodations-sheet.mjs", [
      "--file",
      "data/_tmp-invalid.csv",
      "--no-geocode",
      "--dry-run",
    ]);
    check("invalid category exits non-zero", res.status !== 0, `status=${res.status}`);
    const errText = `${res.stdout}\n${res.stderr}`;
    check(
      "invalid category names row number",
      new RegExp(`row ${rowNum}:`, "i").test(errText) && /invalid category/i.test(errText),
      errText.slice(0, 240),
    );
  } finally {
    writeFileSync(csvPath, original);
    rmSync(tmpCsv, { force: true });
  }
}

if (failed) {
  console.error(`\n${failed} accommodations-sheet test(s) failed`);
  process.exit(1);
}
console.log("\nAll accommodations-sheet tests passed");
