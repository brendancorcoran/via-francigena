import type { Stage } from "./types";

export interface RegionChapter {
  id: string;
  name: string;
  /** Compact label for sticky group headers (may omit destination suffixes). */
  groupLabel: string;
  short: string;
  /** Shared accent (pills, RHS bars, map polygons). Hex from the OKLCH recipe below. */
  accent: string;
  /** Inclusive stage id list (walking + rest day letter ids). */
  stageIds: string[];
  blurb: string;
  center: [number, number];
  zoom: number;
}

/**
 * Shared Route region accents — map polygons, pill dots, and RHS group bars
 * all read `RegionChapter.accent`.
 *
 * Recipe (OKLCH): L steps ~evenly from ~0.76 (Switzerland, origin) down to
 * ~0.34 (Lazio / Rome, destination) so the road reads lighter → darker.
 * C 0.055–0.090 sits with navy (#062038, H≈250°) and bronze (#c7ad73 /
 * #7b6432, H≈86°). Hues *alternate* cool navy-family and warm gold-family
 * so neighbours stay ≳110° apart (OKLab ΔE ≳ 0.12), not a single-hue wash.
 */
export const REGIONS: RegionChapter[] = [
  {
    id: "switzerland",
    name: "Switzerland",
    groupLabel: "Switzerland",
    short: "CH",
    accent: "#97b4d3", // oklch(0.76 0.055 250) light slate-navy
    stageIds: ["A", "1", "2", "3", "4", "5"],
    blurb: "From Aigle through the Rhône valley to the Great St Bernard Pass.",
    center: [7.05, 46.05],
    zoom: 9,
  },
  {
    id: "aosta",
    name: "Aosta Valley",
    groupLabel: "Aosta Valley",
    short: "Aosta",
    accent: "#b49b65", // oklch(0.70 0.078 86) pale bronze
    stageIds: ["6", "7", "B", "8", "9", "10"],
    blurb: "Valle d’Aosta from the Great St Bernard Pass to Pont-Saint-Martin.",
    center: [7.45, 45.75],
    zoom: 9.2,
  },
  {
    id: "piedmont",
    name: "Piedmont",
    groupLabel: "Piedmont",
    short: "Piedmont",
    accent: "#54999d", // oklch(0.64 0.070 200) dusty teal
    stageIds: ["11", "12", "C", "13", "14", "15"],
    blurb: "Ivrea, the rice plains, and the approach toward the Po.",
    center: [8.05, 45.4],
    zoom: 9,
  },
  {
    id: "lombardy",
    name: "Lombardy",
    groupLabel: "Lombardy",
    short: "Lombardy",
    accent: "#a86753", // oklch(0.58 0.090 38) terracotta
    stageIds: ["16", "17", "18", "D", "19", "20"],
    blurb: "Mortara to Pavia and the Lombard lowlands beside the Po.",
    center: [9.0, 45.2],
    zoom: 9.2,
  },
  {
    id: "emilia",
    name: "Emilia-Romagna",
    groupLabel: "Emilia-Romagna",
    short: "Emilia",
    accent: "#37718a", // oklch(0.52 0.072 228) steel blue
    stageIds: ["21", "22", "23", "E", "24", "25", "26"],
    blurb: "Piacenza to the Cisa Pass, then into Tuscany.",
    center: [10.0, 44.75],
    zoom: 8.8,
  },
  {
    id: "liguria",
    name: "Liguria",
    groupLabel: "Liguria",
    short: "Liguria",
    accent: "#824249", // oklch(0.46 0.088 14) brick-wine
    stageIds: ["27", "F", "28", "29", "30"],
    blurb: "Pontremoli, Aulla and Sarzana in the Lunigiana.",
    center: [9.95, 44.25],
    zoom: 9.4,
  },
  {
    id: "tuscany",
    name: "Tuscany",
    groupLabel: "Tuscany",
    short: "Tuscany",
    accent: "#305228", // oklch(0.40 0.078 140) olive-sage
    stageIds: ["31", "32", "G", "33", "34", "35", "36", "37", "38", "H", "39", "40", "41", "I"],
    blurb: "Lucca, San Gimignano, Siena and the Val d’Orcia to Radicofani.",
    center: [11.2, 43.4],
    zoom: 8.2,
  },
  {
    id: "lazio",
    name: "Lazio / Rome",
    groupLabel: "Lazio",
    short: "Lazio",
    accent: "#55253f", // oklch(0.34 0.080 348) deep burgundy
    stageIds: ["42", "43", "44", "45", "46", "47", "J", "48", "49", "50"],
    blurb: "From Radicofani through Lazio to St Peter’s.",
    center: [12.2, 42.3],
    zoom: 8.4,
  },
];

export function regionForStage(stage: Stage): RegionChapter {
  const id = String(stage.id);
  return REGIONS.find((r) => r.stageIds.includes(id)) || REGIONS[0];
}

const monthShortFmt = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  timeZone: "UTC",
});

/** Compact date span for a region (“4–9 Jun” / “29 May–3 Jun”). */
export function formatRegionDateRange(regionStages: Stage[]): string {
  const dates = regionStages
    .map((s) => s.date)
    .filter((d): d is string => Boolean(d))
    .sort();
  if (!dates.length) return "";
  const start = new Date(`${dates[0]}T12:00:00Z`);
  const end = new Date(`${dates[dates.length - 1]}T12:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
  const day = (d: Date) => d.getUTCDate();
  const mon = (d: Date) => monthShortFmt.format(d);
  if (start.getUTCFullYear() === end.getUTCFullYear() && start.getUTCMonth() === end.getUTCMonth()) {
    if (day(start) === day(end)) return `${day(start)} ${mon(start)}`;
    return `${day(start)}–${day(end)} ${mon(start)}`;
  }
  return `${day(start)} ${mon(start)}–${day(end)} ${mon(end)}`;
}

/** Compact stage/km (+ date range) summary for region group headers. */
export function regionGroupSummary(regionStages: Stage[]): string {
  const walking = regionStages.filter((s) => !s.rest);
  const km = walking.reduce((sum, s) => sum + (Number.isFinite(s.distance) ? s.distance : 0), 0);
  const stageWord = walking.length === 1 ? "stage" : "stages";
  const range = formatRegionDateRange(regionStages);
  const base = `${walking.length} ${stageWord} · ${Math.round(km)} km`;
  return range ? `${base} · ${range}` : base;
}

export function stagesInRegion(stages: Stage[], regionId: string): Stage[] {
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return [];
  const set = new Set(region.stageIds);
  return stages.filter((s) => set.has(String(s.id)));
}

export function regionQuickJumpOptions(): { id: string; label: string }[] {
  return REGIONS.map((r) => ({ id: r.id, label: r.short }));
}

/** Approximate map view for a region from stage endpoints (no GeoJSON needed). */
export function regionView(
  stages: Stage[],
  regionId: string,
): { center: [number, number]; zoom: number } {
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return { center: [10.2, 44.2], zoom: 5.5 };
  const set = new Set(region.stageIds);
  const pts: [number, number][] = [];
  for (const s of stages) {
    if (!set.has(String(s.id))) continue;
    pts.push([s.lon, s.lat]);
    if (!s.rest && Number.isFinite(s.endLon) && Number.isFinite(s.endLat)) {
      pts.push([s.endLon, s.endLat]);
    }
  }
  if (!pts.length) return { center: region.center, zoom: region.zoom };
  let minX = pts[0][0],
    maxX = pts[0][0],
    minY = pts[0][1],
    maxY = pts[0][1];
  for (const [x, y] of pts) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return {
    center: [(minX + maxX) / 2, (minY + maxY) / 2],
    zoom: Math.max(region.zoom, 8.4),
  };
}
