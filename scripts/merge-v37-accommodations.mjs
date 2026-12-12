#!/usr/bin/env node
/**
 * v3.7: Merge pin-fixes, website-audit, and EAVF official stays into accommodations.json
 * (+ CSV mirror). Recomputes distance_from_trail_m against stage GPX tracks.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const store =
  process.env.VF_V32_DATA ||
  "/cursor/stores/store-bdc0ad87-4c36-4653-a41a-d43d660c43a6/vf-v32-data";

const TODAY = "2026-12-12";
const ALPINE_OPENING = {
  "vf-032": "Summer season opens 18 June 2027 (verify for early June)",
  "vf-044": "Seasonal: open 19 June – end of September (closed early June)",
  "vf-047": "Seasonal: open mid-June – end of October (verify for early June)",
};
const CATEGORY_FIX_BY_NAME = {
  "Locanda Maddalena": "guesthouse_bnb",
  "Affittacamere Bastimento": "guesthouse_bnb",
};

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function haversineM(a, b) {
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

function nearestPointOnLine(line, target) {
  if (!line.length) return null;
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

function lineCoordsFromFeature(feature) {
  if (!feature || feature.geometry?.type !== "LineString") return [];
  return feature.geometry.coordinates.map((c) => [c[0], c[1]]);
}

function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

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

function normalizeCategory(cat, name) {
  if (CATEGORY_FIX_BY_NAME[name]) return CATEGORY_FIX_BY_NAME[name];
  if (cat === "camping") return "campsite";
  return cat || "guesthouse_bnb";
}

function appendUniqueNote(existing, addition) {
  const a = String(addition || "").trim();
  if (!a) return String(existing || "").trim();
  const e = String(existing || "").trim();
  if (!e) return a;
  if (e.includes(a)) return e;
  return `${e}; ${a}`;
}

function mergePilgrimNotes(notes, pilgrimNotes) {
  if (!pilgrimNotes) return notes;
  const bits = Array.isArray(pilgrimNotes) ? pilgrimNotes : [pilgrimNotes];
  let out = notes || "";
  for (const b of bits) {
    out = appendUniqueNote(out, b);
  }
  return out;
}

function emptyStayShell(partial) {
  return {
    id: "",
    stage_ids: [],
    primary_stage: "",
    town: "",
    name: "",
    category: "guesthouse_bnb",
    lat: null,
    lon: null,
    distance_from_trail_m: null,
    distance_ref: "trail",
    address: "",
    phone: "",
    mobile_phone: "",
    whatsapp: "",
    whatsapp_note: "",
    email: "",
    website: "",
    beds: "",
    cost_note: "",
    notes: "",
    opening_hours: "",
    photo_url: "",
    booking_search_url: "",
    osm_url: "",
    source: "",
    geocode_method: "",
    coord_precision: "",
    existing_contact_raw: "",
    last_checked: TODAY,
    ...partial,
  };
}

// --- load ---
const jsonPath = join(root, "src/data/accommodations.json");
const data = loadJson(jsonPath);
const byId = new Map(data.accommodations.map((s) => [s.id, { ...s }]));

const pins = loadJson(join(store, "accommodations-pin-fixes.json"));
const audit = loadJson(join(store, "accommodations-website-audit.json"));
const eavf = loadJson(join(store, "viefrancigene-accommodations.json"));

const stats = {
  pinCoords: 0,
  pinAddress: 0,
  pinPhone: 0,
  pinWebsite: 0,
  deadCleared: 0,
  aggregatorCleared: 0,
  urlsUpdated: 0,
  seasonalApplied: 0,
  enriched: 0,
  categoryUpgrades: 0,
  renamed: 0,
  phoneCleared: 0,
  newAdded: 0,
  deduped: 0,
  distances: 0,
};

// --- 1. pin fixes ---
for (const entry of pins.entries || []) {
  const stay = byId.get(entry.id);
  if (!stay) continue;
  if (entry.duplicate_of_id) continue; // handled below

  if (entry.new_lat != null && entry.new_lon != null) {
    if (stay.lat !== entry.new_lat || stay.lon !== entry.new_lon) stats.pinCoords += 1;
    stay.lat = entry.new_lat;
    stay.lon = entry.new_lon;
    if (entry.new_coord_precision) stay.coord_precision = entry.new_coord_precision;
    stay.geocode_method = stay.geocode_method || "verified pin fix";
  }
  if (entry.verified_address) {
    stay.address = entry.verified_address;
    stats.pinAddress += 1;
  }
  if (entry.verified_phone) {
    stay.phone = firstPhone(entry.verified_phone);
    stats.pinPhone += 1;
  }
  if (entry.verified_website) {
    stay.website = entry.verified_website;
    stats.pinWebsite += 1;
  }
  stay.last_checked = TODAY;
}

// Deduplicate vf-124 → vf-125
{
  const dup = byId.get("vf-124");
  const keep = byId.get("vf-125");
  const pin124 = (pins.entries || []).find((e) => e.id === "vf-124");
  if (dup && keep) {
    if (pin124?.new_lat != null) {
      // Prefer keep's existing pin if present; otherwise take verified Toledina pin.
      if (keep.lat == null || keep.lon == null) {
        keep.lat = pin124.new_lat;
        keep.lon = pin124.new_lon;
        keep.coord_precision = pin124.new_coord_precision || keep.coord_precision;
      }
    }
    if (pin124?.verified_address && !keep.address) keep.address = pin124.verified_address;
    // Preserve unique notes / contacts from Cascina Toledina listing
    keep.notes = appendUniqueNote(
      keep.notes,
      "Also listed as Casa del Pellegrino – Cascina Toledina (merged vf-124)",
    );
    if (dup.notes) keep.notes = appendUniqueNote(keep.notes, dup.notes);
    if (dup.beds && !keep.beds) keep.beds = dup.beds;
    if (dup.cost_note && !keep.cost_note) keep.cost_note = dup.cost_note;
    if (dup.email && !keep.email) keep.email = dup.email;
    if (dup.website && !keep.website) keep.website = dup.website;
    if (dup.mobile_phone && !keep.mobile_phone) keep.mobile_phone = dup.mobile_phone;
    if (dup.whatsapp && !keep.whatsapp) keep.whatsapp = dup.whatsapp;
    // Secondary phone from Toledina / CVF if different
    const altPhone = firstPhone(pin124?.verified_phone || dup.phone);
    if (altPhone && altPhone.replace(/\D/g, "") !== String(keep.phone || "").replace(/\D/g, "")) {
      keep.notes = appendUniqueNote(keep.notes, `Alt contact: ${altPhone}`);
      if (!keep.mobile_phone) keep.mobile_phone = altPhone;
    }
    // Union stage ids
    const stages = new Set([...(keep.stage_ids || []), ...(dup.stage_ids || [])].map(String));
    keep.stage_ids = [...stages];
    keep.category = normalizeCategory(
      keep.category === "hostel" ? "pilgrim_hostel" : keep.category,
      keep.name,
    );
    if (keep.category === "hostel") keep.category = "pilgrim_hostel";
    keep.last_checked = TODAY;
    byId.delete("vf-124");
    stats.deduped += 1;
  }
}

// --- 2. website audit ---
for (const item of audit.items || []) {
  const stay = byId.get(item.id);
  if (!stay) continue;

  if (item.action_recommended === "remove_dead_website") {
    stay.website = "";
    stats.deadCleared += 1;
  } else if (item.action_recommended === "update_url" && item.final_url) {
    stay.website = item.final_url;
    stats.urlsUpdated += 1;
  }

  // Lapsed aggregator redirect (kept as "keep" in audit but must be cleared)
  if (item.id === "vf-069") {
    const final = String(item.final_url || "");
    if (/thebest100hotels\.com/i.test(final) || /thebest100hotels\.com/i.test(stay.website || "")) {
      stay.website = "";
      stats.aggregatorCleared += 1;
    }
  }

  if (ALPINE_OPENING[item.id]) {
    stay.opening_hours = ALPINE_OPENING[item.id];
    stats.seasonalApplied += 1;
  } else if (item.seasonal_note) {
    const note = String(item.seasonal_note).replace(/\s+/g, " ").trim();
    // Prefer a short clean seasonal line in opening_hours when empty
    if (!stay.opening_hours) {
      // Cap noisy scraper text
      stay.opening_hours = note.length > 180 ? `${note.slice(0, 177)}…` : note;
      stats.seasonalApplied += 1;
    } else if (!/season|open|ouvert|apert/i.test(stay.opening_hours)) {
      stay.notes = appendUniqueNote(stay.notes, note.length > 120 ? `${note.slice(0, 117)}…` : note);
      stats.seasonalApplied += 1;
    }
  }
  stay.last_checked = TODAY;
}

// --- 3. EAVF enrichments ---
for (const enr of eavf.enrichments || []) {
  const stay = byId.get(enr.existing_id);
  if (!stay) continue;
  const add = enr.add || {};

  // Rename Unnamed hostel from official EAVF name
  if (enr.eavf_names?.[0] && (/^Unnamed/i.test(stay.name) || stay.name.includes("name missing"))) {
    stay.name = enr.eavf_names[0];
    stats.renamed += 1;
  }

  for (const key of [
    "beds",
    "opening_hours",
    "phone",
    "email",
    "website",
    "cost_note",
    "address",
    "photo_url",
    "lat",
    "lon",
    "coord_precision",
    "geocode_method",
    "category",
  ]) {
    if (add[key] == null || add[key] === "") continue;
    if (key === "category") {
      stay.category = normalizeCategory(add.category, stay.name);
      stats.categoryUpgrades += 1;
      continue;
    }
    if (key === "phone") {
      stay.phone = firstPhone(add.phone);
      continue;
    }
    if (key === "website") {
      // Don't overwrite with dead sites; empty websites from enrichments skip
      if (!stay.website) stay.website = String(add.website);
      continue;
    }
    // Fill empty, or upgrade coords when EAVF provides official pin
    if (
      key === "lat" ||
      key === "lon" ||
      key === "coord_precision" ||
      key === "geocode_method" ||
      !stay[key]
    ) {
      stay[key] = add[key];
    }
  }

  if (add.pilgrim_notes) {
    stay.notes = mergePilgrimNotes(stay.notes, add.pilgrim_notes);
  }

  // Clear mistaken Hospice phone on Auberge de l'Hospice; prefer EAVF Auberge number
  if (enr.existing_id === "vf-039") {
    const wrong = String(stay.phone || "").replace(/\s/g, "");
    if (/^\+?41277871236$/.test(wrong) || stay.phone.includes("787 12 36")) {
      const correct = enr.conflicts?.phone?.eavf;
      stay.phone = correct ? firstPhone(correct) : "";
      stats.phoneCleared += 1;
    }
  }

  // Soft-merge also_listed into notes only if useful and short — do NOT surface source badges in UI
  stay.last_checked = TODAY;
  stats.enriched += 1;
}

// --- 4. append 207 new official stays ---
let nextNum = Math.max(
  ...[...byId.keys()].map((id) => {
    const m = /^vf-(\d+)$/.exec(id);
    return m ? Number(m[1]) : 0;
  }),
  351,
);

for (const raw of eavf.new_accommodations || []) {
  nextNum += 1;
  const id = `vf-${String(nextNum).padStart(3, "0")}`;
  const name = raw.name;
  const category = normalizeCategory(raw.category, name);
  const notes = mergePilgrimNotes(
    appendUniqueNote(raw.services_summary || "", raw.closure_flag || ""),
    raw.pilgrim_notes,
  );
  const stay = emptyStayShell({
    id,
    stage_ids: (raw.stage_ids || []).map(String),
    primary_stage: String(raw.primary_stage || (raw.stage_ids || [])[0] || ""),
    town: raw.town || "",
    name,
    category,
    lat: raw.lat ?? null,
    lon: raw.lon ?? null,
    distance_from_trail_m: null,
    distance_ref: "trail",
    address: raw.address || "",
    phone: firstPhone(raw.phone || ""),
    mobile_phone: "",
    email: raw.email || "",
    website: raw.website || "",
    beds: raw.beds != null ? String(raw.beds) : "",
    cost_note: raw.cost_note || "",
    notes,
    opening_hours: raw.opening_hours || "",
    photo_url: raw.photo_url || "",
    booking_search_url: raw.booking_search_url || "",
    osm_url: "",
    source: "viefrancigene.org",
    geocode_method: raw.geocode_method || "EAVF published pin",
    coord_precision: raw.coord_precision || "EAVF published pin",
    last_checked: TODAY,
  });
  if (!stay.booking_search_url && stay.name) {
    stay.booking_search_url = `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(
      `${stay.name}, ${stay.town}`,
    )}`;
  }
  byId.set(id, stay);
  stats.newAdded += 1;
}

// Normalize any remaining camping category across full set
for (const stay of byId.values()) {
  stay.category = normalizeCategory(stay.category, stay.name);
}

// --- 5. recompute distances for newly pinned / added / pin-fixed stays ---
const stages = loadJson(join(root, "public/data/stages.json"));
const geoCache = new Map();

function loadStageLine(stageId) {
  const sid = String(stageId);
  if (geoCache.has(sid)) return geoCache.get(sid);
  const path = join(root, "public/data/geojson", `stage-${sid}.geojson`);
  if (!existsSync(path)) {
    geoCache.set(sid, null);
    return null;
  }
  const feat = loadJson(path);
  const line = lineCoordsFromFeature(feat);
  geoCache.set(sid, line.length ? line : null);
  return geoCache.get(sid);
}

function resolveLineForStay(stay) {
  const candidates = [stay.primary_stage, ...(stay.stage_ids || [])].map(String);
  for (const sid of candidates) {
    const line = loadStageLine(sid);
    if (line) return line;
  }
  // Rest / arrival stages: use nearest walking neighbour by calendar order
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

for (const stay of byId.values()) {
  if (stay.lat == null || stay.lon == null) continue;
  // Recompute for EAVF new stays, pin-fixed, and any with null distance
  const should =
    stay.source === "viefrancigene.org" ||
    stay.distance_from_trail_m == null ||
    (pins.entries || []).some((e) => e.id === stay.id && (e.coord_changed || e.new_lat != null));
  // Also recompute all enrichments that received lat pins
  const gotPin = (eavf.enrichments || []).some(
    (e) => e.existing_id === stay.id && e.add && e.add.lat != null,
  );
  if (!should && !gotPin) continue;

  const line = resolveLineForStay(stay);
  if (!line) continue;
  const nearest = nearestPointOnLine(line, [stay.lon, stay.lat]);
  if (!nearest) continue;
  stay.distance_from_trail_m = Math.round(nearest.distanceM);
  stay.distance_ref = "trail";
  stats.distances += 1;
}

// Sort by numeric id
const accommodations = [...byId.values()].sort((a, b) => {
  const na = Number(/^vf-(\d+)$/.exec(a.id)?.[1] || 0);
  const nb = Number(/^vf-(\d+)$/.exec(b.id)?.[1] || 0);
  return na - nb;
});

const fields = data.fields?.length
  ? data.fields
  : [
      "id",
      "stage_ids",
      "primary_stage",
      "town",
      "name",
      "category",
      "lat",
      "lon",
      "distance_from_trail_m",
      "distance_ref",
      "address",
      "phone",
      "mobile_phone",
      "whatsapp",
      "whatsapp_note",
      "email",
      "website",
      "beds",
      "cost_note",
      "notes",
      "opening_hours",
      "photo_url",
      "booking_search_url",
      "osm_url",
      "source",
      "geocode_method",
      "coord_precision",
      "existing_contact_raw",
      "last_checked",
    ];

const out = {
  generated: TODAY,
  license_note:
    data.license_note ||
    "Verified pilgrim stays for Via Francigena 2027 planning. OSM-derived fields (c) OpenStreetMap contributors, ODbL 1.0; EAVF listings from viefrancigene.org.",
  fields,
  accommodations,
};

writeFileSync(jsonPath, `${JSON.stringify(out, null, 2)}\n`);
copyFileSync(jsonPath, join(root, "public/data/accommodations.json"));

// CSV mirror
const csvRows = [fields.join(",")];
for (const stay of accommodations) {
  csvRows.push(
    fields
      .map((f) => {
        let v = stay[f];
        if (f === "stage_ids") v = Array.isArray(v) ? v.join("|") : v;
        if (v == null) v = "";
        return csvEscape(v);
      })
      .join(","),
  );
}
const csvPath = join(root, "src/data/accommodations.csv");
writeFileSync(csvPath, `${csvRows.join("\n")}\n`);
copyFileSync(csvPath, join(root, "public/data/accommodations.csv"));

// Sanity checks
const ids = new Set(accommodations.map((s) => s.id));
const checks = {
  total: accommodations.length,
  expectedMin: 351 - 1 + 207, // 557
  hasHospice: accommodations.some((s) => /Hospice du Grand-Saint-Bernard/i.test(s.name)),
  noVf124: !ids.has("vf-124"),
  vf294Name: accommodations.find((s) => s.id === "vf-294")?.name,
  vf039Phone: accommodations.find((s) => s.id === "vf-039")?.phone,
  vf102Web: accommodations.find((s) => s.id === "vf-102")?.website,
  vf245Web: accommodations.find((s) => s.id === "vf-245")?.website,
  vf069Web: accommodations.find((s) => s.id === "vf-069")?.website,
  vf032Hours: accommodations.find((s) => s.id === "vf-032")?.opening_hours,
  campingLeft: accommodations.filter((s) => s.category === "camping").length,
  maddalena: accommodations.find((s) => s.name === "Locanda Maddalena")?.category,
  bastimento: accommodations.find((s) => s.name === "Affittacamere Bastimento")?.category,
  maxId: accommodations[accommodations.length - 1]?.id,
};

console.log(JSON.stringify({ ok: true, stats, checks }, null, 2));

if (!checks.hasHospice || !checks.noVf124 || checks.campingLeft) {
  console.error("Merge sanity failed");
  process.exit(1);
}
if (checks.vf102Web || checks.vf245Web || /thebest100hotels/i.test(checks.vf069Web || "")) {
  console.error("Dead/aggregator websites still present");
  process.exit(1);
}
