/**
 * Shared in-memory data store for the SPA.
 * Stages / overview geo / per-stage tracks / accommodation sheets are cached
 * after first successful fetch. Non-walking days (Arrival + rest) never request missing geojson.
 */
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import { staySourceStageId, type Stay } from "../lib/accommodations";
import { fetchJson, fetchJsonOrNull } from "../runtime/fetch";
import { earlyStagesPromise, earlyStaysPromise } from "./early-data";

let stagesCache: Stage[] | null = null;
let stagesPromise: Promise<Stage[]> | null = null;

let overviewCache: GeoJSON.FeatureCollection | null = null;
let overviewPromise: Promise<GeoJSON.FeatureCollection | null> | null = null;

let fullRouteCache: GeoJSON.Feature | null = null;
let fullRoutePromise: Promise<GeoJSON.Feature | null> | null = null;

const stageFeatureCache = new Map<string, GeoJSON.Feature>();
const stageFeaturePromises = new Map<string, Promise<GeoJSON.Feature | null>>();

const stageStaysCache = new Map<string, Stay[]>();
const stageStaysPromises = new Map<string, Promise<Stay[]>>();

let allStaysCache: Stay[] | null = null;
let allStaysPromise: Promise<Stay[]> | null = null;

let creditsHtml: string | null = null;
let creditsPromise: Promise<string> | null = null;

export async function loadStages(signal?: AbortSignal): Promise<Stage[]> {
  if (stagesCache) return stagesCache;
  if (!stagesPromise) {
    const early = earlyStagesPromise();
    stagesPromise = (early
      ? early.catch(() => fetchJson<Stage[]>(dataUrl("data/stages.json"), { signal }))
      : fetchJson<Stage[]>(dataUrl("data/stages.json"), { signal })
    )
      .then((s) => {
        stagesCache = s;
        return s;
      })
      .catch((err) => {
        stagesPromise = null;
        throw err;
      });
  }
  return stagesPromise;
}

export async function loadOverviewGeojson(
  signal?: AbortSignal,
): Promise<GeoJSON.FeatureCollection | null> {
  if (overviewCache) return overviewCache;
  if (!overviewPromise) {
    overviewPromise = fetchJsonOrNull<GeoJSON.FeatureCollection>(
      dataUrl("data/geojson/stages-overview.geojson"),
      { signal },
    ).then((fc) => {
      if (fc) overviewCache = fc;
      else overviewPromise = null;
      return fc;
    });
  }
  return overviewPromise;
}

export async function loadFullRouteGeojson(
  signal?: AbortSignal,
): Promise<GeoJSON.Feature | null> {
  if (fullRouteCache) return fullRouteCache;
  if (!fullRoutePromise) {
    fullRoutePromise = fetchJsonOrNull<GeoJSON.Feature>(
      dataUrl("data/geojson/full-route.geojson"),
      { signal },
    ).then((f) => {
      if (f) fullRouteCache = f;
      else fullRoutePromise = null;
      return f;
    });
  }
  return fullRoutePromise;
}

function featureHasElevation(feature: GeoJSON.Feature | null | undefined): boolean {
  const elevs = feature?.properties?.elevations;
  return Array.isArray(elevs) && elevs.length > 0;
}

/**
 * Load a walking-stage track. Arrival/rest days never hit the network (no stage-A.geojson).
 */
export async function loadStageFeature(
  stage: Stage,
  signal?: AbortSignal,
): Promise<GeoJSON.Feature | null> {
  if (stage.rest) return null;
  const id = String(stage.id);
  const cached = stageFeatureCache.get(id);
  if (featureHasElevation(cached)) return cached!;

  const existing = stageFeaturePromises.get(id);
  if (existing) return existing;

  const p = fetchJsonOrNull<GeoJSON.Feature>(
    dataUrl(`data/geojson/stage-${stage.id}.geojson`),
    { signal },
  ).then((feature) => {
    stageFeaturePromises.delete(id);
    if (feature) stageFeatureCache.set(id, feature);
    return feature;
  });
  stageFeaturePromises.set(id, p);
  return p;
}

/**
 * Per-stage stay sheets exist for walking days (numeric ids) and Arrival (A).
 * Other rest-day letter ids (B–J) have no stage-<id>.json — never fetch them.
 * Rest-day pages must call {@link loadStaysForStagePage} so they reuse the
 * inbound walking-stage sheet instead of this empty skip.
 */
export function stageMayHaveStaySheet(stageId: string): boolean {
  const id = String(stageId);
  if (/^\d+$/.test(id)) return true;
  return id.toUpperCase() === "A";
}

/** Stays shown on a stage or rest-day page — same array for the list and the map. */
export async function loadStaysForStagePage(
  stage: Stage,
  stages: Stage[],
  signal?: AbortSignal,
): Promise<Stay[]> {
  return loadStageStays(staySourceStageId(stage, stages), signal);
}

export async function loadStageStays(
  stageId: string,
  signal?: AbortSignal,
): Promise<Stay[]> {
  const id = String(stageId);
  const cached = stageStaysCache.get(id);
  if (cached) return cached;

  const existing = stageStaysPromises.get(id);
  if (existing) return existing;

  // Skip network for rest days without a dedicated sheet (avoids same-origin 404s).
  if (!stageMayHaveStaySheet(id)) {
    stageStaysCache.set(id, []);
    return [];
  }

  const early = earlyStaysPromise(id);
  const p = (early
    ? early.catch(() => null)
    : fetchJsonOrNull<{ accommodations?: Stay[] }>(
        dataUrl(`data/accommodations/stage-${id}.json`),
        { signal },
      )
  ).then((data) => {
    stageStaysPromises.delete(id);
    const stays = Array.isArray(data?.accommodations) ? data!.accommodations! : [];
    stageStaysCache.set(id, stays);
    return stays;
  });
  stageStaysPromises.set(id, p);
  return p;
}

/** Full accommodations catalog. Cached after first load. */
export async function loadAllStays(signal?: AbortSignal): Promise<Stay[]> {
  if (allStaysCache) return allStaysCache;
  if (!allStaysPromise) {
    allStaysPromise = (async () => {
      const data = await fetchJsonOrNull<{ accommodations?: Stay[] }>(
        dataUrl("data/accommodations.json"),
        { signal },
      );
      const stays = Array.isArray(data?.accommodations) ? data!.accommodations! : [];
      allStaysCache = stays;
      return stays;
    })().catch((err) => {
      allStaysPromise = null;
      throw err;
    });
  }
  return allStaysPromise;
}

export async function loadCreditsFragment(signal?: AbortSignal): Promise<string> {
  if (creditsHtml != null) return creditsHtml;
  if (!creditsPromise) {
    creditsPromise = (async () => {
      const res = await fetch(dataUrl("data/credits-list.fragment.html"), {
        signal,
      });
      if (!res.ok) return "";
      const html = await res.text();
      creditsHtml = html;
      return html;
    })().catch(() => {
      creditsPromise = null;
      return "";
    });
  }
  return creditsPromise;
}
