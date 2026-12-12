#!/usr/bin/env node
/**
 * v3.8: apply verified Booking.com property URLs, dedupe 3 pairs, strip OSM debug notes.
 */
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TODAY = "2026-12-12";

const BOOKING_URLS = {
  "vf-001": "https://www.booking.com/hotel/ch/youth-hostel-montreux.html",
  "vf-003": "https://www.booking.com/hotel/ch/du-nord.html",
  "vf-012": "https://www.booking.com/hotel/ch/hostellerie-foyer-franciscain.html",
  "vf-016": "https://www.booking.com/hotel/ch/martigny-youth-hostel.html",
  "vf-021": "https://www.booking.com/hotel/ch/restaurant-du-stand.html",
  "vf-025": "https://www.booking.com/hotel/ch/terminus-orsieres.html",
  "vf-036": "https://www.booking.com/hotel/ch/au-bivouac-de-napoleon.html",
  "vf-037": "https://www.booking.com/hotel/ch/restaurant-du-cret.html",
  "vf-039": "https://www.booking.com/hotel/ch/ha-tel-de-l-hospice.html",
  "vf-042": "https://www.booking.com/hotel/it/mont-velan.html",
  "vf-052": "https://www.booking.com/hotel/it/hostellerie-du-cheval-blanc.html",
  "vf-057": "https://www.booking.com/hotel/it/la-belle-epoque-aosta.html",
  "vf-075": "https://www.booking.com/hotel/it/armanac-de-toubie.html",
  "vf-079": "https://www.booking.com/hotel/it/b-amp-b-chez-annie.html",
  "vf-104": "https://www.booking.com/hotel/it/g-amp-g-giusy-e-gabry.html",
  "vf-105": "https://www.booking.com/hotel/it/ristorante-vittoria-santhia.html",
  "vf-111": "https://www.booking.com/hotel/it/minardi-apartments-3.html",
  "vf-114": "https://www.booking.com/hotel/it/il-giardinetto.html",
  "vf-126": "https://www.booking.com/hotel/it/i-diamanti-garlasco.html",
  "vf-129": "https://www.booking.com/hotel/it/le-stanze-del-cardinale.html",
  "vf-130": "https://www.booking.com/hotel/it/cascina-scova-resort.html",
  "vf-132": "https://www.booking.com/hotel/it/moderno-pavia.html",
  "vf-133": "https://www.booking.com/hotel/it/excelsior-pavia.html",
  "vf-148": "https://www.booking.com/hotel/it/antica-piacenza.html",
  "vf-150": "https://www.booking.com/hotel/it/grande-albergo-roma.html",
  "vf-153": "https://www.booking.com/hotel/it/mathis.html",
  "vf-155": "https://www.booking.com/hotel/it/hotelmotelfiore.html",
  "vf-156": "https://www.booking.com/hotel/it/caminata-415.html",
  "vf-161": "https://www.booking.com/hotel/it/albergosandonnino.html",
  "vf-162": "https://www.booking.com/hotel/it/dealuna-motel.html",
  "vf-163": "https://www.booking.com/hotel/it/the-cube-fidenza.html",
  "vf-177": "https://www.booking.com/hotel/it/napoleon-pontremoli1.html",
  "vf-178": "https://www.booking.com/hotel/it/costa-d-orsola.html",
  "vf-187": "https://www.booking.com/hotel/it/albergo-la-villetta.html",
  "vf-192": "https://www.booking.com/hotel/it/al-santandrea.html",
  "vf-193": "https://www.booking.com/hotel/it/la-pietra-restaurant.html",
  "vf-196": "https://www.booking.com/hotel/it/toscana-made-in-love.html",
  "vf-215": "https://www.booking.com/hotel/it/san-luca-palace.html",
  "vf-220": "https://www.booking.com/hotel/it/tenute-di-badia.html",
  "vf-221": "https://www.booking.com/hotel/it/paola-altopascio.html",
  "vf-224": "https://www.booking.com/hotel/it/le-cerbaie.html",
  "vf-231": "https://www.booking.com/hotel/it/hotel-miravalle.html",
  "vf-240": "https://www.booking.com/hotel/it/borgodellameliana.html",
  "vf-246": "https://www.booking.com/hotel/it/il-nido-di-anna.html",
  "vf-247": "https://www.booking.com/hotel/it/la-cisterna.html",
  "vf-252": "https://www.booking.com/hotel/it/rooms-and-wine-al-castello.html",
  "vf-255": "https://www.booking.com/hotel/it/fattoria-il-colombaio.html",
  "vf-262": "https://www.booking.com/hotel/it/b-amp-b-governo-dei-nove.html",
  "vf-263": "https://www.booking.com/hotel/it/hotelitaliasiena.html",
  "vf-264": "https://www.booking.com/hotel/it/relais-degli-angeli-residenza-d-39-epoca.html",
  "vf-276": "https://www.booking.com/hotel/it/agriturismo-cantagalli.html",
  "vf-279": "https://www.booking.com/hotel/it/sarna-residence.html",
  "vf-283": "https://www.booking.com/hotel/it/podere-san-giorgio-radicofani.html",
  "vf-284": "https://www.booking.com/hotel/it/agriturismo-selvella.html",
  "vf-291": "https://www.booking.com/hotel/it/alloggio-turistico-san-pietro.html",
  "vf-298": "https://www.booking.com/hotel/it/zodiaco-bolsena.html",
  "vf-299": "https://www.booking.com/hotel/it/nazionale-bolsena.html",
  "vf-315": "https://www.booking.com/hotel/it/mini-palace.html",
  "vf-318": "https://www.booking.com/hotel/it/antica-locanda-della-via-francigena.html",
  "vf-345":
    "https://www.booking.com/hotel/it/casa-per-ferie-delle-suore-carmelitane-del-divin-cuore-di-gesu.html",
  "vf-349": "https://www.booking.com/hotel/it/foglia.html",
  "vf-351": "https://www.booking.com/hotel/it/palazzo-cardinal-cesi.html",
  "vf-355": "https://www.booking.com/hotel/it/torraccia-di-chiusi-agriturismo-relais.html",
  "vf-357": "https://www.booking.com/hotel/it/il-sentiero-acquapendente.html",
  "vf-358": "https://www.booking.com/hotel/ch/auberge-les-charmettes.html",
  "vf-368": "https://www.booking.com/hotel/it/camping-siena-colleverde.html",
  "vf-369": "https://www.booking.com/hotel/it/rifugio-del-pellegrino-colle-diana.html",
  "vf-375": "https://www.booking.com/hotel/ch/forclaz-touring.html",
  "vf-418": "https://www.booking.com/hotel/it/albergo-san-martino.html",
  "vf-438": "https://www.booking.com/hotel/ch/restaurant-du-stand.html",
  "vf-448": "https://www.booking.com/hotel/it/maison-della-cattedrale-sutri.html",
  "vf-463": "https://www.booking.com/hotel/it/antico-pozzo.html",
  "vf-464": "https://www.booking.com/hotel/ch/martigny-boutique.html",
  "vf-467": "https://www.booking.com/hotel/ch/restaurant-la-porte-d-octodure.html",
  "vf-478": "https://www.booking.com/hotel/it/acasetta-viterbo.html",
  "vf-480": "https://www.booking.com/hotel/it/agriturismo-selvella.html",
  "vf-482": "https://www.booking.com/hotel/it/locanda-del-ciabattino.html",
  "vf-483": "https://www.booking.com/hotel/it/residenza-d-epoca-palazzo-buonaccorsi.html",
  "vf-489": "https://www.booking.com/hotel/it/donna-nobile.html",
  "vf-492": "https://www.booking.com/hotel/it/il-borgo-di-sutri.html",
  "vf-499": "https://www.booking.com/hotel/it/maison-bertin.html",
  "vf-510": "https://www.booking.com/hotel/it/au-coin-du-chateau.html",
  "vf-521": "https://www.booking.com/hotel/ch/le-catogne-orsieres1.html",
  "vf-523": "https://www.booking.com/hotel/it/hotelathenasiena.html",
  "vf-525": "https://www.booking.com/hotel/it/palazzo-nizza-residenza.html",
  "vf-543": "https://www.booking.com/hotel/it/lucca-in-azzurro-masion-de-charme.html",
  "vf-546": "https://www.booking.com/hotel/ch/au-bivouac-de-napoleon.html",
  "vf-550": "https://www.booking.com/hotel/it/casavacanze-salza-nel-borgo.html",
  "vf-551": "https://www.booking.com/hotel/it/pensione-italia.html",
  "vf-557": "https://www.booking.com/hotel/it/piazza-duomo-casa-vacanze.html",
};

/** Keep primary, drop duplicate. */
const DEDUPE_PAIRS = [
  ["vf-284", "vf-480"],
  ["vf-021", "vf-438"],
  ["vf-036", "vf-546"],
];

const FILL_KEYS = [
  "phone",
  "mobile_phone",
  "whatsapp",
  "whatsapp_note",
  "email",
  "website",
  "beds",
  "cost_note",
  "address",
  "opening_hours",
  "photo_url",
  "lat",
  "lon",
  "coord_precision",
  "geocode_method",
  "osm_url",
  "category",
];

function stripOsmNotes(notes) {
  let s = String(notes || "");
  // Remove OSM tag dumps like "OSM tourism=hostel" / "OSM amenity=..."
  s = s.replace(/\bOSM\s+[\w:]+=\S+/gi, "");
  // Clean leftover separators
  s = s
    .replace(/\s*[;|]\s*[;|]/g, "; ")
    .replace(/^\s*[;|,]+\s*|\s*[;|,]+\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return s;
}

function preferName(primary, dup) {
  // Prefer longer / more complete official names when primary is abbreviated
  const a = String(primary.name || "");
  const b = String(dup.name || "");
  if (!a) return b;
  if (!b) return a;
  if (/^hotel du stand$/i.test(a) && /stand/i.test(b) && b.length > a.length) return b;
  if (/bivouac/i.test(a) && /bivouac/i.test(b) && b.length > a.length && /hôtel|hotel/i.test(b)) {
    return b;
  }
  return a;
}

function mergeStay(primary, dup) {
  for (const key of FILL_KEYS) {
    const pv = primary[key];
    const dv = dup[key];
    const empty =
      pv == null ||
      pv === "" ||
      (typeof pv === "number" && Number.isNaN(pv));
    if (empty && dv != null && dv !== "") primary[key] = dv;
  }
  // Prefer richer notes (after OSM strip)
  const pn = stripOsmNotes(primary.notes);
  const dn = stripOsmNotes(dup.notes);
  if (!pn && dn) primary.notes = dn;
  else if (pn && dn && !pn.includes(dn)) primary.notes = `${pn}; ${dn}`;
  else primary.notes = pn;

  // Union stage ids
  const stages = new Set([...(primary.stage_ids || []), ...(dup.stage_ids || [])].map(String));
  primary.stage_ids = [...stages];
  primary.name = preferName(primary, dup);
  if (dup.booking_url && !primary.booking_url) primary.booking_url = dup.booking_url;
  primary.last_checked = TODAY;
  return primary;
}

function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

const jsonPath = join(root, "src/data/accommodations.json");
const data = JSON.parse(readFileSync(jsonPath, "utf8"));
const byId = new Map(data.accommodations.map((s) => [s.id, { ...s }]));

// 1. Apply booking_url (clear on all first)
for (const stay of byId.values()) {
  delete stay.booking_url;
}
let bookingApplied = 0;
for (const [id, url] of Object.entries(BOOKING_URLS)) {
  const stay = byId.get(id);
  if (!stay) {
    console.warn("missing id for booking_url", id);
    continue;
  }
  stay.booking_url = url;
  stay.last_checked = TODAY;
  bookingApplied += 1;
}

// 2. Dedupe
const removed = [];
for (const [keepId, dropId] of DEDUPE_PAIRS) {
  const keep = byId.get(keepId);
  const drop = byId.get(dropId);
  if (!keep || !drop) {
    console.warn("dedupe missing", keepId, dropId);
    continue;
  }
  mergeStay(keep, drop);
  // Ensure primary keeps verified booking URL
  if (BOOKING_URLS[keepId]) keep.booking_url = BOOKING_URLS[keepId];
  byId.delete(dropId);
  removed.push(dropId);
}

// 3. Strip OSM notes everywhere
let osmCleaned = 0;
for (const stay of byId.values()) {
  const before = stay.notes || "";
  const after = stripOsmNotes(before);
  if (before !== after) {
    stay.notes = after;
    osmCleaned += 1;
  }
}

const accommodations = [...byId.values()].sort((a, b) => {
  const na = Number(/^vf-(\d+)$/.exec(a.id)?.[1] || 0);
  const nb = Number(/^vf-(\d+)$/.exec(b.id)?.[1] || 0);
  return na - nb;
});

const fieldsBase = data.fields?.length ? [...data.fields] : [];
if (!fieldsBase.includes("booking_url")) {
  const idx = fieldsBase.indexOf("booking_search_url");
  if (idx >= 0) fieldsBase.splice(idx + 1, 0, "booking_url");
  else fieldsBase.push("booking_url");
}

const out = {
  generated: TODAY,
  license_note: data.license_note,
  fields: fieldsBase,
  accommodations,
};

writeFileSync(jsonPath, `${JSON.stringify(out, null, 2)}\n`);
copyFileSync(jsonPath, join(root, "public/data/accommodations.json"));

const csvRows = [fieldsBase.join(",")];
for (const stay of accommodations) {
  csvRows.push(
    fieldsBase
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

const withBooking = accommodations.filter((s) => s.booking_url);
const osmLeft = accommodations.filter((s) => /OSM\s+[\w:]+=/i.test(s.notes || "")).length;
const uniqueUrls = new Set(withBooking.map((s) => s.booking_url));

console.log(
  JSON.stringify(
    {
      ok: true,
      total: accommodations.length,
      bookingApplied,
      withBooking: withBooking.length,
      uniqueBookingUrls: uniqueUrls.size,
      removed,
      osmCleaned,
      osmLeft,
    },
    null,
    2,
  ),
);

if (accommodations.length !== 554 || withBooking.length !== 87 || osmLeft !== 0) {
  console.error("Sanity failed");
  process.exit(1);
}
