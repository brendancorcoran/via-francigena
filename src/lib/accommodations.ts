import { dataUrl } from "./paths";

export type StayCategory =
  | "pilgrim_hostel"
  | "religious"
  | "hostel"
  | "alpine_hut"
  | "guesthouse_bnb"
  | "hotel"
  | "campsite"
  | string;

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
  booking_search_url: string;
  osm_url?: string;
  last_checked: string;
}

export type StayFilter = "all" | "pilgrim" | "hostel" | "bnb_hotel" | "campsite";

const CATEGORY_ORDER: Record<string, number> = {
  pilgrim_hostel: 0,
  religious: 1,
  alpine_hut: 2,
  hostel: 3,
  guesthouse_bnb: 4,
  hotel: 5,
  campsite: 6,
};

let cache: Stay[] | null = null;

export async function getAccommodations(): Promise<Stay[]> {
  if (cache) return cache;
  const res = await fetch(dataUrl("data/accommodations.json"));
  if (!res.ok) throw new Error("Could not load accommodations.json");
  const data = (await res.json()) as { accommodations: Stay[] };
  cache = data.accommodations || [];
  return cache;
}

export function staysForStage(stays: Stay[], stageId: string): Stay[] {
  const id = String(stageId);
  return stays
    .filter((s) => s.stage_ids.map(String).includes(id))
    .sort((a, b) => {
      const oa = CATEGORY_ORDER[a.category] ?? 50;
      const ob = CATEGORY_ORDER[b.category] ?? 50;
      if (oa !== ob) return oa - ob;
      const da = a.distance_from_trail_m ?? 9e9;
      const db = b.distance_from_trail_m ?? 9e9;
      if (da !== db) return da - db;
      return a.name.localeCompare(b.name);
    });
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
    return stays.filter((s) => s.category === "guesthouse_bnb" || s.category === "hotel");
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
    default:
      return String(category).replaceAll("_", " ");
  }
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

export function formatChecked(iso: string): string {
  if (!iso) return "";
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return `Checked ${iso}`;
  return `Checked ${d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  })}`;
}

/** Split a phone cell that may contain several numbers into candidates. */
export function splitPhoneNumbers(raw: string): string[] {
  return raw
    .split(/[;|/]|[–—-]{1}|\s{2,}|\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Build a `tel:` href from the first valid phone number only.
 * Never concatenates multiple numbers into one link.
 */
export function telHref(raw: string): string | null {
  for (const part of splitPhoneNumbers(raw)) {
    let cleaned = part.replace(/[^\d+]/g, "");
    // Keep a single leading +, strip any later pluses
    cleaned = cleaned.replace(/(?!^)\+/g, "");
    if (!cleaned) continue;
    const digits = cleaned.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    if (!/^\+?\d{8,15}$/.test(cleaned)) continue;
    return `tel:${cleaned}`;
  }
  return null;
}

export function waHref(raw: string): string | null {
  for (const part of splitPhoneNumbers(raw)) {
    const digits = part.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    return `https://wa.me/${digits}`;
  }
  return null;
}

export function geocodedStays(stays: Stay[]): Stay[] {
  return stays.filter((s) => s.lat != null && s.lon != null);
}
