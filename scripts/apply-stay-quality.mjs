#!/usr/bin/env node
/**
 * Apply classification + sanitization to the published accommodations set,
 * write JSON/CSV mirrors, per-stage files, the sheet export, and the audit report.
 *
 * Does not write to Google Sheets. Nightly sheet sync re-runs the same rules
 * via applySheetRowToStay, so corrections survive even if the sheet is stale.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  loadAccommodationsDoc,
  loadStages,
} from "./lib/accommodations-sheet.mjs";
import {
  auditStay,
  improveStay,
  loadOverrides,
  stageCountryFromId,
} from "./lib/stay-quality.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

function main() {
  const doc = loadAccommodationsDoc(root);
  const stages = loadStages(root);
  const stagesById = new Map(stages.map((s) => [String(s.id), s]));
  const overrides = loadOverrides(root);
  const original = doc.accommodations || [];

  const issues = [];
  for (const stay of original) {
    issues.push(...auditStay(stay, { stagesById }));
  }

  const improved = original.map((stay) =>
    improveStay(stay, {
      overrides,
      country: stageCountryFromId(stay.primary_stage),
    }),
  );

  const afterIssues = [];
  for (const stay of improved) {
    afterIssues.push(...auditStay(stay, { stagesById }));
  }

  doc.accommodations = improved;
  doc.generated = new Date().toISOString().slice(0, 10);

  const srcJson = join(root, "src/data/accommodations.json");
  writeFileSync(srcJson, `${JSON.stringify(doc, null, 2)}\n`);

  const slim = spawnSync(process.execPath, ["scripts/slim-public-accommodations.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  if (slim.status !== 0) {
    console.error(slim.stderr || slim.stdout);
    process.exit(slim.status || 1);
  }

  // Mirror CSV used by editors (full fields).
  const exportRes = spawnSync(process.execPath, ["scripts/export-accommodations-csv.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  if (exportRes.status !== 0) {
    console.error(exportRes.stderr || exportRes.stdout);
    process.exit(exportRes.status || 1);
  }

  // Also keep src/data + public/data CSV in lockstep via a no-geocode sheet sync
  // from the export we just wrote (applies improveStay again — idempotent).
  const sync = spawnSync(
    process.execPath,
    ["scripts/sync-accommodations-sheet.mjs", "--file", "data/accommodations-sheet.csv", "--no-geocode"],
    { cwd: root, encoding: "utf8" },
  );
  if (sync.status !== 0) {
    console.error(sync.stderr || sync.stdout);
    process.exit(sync.status || 1);
  }

  const reportDir = join(root, "reports");
  mkdirSync(reportDir, { recursive: true });

  const headers = [
    "id",
    "name",
    "stage",
    "sheet",
    "field",
    "current_value",
    "corrected_value",
    "category",
    "evidence",
    "confidence",
    "survives_nightly_sync",
    "sheet_edit_required",
  ];
  const rows = issues.map((i) => ({
    ...i,
    survives_nightly_sync: "yes — applySheetRowToStay re-runs classification + sanitization + overrides",
    sheet_edit_required:
      i.field === "category" || i.field === "notes" || i.field === "name" || i.field === "address"
        ? "yes — paste reports/accommodation-audit.csv into the Google Sheet when convenient"
        : "no — derived at sync",
  }));
  const csv = `${headers.join(",")}\n${rows
    .map((r) => headers.map((h) => csvEscape(r[h])).join(","))
    .join("\n")}\n`;
  writeFileSync(join(reportDir, "accommodation-audit.csv"), csv);

  const byCat = {};
  for (const i of issues) byCat[i.category] = (byCat[i.category] || 0) + 1;
  const afterByCat = {};
  for (const i of afterIssues) afterByCat[i.category] = (afterByCat[i.category] || 0) + 1;

  const md = buildMarkdown({
    total: original.length,
    issues,
    byCat,
    afterIssues,
    afterByCat,
    stages,
  });
  writeFileSync(join(reportDir, "accommodation-audit.md"), md);

  console.log(
    JSON.stringify(
      {
        ok: true,
        stays: improved.length,
        issues_before: issues.length,
        issues_after: afterIssues.length,
        by_category: byCat,
        after_by_category: afterByCat,
        report: "reports/accommodation-audit.md",
        csv: "reports/accommodation-audit.csv",
      },
      null,
      2,
    ),
  );
}

function buildMarkdown({ total, issues, byCat, afterIssues, afterByCat, stages }) {
  const lines = [];
  lines.push("# Accommodation quality audit");
  lines.push("");
  lines.push(`Audited **${total}** published stays on ${new Date().toISOString().slice(0, 10)}.`);
  lines.push("");
  lines.push("## Source of truth");
  lines.push("");
  lines.push("The live list is the Google Sheet **Via Francigena 2027 — Accommodations** (`1zjeQ-rusB463vkiwAHdm4z_nbd-mpT-Vd16an5e2vbY`), synced nightly at 04:00 UTC by `.github/workflows/sync-accommodations.yml`.");
  lines.push("");
  lines.push("| File | Role |");
  lines.push("| --- | --- |");
  lines.push("| Google Sheet | **Source of truth** for organisers. This PR cannot write to it. |");
  lines.push("| `data/accommodations-sheet.csv` | Last export / import snapshot (27-column sheet schema). |");
  lines.push("| `data/accommodation-overrides.json` | Per-id overrides applied on every sync (survives a stale sheet). |");
  lines.push("| `src/data/accommodations.json` | Full generated editor copy (audit fields kept). |");
  lines.push("| `public/data/accommodations.json` | Slim runtime copy fetched by the site. |");
  lines.push("| `public/data/accommodations/stage-*.json` | Per-stage sheets — never merged. |");
  lines.push("");
  lines.push("Classification, star extraction, and note sanitization run inside `applySheetRowToStay` on **every** nightly sync. Sheet rows that still say `hostel` for Hostellerie du Cheval Blanc are reclassified to `hotel` from the name + stars, so these fixes are **not** overwritten. Pasting `reports/accommodation-audit.csv` into the sheet is still recommended so the spreadsheet matches the site.");
  lines.push("");
  lines.push("## Issues found (before fixes)");
  lines.push("");
  lines.push("| Category | Count |");
  lines.push("| --- | ---: |");
  for (const [k, n] of Object.entries(byCat).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${k} | ${n} |`);
  }
  lines.push(`| **Total** | **${issues.length}** |`);
  lines.push("");
  lines.push("## Remaining after automated fixes");
  lines.push("");
  if (!afterIssues.length) {
    lines.push("Blocking classes are clean. Advisory items (near-duplicate names across towns, missing coords) are listed below if any remain.");
  } else {
    lines.push("| Category | Count |");
    lines.push("| --- | ---: |");
    for (const [k, n] of Object.entries(afterByCat).sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${k} | ${n} |`);
    }
  }
  lines.push("");
  lines.push("## Highest-impact corrections");
  lines.push("");
  const highlight = issues.filter((i) =>
    ["type_classification", "raw_stars", "raw_field_leak"].includes(i.category),
  );
  for (const i of highlight.slice(0, 40)) {
    lines.push(`- **${i.name}** (stage ${i.stage}, \`${i.id}\`) · ${i.field}: \`${String(i.current_value).slice(0, 80)}\` → \`${String(i.corrected_value).slice(0, 80)}\` — ${i.evidence}`);
  }
  lines.push("");
  lines.push("Machine-readable list: `reports/accommodation-audit.csv`.");
  lines.push("");
  lines.push("## What still needs a sheet edit");
  lines.push("");
  lines.push("The Google Sheet should be updated from `data/accommodations-sheet.csv` (or the audit CSV) so organisers see the same categories, cleaned notes, and title-cased names. Until then, nightly sync still applies the same rules in code.");
  lines.push("");
  void stages;
  return `${lines.join("\n")}\n`;
}

main();
