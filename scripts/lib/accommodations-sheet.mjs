/**
 * Shared helpers for Google Sheet accommodations export / sync / audit.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  VALID_STAY_CATEGORIES,
  improveStay,
  normalizeSheetCategory,
  stageCountryFromId,
} from "./stay-quality.mjs";

export const SHEET_COLUMNS = [
  "id",
  "publish",
  "stage",
  "stage_town",
  "name",
  "category",
  "town",
  "address",
  "phone",
  "email",
  "website",
  "booking_url",
  "beds",
  "price_tier",
  "credential_required",
  "open_season",
  "notes",
  "lat",
  "lon",
  "source",
  "last_checked",
  "website_status",
  "booking_status",
  "verification_status",
  "check_notes",
  "details_source",
  "details_gathered_at",
];

export const AUDIT_COLUMNS = [
  "source",
  "last_checked",
  "website_status",
  "booking_status",
  "verification_status",
  "check_notes",
  "details_source",
  "details_gathered_at",
];

/** Human-readable sheet labels for stay provenance (never rendered on public cards). */
export const SOURCE_LABELS = {
  existing: "Original website",
  "existing+osm": "Original website",
  "viefrancigene.org": "EAVF",
  osm: "OpenStreetMap",
  manual: "Manual",
  sheet: "Manual",
};

export const SOURCE_LABEL_TO_INTERNAL = {
  "original website": "existing",
  eavf: "viefrancigene.org",
  openstreetmap: "osm",
  osm: "osm",
  manual: "manual",
  sheet: "manual",
  existing: "existing",
  "existing+osm": "existing+osm",
  "viefrancigene.org": "viefrancigene.org",
};

/** Editable sheet fields that map onto accommodations.json (audit excluded). */
export const EDITABLE_SHEET_FIELDS = [
  "id",
  "stage",
  "name",
  "category",
  "town",
  "address",
  "phone",
  "email",
  "website",
  "booking_url",
  "beds",
  "price_tier",
  "credential_required",
  "open_season",
  "notes",
  "lat",
  "lon",
];

export const VALID_CATEGORIES = VALID_STAY_CATEGORIES;

export const PILGRIM_CATEGORIES = new Set(["pilgrim_hostel", "religious"]);

/** Metadata keys preserved across sync when an existing id is updated. */
export const PRESERVE_KEYS = [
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
  "distance_from_trail_m",
  "distance_ref",
  "distance_to_destination_km",
  "distance_to_trail_km",
  "stars",
];

export function parseCsv(text) {
  const raw = String(text || "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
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

export function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function toCsv(headers, rows, { bom = true } = {}) {
  const lines = [
    headers.map(csvEscape).join(","),
    ...rows.map((row) => headers.map((h) => csvEscape(row[h] ?? "")).join(",")),
  ];
  const body = `${lines.join("\n")}\n`;
  return bom ? `\uFEFF${body}` : body;
}

export function rowsFromCsv(text) {
  const table = parseCsv(text);
  if (!table.length) return { headers: [], rows: [] };
  const headers = table[0].map((h) => String(h).trim());
  const rows = table.slice(1).map((cols, idx) => {
    const obj = { __row: idx + 2 };
    headers.forEach((h, i) => {
      obj[h] = cols[i] ?? "";
    });
    return obj;
  });
  return { headers, rows };
}

export function isPublishYes(v) {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return s === "yes" || s === "true" || s === "1" || s === "y";
}

export function isPublishNo(v) {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return s === "" || s === "no" || s === "false" || s === "0" || s === "n";
}

export function toNumber(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function haversineM(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function nearestPointOnLine(line, target) {
  if (!line?.length) return null;
  const [tLon, tLat] = target;
  const cosLat = Math.cos((tLat * Math.PI) / 180) || 1e-6;
  let bestDist = Infinity;
  let bestPoint = line[0];
  const project = (p) => [(p[0] - tLon) * cosLat, p[1] - tLat];
  for (let i = 0; i < line.length; i += 1) {
    const d = haversineM(target, line[i]);
    if (d < bestDist) {
      bestDist = d;
      bestPoint = line[i];
    }
  }
  for (let i = 0; i < line.length - 1; i += 1) {
    const a = line[i];
    const b = line[i + 1];
    const A = project(a);
    const B = project(b);
    const ABx = B[0] - A[0];
    const ABy = B[1] - A[1];
    const len2 = ABx * ABx + ABy * ABy;
    if (len2 < 1e-18) continue;
    const t = Math.max(0, Math.min(1, ((0 - A[0]) * ABx + (0 - A[1]) * ABy) / len2));
    const pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const d = haversineM(target, pt);
    if (d < bestDist) {
      bestDist = d;
      bestPoint = pt;
    }
  }
  return { point: bestPoint, distanceM: bestDist };
}

export function lineCoordsFromFeature(feature) {
  if (!feature) return [];
  const geom = feature.geometry || feature;
  if (geom.type === "LineString") {
    return geom.coordinates.map((c) => [c[0], c[1]]);
  }
  if (geom.type === "MultiLineString") {
    return geom.coordinates.flat().map((c) => [c[0], c[1]]);
  }
  if (feature.type === "FeatureCollection" && Array.isArray(feature.features)) {
    return feature.features.flatMap((f) => lineCoordsFromFeature(f));
  }
  return [];
}

export function loadStages(root) {
  return JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
}

export function loadAccommodationsDoc(root) {
  // Prefer the full editor copy (src) so export/sync keep audit fields even when
  // public/data/accommodations.json is slimmed for mobile payloads.
  const srcPath = join(root, "src/data/accommodations.json");
  const pubPath = join(root, "public/data/accommodations.json");
  const path = existsSync(srcPath) ? srcPath : pubPath;
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Fields kept only in the editor/sheet copy — omitted from public runtime JSON.
 * Intentionally NOT stripped: details_source / details_gathered_at (provenance
 * kept on public + per-stage stay payloads for enrichment transparency).
 */
export const PUBLIC_STRIP_FIELDS = [
  "website_status",
  "booking_status",
  "verification_status",
  "check_notes",
  "credential_required",
  "existing_contact_raw",
  "geocode_method",
  "coord_precision",
  "distance_to_destination_km",
  "distance_to_trail_km",
  "whatsapp_note",
  "photo_url",
];

/** String fields the UI reads without null-checks — keep as "" when empty. */
const PUBLIC_KEEP_EMPTY_STRINGS = new Set([
  "phone",
  "mobile_phone",
  "whatsapp",
  "email",
  "website",
  "beds",
  "cost_note",
  "notes",
  "opening_hours",
  "address",
  "last_checked",
  "booking_search_url",
  "osm_url",
]);

/**
 * Slim a stay for public/data: drop audit/internal fields + optional empties.
 * Keeps every field the frontend Stay cards/maps need.
 */
export function slimStayForPublic(stay) {
  const out = {};
  for (const [k, v] of Object.entries(stay || {})) {
    if (PUBLIC_STRIP_FIELDS.includes(k)) continue;
    if (v == null) continue;
    if (typeof v === "string" && v.trim() === "" && !PUBLIC_KEEP_EMPTY_STRINGS.has(k)) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  for (const k of PUBLIC_KEEP_EMPTY_STRINGS) {
    if (out[k] == null) out[k] = "";
  }
  return out;
}

export function buildPublicAccommodationsDoc(doc) {
  const stays = Array.isArray(doc.accommodations) ? doc.accommodations : [];
  const slim = stays.map(slimStayForPublic);
  const fields = Array.from(
    new Set(slim.flatMap((s) => Object.keys(s))),
  ).sort();
  return {
    generated: doc.generated || new Date().toISOString().slice(0, 10),
    license_note: doc.license_note || "",
    fields,
    accommodations: slim,
  };
}

export function stageTown(stage) {
  if (!stage) return "";
  if (stage.rest) return String(stage.end || stage.start || stage.title || "");
  return String(stage.end || "");
}

export function stageCountry(stageId) {
  const n = Number(stageId);
  if (Number.isFinite(n) && n >= 1 && n <= 5) return "Switzerland";
  // Arrival Aigle (CH) + early Swiss stages; Italy from stage 6.
  if (String(stageId).toUpperCase() === "A") return "Switzerland";
  return "Italy";
}

export function stageOrderIndex(stages, stageId) {
  const idx = stages.findIndex((s) => String(s.id) === String(stageId));
  return idx >= 0 ? idx : 999;
}

export function createTrailIndex(root, stages) {
  const cache = new Map();
  function loadStageLine(stageId) {
    const sid = String(stageId);
    if (cache.has(sid)) return cache.get(sid);
    const path = join(root, "public/data/geojson", `stage-${sid}.geojson`);
    if (!existsSync(path)) {
      cache.set(sid, null);
      return null;
    }
    const feat = JSON.parse(readFileSync(path, "utf8"));
    const line = lineCoordsFromFeature(feat);
    cache.set(sid, line.length ? line : null);
    return cache.get(sid);
  }

  function resolveLineForStay(stay) {
    const candidates = [stay.primary_stage, ...(stay.stage_ids || [])].map(String);
    for (const sid of candidates) {
      const line = loadStageLine(sid);
      if (line) return line;
    }
    const idx = stages.findIndex((s) => String(s.id) === String(stay.primary_stage));
    if (idx >= 0) {
      for (let d = 1; d < stages.length; d += 1) {
        for (const j of [idx - d, idx + d]) {
          if (j < 0 || j >= stages.length) continue;
          if (stages[j].rest) continue;
          const line = loadStageLine(stages[j].id);
          if (line) return line;
        }
      }
    }
    return null;
  }

  return { loadStageLine, resolveLineForStay };
}

export function stageDestinationCoords(stage) {
  if (!stage) return null;
  if (stage.rest) return { lat: stage.lat, lon: stage.lon };
  if (Number.isFinite(stage.endLat) && Number.isFinite(stage.endLon)) {
    return { lat: stage.endLat, lon: stage.endLon };
  }
  return { lat: stage.lat, lon: stage.lon };
}

export function recomputeDistances(stay, stages, trailIndex) {
  if (stay.lat == null || stay.lon == null) {
    stay.distance_from_trail_m = null;
    stay.distance_to_trail_km = null;
    stay.distance_to_destination_km = null;
    return stay;
  }
  const stage = stages.find((s) => String(s.id) === String(stay.primary_stage));
  const dest = stageDestinationCoords(stage);
  if (dest && Number.isFinite(dest.lat) && Number.isFinite(dest.lon)) {
    const m = haversineM([stay.lon, stay.lat], [dest.lon, dest.lat]);
    stay.distance_to_destination_km = Math.round((m / 1000) * 100) / 100;
  }
  const line = trailIndex.resolveLineForStay(stay);
  if (line) {
    const nearest = nearestPointOnLine(line, [stay.lon, stay.lat]);
    if (nearest) {
      stay.distance_from_trail_m = Math.round(nearest.distanceM);
      stay.distance_to_trail_km = Math.round((nearest.distanceM / 1000) * 100) / 100;
      stay.distance_ref = "trail";
    }
  }
  return stay;
}

export function bookingSearchUrl(name, town) {
  const q = [name, town].filter(Boolean).join(", ");
  if (!q) return "";
  return `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(q)}`;
}

export function isDirectBookingUrl(url) {
  return /^https?:\/\/([a-z0-9-]+\.)*booking\.com\/hotel\//i.test(String(url || "").trim());
}

export function isHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || "").trim());
}

/**
 * Map internal accommodations.json `source` codes to Google Sheet labels.
 * existing / existing+osm → Original website (curated via-francigena-route site)
 * viefrancigene.org → EAVF (incl. v3.11 PDF imports)
 * osm → OpenStreetMap
 * blank / sheet / manual → Manual
 */
export function sourceLabelForSheet(source, existingSource) {
  const raw = String(source ?? "").trim();
  if (!raw) {
    const prev = String(existingSource ?? "").trim();
    if (prev) return sourceLabelForSheet(prev);
    return "Manual";
  }
  if (SOURCE_LABELS[raw]) return SOURCE_LABELS[raw];
  const lower = raw.toLowerCase();
  if (SOURCE_LABEL_TO_INTERNAL[lower] && SOURCE_LABELS[SOURCE_LABEL_TO_INTERNAL[lower]]) {
    // Already a human label (or case variant)
    if (/^original website$/i.test(raw)) return "Original website";
    if (/^eavf$/i.test(raw)) return "EAVF";
    if (/^openstreetmap$/i.test(raw)) return "OpenStreetMap";
    if (/^manual$/i.test(raw)) return "Manual";
  }
  if (/viefrancigene|eavf/i.test(raw)) return "EAVF";
  if (/^osm\b|openstreetmap/i.test(raw)) return "OpenStreetMap";
  if (/existing|original|via-francigena-route/i.test(raw)) return "Original website";
  return "Manual";
}

/** Map sheet `source` cell back to internal JSON code, preserving existing+osm when appropriate. */
export function sourceCodeFromSheet(sheetSource, existingSource) {
  const raw = String(sheetSource ?? "").trim();
  if (!raw) return existingSource ? String(existingSource) : "manual";
  const lower = raw.toLowerCase();
  if (lower === "original website") {
    if (String(existingSource || "") === "existing+osm") return "existing+osm";
    return "existing";
  }
  if (SOURCE_LABEL_TO_INTERNAL[lower]) return SOURCE_LABEL_TO_INTERNAL[lower];
  if (SOURCE_LABELS[raw]) {
    // Internal code passed through
    return raw;
  }
  return "manual";
}

export function inferWebsiteStatus(stay) {
  const website = String(stay.website || "").trim();
  if (!website) return "none";
  const existing = String(stay.website_status || "").trim().toLowerCase();
  if (["live", "bot_blocked_live", "dead", "none", "unchecked"].includes(existing)) {
    return existing;
  }
  return "live";
}

export function inferBookingStatus(stay) {
  if (isDirectBookingUrl(stay.booking_url)) return "verified_direct";
  return "none";
}

export function inferVerificationStatus(stay) {
  const existing = String(stay.verification_status || "").trim().toLowerCase();
  if (["verified", "needs_review", "closed"].includes(existing)) return existing;
  return "verified";
}

export function defaultCheckNotes(stay) {
  const existing = String(stay.check_notes || "").trim();
  if (existing) return existing;
  const bits = [];
  bits.push(stay.website ? "website set" : "no website");
  bits.push(isDirectBookingUrl(stay.booking_url) ? "Booking.com direct" : "no direct Booking");
  bits.push(stay.lat != null && stay.lon != null ? "coords present" : "coords missing");
  if (stay.source) bits.push(`source=${stay.source}`);
  return bits.join("; ");
}

export function sheetRowFromStay(stay, stages) {
  const stage = stages.find((s) => String(s.id) === String(stay.primary_stage));
  return {
    id: stay.id || "",
    publish: "Yes",
    stage: stay.primary_stage ?? "",
    stage_town: stageTown(stage),
    name: stay.name || "",
    category: stay.category || "",
    town: stay.town || "",
    address: stay.address || "",
    phone: stay.phone || "",
    email: stay.email || "",
    website: stay.website || "",
    booking_url: stay.booking_url || "",
    beds: stay.beds || "",
    price_tier: stay.cost_note || stay.price_tier || "",
    credential_required: stay.credential_required || "",
    open_season: stay.opening_hours || stay.open_season || "",
    notes: stay.notes || "",
    lat: stay.lat == null ? "" : String(stay.lat),
    lon: stay.lon == null ? "" : String(stay.lon),
    source: sourceLabelForSheet(stay.source),
    last_checked: stay.last_checked || "",
    website_status: inferWebsiteStatus(stay),
    booking_status: inferBookingStatus(stay),
    verification_status: inferVerificationStatus(stay),
    check_notes: defaultCheckNotes(stay),
    details_source: stay.details_source || "",
    details_gathered_at: stay.details_gathered_at || "",
  };
}

export function sortStaysForExport(stays, stages) {
  return [...stays].sort((a, b) => {
    const oa = stageOrderIndex(stages, a.primary_stage);
    const ob = stageOrderIndex(stages, b.primary_stage);
    if (oa !== ob) return oa - ob;

    const aPil = PILGRIM_CATEGORIES.has(a.category) ? 0 : 1;
    const bPil = PILGRIM_CATEGORIES.has(b.category) ? 0 : 1;
    if (aPil !== bPil) return aPil - bPil;

    const stageA = stages.find((s) => String(s.id) === String(a.primary_stage));
    const stageB = stages.find((s) => String(s.id) === String(b.primary_stage));
    const destA = stageDestinationCoords(stageA);
    const destB = stageDestinationCoords(stageB);
    const distA =
      a.lat != null && destA
        ? haversineM([a.lon, a.lat], [destA.lon, destA.lat])
        : Number.POSITIVE_INFINITY;
    const distB =
      b.lat != null && destB
        ? haversineM([b.lon, b.lat], [destB.lon, destB.lat])
        : Number.POSITIVE_INFINITY;
    if (aPil === 0 && bPil === 0 && distA !== distB) return distA - distB;

    return String(a.name || "").localeCompare(String(b.name || ""), "en", {
      sensitivity: "base",
    });
  });
}

export function stableSheetId(stage, name, town) {
  const key = `${String(stage).trim()}|${String(name).trim().toLowerCase()}|${String(town)
    .trim()
    .toLowerCase()}`;
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 10);
  return `vf-sheet-${hash}`;
}

export function validatePublishedRow(row, stagesById) {
  const errors = [];
  const rowNum = row.__row ?? "?";
  const stage = String(row.stage ?? "").trim();
  if (!stage || !stagesById.has(stage)) {
    errors.push(`row ${rowNum}: invalid stage "${stage}" (expected a stages.json id: 1–50 or A–J)`);
  }
  if (!String(row.name ?? "").trim()) {
    errors.push(`row ${rowNum}: name is required`);
  }
  const category = normalizeSheetCategory(row.category);
  if (!VALID_CATEGORIES.has(category)) {
    errors.push(
      `row ${rowNum}: invalid category "${row.category}" (expected one of ${[...VALID_CATEGORIES].join(", ")})`,
    );
  }
  for (const field of ["website", "booking_url"]) {
    const url = String(row[field] ?? "").trim();
    if (url && !isHttpUrl(url)) {
      errors.push(`row ${rowNum}: ${field} must be http(s):// when set ("${url}")`);
    }
  }
  const latRaw = String(row.lat ?? "").trim();
  const lonRaw = String(row.lon ?? "").trim();
  if (latRaw || lonRaw) {
    const lat = toNumber(latRaw);
    const lon = toNumber(lonRaw);
    if (lat == null || lon == null) {
      errors.push(`row ${rowNum}: lat/lon must both be valid numbers when provided`);
    } else if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      errors.push(`row ${rowNum}: lat/lon out of range`);
    }
  }
  return errors;
}

export function applySheetRowToStay(row, existing, options = {}) {
  const stage = String(row.stage ?? "").trim();
  const name = String(row.name ?? "").trim();
  const town = String(row.town ?? "").trim();
  const id =
    String(row.id ?? "").trim() ||
    existing?.id ||
    stableSheetId(stage, name, town);

  const next = {
    ...(existing || {}),
    id,
    stage_ids: [stage],
    primary_stage: stage,
    town,
    name,
    category: normalizeSheetCategory(row.category) || String(row.category ?? "").trim(),
    address: String(row.address ?? "").trim(),
    phone: String(row.phone ?? "").trim(),
    email: String(row.email ?? "").trim(),
    website: String(row.website ?? "").trim(),
    booking_url: String(row.booking_url ?? "").trim(),
    beds: String(row.beds ?? "").trim(),
    cost_note: String(row.price_tier ?? "").trim(),
    credential_required: String(row.credential_required ?? "").trim(),
    opening_hours: String(row.open_season ?? "").trim(),
    notes: String(row.notes ?? "").trim(),
    lat: toNumber(row.lat),
    lon: toNumber(row.lon),
    source: sourceCodeFromSheet(row.source, existing?.source),
    last_checked: String(row.last_checked ?? "").trim(),
    website_status: String(row.website_status ?? "").trim(),
    booking_status: String(row.booking_status ?? "").trim() || inferBookingStatus({ booking_url: row.booking_url }),
    verification_status:
      String(row.verification_status ?? "").trim() || inferVerificationStatus({}),
    check_notes: String(row.check_notes ?? "").trim(),
    details_source: String(row.details_source ?? "").trim(),
    details_gathered_at: String(row.details_gathered_at ?? "").trim(),
  };

  // Ensure preserved contact fields exist as strings for new rows
  for (const key of [
    "mobile_phone",
    "whatsapp",
    "whatsapp_note",
    "photo_url",
    "booking_search_url",
    "osm_url",
    "geocode_method",
    "coord_precision",
    "existing_contact_raw",
  ]) {
    if (next[key] == null) next[key] = "";
  }

  if (!next.source) next.source = "manual";
  next.booking_search_url = bookingSearchUrl(next.name, next.town);
  if (next.lat != null && next.lon != null && !String(next.osm_url || "").trim()) {
    // Keep existing OSM node URLs; only fill a map pin URL when blank.
    next.osm_url = `https://www.openstreetmap.org/?mlat=${next.lat}&mlon=${next.lon}#map=16/${next.lat}/${next.lon}`;
  }
  if (!next.booking_status) next.booking_status = inferBookingStatus(next);
  if (!next.website_status) next.website_status = inferWebsiteStatus(next);
  if (!next.verification_status) next.verification_status = inferVerificationStatus(next);
  if (!next.check_notes) next.check_notes = defaultCheckNotes(next);
  const country = stageCountryFromId(next.primary_stage);
  return improveStay(next, {
    overrides: options.overrides || {},
    country,
  });
}

export async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

export async function geocodeStay(stay, { userAgent }) {
  const country = stageCountry(stay.primary_stage);
  const parts = [stay.address, stay.town || stay.name, country].filter(Boolean);
  const q = parts.join(", ");
  if (!q.trim()) return null;
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": userAgent,
      Accept: "application/json",
    },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const hit = Array.isArray(data) ? data[0] : null;
  if (!hit) return null;
  const lat = Number(hit.lat);
  const lon = Number(hit.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon, label: hit.display_name || q };
}
