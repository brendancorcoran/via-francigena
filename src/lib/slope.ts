/** Build per-segment slope features for MapLibre data-driven colouring. */

export interface SlopeSegmentProps {
  slope: number;
  distance_m: number;
  elev0: number;
  elev1: number;
}

function haversineM(a: [number, number], b: [number, number]): number {
  const r = 6371000;
  const toR = Math.PI / 180;
  const lat1 = a[1] * toR;
  const lat2 = b[1] * toR;
  const dLat = (b[1] - a[1]) * toR;
  const dLon = (b[0] - a[0]) * toR;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

/**
 * Coordinates are [lon, lat]; elevations parallel array.
 * Segments with missing/non-finite elevation are skipped — neighbouring
 * segments with valid elevs still colour (never fail the whole stage).
 */
export function slopeSegments(
  coordinates: number[][],
  elevations: number[],
  sampleEvery = 1,
): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  const n = Math.min(coordinates.length, elevations.length);
  for (let i = 0; i < n - 1; i += sampleEvery) {
    const j = Math.min(n - 1, i + sampleEvery);
    const a = coordinates[i] as [number, number];
    const b = coordinates[j] as [number, number];
    if (!a || !b || a.length < 2 || b.length < 2) continue;
    const e0 = elevations[i];
    const e1 = elevations[j];
    if (!Number.isFinite(e0) || !Number.isFinite(e1)) continue;
    const dist = haversineM(a, b);
    if (dist < 1) continue;
    const rise = e1 - e0;
    const slope = (rise / dist) * 100; // percent grade
    features.push({
      type: "Feature",
      properties: {
        slope: Math.round(slope * 10) / 10,
        distance_m: Math.round(dist),
        elev0: e0,
        elev1: e1,
      } satisfies SlopeSegmentProps,
      geometry: { type: "LineString", coordinates: [a, b] },
    });
  }
  return { type: "FeatureCollection", features };
}

export function slopeColorExpression(): maplibregl.ExpressionSpecification {
  // Absolute grade for pilgrimage walking stages (smoothed GPX rarely hits 18–28%).
  // Calibrated so Alpine climbs (Great St Bernard, Cisa) light orange-red / crimson.
  return [
    "interpolate",
    ["linear"],
    ["abs", ["get", "slope"]],
    0,
    "#1b4332",
    3,
    "#2d6a4f",
    6,
    "#f4a261",
    9,
    "#e76f51",
    13,
    "#9b2226",
  ];
}

// Soft reference for TS without importing maplibre types into this module
declare namespace maplibregl {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type ExpressionSpecification = any;
}
