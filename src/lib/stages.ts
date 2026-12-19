import type { RouteStats, Stage } from "./types";
import { dataUrl } from "./paths";
import { fetchJson } from "../runtime/fetch";
import { earlyStagesPromise } from "../spa/early-data";
import {
  formatScheduleClause,
  isArrivalDay,
  isRestDay,
} from "./stage-kind";

export {
  formatScheduleClause,
  isArrivalDay,
  isRestDay,
  nonWalkingLabel,
  nonWalkingPlace,
  stageBadgeText,
} from "./stage-kind";

let cache: Stage[] | null = null;

export async function getStages(): Promise<Stage[]> {
  if (cache) return cache;
  const early = earlyStagesPromise();
  if (early) {
    try {
      cache = await early;
      return cache;
    } catch {
      /* fall through */
    }
  }
  cache = await fetchJson<Stage[]>(dataUrl("data/stages.json"));
  return cache;
}

export function computeStats(stages: Stage[]): RouteStats {
  const walking = stages.filter((s) => !s.rest);
  const rest = stages.filter(isRestDay);
  const arrival = stages.filter(isArrivalDay);
  const totalKm = walking.reduce((sum, s) => sum + (s.distance || 0), 0);
  // Match brochure / journey-credits: floor of summed stage distanceMiles.
  const totalMiles = Math.floor(walking.reduce((sum, s) => sum + (s.distanceMiles || 0), 0));
  const first = stages[0];
  const last = stages[stages.length - 1];
  const startLabel = formatLongDate(first?.date ?? "");
  const endLabel = formatLongDate(last?.date ?? "");
  const base = {
    totalKm: Math.round(totalKm * 10) / 10,
    totalMiles,
    walkingStages: walking.length,
    restDays: rest.length,
    arrivalDays: arrival.length,
    totalEntries: stages.length,
    startDate: first?.date ?? "",
    endDate: last?.date ?? "",
    startLabel,
    endLabel,
  };
  return {
    ...base,
    scheduleClause: formatScheduleClause(base),
  };
}

const longDateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const weekdayFmt = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  timeZone: "UTC",
});
const shortDateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function utcNoon(iso: string): Date {
  return new Date(`${iso}T12:00:00Z`);
}

export function formatLongDate(iso: string): string {
  if (!iso) return "";
  return longDateFmt.format(utcNoon(iso));
}

/** Weekday + long date without a comma, e.g. "Monday 31 May 2027". */
export function formatWeekdayLongDate(iso: string): string {
  if (!iso) return "";
  const d = utcNoon(iso);
  return `${weekdayFmt.format(d)} ${longDateFmt.format(d)}`;
}

export function formatShortDate(iso: string): string {
  if (!iso) return "";
  return shortDateFmt.format(utcNoon(iso));
}

export function stageById(stages: Stage[], id: string): Stage | undefined {
  return stages.find((s) => String(s.id) === String(id));
}

export function walkingNeighbors(stages: Stage[], id: string): { prev?: Stage; next?: Stage } {
  const walking = stages.filter((s) => !s.rest);
  const idx = walking.findIndex((s) => String(s.id) === String(id));
  if (idx < 0) {
    const allIdx = stages.findIndex((s) => String(s.id) === String(id));
    return {
      prev: allIdx > 0 ? stages[allIdx - 1] : undefined,
      next: allIdx >= 0 && allIdx < stages.length - 1 ? stages[allIdx + 1] : undefined,
    };
  }
  return {
    prev: idx > 0 ? walking[idx - 1] : undefined,
    next: idx < walking.length - 1 ? walking[idx + 1] : undefined,
  };
}

/** Chronological neighbours including rest days (for wayfinding prev/next). */
export function calendarNeighbors(stages: Stage[], id: string): { prev?: Stage; next?: Stage } {
  const idx = stages.findIndex((s) => String(s.id) === String(id));
  if (idx < 0) return {};
  return {
    prev: idx > 0 ? stages[idx - 1] : undefined,
    next: idx < stages.length - 1 ? stages[idx + 1] : undefined,
  };
}

export function regionFilterValue(stage: Stage): string {
  const lat = stage.lat;
  if (lat >= 45.87) return "switzerland";
  if (lat >= 44.8) return "aosta-piemonte";
  if (lat >= 44.0) return "lombardy-emilia-liguria";
  if (lat >= 42.5) return "tuscany";
  return "lazio";
}

/** Drop a pin on the destination (no walking-directions from the user’s home). */
export function googleMapsUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
}

/** Drop a pin on the destination in Apple Maps. */
export function appleMapsUrl(lat: number, lon: number, label: string): string {
  return `https://maps.apple.com/?ll=${lat},${lon}&q=${encodeURIComponent(label)}`;
}

/** Parse accommodation contact strings into clickable parts. */
export function parseContactLinks(contact: string): { href: string; label: string; kind: string }[] {
  const links: { href: string; label: string; kind: string }[] = [];
  const seen = new Set<string>();

  const urlRe = /https?:\/\/[^\s;,)]+/gi;
  for (const m of contact.match(urlRe) || []) {
    const href = m.replace(/[.,;]+$/, "");
    if (seen.has(href)) continue;
    seen.add(href);
    links.push({ href, label: href.replace(/^https?:\/\//, "").slice(0, 48), kind: "url" });
  }

  const wwwRe = /(?<![/@\w])www\.[^\s;,)]+/gi;
  for (const m of contact.match(wwwRe) || []) {
    const href = `https://${m.replace(/[.,;]+$/, "")}`;
    if (seen.has(href)) continue;
    seen.add(href);
    links.push({ href, label: m.replace(/[.,;]+$/, ""), kind: "url" });
  }

  const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  for (const m of contact.match(emailRe) || []) {
    const href = `mailto:${m}`;
    if (seen.has(href)) continue;
    seen.add(href);
    links.push({ href, label: m, kind: "email" });
  }

  const phoneRe = /(?:Phone:\s*)?(\+?\d[\d\s().-]{6,}\d)/gi;
  for (const m of contact.matchAll(phoneRe)) {
    const raw = m[1].trim();
    // First valid number only within each match — never concatenate multi-number cells
    const first = raw.split(/[;|/]|\s{2,}/)[0]?.trim() || raw;
    let tel = first.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
    const digits = tel.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    if (!/^\+?\d{8,15}$/.test(tel)) continue;
    const href = `tel:${tel}`;
    if (seen.has(href)) continue;
    seen.add(href);
    links.push({ href, label: first, kind: "phone" });
  }

  return links;
}

export function isAccommodationTbd(stage: Stage): boolean {
  if (!stage.accommodation?.length) return true;
  return stage.accommodation.every(
    (a) =>
      !a.address ||
      /^tbd$/i.test(a.address.trim()) ||
      /to be (confirmed|decided|determined)/i.test(a.address) ||
      /tbc/i.test(a.address),
  );
}

/** Skip raw placeholders like "Nope" / "N/A" from the source dataset. */
export function cleanTravelNote(transport: string | undefined | null): string | null {
  if (!transport) return null;
  const t = transport.trim();
  if (!t) return null;
  if (/^(nope|n\/a|na|none|nil|-|—|–)$/i.test(t)) return null;
  return t;
}

export function cleanNotes(notes: string | undefined | null): string | null {
  if (!notes) return null;
  const t = notes.trim();
  if (!t) return null;
  if (/^(nope|n\/a|na|none|nil|-|—|–)$/i.test(t)) return null;
  return t;
}
