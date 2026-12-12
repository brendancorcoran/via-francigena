#!/usr/bin/env node
/**
 * Export public/data/accommodations.json → data/accommodations-sheet.csv
 * for Google Sheets editing (publish Yes/No + audit columns).
 *
 * Usage: npm run export:accommodations-csv
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SHEET_COLUMNS,
  loadAccommodationsDoc,
  loadStages,
  sheetRowFromStay,
  sortStaysForExport,
  toCsv,
} from "./lib/accommodations-sheet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "data/accommodations-sheet.csv");

const doc = loadAccommodationsDoc(root);
const stages = loadStages(root);
const stays = Array.isArray(doc.accommodations) ? doc.accommodations : [];
const sorted = sortStaysForExport(stays, stages);
const rows = sorted.map((stay) => sheetRowFromStay(stay, stages));

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, toCsv(SHEET_COLUMNS, rows, { bom: true }), "utf8");

const published = rows.filter((r) => r.publish === "Yes").length;
console.log(
  JSON.stringify(
    {
      ok: true,
      rows: rows.length,
      publish_yes: published,
      csv: "data/accommodations-sheet.csv",
      columns: SHEET_COLUMNS,
    },
    null,
    2,
  ),
);
