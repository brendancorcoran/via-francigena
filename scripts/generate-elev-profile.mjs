#!/usr/bin/env node
/**
 * Prebuild a compact elevation profile for whole / region / stage views.
 * Output: public/data/elev-profile.json
 *
 * Samples walking stages only (rest-day letter ids skipped). Whole-route
 * samples are capped near ~1000 points; stage/region views keep denser local
 * samples derived from the same GeoJSON elevations.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "public/data/elev-profile.json");
const WHOLE_MAX_SAMPLES = 1000;
const STAGE_MAX_SAMPLES = 120;

/** Mirrors src/lib/regions.ts (accents + stageIds). */
const REGIONS = [
  {
    id: "switzerland",
    label: "Switzerland",
    short: "CH",
    accent: "#97b4d3",
    stageIds: ["A", "1", "2", "3", "4", "5"],
  },
  {
    id: "aosta",
    label: "Aosta Valley",
    short: "Aosta",
    accent: "#b49b65",
    stageIds: ["6", "7", "B", "8", "9", "10"],
  },
  {
    id: "piedmont",
    label: "Piedmont",
    short: "Piedmont",
    accent: "#54999d",
    stageIds: ["11", "12", "C", "13", "14", "15"],
  },
  {
    id: "lombardy",
    label: "Lombardy",
    short: "Lombardy",
    accent: "#a86753",
    stageIds: ["16", "17", "18", "D", "19", "20"],
  },
  {
    id: "emilia",
    label: "Emilia-Romagna",
    short: "Emilia",
    accent: "#37718a",
    stageIds: ["21", "22", "23", "E", "24", "25", "26"],
  },
  {
    id: "liguria",
    label: "Liguria",
    short: "Liguria",
    accent: "#824249",
    stageIds: ["27", "F", "28", "29", "30"],
  },
  {
    id: "tuscany",
    label: "Tuscany",
    short: "Tuscany",
    accent: "#305228",
    stageIds: ["31", "32", "G", "33", "34", "35", "36", "37", "38", "H", "39", "40", "41", "I"],
  },
  {
    id: "lazio",
    label: "Lazio / Rome",
    short: "Lazio",
    accent: "#55253f",
    stageIds: ["42", "43", "44", "45", "46", "47", "J", "48", "49", "50"],
  },
];

const stages = JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
const stageById = new Map(stages.map((s) => [String(s.id), s]));

function regionForStageId(stageId) {
  const id = String(stageId);
  return REGIONS.find((r) => r.stageIds.includes(id)) || null;
}

/** Downsample indices so output length ≤ maxPts (always keep first + last). */
function sampleIndices(n, maxPts) {
  if (n <= 0) return [];
  if (n <= maxPts) {
    return Array.from({ length: n }, (_, i) => i);
  }
  const step = Math.max(1, Math.floor(n / maxPts));
  const idxs = [];
  for (let i = 0; i < n; i += step) idxs.push(i);
  if (idxs[idxs.length - 1] !== n - 1) idxs.push(n - 1);
  // If still over budget (rare), thin evenly.
  if (idxs.length > maxPts) {
    const out = [];
    const stride = (idxs.length - 1) / (maxPts - 1);
    for (let k = 0; k < maxPts; k += 1) {
      out.push(idxs[Math.round(k * stride)]);
    }
    out[0] = idxs[0];
    out[out.length - 1] = idxs[idxs.length - 1];
    return [...new Set(out)];
  }
  return idxs;
}

function roundKm(km) {
  return Math.round(km * 1000) / 1000;
}

function roundElev(m) {
  return Math.round(m * 10) / 10;
}

function minMax(values) {
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min)) return { min: 0, max: 0 };
  return { min, max };
}

/**
 * Raw stage track: parallel elevations[] + distances_m[] from Feature properties.
 * @returns {{ localKm: number, elev: number }[]}
 */
function loadStageRaw(stageId) {
  const path = join(root, `public/data/geojson/stage-${stageId}.geojson`);
  if (!existsSync(path)) {
    console.warn(`[elev-profile] missing geojson for stage ${stageId}`);
    return [];
  }
  const feature = JSON.parse(readFileSync(path, "utf8"));
  const props = feature.properties || {};
  const elevs = Array.isArray(props.elevations) ? props.elevations : [];
  const dists = Array.isArray(props.distances_m) ? props.distances_m : [];
  const n = Math.min(elevs.length, dists.length);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const elev = Number(elevs[i]);
    const distM = Number(dists[i]);
    if (!Number.isFinite(elev) || !Number.isFinite(distM)) continue;
    out.push({ localKm: distM / 1000, elev });
  }
  return out;
}

const walking = stages.filter((s) => !s.rest);
/** @type {{ stageId: string, localKm: number, elev: number, globalKm: number }[]} */
const wholeRaw = [];
/** @type {Record<string, { totalKm: number, minElev: number, maxElev: number, samples: number[][], place: string, offsetKm: number }>} */
const stageProfiles = {};
/** Region walking start offsets on the whole route. */
const regionStartKm = new Map();
const regionEndKm = new Map();

let globalKm = 0;

for (const stage of walking) {
  const stageId = String(stage.id);
  const raw = loadStageRaw(stageId);
  if (!raw.length) continue;

  const offsetKm = globalKm;
  const region = regionForStageId(stageId);
  if (region && !regionStartKm.has(region.id)) {
    regionStartKm.set(region.id, offsetKm);
  }

  // Prefer stages.json distance (pilgrim brochure km) over raw GPS track length.
  const geoLast = raw[raw.length - 1].localKm || 0;
  const brochureKm = Number(stage.distance);
  const totalKm = roundKm(
    Number.isFinite(brochureKm) && brochureKm > 0 ? brochureKm : geoLast,
  );
  const scale = geoLast > 0 ? totalKm / geoLast : 1;
  const scaled = raw.map((pt) => ({
    localKm: pt.localKm * scale,
    elev: pt.elev,
  }));

  const idxs = sampleIndices(scaled.length, STAGE_MAX_SAMPLES);
  const stageSamples = idxs.map((i) => [roundKm(scaled[i].localKm), roundElev(scaled[i].elev)]);
  const elevs = stageSamples.map((s) => s[1]);
  const { min, max } = minMax(elevs);

  stageProfiles[stageId] = {
    totalKm,
    minElev: roundElev(min),
    maxElev: roundElev(max),
    samples: stageSamples,
    place: String(stage.end || stage.start || ""),
    offsetKm: roundKm(offsetKm),
  };

  for (const pt of scaled) {
    wholeRaw.push({
      stageId,
      localKm: pt.localKm,
      elev: pt.elev,
      globalKm: offsetKm + pt.localKm,
    });
  }

  globalKm = offsetKm + totalKm;
  if (region) {
    regionEndKm.set(region.id, globalKm);
  }
}

const wholeIdxs = sampleIndices(wholeRaw.length, WHOLE_MAX_SAMPLES);
const wholeSamples = wholeIdxs.map((i) => {
  const p = wholeRaw[i];
  return [roundKm(p.globalKm), roundElev(p.elev), p.stageId];
});
const wholeElevs = wholeSamples.map((s) => s[1]);
const wholeMinMax = minMax(wholeElevs);

const bands = [];
for (const region of REGIONS) {
  const start = regionStartKm.get(region.id);
  const end = regionEndKm.get(region.id);
  if (start == null || end == null || end <= start) continue;
  bands.push({
    id: region.id,
    label: region.short,
    accent: region.accent,
    startKm: roundKm(start),
    endKm: roundKm(end),
  });
}

/** @type {Record<string, object>} */
const regionsOut = {};
for (const region of REGIONS) {
  const start = regionStartKm.get(region.id);
  const end = regionEndKm.get(region.id);
  if (start == null || end == null || end <= start) continue;

  const walkingIds = new Set(
    region.stageIds.filter((id) => {
      const s = stageById.get(String(id));
      return s && !s.rest;
    }),
  );

  // Prefer denser stage samples for region views (concat local → region-local km).
  /** @type {number[][]} */
  const regionSamples = [];
  let regionLocal = 0;
  let rMin = Infinity;
  let rMax = -Infinity;
  for (const id of region.stageIds) {
    if (!walkingIds.has(String(id))) continue;
    const sp = stageProfiles[String(id)];
    if (!sp?.samples?.length) continue;
    for (const [localKm, elev] of sp.samples) {
      regionSamples.push([roundKm(regionLocal + localKm), elev, String(id)]);
      if (elev < rMin) rMin = elev;
      if (elev > rMax) rMax = elev;
    }
    regionLocal += sp.totalKm;
  }

  // Cap region samples roughly proportional to whole budget.
  const capped = (() => {
    if (regionSamples.length <= WHOLE_MAX_SAMPLES) return regionSamples;
    const idxs = sampleIndices(regionSamples.length, Math.min(WHOLE_MAX_SAMPLES, regionSamples.length));
    return idxs.map((i) => regionSamples[i]);
  })();

  regionsOut[region.id] = {
    totalKm: roundKm(end - start),
    minElev: roundElev(rMin),
    maxElev: roundElev(rMax),
    samples: capped,
    offsetKm: roundKm(start),
  };
}

const payload = {
  version: 1,
  whole: {
    totalKm: roundKm(globalKm),
    minElev: roundElev(wholeMinMax.min),
    maxElev: roundElev(wholeMinMax.max),
    samples: wholeSamples,
    bands,
  },
  regions: regionsOut,
  stages: stageProfiles,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(payload)}\n`, "utf8");

const bytes = Buffer.byteLength(JSON.stringify(payload));
console.log(
  `[elev-profile] wrote ${outPath} (${(bytes / 1024).toFixed(1)} KB)` +
    ` whole=${wholeSamples.length} stages=${Object.keys(stageProfiles).length}` +
    ` regions=${Object.keys(regionsOut).length} totalKm=${payload.whole.totalKm}`,
);
