/** Full-size `.vf-marker__pin` diameter (px) used as the scale baseline. */
export const STAGE_MARKER_PIN_PX = 44;

/**
 * Smooth zoom → visual scale for detail stage pins.
 * Targets: z≤5 ≈ 7px dots, z≈7.5 medium (~24px), z≥9 full 44px.
 */
export function stageMarkerScaleForZoom(zoom: number): number {
  const stops: [number, number][] = [
    [5, 7 / STAGE_MARKER_PIN_PX],
    [7.5, 24 / STAGE_MARKER_PIN_PX],
    [9, 1],
  ];
  if (zoom <= stops[0][0]) return stops[0][1];
  if (zoom >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  for (let i = 0; i < stops.length - 1; i += 1) {
    const [z0, s0] = stops[i];
    const [z1, s1] = stops[i + 1];
    if (zoom <= z1) {
      const t = (zoom - z0) / (z1 - z0);
      return s0 + t * (s1 - s0);
    }
  }
  return 1;
}

/**
 * Whether a stage pin should show its number at this zoom.
 * Active pins always keep a label; below ~6.5 only every 5th numbered stage
 * (declutter) so the route does not become a solid caterpillar of digits.
 */
export function stageMarkerShowsLabel(
  zoom: number,
  stageId: string,
  isActive: boolean,
): boolean {
  if (isActive) return true;
  if (zoom >= 6.5) return true;
  const n = Number(stageId);
  return Number.isFinite(n) && n > 0 && n % 5 === 0;
}
