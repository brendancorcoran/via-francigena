import { dataUrl } from "./paths";
import { fetchJson } from "../runtime/fetch";
import { buildElevXTickValues, elevXStepKm } from "./elevation";

export { buildElevXTickValues, elevXStepKm };

/** Whole / region sample: [km, elevM, stageId] */
export type ElevProfileSample3 = [number, number, string];
/** Stage sample: [km, elevM] */
export type ElevProfileSample2 = [number, number];

export type ElevProfileBand = {
  id: string;
  label: string;
  accent: string;
  startKm: number;
  endKm: number;
};

export type ElevProfileWhole = {
  totalKm: number;
  minElev: number;
  maxElev: number;
  samples: ElevProfileSample3[];
  bands: ElevProfileBand[];
};

export type ElevProfileRegion = {
  totalKm: number;
  minElev: number;
  maxElev: number;
  samples: ElevProfileSample3[];
  /** Start of this region on the whole-route distance axis (km). */
  offsetKm: number;
};

export type ElevProfileStage = {
  totalKm: number;
  minElev: number;
  maxElev: number;
  samples: ElevProfileSample2[];
  place: string;
  /** Start of this stage on the whole-route distance axis (km). */
  offsetKm: number;
};

export type ElevProfileFile = {
  version: number;
  whole: ElevProfileWhole;
  regions: Record<string, ElevProfileRegion>;
  stages: Record<string, ElevProfileStage>;
};

/** Normalized view for chart / strip consumers. */
export type ElevProfileView = {
  scope: "whole" | "region" | "stage";
  id: string;
  totalKm: number;
  minElev: number;
  maxElev: number;
  /** Distance along this view (starts at 0). */
  samples: Array<{ distanceKm: number; elevation: number; stageId?: string }>;
  /** Whole-route offset of this view's 0 km (0 for whole). */
  offsetKm: number;
  bands?: ElevProfileBand[];
  place?: string;
};

let cache: ElevProfileFile | null = null;
let inflight: Promise<ElevProfileFile> | null = null;

/** Fetch `/data/elev-profile.json` once (lazy cache). */
export async function loadElevProfile(signal?: AbortSignal): Promise<ElevProfileFile> {
  if (cache) return cache;
  if (inflight) return inflight;
  inflight = fetchJson<ElevProfileFile>(dataUrl("data/elev-profile.json"), { signal })
    .then((data) => {
      cache = data;
      inflight = null;
      return data;
    })
    .catch((err) => {
      inflight = null;
      throw err;
    });
  return inflight;
}

/** Clear the in-memory cache (tests). */
export function clearElevProfileCache(): void {
  cache = null;
  inflight = null;
}

export function getWholeElevView(profile: ElevProfileFile): ElevProfileView {
  const { whole } = profile;
  return {
    scope: "whole",
    id: "whole",
    totalKm: whole.totalKm,
    minElev: whole.minElev,
    maxElev: whole.maxElev,
    offsetKm: 0,
    bands: whole.bands,
    samples: whole.samples.map(([distanceKm, elevation, stageId]) => ({
      distanceKm,
      elevation,
      stageId,
    })),
  };
}

export function getRegionElevView(
  profile: ElevProfileFile,
  regionId: string,
): ElevProfileView | null {
  const region = profile.regions[regionId];
  if (!region) return null;
  return {
    scope: "region",
    id: regionId,
    totalKm: region.totalKm,
    minElev: region.minElev,
    maxElev: region.maxElev,
    offsetKm: region.offsetKm,
    samples: region.samples.map(([distanceKm, elevation, stageId]) => ({
      distanceKm,
      elevation,
      stageId,
    })),
  };
}

export function getStageElevView(
  profile: ElevProfileFile,
  stageId: string,
): ElevProfileView | null {
  const id = String(stageId);
  const stage = profile.stages[id];
  if (!stage) return null;
  return {
    scope: "stage",
    id,
    totalKm: stage.totalKm,
    minElev: stage.minElev,
    maxElev: stage.maxElev,
    offsetKm: stage.offsetKm,
    place: stage.place,
    samples: stage.samples.map(([distanceKm, elevation]) => ({
      distanceKm,
      elevation,
      stageId: id,
    })),
  };
}

/**
 * Resolve a view for whole / region / stage.
 * `scope` defaults to `"whole"` when id is empty or `"whole"`.
 */
export function getElevProfileView(
  profile: ElevProfileFile,
  scope: "whole" | "region" | "stage",
  id?: string,
): ElevProfileView | null {
  if (scope === "whole" || !id || id === "whole") return getWholeElevView(profile);
  if (scope === "region") return getRegionElevView(profile, id);
  return getStageElevView(profile, id);
}
