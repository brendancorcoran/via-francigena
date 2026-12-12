#!/usr/bin/env node
/**
 * Sync src/data/accommodations.csv → accommodations.json (+ public/data copies).
 * Edit the CSV in Excel / Google Sheets, then run: npm run sync:accommodations
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const csvPath = join(root, "src/data/accommodations.csv");
const jsonPath = join(root, "src/data/accommodations.json");
const publicDir = join(root, "public/data");

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || (ch === "\r" && next === "\n")) {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (ch === "\r") i += 1;
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

function toNumber(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function splitIds(v) {
  return String(v ?? "")
    .split(/[|;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Keep only the first valid phone number from a multi-value cell. */
function firstPhone(v) {
  const parts = String(v ?? "")
    .split(/[;|/]|[–—-]{1}|\s{2,}|\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    let cleaned = part.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
    const digits = cleaned.replace(/\D/g, "");
    if (digits.length >= 8 && digits.length <= 15 && /^\+?\d{8,15}$/.test(cleaned)) {
      return part.trim();
    }
  }
  return String(v ?? "").trim();
}

if (!existsSync(csvPath)) {
  console.error(`Missing ${csvPath}`);
  process.exit(1);
}

const existing = existsSync(jsonPath)
  ? JSON.parse(readFileSync(jsonPath, "utf8"))
  : { license_note: "", fields: [] };

const table = parseCsv(readFileSync(csvPath, "utf8"));
const headers = table[0].map((h) => h.trim());
const accommodations = table.slice(1).map((cols) => {
  const raw = Object.fromEntries(headers.map((h, i) => [h, cols[i] ?? ""]));
  return {
    id: String(raw.id || "").trim(),
    stage_ids: splitIds(raw.stage_ids),
    primary_stage: String(raw.primary_stage || "").trim(),
    town: String(raw.town || "").trim(),
    name: String(raw.name || "").trim(),
    category: String(raw.category || "").trim(),
    lat: toNumber(raw.lat),
    lon: toNumber(raw.lon),
    distance_from_trail_m: toNumber(raw.distance_from_trail_m),
    distance_ref: String(raw.distance_ref || "").trim(),
    address: String(raw.address || "").trim(),
    phone: firstPhone(raw.phone),
    mobile_phone: firstPhone(raw.mobile_phone),
    whatsapp: firstPhone(raw.whatsapp),
    whatsapp_note: String(raw.whatsapp_note || "").trim(),
    email: String(raw.email || "").trim(),
    website: String(raw.website || "").trim(),
    beds: String(raw.beds || "").trim(),
    cost_note: String(raw.cost_note || "").trim(),
    notes: String(raw.notes || "").trim(),
    opening_hours: String(raw.opening_hours || "").trim(),
    photo_url: String(raw.photo_url || "").trim(),
    booking_search_url: String(raw.booking_search_url || "").trim(),
    osm_url: String(raw.osm_url || "").trim(),
    source: String(raw.source || "").trim(),
    geocode_method: String(raw.geocode_method || "").trim(),
    coord_precision: String(raw.coord_precision || "").trim(),
    existing_contact_raw: String(raw.existing_contact_raw || "").trim(),
    last_checked: String(raw.last_checked || "").trim(),
  };
});

const out = {
  generated: new Date().toISOString().slice(0, 10),
  license_note: existing.license_note || "Verified pilgrim stays for Via Francigena 2027 planning.",
  fields: existing.fields?.length ? existing.fields : headers,
  accommodations,
};

mkdirSync(dirname(jsonPath), { recursive: true });
mkdirSync(publicDir, { recursive: true });
writeFileSync(jsonPath, `${JSON.stringify(out, null, 2)}\n`);
copyFileSync(jsonPath, join(publicDir, "accommodations.json"));
copyFileSync(csvPath, join(publicDir, "accommodations.csv"));

const geocoded = accommodations.filter((a) => a.lat != null && a.lon != null).length;
console.log(
  JSON.stringify(
    {
      ok: true,
      rows: accommodations.length,
      geocoded,
      json: "src/data/accommodations.json",
      csv: "src/data/accommodations.csv",
      public: "public/data/",
    },
    null,
    2,
  ),
);
