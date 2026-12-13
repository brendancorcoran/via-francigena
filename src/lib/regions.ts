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
 * Recipe (OKLCH, perceptually uniform): L 0.46–0.52, C 0.068–0.092 so the
 * set sits with the site navy (#062038, H≈250°) and gold/bronze (#c7ad73 /
 * #7b6432, H≈86°) rather than a garish colour-wheel. Hues *alternate* cool
 * navy-family and warm gold-family along Aigle→Rome so neighbouring regions
 * stay ≳110° apart in hue (OKLab ΔE ≳ 0.12) at a glance.
 */
export const REGIONS: RegionChapter[] = [
  {
    id: "switzerland",
    name: "Switzerland",
    groupLabel: "Switzerland",
    short: "CH",
    accent: "#3c5e80", // oklch(0.47 0.068 250) slate-navy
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
    accent: "#7b642e", // oklch(0.515 0.078 86) brand bronze
    stageIds: ["6", "7", "B", "8", "9", "10"],
    blurb: "Descend into Italy and walk the Valle d’Aosta to Pont-Saint-Martin.",
    center: [7.45, 45.75],
    zoom: 9.2,
  },
  {
    id: "piedmont",
    name: "Piedmont",
    groupLabel: "Piedmont",
    short: "Piedmont",
    accent: "#196a6e", // oklch(0.48 0.074 200) dusty teal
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
    accent: "#93523e", // oklch(0.51 0.092 38) terracotta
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
    accent: "#266077", // oklch(0.46 0.070 228) steel blue
    stageIds: ["21", "22", "23", "E", "24", "25", "26"],
    blurb: "Piacenza to the Cisa Pass — the climb toward Tuscany.",
    center: [10.0, 44.75],
    zoom: 8.8,
  },
  {
    id: "liguria",
    name: "Liguria",
    groupLabel: "Liguria",
    short: "Liguria",
    accent: "#8e4d54", // oklch(0.50 0.088 14) brick-wine
    stageIds: ["27", "F", "28", "29", "30"],
    blurb: "Pontremoli, Aulla and Sarzana — the Lunigiana corridor.",
    center: [9.95, 44.25],
    zoom: 9.4,
  },
  {
    id: "tuscany",
    name: "Tuscany",
    groupLabel: "Tuscany",
    short: "Tuscany",
    accent: "#476c3f", // oklch(0.49 0.080 140) olive-sage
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
    accent: "#7f4a66", // oklch(0.48 0.082 348) dusty burgundy
    stageIds: ["42", "43", "44", "45", "46", "47", "J", "48", "49", "50"],
    blurb: "From Radicofani into Lazio and the final approach to St Peter’s.",
    center: [12.2, 42.3],
    zoom: 8.4,
  },
];

export function regionForStage(stage: Stage): RegionChapter {
  const id = String(stage.id);
  return REGIONS.find((r) => r.stageIds.includes(id)) || REGIONS[0];
}

/** Compact stage/km summary for region group headers. */
export function regionGroupSummary(regionStages: Stage[]): string {
  const walking = regionStages.filter((s) => !s.rest);
  const km = walking.reduce((sum, s) => sum + (Number.isFinite(s.distance) ? s.distance : 0), 0);
  const stageWord = walking.length === 1 ? "stage" : "stages";
  return `${walking.length} ${stageWord} · ${Math.round(km)} km`;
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
