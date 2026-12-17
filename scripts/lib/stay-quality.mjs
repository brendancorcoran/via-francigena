/**
 * Stay classification, display sanitization, and data-quality helpers.
 *
 * Used by sheet sync (so nightly Google Sheet imports keep these fixes) and
 * by `scripts/validate-accommodations.mjs` (CI). Display code in
 * `src/lib/accommodations.ts` mirrors the user-facing formatters.
 *
 * Classification uses word-boundary tokens. Naive substring matches such as
 * `name.includes("host")` wrongly tag "Hostellerie" as a hostel.
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const EXTRA_CATEGORIES = ["agriturismo", "apartment"];

export const VALID_STAY_CATEGORIES = new Set([
  "alpine_hut",
  "campsite",
  "guesthouse_bnb",
  "hostel",
  "hotel",
  "pilgrim_hostel",
  "religious",
  ...EXTRA_CATEGORIES,
]);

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

/** Sheet / OSM aliases → canonical category. */
const CATEGORY_ALIASES = {
  camping: "campsite",
  campground: "campsite",
  campsite: "campsite",
  hotel: "hotel",
  albergo: "hotel",
  hostellerie: "hotel",
  hostel: "hostel",
  ostello: "hostel",
  "youth_hostel": "hostel",
  "youth hostel": "hostel",
  "pilgrim_hostel": "pilgrim_hostel",
  "pilgrim hostel": "pilgrim_hostel",
  "guest_house": "guesthouse_bnb",
  guesthouse: "guesthouse_bnb",
  "guest house": "guesthouse_bnb",
  "bed_and_breakfast": "guesthouse_bnb",
  "bed and breakfast": "guesthouse_bnb",
  "b&b": "guesthouse_bnb",
  bnb: "guesthouse_bnb",
  guesthouse_bnb: "guesthouse_bnb",
  agriturismo: "agriturismo",
  farmhouse: "agriturismo",
  apartment: "apartment",
  apartments: "apartment",
  appartamento: "apartment",
  appartamenti: "apartment",
  alpine_hut: "alpine_hut",
  rifugio: "alpine_hut",
  religious: "religious",
  convent: "religious",
  monastery: "religious",
  convento: "religious",
};

const SMALL_WORDS = new Set([
  "a",
  "an",
  "and",
  "at",
  "by",
  "de",
  "del",
  "della",
  "delle",
  "dei",
  "di",
  "du",
  "e",
  "et",
  "il",
  "in",
  "la",
  "le",
  "of",
  "on",
  "the",
  "to",
  "un",
  "una",
]);

const RAW_LEAK_KEYS = /^(stars?|tourism|osm|source|lat|lon|category|id|stage)\s*[:=]/i;

/** Approximate corridor covering Aigle→Rome (CH + IT). */
export const ROUTE_BBOX = { minLat: 41.4, maxLat: 47.6, minLon: 6.4, maxLon: 13.6 };

export function normalizeSheetCategory(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  if (!s) return "";
  if (CATEGORY_ALIASES[s]) return CATEGORY_ALIASES[s];
  const compact = s.replace(/\s+/g, "_");
  if (VALID_STAY_CATEGORIES.has(compact)) return compact;
  if (CATEGORY_ALIASES[compact]) return CATEGORY_ALIASES[compact];
  return String(raw ?? "").trim();
}

/**
 * Parse a star rating from free text ("stars: 4", "4-star", "★★★★").
 * Returns 1–5 or null.
 */
export function extractStars(text) {
  const t = String(text ?? "");
  if (!t.trim()) return null;
  const kv = t.match(/\bstars?\s*[:=]\s*([1-5](?:[.,]\d)?)\b/i);
  if (kv) {
    const n = Number(String(kv[1]).replace(",", "."));
    if (n >= 1 && n <= 5) return Math.round(n);
  }
  const words = t.match(/\b([1-5])(?:\s*[-–]\s*|\s+)?stars?\b/i);
  if (words) {
    const n = Number(words[1]);
    if (n >= 1 && n <= 5) return n;
  }
  const hotelStars = t.match(/\bhotel\s*[*]{1,5}\b/i);
  if (hotelStars) return Math.min(5, (hotelStars[0].match(/[*]/g) || []).length);
  const glyphs = t.match(/[★☆]{1,5}/);
  if (glyphs) return Math.min(5, (glyphs[0].match(/★/g) || []).length);
  return null;
}

export function extractStarsFromStay(stay) {
  if (stay?.stars != null && Number.isFinite(Number(stay.stars))) {
    const n = Number(stay.stars);
    if (n >= 1 && n <= 5) return Math.round(n);
  }
  for (const field of ["notes", "cost_note", "beds", "opening_hours", "name"]) {
    const n = extractStars(stay?.[field]);
    if (n) return n;
  }
  return null;
}

export function formatStarLabel(stars) {
  const n = Number(stars);
  if (!Number.isFinite(n) || n < 1 || n > 5) return "";
  const rounded = Math.round(n);
  return `${"★".repeat(rounded)}${"☆".repeat(5 - rounded)} ${rounded}-star`;
}

function wordHas(text, re) {
  return re.test(String(text || ""));
}

/**
 * Infer the canonical stay category from name, notes, stars, website, and
 * any existing sheet/OSM value. Word boundaries only — "Hostellerie" is a
 * hotel, not a hostel.
 */
export function inferStayCategory(stay) {
  const name = String(stay?.name || "").trim();
  const folded = name.normalize("NFD").replace(/\p{M}/gu, "");
  const notes = String(stay?.notes || "").trim();
  const website = String(stay?.website || stay?.booking_url || "").toLowerCase();
  const stars = extractStarsFromStay(stay);
  const current = normalizeSheetCategory(stay?.category);

  const youthHostel = wordHas(
    folded,
    /\b(youth hostel|auberge de jeunesse|ostello della gioventu|ostello|hostel)\b/i,
  );
  const hostellerie = wordHas(folded, /\b(hostellerie|hotellerie)\b/i);
  const hotelWord = wordHas(folded, /\b(hotel|albergo|best western)\b/i);
  const agriturismo = wordHas(folded, /\b(agriturismo|azienda agricola)\b/i);
  const campsite = wordHas(folded, /\b(campeggio|camping|campsite|glamping)\b/i);
  const apartment = wordHas(folded, /\b(appartamenti|appartamento|apartments|apartment|case appartamenti)\b/i);
  const bnb = wordHas(
    folded,
    /\b(b\s*&\s*b|bed\s*(?:and|&)\s*breakfast|affittacamere|guest\s*house|guesthouse)\b/i,
  );
  const religious = wordHas(
    folded,
    /\b(convento|monastero|abbazia|casa di preghiera|casa per ferie|parrocchia|istituto suore|frati minori|cappuccini)\b/i,
  );
  const pilgrim = wordHas(folded, /\b(pellegrin|pilgrim|ospital[ae]|foresteria)\b/i);
  const alpine = wordHas(folded, /\b(rifugio|capanna|hospice)\b/i);
  const hostName = website.replace(/^https?:\/\//i, "").split("/")[0].replace(/^www\./i, "");
  const websiteHotel = /(hotel|albergo|hostellerie)/i.test(hostName);

  // Hostellerie before any "host" token.
  if (hostellerie) return "hotel";
  if (agriturismo) return "agriturismo";
  if (campsite) return "campsite";
  if (apartment && !youthHostel) return "apartment";

  // Youth hostel / ostello wins over a leading B&B in the same name.
  if (youthHostel && !hostellerie) {
    if (pilgrim && current === "pilgrim_hostel") return "pilgrim_hostel";
    if (current === "pilgrim_hostel") return "pilgrim_hostel";
    return "hostel";
  }

  if (hotelWord) return "hotel";
  if (websiteHotel && current === "hostel") return "hotel";

  // Star ratings on a hostel tag (without ostello/hostel in the name) are hotels.
  if (stars && stars >= 2 && current === "hostel" && !youthHostel && !bnb) {
    return "hotel";
  }

  // B&B / guest house in the name wins over a romantic "Monastero" / "Foresteria".
  if (bnb) return "guesthouse_bnb";

  if (religious) {
    if (current === "pilgrim_hostel") return "pilgrim_hostel";
    return "religious";
  }

  if (alpine && !pilgrim && current !== "guesthouse_bnb") {
    if (current === "alpine_hut" || current === "hostel" || current === "") return "alpine_hut";
  }

  if (VALID_STAY_CATEGORIES.has(current)) return current;
  return current || "guesthouse_bnb";
}

export function decodeHtmlEntities(text) {
  return String(text ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export function collapseWhitespace(text) {
  return String(text ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s+\n/g, "\n")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function lettersOnly(s) {
  return String(s).replace(/[^A-Za-zÀ-ÿ]/g, "");
}

function isMostlyUppercase(text) {
  const letters = lettersOnly(text);
  if (letters.length < 6) return false;
  const upper = (letters.match(/[A-ZÀ-ÿ]/g) || []).length;
  const lower = (letters.match(/[a-zà-ÿ]/g) || []).length;
  return upper >= 6 && lower === 0;
}

export function titleCaseName(raw) {
  const s = collapseWhitespace(decodeHtmlEntities(raw));
  if (!s) return s;
  if (!isMostlyUppercase(s)) return s;
  const words = s.toLowerCase().split(/(\s+|[-/])/);
  let index = 0;
  return words
    .map((w) => {
      if (/^\s+$/.test(w) || w === "-" || w === "/") return w;
      const lower = w.toLowerCase();
      const keepSmall = index > 0 && SMALL_WORDS.has(lower);
      index += 1;
      if (keepSmall) return lower;
      if (!w) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join("");
}

function titleCaseAddress(raw) {
  const s = collapseWhitespace(decodeHtmlEntities(raw));
  if (!s) return s;
  if (!isMostlyUppercase(s)) return s;
  return s
    .toLowerCase()
    .split(/([,\s]+)/)
    .map((w) => {
      if (!w || /[,\s]/.test(w[0])) return w;
      if (/^\d/.test(w)) return w;
      if (SMALL_WORDS.has(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join("");
}

const TYPE_PREFIX =
  /^(hotel|albergo|b\s*&\s*b|bed and breakfast|bed & breakfast|agriturismo|apartment|appartamento|holiday home|holiday apartments?|farmhouse|tourist rental|tourist accommodation|private (?:house|apartment)|casa per ferie|monastic guesthouse|accessible pilgrim accommodation|hostel|ostello|guesthouse|guest house|non-professional guest house|lombard guesthouse|relax room|vacation home)\s*,?\s*/i;

const PLACES_RE =
  /(?:no\.?\s*of\s*(?:places|beds|rooms)\s*available|number of beds(?: available)?|nombre\s+de\s+lits?|posti\s+letto(?:\s+disponibili)?|sleeps(?:\s+up\s+to)?|capacity|max(?:imum)?)\s*:?\s*(?:maximum\s+|max\.?\s+|up\s+to\s+|jusqu['']?\s*à\s+)?(\d+(?:\s*[+/]\s*\d+)*)/i;

/**
 * Total-capacity phrases only (EN/IT/FR).
 * Keep bed-TYPE / room-layout wording: "1 double bed", "2 single beds",
 * "sofa bed", "bunk beds", "a 5-bed room", "extra bed €15", "2 bedrooms".
 */
const BED_TYPE_ADJ = String.raw`single|double|twin|bunk|sofa|queen|king|extra|folding|camp`;

const BED_COUNT_PHRASE_RES = [
  // Explicit capacity labels.
  /(?:n[°o.]?\s*|no\.?\s*of\s*|number\s+of\s+)beds?(?:\s+available)?\s*[:=]?\s*(?:maximum\s+|max\.?\s+|up\s+to\s+)?\d+(?:\s*[+/]\s*\d+)*(?:\s*places?)?/gi,
  /\bbeds?\s*[:=]\s*\d+(?:\s*[+/]\s*\d+)*/gi,
  /(?:no\.?\s*of\s*)?places?\s*available\s*:?\s*\d+(?:\s*[/–—-]\s*\d+)?/gi,
  /\b(?:n[°o.]?\s*|numero\s+di\s+)?posti\s+letto(?:\s+disponibili)?\s*[:=]?\s*\d+/gi,
  /\d+\s+posti\s+letto\b/gi,
  /\bnombre\s+de\s+lits?\s*[:=]?\s*\d+/gi,
  /\blits?\s+disponibles?\s*[:=]?\s*\d+/gi,
  /\bdortoirs?\s+de\s+\d+\s+lits?\b/gi,
  /\bcapacity\s*[:=]?\s*\d+\b/gi,
  /\bmax(?:imum)?\s+\d+\s+(?:people|persons|personnes|persone)\b/gi,
  /\bpeut\s+accueillir\s+jusqu['']?\s*à\s+\d+\s+personnes\b/gi,
  /\bsleeps?\s+(?:up\s+to\s+)?\d+\b/gi,
  /\bsleeps?\s*[:=]\s*\d+\b/gi,
  // Capacity parentheticals only — not "(1 double bed)".
  /\(\s*\d+\s+beds?\s*\)/gi,
  /\(\s*sleeps?\s+\d+\s*\)/gi,
  /\(\s*\d+\s+posti\s+letto\s*\)/gi,
  /\(\s*\d+\s+lits?\s*\)/gi,
  /\brooms?\s+of\s+\d+\s+to\s+\d+\s*beds?\b/gi,
  /\bthere are \d+ single beds in total\.?/gi,
  /\b(?:for\s+a\s+)?total(?:\s+of)?\s*:?\s*\d+\s+(?:people|persons|personnes|persone|sleeping\s+places?|beds?)\b/gi,
  /\d+\s*places?\s*total\b/gi,
  /(?:for\s+a\s+)?total of\s+\d+\s+sleeping\s+places?\b/gi,
  /\d+\s*sleeping\s+places?\b/gi,
  // Bare totals: "20 beds", "16 dormitory beds" — never "1 double bed" / "2 single beds".
  /\d+\s+dormitory\s+beds?\b/gi,
  /\d+\s+beds?\s+only\b/gi,
  /\d+\s+beds?\s+in\s+(?:one\s+)?dorm(?:itory)?s?\b/gi,
  /\d+\s+beds?\s+in\s+\d+\s+dormitor(?:y|ies)\b/gi,
  /\d+\s+bed\s+dormitor(?:y|ies)\b/gi,
  /\d+\s+beds?\s+each\b/gi,
  new RegExp(
    String.raw`(?<![\w-])\d+(?:\s*[–—-]\s*\d+)?\s+(?!(?:${BED_TYPE_ADJ})\s)beds?\b(?!\s*rooms?\b)`,
    "gi",
  ),
  // French bare "8 lits" (not "1 lit double").
  /(?<![\w-])\d+\s+lits?\b(?!\s+(?:simple|double|jumeau|jumeaux|superposés?))/gi,
];

/** Tidy connectors left after capacity phrases are cut out. */
function cleanupAfterBedStrip(t) {
  let s = String(t ?? "");
  s = s.replace(/\(\s*[;,]?\s*\)/g, "");
  s = s.replace(/\[\s*]/g, "");
  s = s.replace(/\band\s*\)/gi, ")");
  s = s.replace(/\(\s*and\b/gi, "(");
  // Orphaned "with;" / "with: and" / trailing "with"/"with." (capacity cut after "with").
  s = s.replace(/\beach\s+with\s*[;:,]*\s*and\b/gi, "");
  s = s.replace(/\bwith\s*;+/gi, "");
  s = s.replace(/\bwith\s*:\s*(?=and\b|[;,.)]|$)/gi, "");
  s = s.replace(/\bwith\s+and\b/gi, "");
  s = s.replace(/\bwith\s*(?=[.,;)]|$)/gi, "");
  // Orphan capacity word left before a layout parenthetical: "places (2 double beds)"
  s = s.replace(/(?:^|[,;]\s*)places\s*(?=\()/gi, (m) => m.replace(/places\s*/i, ""));
  s = s.replace(/\s*[;,](?:\s*[;,])+/g, ";");
  s = s.replace(/\s+[–—-]\s+[–—-]/g, " — ");
  s = s.replace(/\bfor a total of\.?/gi, "");
  s = s.replace(/\bin \d+ dormitor(?:y|ies)\b/gi, "");
  s = s.replace(/^\s*and\b\s*/i, "");
  s = s.replace(/\s+and\s*[;,.]*$/i, "");
  s = s.replace(/^[;,:.\s\-–—]+/, "");
  s = s.replace(/[;,:.\s\-–—]+$/, "");
  s = s.replace(/\s{2,}/g, " ");
  s = s.replace(/\s+([;,.])/g, "$1");
  s = s.replace(/([;,])\s*([;,])/g, "$1");
  s = s.replace(/\(\s*\)/g, "");
  return collapseWhitespace(s);
}

/**
 * Remove total-capacity bed/lit/posti phrases so capacity is shown only as
 * "Sleeps N". Keeps bed-type and room-layout wording.
 */
export function stripBedCountPhrases(raw) {
  let t = String(raw ?? "");
  if (!t) return "";
  // Keep the hostel label; drop only the bed count that follows it.
  t = t.replace(/\bmunicipal\s+hostel,?\s*\d+\s*beds?\b/gi, "Municipal Hostel");
  for (const re of BED_COUNT_PHRASE_RES) {
    t = t.replace(re, "");
  }
  return cleanupAfterBedStrip(t);
}

/**
 * Parse a capacity value into a single integer (people it sleeps).
 * Accepts "10", "4 + 1", "8/2". Returns "" when not a clear headcount.
 */
export function parseBedsCapacity(raw) {
  const s = collapseWhitespace(raw);
  if (!s) return "";
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 0 ? String(n) : "";
  }
  if (/^\d+(?:\s*[+/]\s*\d+)+$/.test(s)) {
    const parts = s.split(/\s*[+/]\s*/).map(Number);
    if (parts.every((n) => Number.isFinite(n) && n >= 0)) {
      const sum = parts.reduce((a, b) => a + b, 0);
      return sum > 0 ? String(sum) : "";
    }
  }
  return "";
}

/** Public label for a verified capacity, or "" when unknown. */
export function formatSleepsLabel(raw) {
  const n = parseBedsCapacity(raw);
  return n ? `Sleeps ${n}` : "";
}

/**
 * True when rendered stay text still contains a total-capacity headcount.
 * Bed-type layout ("1 double bed", "sofa bed", "5-bed room") is allowed.
 */
export function textHasBedCount(raw) {
  const t = String(raw ?? "");
  if (!t) return false;
  if (
    /(?:n[°o.]?\s*|no\.?\s*of\s*|number\s+of\s+)beds?(?:\s+available)?\s*[:=]?\s*(?:maximum\s+|max\.?\s+|up\s+to\s+)?\d+/i.test(
      t,
    )
  ) {
    return true;
  }
  if (/\bbeds?\s*[:=]\s*\d+/i.test(t)) return true;
  if (/(?:no\.?\s*of\s*)?places?\s*available\s*:?\s*\d+/i.test(t)) return true;
  if (/\b(?:n[°o.]?\s*|numero\s+di\s+)?posti\s+letto(?:\s+disponibili)?\s*[:=]?\s*\d+/i.test(t)) {
    return true;
  }
  if (/\d+\s+posti\s+letto\b/i.test(t)) return true;
  if (/\bnombre\s+de\s+lits?\s*[:=]?\s*\d+/i.test(t) || /\blits?\s+disponibles?\s*[:=]?\s*\d+/i.test(t)) {
    return true;
  }
  if (/\bdortoirs?\s+de\s+\d+\s+lits?\b/i.test(t)) return true;
  if (/\bcapacity\s*[:=]?\s*\d+\b/i.test(t)) return true;
  if (/\bmax(?:imum)?\s+\d+\s+(?:people|persons|personnes|persone)\b/i.test(t)) return true;
  if (/\bpeut\s+accueillir\s+jusqu['']?\s*à\s+\d+\s+personnes\b/i.test(t)) return true;
  if (/\bsleeps?\s+(?:up\s+to\s+)?\d+\b/i.test(t) || /\bsleeps?\s*[:=]\s*\d+\b/i.test(t)) return true;
  if (/\d+\s+dormitory\s+beds?\b/i.test(t)) return true;
  if (/\d+\s+beds?\s+only\b/i.test(t)) return true;
  if (/\d+\s+beds?\s+in\s+(?:one\s+)?dorm/i.test(t)) return true;
  if (/\d+\s+bed\s+dormitor/i.test(t)) return true;
  if (/\d+\s+beds?\s+each\b/i.test(t)) return true;
  if (/\d+\s*places?\s*total\b/i.test(t) || /\d+\s*sleeping\s+places?\b/i.test(t)) return true;
  if (/\bthere are \d+ single beds in total/i.test(t)) return true;
  // Bare "20 beds" — not "1 double bed" / "2 single beds".
  if (
    new RegExp(
      String.raw`(?<![\w-])\d+(?:\s*[–—-]\s*\d+)?\s+(?!(?:${BED_TYPE_ADJ})\s)beds?\b(?!\s*rooms?\b)`,
      "i",
    ).test(t)
  ) {
    return true;
  }
  if (/(?<![\w-])\d+\s+lits?\b(?!\s+(?:simple|double|jumeau|jumeaux|superposés?))/i.test(t)) {
    return true;
  }
  return false;
}

export function extractBedsFromNotes(notes) {
  const t = String(notes || "");
  const placesTotal = t.match(/(\d+)\s*places?\s*total/i);
  if (placesTotal) return placesTotal[1];
  const sleepingPlaces = t.match(/total of\s+(\d+)\s+sleeping\s+places?\b/i);
  if (sleepingPlaces) return sleepingPlaces[1];
  const singleTotal = t.match(/there are (\d+) single beds in total/i);
  if (singleTotal) return singleTotal[1];
  const dormBeds = t.match(/(\d+)\s*dormitory\s*beds?\b/i);
  if (dormBeds) return dormBeds[1];
  const nBeds = t.match(/(?:n[°o.]?\s*|no\.?\s*of\s*|number\s+of\s+)?beds?\s*[:=]\s*(\d+)/i);
  if (nBeds) return nBeds[1];
  // Ambiguous ranges like "places available: 8/10" — do not invent.
  if (/(?:no\.?\s*of\s*)?places?\s*available\s*:?\s*\d+\s*[/–—-]\s*\d+/i.test(t)) return "";
  const m = t.match(PLACES_RE);
  if (m) {
    if (/[+/]/.test(m[1]) || /\//.test(String(notes).slice(m.index, m.index + m[0].length + 2))) {
      const raw = collapseWhitespace(m[1]);
      if (/^\d+(?:\s*[+/]\s*\d+)+$/.test(raw)) return parseBedsCapacity(raw);
      return "";
    }
    return collapseWhitespace(m[1]);
  }
  const glued = t.match(/(?:guesthouse|hostel|ostello)\s*(\d+)\s*beds?\b/i);
  if (glued) return glued[1];
  const leading = t.match(/(?:^|[;,]\s*)(\d+)\s*beds?\b/i);
  if (leading) return leading[1];
  const municipal = t.match(/\bmunicipal\s+hostel,?\s*(\d+)\s*beds?\b/i);
  if (municipal) return municipal[1];
  const inDorm = t.match(/(\d+)\s*beds?\s+in\s+(?:one\s+)?dorm/i);
  if (inDorm) return inDorm[1];
  return "";
}

/**
 * Strip OSM/sheet dump leftovers that should never appear on a public card.
 * Always strips bed headcounts — capacity is shown only as "Sleeps N".
 */
export function sanitizeStayNotes(raw, { beds: _beds } = {}) {
  let t = decodeHtmlEntities(raw);
  t = t.replace(/\bstars?\s*[:=]\s*[1-5](?:[.,]\d)?\b/gi, "");
  t = t.replace(/\bosm\s+tourism\s*=\s*\S+/gi, "");
  t = t.replace(/\b(null|undefined|NaN)\b/gi, "");
  t = t.replace(/^["'\\]+|["'\\]+$/g, "");
  t = t.replace(TYPE_PREFIX, "");
  t = stripBedCountPhrases(t);
  t = t.replace(/^,\s*/, "");
  t = collapseWhitespace(t);
  if (/^(high|low|medium|n\/a|na|none|nil|-|—|–|\.|:)+$/i.test(t)) return "";
  if (RAW_LEAK_KEYS.test(t) && t.length < 40) return "";
  return t;
}

export function sanitizeCostNote(raw, { country } = {}) {
  let t = decodeHtmlEntities(raw);
  t = t.replace(/^\\+"|^"+|"+$/g, "");
  t = t.replace(/\\"/g, '"');
  t = stripBedCountPhrases(t);
  t = collapseWhitespace(t);
  if (!t) return "";
  if (/^(null|undefined|NaN|n\/a|none|-)$/i.test(t)) return "";
  // Bare number like "10" or "60/person" with no currency → add a symbol.
  if (/\d/.test(t) && !/[€$£]|CHF|EUR|euro/i.test(t) && !/donat|free|gratis|visit the following link/i.test(t)) {
    const currency = country === "Switzerland" ? "CHF" : "€";
    if (/^\d+([.,]\d+)?$/.test(t)) t = `${currency}${t}`;
    else t = t.replace(/(^|[^\d])(\d{2,4})(?!\d)/, (m, pre, num) => `${pre}${currency}${num}`);
  }
  return t;
}

export function looksLikeRawKv(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (RAW_LEAK_KEYS.test(t)) return true;
  if (/\bstars?\s*[:=]\s*/i.test(t)) return true;
  if (/\b(null|undefined|NaN)\b/.test(t)) return true;
  if (/&(?:amp|lt|gt|quot|#\d+);/.test(t)) return true;
  return false;
}

export function isHttpUrl(url) {
  return /^https?:\/\/[^\s]+$/i.test(String(url || "").trim());
}

export function urlIsWellFormed(url) {
  const s = String(url || "").trim();
  if (!s) return true;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function bookingUrlLooksDirect(url) {
  const s = String(url || "").trim();
  if (!s) return true;
  return /^https?:\/\/([a-z0-9-]+\.)*booking\.com\/hotel\//i.test(s);
}

export function coordsInRouteCorridor(lat, lon) {
  if (lat == null || lon == null) return true;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  return lat >= ROUTE_BBOX.minLat && lat <= ROUTE_BBOX.maxLat && lon >= ROUTE_BBOX.minLon && lon <= ROUTE_BBOX.maxLon;
}

export function loadOverrides(root) {
  const path = join(root, "data/accommodation-overrides.json");
  if (!existsSync(path)) return {};
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    return doc?.overrides && typeof doc.overrides === "object" ? doc.overrides : {};
  } catch {
    return {};
  }
}

/**
 * Apply classification, sanitization, and optional per-id overrides.
 * Safe to run on every sheet sync.
 */
export function improveStay(stay, { overrides = {}, country = "Italy" } = {}) {
  const next = { ...stay };
  const ov = overrides[next.id] || {};
  const bedsOverridden = Object.prototype.hasOwnProperty.call(ov, "beds");

  if (ov.name) next.name = ov.name;
  if (ov.town) next.town = ov.town;
  if (ov.address) next.address = ov.address;
  if (ov.category) next.category = ov.category;
  if (ov.notes != null) next.notes = ov.notes;
  if (ov.cost_note != null) next.cost_note = ov.cost_note;
  if (bedsOverridden) next.beds = ov.beds;
  if (ov.website != null) next.website = ov.website;
  if (ov.booking_url != null) next.booking_url = ov.booking_url;
  // Contact fields that are not (or not reliably) sheet columns — nightly sync
  // preserves repo values via PRESERVE_KEYS, and overrides win on every sync.
  if (ov.phone != null) next.phone = ov.phone;
  if (ov.mobile_phone != null) next.mobile_phone = ov.mobile_phone;
  if (ov.whatsapp != null) next.whatsapp = ov.whatsapp;
  if (ov.whatsapp_note != null) next.whatsapp_note = ov.whatsapp_note;
  if (ov.email != null) next.email = ov.email;
  if (ov.lat != null) next.lat = Number(ov.lat);
  if (ov.lon != null) next.lon = Number(ov.lon);
  if (ov.osm_url) next.osm_url = String(ov.osm_url);
  if (ov.geocode_method) next.geocode_method = String(ov.geocode_method);
  if (ov.coord_precision) next.coord_precision = String(ov.coord_precision);
  if (ov.stars != null) next.stars = Number(ov.stars);

  next.name = titleCaseName(next.name);
  next.town = collapseWhitespace(decodeHtmlEntities(next.town));
  next.address = titleCaseAddress(next.address);

  const stars = extractStarsFromStay(next);
  if (stars) next.stars = stars;

  if (!ov.category) {
    next.category = inferStayCategory(next);
  } else {
    next.category = normalizeSheetCategory(next.category);
  }

  // Extract capacity from raw notes before stripping bed phrases for display.
  if (!bedsOverridden && !String(next.beds || "").trim()) {
    const fromNotes = extractBedsFromNotes(next.notes);
    if (fromNotes) next.beds = fromNotes;
  }
  // Also check cost_note for "N° Beds: N" when beds still empty.
  if (!bedsOverridden && !String(next.beds || "").trim()) {
    const fromCost = extractBedsFromNotes(next.cost_note);
    if (fromCost) next.beds = fromCost;
  }

  next.notes = sanitizeStayNotes(next.notes, { beds: next.beds });
  next.cost_note = sanitizeCostNote(next.cost_note, { country });
  next.beds = bedsOverridden
    ? parseBedsCapacity(next.beds) || collapseWhitespace(String(next.beds ?? ""))
    : parseBedsCapacity(next.beds);
  next.opening_hours = collapseWhitespace(decodeHtmlEntities(next.opening_hours));
  next.phone = collapseWhitespace(next.phone);
  next.mobile_phone = collapseWhitespace(next.mobile_phone);
  next.whatsapp = collapseWhitespace(next.whatsapp);
  next.email = collapseWhitespace(next.email);

  if (typeof next.lat === "number" && !Number.isFinite(next.lat)) next.lat = null;
  if (typeof next.lon === "number" && !Number.isFinite(next.lon)) next.lon = null;

  return next;
}

export function classifyContradiction(stay, inferred) {
  const name = String(stay?.name || "");
  const current = normalizeSheetCategory(stay?.category);
  if (!inferred || inferred === current) return null;
  if (/\bhostellerie\b/i.test(name) && current === "hostel") {
    return "hostellerie_tagged_hostel";
  }
  if (/\b(hotel|albergo)\b/i.test(name) && current === "hostel") {
    return "hotel_tagged_hostel";
  }
  if (/\b(agriturismo|azienda agricola)\b/i.test(name) && current !== "agriturismo") {
    return "agriturismo_wrong_category";
  }
  if (/\b(appartamenti|apartment)\b/i.test(name) && current === "hostel") {
    return "apartment_tagged_hostel";
  }
  return "category_mismatch";
}

/**
 * Deterministic quality issues for one stay. Network (dead links) is out of
 * scope here so CI stays hermetic.
 */
export function auditStay(stay, { stagesById } = {}) {
  const issues = [];
  const id = stay?.id || "";
  const name = String(stay?.name || "");
  const stageId = String(stay?.primary_stage || "");
  const stage = stagesById?.get(stageId);
  const country = stageId === "A" || Number(stageId) <= 5 ? "Switzerland" : "Italy";

  const push = (field, current, corrected, category, evidence, confidence = "high") => {
    issues.push({
      id,
      name,
      stage: stageId,
      sheet: "Accommodations",
      field,
      current_value: current == null ? "" : String(current),
      corrected_value: corrected == null ? "" : String(corrected),
      category,
      evidence,
      confidence,
    });
  };

  if (!name.trim()) {
    push("name", name, "", "missing_name", "Published stays need a name", "high");
  }
  if (name !== name.trim() || /\s{2,}/.test(name)) {
    push("name", name, collapseWhitespace(name), "whitespace", "Leading/trailing or doubled spaces", "high");
  }
  if (isMostlyUppercase(name)) {
    push("name", name, titleCaseName(name), "capitalisation", "Name is all-caps", "high");
  }

  const inferred = inferStayCategory(stay);
  const currentCat = normalizeSheetCategory(stay?.category);
  if (!VALID_STAY_CATEGORIES.has(currentCat)) {
    push(
      "category",
      stay?.category,
      inferred || "guesthouse_bnb",
      "invalid_category",
      `Category must be one of ${[...VALID_STAY_CATEGORIES].join(", ")}`,
      "high",
    );
  } else if (inferred && inferred !== currentCat) {
    const why = classifyContradiction(stay, inferred) || "category_mismatch";
    push(
      "category",
      currentCat,
      inferred,
      "type_classification",
      why === "hostellerie_tagged_hostel"
        ? "Hostellerie is a hotel; 'host' substring must not map to hostel"
        : `Name/stars/website imply ${inferred}`,
      why === "category_mismatch" ? "medium" : "high",
    );
  }

  for (const field of ["notes", "cost_note", "beds", "opening_hours"]) {
    const v = stay?.[field];
    if (looksLikeRawKv(v)) {
      const stars = extractStars(v);
      push(
        field,
        v,
        field === "notes" ? sanitizeStayNotes(v, { beds: stay?.beds }) : sanitizeCostNote(v, { country }),
        stars ? "raw_stars" : "raw_field_leak",
        stars ? `Raw 'stars: ${stars}' should render as a ${stars}-star rating` : "Raw key:value / nullish leak on card",
        "high",
      );
    }
  }

  const notes = String(stay?.notes || "");
  if (/^(high|low|medium)$/i.test(notes.trim())) {
    push("notes", notes, "", "raw_field_leak", "Leftover qualitative rating, not a guest-facing note", "high");
  }

  const town = String(stay?.town || "");
  if (town !== town.trim()) {
    push("town", town, town.trim(), "whitespace", "Trailing whitespace on town", "high");
  }

  const address = String(stay?.address || "");
  if (address !== address.trim() || /\s{2,}/.test(address)) {
    push("address", address, collapseWhitespace(address), "whitespace", "Address whitespace", "medium");
  }
  if (isMostlyUppercase(address) && address.length > 12) {
    push("address", address, titleCaseAddress(address), "capitalisation", "Address is all-caps", "medium");
  }

  if (stay?.lat != null || stay?.lon != null) {
    const lat = Number(stay.lat);
    const lon = Number(stay.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      push("lat", stay.lat, "", "coords", "lat/lon must be finite numbers", "high");
    } else if (!coordsInRouteCorridor(lat, lon)) {
      push("lat", `${lat},${lon}`, "", "coords", "Coordinates outside Switzerland/Italy Via Francigena corridor", "high");
    } else if (stage && Number.isFinite(stage.endLat) && Number.isFinite(stage.endLon)) {
      const destLat = stage.rest ? stage.lat : stage.endLat;
      const destLon = stage.rest ? stage.lon : stage.endLon;
      const km = haversineM([lon, lat], [destLon, destLat]) / 1000;
      if (km > 40) {
        push(
          "lat",
          `${lat},${lon}`,
          "",
          "coords_far_from_stage",
          `${km.toFixed(1)} km from stage destination ${stage.end || stage.start}`,
          "medium",
        );
      }
    }
  }

  if (stay?.distance_from_trail_m != null) {
    const d = Number(stay.distance_from_trail_m);
    if (!Number.isFinite(d)) {
      push("distance_from_trail_m", stay.distance_from_trail_m, "", "distance", "Non-numeric trail distance", "high");
    } else if (d < 0) {
      push("distance_from_trail_m", d, Math.abs(d), "distance", "Negative km-off-trail", "high");
    } else if (d > 50000) {
      push("distance_from_trail_m", d, "", "distance", "Implausible trail distance (>50 km)", "medium");
    }
  }

  for (const field of ["website", "booking_url"]) {
    const url = String(stay?.[field] || "").trim();
    if (!url) continue;
    if (!urlIsWellFormed(url)) {
      push(field, url, url.startsWith("http") ? url : `https://${url}`, "url", "URL is not a valid http(s) URL", "high");
    }
  }
  const booking = String(stay?.booking_url || "").trim();
  if (booking && urlIsWellFormed(booking) && !bookingUrlLooksDirect(booking) && /booking\.com/i.test(booking)) {
    push("booking_url", booking, "", "url", "Booking.com URL is not a /hotel/ property page", "medium");
  }

  return issues;
}

/** True when a stay can be placed on the map. */
export function stayHasCoords(stay) {
  const lat = Number(stay?.lat);
  const lon = Number(stay?.lon);
  return stay?.lat != null && stay?.lon != null && Number.isFinite(lat) && Number.isFinite(lon);
}

/**
 * Sheet id whose stays appear on a stage / rest-day page (list and map).
 * Rest days B–J reuse the previous walking stage (the one ending in that town).
 * Arrival A keeps its own sheet.
 */
export function staySourceStageId(stage, stages) {
  const id = String(stage.id);
  if (!stage.rest) return id;
  const idx = stages.findIndex((s) => String(s.id) === id);
  if (idx < 0) return id;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (!stages[i].rest) return String(stages[i].id);
  }
  return id;
}

export const EXPECTED_REST_STAY_SOURCE = {
  A: "A",
  B: "7",
  C: "12",
  D: "18",
  E: "23",
  F: "27",
  G: "32",
  H: "38",
  I: "41",
  J: "47",
};

export function stageCountryFromId(stageId) {
  const n = Number(stageId);
  if (Number.isFinite(n) && n >= 1 && n <= 5) return "Switzerland";
  if (String(stageId).toUpperCase() === "A") return "Switzerland";
  return "Italy";
}
