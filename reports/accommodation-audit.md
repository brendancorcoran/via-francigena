# Accommodation quality audit

Audited **520** published stays on 2026-12-15.

## Source of truth

The live list is the Google Sheet **Via Francigena 2027 — Accommodations** (`1zjeQ-rusB463vkiwAHdm4z_nbd-mpT-Vd16an5e2vbY`), synced nightly at 04:00 UTC by `.github/workflows/sync-accommodations.yml`.

| File | Role |
| --- | --- |
| Google Sheet | **Source of truth** for organisers. This PR cannot write to it. |
| `data/accommodations-sheet.csv` | Last export / import snapshot (27-column sheet schema). |
| `data/accommodation-overrides.json` | Per-id overrides applied on every sync (survives a stale sheet). |
| `src/data/accommodations.json` | Full generated editor copy (audit fields kept). |
| `public/data/accommodations.json` | Slim runtime copy fetched by the site. |
| `public/data/accommodations/stage-*.json` | Per-stage sheets — never merged. |

Classification, star extraction, and note sanitization run inside `applySheetRowToStay` on **every** nightly sync. Sheet rows that still say `hostel` for Hostellerie du Cheval Blanc are reclassified to `hotel` from the name + stars, so these fixes are **not** overwritten. Pasting `reports/accommodation-audit.csv` into the sheet is still recommended so the spreadsheet matches the site.

## Issues found (before fixes)

| Category | Count |
| --- | ---: |
| **Total** | **0** |

## Remaining after automated fixes

Blocking classes are clean. Advisory items (near-duplicate names across towns, missing coords) are listed below if any remain.

## Highest-impact corrections


Machine-readable list: `reports/accommodation-audit.csv`.

## What still needs a sheet edit

The Google Sheet should be updated from `data/accommodations-sheet.csv` (or the audit CSV) so organisers see the same categories, cleaned notes, and title-cased names. Until then, nightly sync still applies the same rules in code.

