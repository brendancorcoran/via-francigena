export interface ElevationPoint {
  distanceKm: number;
  elevation: number;
  /** Segment grade percent toward next point (0 at end). */
  gradePct: number;
}

/** Downsample track elevations into chart/strip-friendly points. */
export function buildElevationPoints(
  distancesM: number[] = [],
  elevations: number[] = [],
): ElevationPoint[] {
  const n = Math.min(distancesM.length, elevations.length);
  if (n === 0) return [];
  const maxPts = 140;
  const step = Math.max(1, Math.floor(n / maxPts));
  const idxs: number[] = [];
  for (let i = 0; i < n; i += step) idxs.push(i);
  if (idxs[idxs.length - 1] !== n - 1) idxs.push(n - 1);

  return idxs.map((i, k) => {
    const next = idxs[Math.min(k + 1, idxs.length - 1)];
    const run = Math.max(1, distancesM[next] - distancesM[i]);
    const rise = elevations[next] - elevations[i];
    const gradePct = k === idxs.length - 1 ? 0 : (rise / run) * 100;
    return {
      distanceKm: distancesM[i] / 1000,
      elevation: elevations[i],
      gradePct: Math.round(gradePct * 10) / 10,
    };
  });
}
