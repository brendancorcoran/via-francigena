import { dataUrl } from "./paths";
import { haversineM } from "./geo";
import { fetchJson, timedFetch } from "../runtime/fetch";

export type StayCategory =
  | "pilgrim_hostel"
  | "religious"
  | "hostel"
  | "alpine_hut"
  | "guesthouse_bnb"
  | "hotel"
  | "campsite"
  | string;

export type StaySortMode =
  | "recommended"
  | "pilgrim_price"
  | "destination"
  | "trail"
  | "category"
  | "name";

export type DestCoords = { lat: number; lon: number };

/** Pilgrim/religious stays within this radius of destination float first in recommended sort.
 *  `pilgrim_price` reuses the same threshold for the “nearby” non-pilgrim price bucket. */
export const RECOMMENDED_PILGRIM_RADIUS_M = 2000;

export interface Stay {
  id: string;
  stage_ids: string[];
  primary_stage: string;
  town: string;
  name: string;
  category: StayCategory;
  lat: number | null;
  lon: number | null;
  distance_from_trail_m: number | null;
  distance_ref?: string;
  address: string;
  phone: string;
  mobile_phone: string;
  whatsapp: string;
  whatsapp_note?: string;
  email: string;
  website: string;
  beds: string;
  cost_note: string;
  notes: string;
  opening_hours: string;
  photo_url?: string;
  booking_search_url?: string;
  /** Verified Booking.com property page — only render card Booking buttons when set. */
  booking_url?: string;
  osm_url?: string;
  last_checked: string;
  /** Official star rating 1–5 when known (never shown as a raw `stars: N` note). */
  stars?: number | null;
  /** Verified source URL(s) for price/hours/beds/notes enrichment (`; `-separated). */
  details_source?: string;
  /** ISO date (YYYY-MM-DD) when enrichment details were gathered. */
  details_gathered_at?: string;
}

export type StayFilter = "all" | "pilgrim" | "hostel" | "bnb_hotel" | "campsite";

export const CATEGORY_ORDER: Record<string, number> = {
  pilgrim_hostel: 0,
  religious: 1,
  alpine_hut: 2,
  hostel: 3,
  agriturismo: 4,
  apartment: 4,
  guesthouse_bnb: 4,
  hotel: 5,
  campsite: 6,
};

export const STAY_SORT_OPTIONS: { value: StaySortMode; label: string }[] = [
  { value: "recommended", label: "Pilgrim nearby, then distance" },
  { value: "pilgrim_price", label: "Pilgrim first, then cheapest nearby" },
  { value: "destination", label: "Nearest to destination" },
  { value: "trail", label: "Nearest to trail" },
  { value: "category", label: "Type (Pilgrim first)" },
  { value: "name", label: "Name (A–Z)" },
];

export const STAY_SORT_MODE_VALUES: StaySortMode[] = STAY_SORT_OPTIONS.map((o) => o.value);

function isPilgrimOrReligious(category: StayCategory): boolean {
  return category === "pilgrim_hostel" || category === "religious";
}

/**
 * Comparable overnight price from `cost_note` (the only price field in stay JSON;
 * the sheet column `price_tier` is synced into `cost_note`).
 *
 * Choice, for cheapest-nearby sort:
 * - Ranges (`€60–80`, `20 - 40 €`) use the low end.
 * - First currency-tagged (or PPPN-tagged) amount wins. Per-person vs per-room is
 *   not converted: if the note leads with PPPN we use that; if it leads with a
 *   room rate we use that room rate. Occupancy counts (`1 person`) are not prices.
 * - CHF and EUR face values are compared as written (a stage’s notes are almost
 *   always one currency; we do not apply an FX rate).
 * - Donation/free with no digit, and notes with no parseable amount, are unknown.
 * - Amounts whose preceding text looks like tax / supplement / extras are skipped.
 */
export function staySortPrice(costNote: string | undefined | null): number | null {
  const raw = String(costNote || "").trim();
  if (!raw || !/\d/.test(raw)) return null;

  const text = raw.replace(/[–—]/g, "-").replace(/(\d),(\d{2})(?!\d)/g, "$1.$2");
  const skipAround =
    /tourist tax|city tax|tassa|supplement|extra bed|breakfast extra|linen|towel|\bpet\b|cleaning/i;

  const currencyTagged =
    /(?:CHF|EUR|€|euros?)\s*~?\s*(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?|\b(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?\s*(?:CHF|EUR|€|euros?|PPPN)\b/gi;

  let match: RegExpExecArray | null;
  while ((match = currencyTagged.exec(text)) !== null) {
    const low = Number(match[1] || match[2]);
    if (!Number.isFinite(low) || low <= 0) continue;
    if (low >= 1900 && low <= 2100) continue;
    const around = text.slice(Math.max(0, match.index - 48), match.index);
    if (skipAround.test(around)) continue;
    return low;
  }

  const loose = /(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?/g;
  while ((match = loose.exec(text)) !== null) {
    const low = Number(match[1]);
    if (!Number.isFinite(low) || low < 5 || low > 800) continue;
    if (low >= 1900 && low <= 2100) continue;
    const around = text.slice(Math.max(0, match.index - 48), match.index);
    if (skipAround.test(around)) continue;
    if (/\b(?:person|people|pax|persone)s?\b/i.test(around) && low <= 8) continue;
    return low;
  }
  return null;
}

let cache: Stay[] | null = null;
const stageCache = new Map<string, Stay[]>();

export async function getAccommodations(): Promise<Stay[]> {
  if (cache) return cache;
  const data = await fetchJson<{ accommodations: Stay[] }>(dataUrl("data/accommodations.json"));
  cache = data.accommodations || [];
  return cache;
}

/**
 * Load stays for one stage from the slim per-stage JSON (~2–5 KB).
 * Falls back to the full accommodations.json if the stage file is missing.
 * Separate accommodation sheets are preserved — never merged away.
 */
export async function getAccommodationsForStage(stageId: string): Promise<Stay[]> {
  const id = String(stageId);
  if (stageCache.has(id)) return stageCache.get(id)!;
  try {
    const res = await timedFetch(dataUrl(`data/accommodations/stage-${id}.json`));
    if (res.ok) {
      const data = (await res.json()) as { accommodations: Stay[] };
      const list = data.accommodations || [];
      stageCache.set(id, list);
      return list;
    }
  } catch {
    /* fall through to full sheet */
  }
  const all = await getAccommodations();
  const list = staysForStage(all, id);
  stageCache.set(id, list);
  return list;
}

/** Destination town coordinates: stage end for walking days, rest town otherwise. */
export function stageDestinationCoords(stage: {
  rest?: boolean;
  lat: number;
  lon: number;
  endLat: number;
  endLon: number;
}): DestCoords {
  if (stage.rest) return { lat: stage.lat, lon: stage.lon };
  if (Number.isFinite(stage.endLat) && Number.isFinite(stage.endLon)) {
    return { lat: stage.endLat, lon: stage.endLon };
  }
  return { lat: stage.lat, lon: stage.lon };
}

/** Haversine metres from stay pin to destination town (null if stay unlocated). */
export function distanceToDestinationM(stay: Stay, dest: DestCoords): number | null {
  if (stay.lat == null || stay.lon == null) return null;
  if (!Number.isFinite(stay.lat) || !Number.isFinite(stay.lon)) return null;
  return haversineM([stay.lon, stay.lat], [dest.lon, dest.lat]);
}

export function destinationDistanceLabel(metres: number | null | undefined): string {
  if (metres == null || Number.isNaN(metres)) return "Town distance unknown";
  if (metres <= 80) return "At destination";
  if (metres < 1000) return `${Math.round(metres)} m from town`;
  return `${(metres / 1000).toFixed(1)} km from town`;
}

export function staysForStage(stays: Stay[], stageId: string): Stay[] {
  const id = String(stageId);
  return stays.filter((s) => s.stage_ids.map(String).includes(id));
}

/** True when a stay can be placed on the map. */
export function stayHasCoords<T extends Pick<Stay, "lat" | "lon">>(
  stay: T,
): stay is T & { lat: number; lon: number } {
  return stay.lat != null && stay.lon != null && Number.isFinite(stay.lat) && Number.isFinite(stay.lon);
}

/**
 * Accommodation sheet id for a stage or rest-day page.
 * Walking days and Arrival (A) have their own `stage-<id>.json`.
 * Rest days B–J reuse the inbound walking stage that ends in that town
 * (e.g. Rest G Lucca → stage 32 Camaiore–Lucca) so the list and map share
 * one set. Never fetch `stage-G.json` — those files do not exist.
 */
export function staySourceStageId(
  stage: { id: string | number; rest?: boolean },
  stages: { id: string | number; rest?: boolean }[],
): string {
  const id = String(stage.id);
  if (!stage.rest) return id;
  const idx = stages.findIndex((s) => String(s.id) === id);
  if (idx < 0) return id;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (!stages[i].rest) return String(stages[i].id);
  }
  return id;
}

/**
 * Sort stays for a stage page.
 * Default `recommended`: pilgrim/religious ≤2 km from destination first (by dest distance),
 * then all remaining stays by destination distance.
 * `pilgrim_price`: all pilgrim/religious first (same dest/trail/name order as recommended’s
 * pilgrim group), then other stays within `RECOMMENDED_PILGRIM_RADIUS_M` by `cost_note`
 * (cheapest first; unknown prices after priced, by dest distance), then remaining by dest distance.
 * Missing distances sort last within each bucket/mode.
 */
export function sortStays(
  stays: Stay[],
  sortMode: StaySortMode,
  destCoords: DestCoords,
): Stay[] {
  const destDist = (s: Stay) => distanceToDestinationM(s, destCoords) ?? 9e9;
  const trailDist = (s: Stay) => s.distance_from_trail_m ?? 9e9;
  const byName = (a: Stay, b: Stay) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  const byDestinationThenTrail = (a: Stay, b: Stay) => {
    const da = destDist(a);
    const db = destDist(b);
    if (da !== db) return da - db;
    const ta = trailDist(a);
    const tb = trailDist(b);
    if (ta !== tb) return ta - tb;
    return byName(a, b);
  };
  const isNearbyPilgrim = (s: Stay) =>
    isPilgrimOrReligious(s.category) && destDist(s) <= RECOMMENDED_PILGRIM_RADIUS_M;
  const pilgrimPriceBucket = (s: Stay): 0 | 1 | 2 => {
    if (isPilgrimOrReligious(s.category)) return 0;
    if (destDist(s) <= RECOMMENDED_PILGRIM_RADIUS_M) return 1;
    return 2;
  };
  const byPriceThenDistance = (a: Stay, b: Stay) => {
    const pa = staySortPrice(a.cost_note);
    const pb = staySortPrice(b.cost_note);
    const aKnown = pa != null;
    const bKnown = pb != null;
    if (aKnown !== bKnown) return aKnown ? -1 : 1;
    if (aKnown && bKnown && pa !== pb) return pa - pb;
    return byDestinationThenTrail(a, b);
  };

  const list = stays.slice();
  list.sort((a, b) => {
    if (sortMode === "name") return byName(a, b);

    if (sortMode === "trail") {
      const ta = trailDist(a);
      const tb = trailDist(b);
      if (ta !== tb) return ta - tb;
      return byDestinationThenTrail(a, b);
    }

    if (sortMode === "category") {
      const oa = CATEGORY_ORDER[a.category] ?? 50;
      const ob = CATEGORY_ORDER[b.category] ?? 50;
      if (oa !== ob) return oa - ob;
      return byDestinationThenTrail(a, b);
    }

    if (sortMode === "destination") {
      return byDestinationThenTrail(a, b);
    }

    if (sortMode === "pilgrim_price") {
      const ba = pilgrimPriceBucket(a);
      const bb = pilgrimPriceBucket(b);
      if (ba !== bb) return ba - bb;
      if (ba === 1) return byPriceThenDistance(a, b);
      return byDestinationThenTrail(a, b);
    }

    // recommended (default)
    const aNear = isNearbyPilgrim(a);
    const bNear = isNearbyPilgrim(b);
    if (aNear !== bNear) return aNear ? -1 : 1;
    return byDestinationThenTrail(a, b);
  });
  return list;
}

export function filterStays(stays: Stay[], filter: StayFilter): Stay[] {
  if (filter === "all") return stays;
  if (filter === "pilgrim") {
    return stays.filter((s) => s.category === "pilgrim_hostel" || s.category === "religious");
  }
  if (filter === "hostel") {
    return stays.filter((s) => s.category === "hostel" || s.category === "alpine_hut");
  }
  if (filter === "bnb_hotel") {
    return stays.filter(
      (s) =>
        s.category === "guesthouse_bnb" ||
        s.category === "hotel" ||
        s.category === "agriturismo" ||
        s.category === "apartment",
    );
  }
  return stays.filter((s) => s.category === "campsite");
}

export function categoryLabel(category: StayCategory): string {
  switch (category) {
    case "pilgrim_hostel":
      return "Pilgrim hostel";
    case "religious":
      return "Religious house";
    case "hostel":
      return "Hostel";
    case "alpine_hut":
      return "Alpine hut";
    case "guesthouse_bnb":
      return "B&B / Guest house";
    case "hotel":
      return "Hotel";
    case "campsite":
      return "Campsite";
    case "agriturismo":
      return "Agriturismo";
    case "apartment":
      return "Apartment";
    default:
      return String(category).replaceAll("_", " ");
  }
}

/** Parse `stars: 4` / `4-star` from leftover sheet notes. */
export function extractStars(text: string | undefined | null): number | null {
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
  return null;
}

export function stayStars(stay: Pick<Stay, "stars" | "notes" | "cost_note">): number | null {
  const n = Number(stay.stars);
  if (Number.isFinite(n) && n >= 1 && n <= 5) return Math.round(n);
  return extractStars(stay.notes) || extractStars(stay.cost_note);
}

export function formatStarLabel(stars: number | null | undefined): string {
  const n = Number(stars);
  if (!Number.isFinite(n) || n < 1 || n > 5) return "";
  const rounded = Math.round(n);
  return `${"★".repeat(rounded)}${"☆".repeat(5 - rounded)} ${rounded}-star`;
}

/**
 * Remove total-capacity bed/lit/posti phrases from free text.
 * Keeps bed-TYPE / room-layout wording ("1 double bed", "sofa bed", "5-bed room").
 * Capacity is shown only via {@link formatSleepsLabel}.
 */
export function stripBedCountPhrases(raw: string | undefined | null): string {
  let t = String(raw ?? "");
  if (!t) return "";
  const bedTypeAdj = String.raw`single|double|twin|bunk|sofa|queen|king|extra|folding|camp`;
  const patterns: RegExp[] = [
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
    /\d+\s+dormitory\s+beds?\b/gi,
    /\d+\s+beds?\s+only\b/gi,
    /\d+\s+beds?\s+in\s+(?:one\s+)?dorm(?:itory)?s?\b/gi,
    /\d+\s+beds?\s+in\s+\d+\s+dormitor(?:y|ies)\b/gi,
    /\d+\s+bed\s+dormitor(?:y|ies)\b/gi,
    /\d+\s+beds?\s+each\b/gi,
    new RegExp(
      String.raw`(?<![\w-])\d+(?:\s*[–—-]\s*\d+)?\s+(?!(?:${bedTypeAdj})\s)beds?\b(?!\s*rooms?\b)`,
      "gi",
    ),
    /(?<![\w-])\d+\s+lits?\b(?!\s+(?:simple|double|jumeau|jumeaux|superposés?))/gi,
  ];
  t = t.replace(/\bmunicipal\s+hostel,?\s*\d+\s*beds?\b/gi, "Municipal Hostel");
  for (const re of patterns) t = t.replace(re, "");
  t = t.replace(/\(\s*[;,]?\s*\)/g, "");
  t = t.replace(/\[\s*]/g, "");
  t = t.replace(/\band\s*\)/gi, ")");
  t = t.replace(/\(\s*and\b/gi, "(");
  t = t.replace(/\beach\s+with\s*[;:,]*\s*and\b/gi, "");
  t = t.replace(/\bwith\s*;+/gi, "");
  t = t.replace(/\bwith\s*:\s*(?=and\b|[;,.)]|$)/gi, "");
  t = t.replace(/\bwith\s+and\b/gi, "");
  t = t.replace(/\bwith\s*(?=[.,;)]|$)/gi, "");
  t = t.replace(/(?:^|[,;]\s*)places\s*(?=\()/gi, (m) => m.replace(/places\s*/i, ""));
  t = t.replace(/\s*[;,](?:\s*[;,])+/g, ";");
  t = t.replace(/\bfor a total of\.?/gi, "");
  t = t.replace(/\bin \d+ dormitor(?:y|ies)\b/gi, "");
  t = t.replace(/^\s*and\b\s*/i, "");
  t = t.replace(/\s+and\s*[;,.]*$/i, "");
  t = t.replace(/^[;,:.\s\-–—]+/, "");
  t = t.replace(/[;,:.\s\-–—]+$/, "");
  t = t.replace(/\s{2,}/g, " ");
  t = t.replace(/\s+([;,.])/g, "$1");
  t = t.replace(/([;,])\s*([;,])/g, "$1");
  t = t.replace(/\(\s*\)/g, "");
  return t.replace(/\s+/g, " ").trim();
}

/** Parse capacity into a single person count, or "" when unknown. */
export function parseBedsCapacity(raw: string | undefined | null): string {
  const s = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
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

/** Verified capacity label, or "" when unknown (nothing is shown). */
export function formatSleepsLabel(raw: string | undefined | null): string {
  const n = parseBedsCapacity(raw);
  return n ? `Sleeps ${n}` : "";
}

/** Strip raw `stars: N`, OSM dumps, bed headcounts, and nullish leftovers from card notes. */
export function sanitizeCardNotes(raw: string | undefined | null): string {
  let t = String(raw ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ");
  t = t.replace(/\bstars?\s*[:=]\s*[1-5](?:[.,]\d)?\b/gi, "");
  t = t.replace(/\bosm\s+tourism\s*=\s*\S+/gi, "");
  t = t.replace(/\b(null|undefined|NaN)\b/gi, "");
  t = stripBedCountPhrases(t);
  t = t.replace(/\s+/g, " ").trim();
  if (/^(high|low|medium|n\/a|na|none|nil|-|—|–|\.|:)+$/i.test(t)) return "";
  if (/^(stars?|tourism|osm|source)\s*[:=]/i.test(t) && t.length < 40) return "";
  return t;
}

export function sanitizeCardCost(raw: string | undefined | null): string {
  let t = String(raw ?? "")
    .replace(/&amp;/g, "&")
    .replace(/^\\+"|^"+|"+$/g, "")
    .replace(/\\"/g, '"');
  t = stripBedCountPhrases(t);
  t = t.replace(/\s+/g, " ").trim();
  if (/^(null|undefined|NaN|n\/a|none|-)$/i.test(t)) return "";
  return t;
}

export function isPilgrimStyle(category: StayCategory): boolean {
  return (
    category === "pilgrim_hostel" ||
    category === "religious" ||
    category === "hostel" ||
    category === "alpine_hut"
  );
}

export function distanceLabel(metres: number | null | undefined): string {
  if (metres == null || Number.isNaN(metres)) return "Distance unknown";
  if (metres <= 25) return "On route";
  if (metres < 1000) return `${Math.round(metres)} m off trail`;
  return `${(metres / 1000).toFixed(1)} km off trail`;
}

/**
 * Hosts whose http:// websites are known to serve working https://.
 * Dead http sites (e.g. hotelpaolalucca, affittacameremartelli, ilcrocifisso)
 * are intentionally left alone.
 */
const HTTPS_UPGRADE_HOSTS = new Set(["www.cavalierideltau.it", "cavalierideltau.it"]);

/**
 * Normalize a stay website for use in `href`. Ensures http(s) scheme so
 * scheme-less values never become broken relative links. Upgrades http→https
 * only for hosts known to serve HTTPS successfully.
 */
export function websiteHref(raw: string | undefined | null): string {
  const url = String(raw || "").trim();
  if (!url) return "";
  let href = url;
  if (/^https?:\/\//i.test(href)) {
    // keep as-is for now; may upgrade http below
  } else if (/^\/\//.test(href)) {
    href = `https:${href}`;
  } else {
    href = `https://${href}`;
  }
  try {
    const u = new URL(href);
    if (u.protocol === "http:" && HTTPS_UPGRADE_HOSTS.has(u.hostname.toLowerCase())) {
      u.protocol = "https:";
      return u.toString();
    }
  } catch {
    /* keep href */
  }
  return href;
}

/**
 * Split a phone cell that may contain several numbers into candidates.
 * Do NOT split on hyphens inside a single number or inside notes like
 * "(12:30-13:30, or WhatsApp)" — only real separators: ";", "|", " / ",
 * a hyphen/dash surrounded by spaces, 2+ spaces, or " and ".
 */
export function splitPhoneNumbers(raw: string | null | undefined): string[] {
  return String(raw || "")
    .split(/;|\||\s+\/\s+|\s+[–—-]\s+|\s{2,}|\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Strip parenthetical / bracket notes from a phone candidate (kept in stored text). */
export function stripPhoneNotes(part: string): string {
  return String(part || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract the first parenthetical / bracket note from a phone cell for display.
 * Used so Call hrefs can drop hours notes while the card still shows them.
 */
export function phoneAnnotation(raw: string | null | undefined): string {
  const m = String(raw || "").match(/\(([^)]+)\)|\[([^\]]+)\]/);
  return (m?.[1] || m?.[2] || "").replace(/\s+/g, " ").trim();
}

/**
 * Italian mobiles are 3xxxxxxxx(x) (9–10 digits). When a candidate has no
 * country code yet, prefix +39 / 39 for tel: and wa.me. Do not invent missing
 * digits for incomplete numbers that already carry a country code.
 */
export function normalizeItalianMobileDigits(digits: string): string {
  const d = String(digits || "");
  if (/^3\d{8,9}$/.test(d)) return `39${d}`;
  return d;
}

function firstPhoneCandidate(raw: string | null | undefined): { digits: string } | null {
  for (const part of splitPhoneNumbers(raw)) {
    const stripped = stripPhoneNotes(part);
    let cleaned = stripped.replace(/[^\d+]/g, "");
    cleaned = cleaned.replace(/(?!^)\+/g, "");
    if (!cleaned) continue;
    let digits = cleaned.replace(/\D/g, "");
    digits = normalizeItalianMobileDigits(digits);
    if (digits.length < 8 || digits.length > 15) continue;
    return { digits };
  }
  return null;
}

/**
 * Build a `tel:` href from the first valid phone number only.
 * Never concatenates multiple numbers into one link. Output is `tel:+digits`
 * when a country code is present or an Italian mobile was normalised.
 */
export function telHref(raw: string): string | null {
  const hit = firstPhoneCandidate(raw);
  if (!hit) return null;
  const e164 = `+${hit.digits.replace(/^\+/, "")}`;
  if (!/^\+\d{8,15}$/.test(e164)) return null;
  return `tel:${e164}`;
}

/**
 * Build a WhatsApp `wa.me` href from the first valid number (digits only,
 * including a country code). Italian bare mobiles get `39` prefixed.
 */
export function waHref(raw: string): string | null {
  const hit = firstPhoneCandidate(raw);
  if (!hit) return null;
  const digits = hit.digits.replace(/\D/g, "");
  // Require a country calling code (IT 39, CH 41, FR 33, …) — bare national
  // numbers that we could not normalise are skipped.
  if (!hasWhatsAppCountryCode(digits)) return null;
  if (digits.length < 8 || digits.length > 15) return null;
  return `https://wa.me/${digits}`;
}

/** True when digits already include a known country calling code. */
export function hasWhatsAppCountryCode(digits: string): boolean {
  const d = String(digits || "");
  // Common codes on this route; national number must leave ≥7 trailing digits.
  const codes = [
    "39",
    "41",
    "33",
    "44",
    "49",
    "43",
    "34",
    "31",
    "32",
    "351",
    "352",
    "353",
    "358",
    "36",
    "30",
    "48",
    "420",
    "421",
    "1",
  ];
  return codes.some((cc) => d.startsWith(cc) && d.length >= cc.length + 7);
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

/** First valid email address in a cell that may list several. */
export function firstEmail(raw: string | null | undefined): string | null {
  const m = String(raw || "").match(EMAIL_RE);
  return m ? m[0] : null;
}

/** Build a `mailto:` href from the first valid address only. */
export function emailHref(raw: string | null | undefined): string | null {
  const email = firstEmail(raw);
  return email ? `mailto:${email}` : null;
}

export function geocodedStays(stays: Stay[]): Stay[] {
  return stays.filter((s) => s.lat != null && s.lon != null);
}

/** Append Booking.com check-in / check-out query params (YYYY-MM-DD). */
export function bookingUrlWithDates(
  url: string,
  checkin: string,
  checkout: string,
): string {
  if (!url || !checkin || !checkout) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("checkin", checkin);
    u.searchParams.set("checkout", checkout);
    return u.toString();
  } catch {
    const join = url.includes("?") ? "&" : "?";
    return `${url}${join}checkin=${encodeURIComponent(checkin)}&checkout=${encodeURIComponent(checkout)}`;
  }
}

/** Town-level Booking.com search with pilgrimage dates pre-filled. */
export function townBookingBrowseUrl(town: string, checkin: string, checkout: string): string {
  const base = `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(town)}`;
  return bookingUrlWithDates(base, checkin, checkout);
}

const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  gennaio: 1,
  febbraio: 2,
  marzo: 3,
  aprile: 4,
  maggio: 5,
  giugno: 6,
  luglio: 7,
  agosto: 8,
  settembre: 9,
  ottobre: 10,
  novembre: 11,
  dicembre: 12,
  juin: 6,
  septembre: 9,
};

/**
 * True when opening_hours suggests the stay opens after this stage's date
 * (e.g. Alpine mid-June openings vs early-June Great St Bernard stages).
 */
export function seasonalOpensAfterStage(
  openingHours: string | undefined,
  stageDate: string,
): boolean {
  if (!openingHours || !stageDate) return false;
  const text = openingHours;
  const stage = new Date(`${stageDate}T12:00:00Z`);
  if (Number.isNaN(stage.getTime())) return false;

  // Explicit early-June closed / verify notes (Alpine huts after GSB crossing)
  if (
    /closed early june|verify for early june|opens?\s+(?:mid[- ]?june|\d{1,2}\s+june\s+2027)/i.test(
      text,
    )
  ) {
    const y = stage.getUTCFullYear();
    const m = stage.getUTCMonth() + 1;
    const d = stage.getUTCDate();
    if (y === 2027 && m === 6 && d < 18) return true;
  }

  // Parse "18 June 2027", "19 giugno", "open 19 June – …"
  const re =
    /(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december|gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|juin)\s*(20\d{2})?/gi;
  let match: RegExpExecArray | null;
  let earliest: Date | null = null;
  while ((match = re.exec(text)) !== null) {
    const day = Number(match[1]);
    const month = MONTHS[match[2].toLowerCase()];
    const year = match[3] ? Number(match[3]) : stage.getUTCFullYear();
    if (!month || !day) continue;
    const dt = new Date(Date.UTC(year, month - 1, day, 12));
    if (!earliest || dt < earliest) earliest = dt;
  }
  if (earliest && earliest > stage) return true;

  // mid-June / metà giugno without a day → treat as June 15
  if (/mid[- ]?june|met[aà]'?\s*giugno|meta'\s*giugno/i.test(text)) {
    const mid = new Date(Date.UTC(stage.getUTCFullYear(), 5, 15, 12));
    if (mid > stage) return true;
  }
  return false;
}

const bookingDateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** Format a short en-GB date for Booking.com button labels. */
export function formatBookingDateLabel(iso: string): string {
  if (!iso) return "";
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return bookingDateFmt.format(d);
}

/**
 * Check-in = stage date; check-out = next walking stage date
 * (rest days in between automatically span 2 nights).
 */
export function stageBookingDates(
  stages: { id: string | number; date: string; rest?: boolean }[],
  stageId: string,
): { checkin: string; checkout: string } | null {
  const idx = stages.findIndex((s) => String(s.id) === String(stageId));
  if (idx < 0) return null;
  const checkin = stages[idx]?.date;
  if (!checkin) return null;

  const walking = stages.filter((s) => !s.rest);
  const wIdx = walking.findIndex((s) => String(s.id) === String(stageId));
  let checkout = "";
  if (wIdx >= 0 && wIdx < walking.length - 1) {
    checkout = walking[wIdx + 1].date;
  } else {
    // Rest day page, or last stage: next calendar stage, else +1 day
    for (let i = idx + 1; i < stages.length; i += 1) {
      if (!stages[i].rest) {
        checkout = stages[i].date;
        break;
      }
    }
    if (!checkout && idx < stages.length - 1) checkout = stages[idx + 1].date;
    if (!checkout) {
      const d = new Date(`${checkin}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      checkout = d.toISOString().slice(0, 10);
    }
  }
  return { checkin, checkout };
}
