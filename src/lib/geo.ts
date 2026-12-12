/** Haversine distance in metres. */
export function haversineM(a: [number, number], b: [number, number]): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Nearest point on a LineString ([lon, lat][]) to a target lon/lat.
 * Projects onto each segment in a local equirectangular plane.
 */
export function nearestPointOnLine(
  line: [number, number][],
  target: [number, number],
): { point: [number, number]; distanceM: number; index: number } | null {
  if (!line.length) return null;
  const [tLon, tLat] = target;
  const cosLat = Math.cos((tLat * Math.PI) / 180) || 1e-6;

  let bestDist = Infinity;
  let bestPoint: [number, number] = line[0];
  let bestIndex = 0;

  const project = (p: [number, number]): [number, number] => [
    (p[0] - tLon) * cosLat,
    p[1] - tLat,
  ];

  for (let i = 0; i < line.length; i += 1) {
    const d = haversineM(target, line[i]);
    if (d < bestDist) {
      bestDist = d;
      bestPoint = line[i];
      bestIndex = i;
    }
  }

  for (let i = 0; i < line.length - 1; i += 1) {
    const a = line[i];
    const b = line[i + 1];
    const A = project(a);
    const B = project(b);
    const T: [number, number] = [0, 0];
    const ABx = B[0] - A[0];
    const ABy = B[1] - A[1];
    const len2 = ABx * ABx + ABy * ABy;
    if (len2 < 1e-18) continue;
    const t = Math.max(0, Math.min(1, ((T[0] - A[0]) * ABx + (T[1] - A[1]) * ABy) / len2));
    const lon = a[0] + (b[0] - a[0]) * t;
    const lat = a[1] + (b[1] - a[1]) * t;
    const pt: [number, number] = [lon, lat];
    const d = haversineM(target, pt);
    if (d < bestDist) {
      bestDist = d;
      bestPoint = pt;
      bestIndex = i;
    }
  }

  return { point: bestPoint, distanceM: bestDist, index: bestIndex };
}

export function lineCoordsFromFeature(feature: GeoJSON.Feature | null): [number, number][] {
  if (!feature || feature.geometry.type !== "LineString") return [];
  return feature.geometry.coordinates.map((c) => [c[0], c[1]] as [number, number]);
}
