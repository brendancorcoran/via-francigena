/**
 * MapLibre lifecycle registry (SPA).
 *
 * Maps are tracked and destroyed only from view `unmount()` (or explicit
 * destroyAllMaps). Never tear down WebGL inside nav pointerdown — that raced
 * Android Chrome tap→navigation and caused Leg Planner stalls on Fairphone.
 */
import type { Map as MapLibreMap } from "maplibre-gl";

const live = new Set<MapLibreMap>();
let maplibreConfigured = false;

export function trackMap(map: MapLibreMap): void {
  live.add(map);
  map.once("remove", () => live.delete(map));
}

export function destroyAllMaps(): void {
  for (const map of [...live]) {
    try {
      map.remove();
    } catch {
      /* already removed */
    }
    live.delete(map);
  }
}

export function liveMapCount(): number {
  return live.size;
}

/** Cap concurrent tile/glyph image requests (MapLibre default is 16 — heavy on mobile). */
export async function configureMapLibreDefaults(): Promise<void> {
  if (maplibreConfigured) return;
  maplibreConfigured = true;
  try {
    const ml = await import("maplibre-gl");
    if (typeof ml.setMaxParallelImageRequests === "function") {
      ml.setMaxParallelImageRequests(6);
    }
  } catch {
    /* maplibre not loaded yet */
  }
}

/**
 * @deprecated No-op in SPA — maps are destroyed in view unmount only.
 * Kept so any leftover imports do not reintroduce pointerdown teardown.
 */
export function armMapNavigationTeardown(): void {
  /* intentionally empty */
}
