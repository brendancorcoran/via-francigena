#!/usr/bin/env node
/**
 * Sync Google Sheet CSV → accommodations.json (+ CSV mirrors).
 *
 * Usage:
 *   npm run sync:accommodations -- --file data/accommodations-sheet.csv
 *   npm run sync:accommodations -- --url <published-csv-url>
 *   ACCOMMODATIONS_SHEET_CSV_URL=... npm run sync:accommodations
 *   npm run sync:accommodations -- --file data/accommodations-sheet.csv --dry-run
 *   npm run sync:accommodations -- --file data/accommodations-sheet.csv --no-geocode
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRESERVE_KEYS,
  SHEET_COLUMNS,
  applySheetRowToStay,
  buildPublicAccommodationsDoc,
  createTrailIndex,
  csvEscape,
  geocodeStay,
  isPublishNo,
  isPublishYes,
  loadAccommodationsDoc,
  loadStages,
  recomputeDistances,
  rowsFromCsv,
  sleep,
  validatePublishedRow,
} from "./lib/accommodations-sheet.mjs";
import { loadOverrides } from "./lib/stay-quality.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const USER_AGENT =
  process.env.VF_NOMINATIM_UA ||
  "ViaFrancigena2027Bot/1.0 (accommodations sync; https://github.com/brendancorcoran/via-francigena)";

function parseArgs(argv) {
  const out = {
    url: process.env.ACCOMMODATIONS_SHEET_CSV_URL || "",
    file: "",
    dryRun: false,
    noGeocode: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--url") out.url = String(argv[++i] || "").trim();
    else if (a === "--file") out.file = String(argv[++i] || "").trim();
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--no-geocode") out.noGeocode = true;
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

function writeJsonCsvMirrors(doc, accommodations) {
  const fields = Array.from(
    new Set([
      ...(doc.fields || []),
      ...SHEET_COLUMNS.filter(
        (c) => !["publish", "stage", "stage_town", "price_tier", "open_season"].includes(c),
      ),
      "stage_ids",
      "primary_stage",
      "cost_note",
      "opening_hours",
      "credential_required",
      "distance_from_trail_m",
      "distance_ref",
      "distance_to_destination_km",
      "distance_to_trail_km",
      "mobile_phone",
      "whatsapp",
      "whatsapp_note",
      "photo_url",
      "booking_search_url",
      "osm_url",
      "source",
      "geocode_method",
      "coord_precision",
      "existing_contact_raw",
      "website_status",
      "booking_status",
      "verification_status",
      "check_notes",
      "details_source",
      "details_gathered_at",
    ]),
  );

  const out = {
    generated: new Date().toISOString().slice(0, 10),
    license_note:
      doc.license_note ||
      "OSM-derived fields (c) OpenStreetMap contributors, ODbL 1.0",
    fields,
    accommodations,
  };

  const jsonText = `${JSON.stringify(out, null, 2)}\n`;
  const header = fields.join(",");
  const csvLines = [
    header,
    ...accommodations.map((stay) =>
      fields
        .map((f) => {
          let v = stay[f];
          if (Array.isArray(v)) v = v.join("|");
          if (v == null) v = "";
          return csvEscape(v);
        })
        .join(","),
    ),
  ];
  const csvText = `${csvLines.join("\n")}\n`;

  const srcJson = join(root, "src/data/accommodations.json");
  const srcCsv = join(root, "src/data/accommodations.csv");
  const pubJson = join(root, "public/data/accommodations.json");
  const pubCsv = join(root, "public/data/accommodations.csv");

  mkdirSync(dirname(srcJson), { recursive: true });
  mkdirSync(dirname(pubJson), { recursive: true });
  // Full pretty JSON+CSV for editors / sheet export (keeps audit fields).
  writeFileSync(srcJson, jsonText);
  writeFileSync(srcCsv, csvText);
  // Slim minified JSON for the live site (drops audit/empty fields ~half the bytes).
  const publicDoc = buildPublicAccommodationsDoc(out);
  writeFileSync(pubJson, `${JSON.stringify(publicDoc)}\n`);
  copyFileSync(srcCsv, pubCsv);
  // Keep per-stage JSON shells in lockstep with the slim public file.
  const split = spawnSync("node", ["scripts/split-accommodations.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  if (split.status !== 0) {
    throw new Error(split.stderr || split.stdout || "split-accommodations failed");
  }
  return { out, publicDoc, srcJson, pubJson };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage:
  node scripts/sync-accommodations-sheet.mjs --file data/accommodations-sheet.csv [--dry-run] [--no-geocode]
  node scripts/sync-accommodations-sheet.mjs --url <csv-url> [--dry-run] [--no-geocode]
  ACCOMMODATIONS_SHEET_CSV_URL=... node scripts/sync-accommodations-sheet.mjs`);
    process.exit(0);
  }

  if (!args.file && !args.url) {
    console.error(
      "Provide --file <path>, --url <csv-url>, or set ACCOMMODATIONS_SHEET_CSV_URL.",
    );
    process.exit(2);
  }

  let csvText = "";
  if (args.file) {
    const path = join(root, args.file);
    if (!existsSync(path)) {
      console.error(`CSV not found: ${path}`);
      process.exit(2);
    }
    csvText = readFileSync(path, "utf8");
  } else {
    const res = await fetch(args.url, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/csv,text/plain,*/*" },
    });
    if (!res.ok) {
      console.error(`Failed to fetch sheet CSV (${res.status}): ${args.url}`);
      process.exit(2);
    }
    csvText = await res.text();
  }

  const { rows } = rowsFromCsv(csvText);
  if (!rows.length) {
    console.error("Sheet CSV has no data rows.");
    process.exit(2);
  }

  const doc = loadAccommodationsDoc(root);
  const stages = loadStages(root);
  const stagesById = new Map(stages.map((s) => [String(s.id), s]));
  const existingById = new Map(
    (doc.accommodations || []).map((s) => [String(s.id), s]),
  );
  const trailIndex = createTrailIndex(root, stages);
  const overrides = loadOverrides(root);

  const publishedRows = [];
  const hiddenRows = [];
  const errors = [];

  for (const row of rows) {
    if (isPublishYes(row.publish)) {
      errors.push(...validatePublishedRow(row, stagesById));
      publishedRows.push(row);
    } else if (isPublishNo(row.publish)) {
      hiddenRows.push(row);
    } else {
      errors.push(
        `row ${row.__row}: invalid publish value "${row.publish}" (use Yes/No)`,
      );
    }
  }

  if (errors.length) {
    console.error("Validation failed — live accommodations.json was not modified:\n");
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  const nextById = new Map();
  let added = 0;
  let updated = 0;
  let geocoded = 0;

  for (const row of publishedRows) {
    const idHint = String(row.id || "").trim();
    const existing = idHint ? existingById.get(idHint) : undefined;
    // Preserve non-sheet metadata from the previous stay when id matches.
    const base = existing
      ? Object.fromEntries(PRESERVE_KEYS.map((k) => [k, existing[k]]))
      : {};
    let stay = applySheetRowToStay(row, existing ? { ...existing, ...base } : undefined, {
      overrides,
    });
    if (!idHint) added += 1;
    else if (existing) updated += 1;
    else added += 1;

    if (
      !args.noGeocode &&
      (stay.lat == null || stay.lon == null) &&
      (stay.address || stay.town)
    ) {
      const hit = await geocodeStay(stay, { userAgent: USER_AGENT });
      await sleep(1100);
      if (hit) {
        stay.lat = hit.lat;
        stay.lon = hit.lon;
        stay.geocode_method = `nominatim_sheet (${hit.label})`;
        stay.coord_precision = "approx (nominatim)";
        geocoded += 1;
      }
    }

    recomputeDistances(stay, stages, trailIndex);
    nextById.set(stay.id, stay);
  }

  const accommodations = [...nextById.values()].sort((a, b) => {
    const na = Number(/^vf-(\d+)$/.exec(a.id)?.[1] || 0);
    const nb = Number(/^vf-(\d+)$/.exec(b.id)?.[1] || 0);
    if (na && nb && na !== nb) return na - nb;
    return String(a.id).localeCompare(String(b.id));
  });

  const previousIds = new Set(existingById.keys());
  const nextIds = new Set(accommodations.map((s) => s.id));
  let removed = 0;
  for (const id of previousIds) {
    if (!nextIds.has(id)) removed += 1;
  }

  const summary = {
    ok: true,
    dry_run: args.dryRun,
    total_rows: rows.length,
    published: accommodations.length,
    hidden_publish_no: hiddenRows.length,
    added,
    updated,
    removed,
    geocoded,
  };

  console.log(JSON.stringify(summary, null, 2));

  if (args.dryRun) {
    console.log("Dry run — no files written.");
    return;
  }

  writeJsonCsvMirrors(doc, accommodations);
  console.log("Wrote src/data + public/data accommodations.json/.csv");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
