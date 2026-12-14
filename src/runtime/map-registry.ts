/**
 * MapLibre lifecycle registry (SPA).
 *
 * Maps are tracked and destroyed only from view `unmount()` (or explicit
 * destroyAllMaps). Never tear down WebGL inside nav pointerdown — that raced
 * Android Chrome tap→navigation and caused Pilgrimage Planner stalls on Fairphone.
 *
 * Teardown is deferred to after the next paint so Route → Planner transitions
 * are not blocked by sync `map.remove()` under 4× CPU (first cold hop was
 * ~1100ms in CI while repeat hops were fine).
 */
import type { Map as MapLibreMap } from "maplibre-gl";

const live = new Set<MapLibreMap>();
let pendingDestroy: MapLibreMap[] = [];
let destroyScheduled = false;
let maplibreConfigured = false;

export function trackMap(map: MapLibreMap): void {
  live.add(map);
  map.once("remove", () => live.delete(map));
}

function removeMaps(maps: MapLibreMap[]): void {
  for (const map of maps) {
    try {
      map.remove();
    } catch {
      /* already removed */
    }
    live.delete(map);
  }
}

/** Sync-flush any deferred teardowns (call before creating a new map). */
export function flushMapDestroys(): void {
  destroyScheduled = false;
  const maps = pendingDestroy;
  pendingDestroy = [];
  if (maps.length) removeMaps(maps);
  if (live.size) removeMaps([...live]);
}

/**
 * Schedule MapLibre teardown after the next frame so SPA view swaps can paint
 * (e.g. planner `#start-stage`) before WebGL teardown burns the main thread.
 */
export function destroyAllMaps(): void {
  if (live.size) {
    pendingDestroy.push(...live);
    live.clear();
  }
  if (destroyScheduled || pendingDestroy.length === 0) return;
  destroyScheduled = true;
  const run = () => {
    destroyScheduled = false;
    const maps = pendingDestroy;
    pendingDestroy = [];
    removeMaps(maps);
  };
  // Double-rAF: after layout/paint of the incoming view.
  requestAnimationFrame(() => {
    requestAnimationFrame(run);
  });
}

export function liveMapCount(): number {
  return live.size + pendingDestroy.length;
}

/** Cap concurrent tile/glyph image requests (MapLibre default is 16 — heavy on mobile). */
export async function configureMapLibreDefaults(): Promise<void> {
  if (maplibreConfigured) return;
  maplibreConfigured = true;
  try {
    const ml = await import("maplibre-gl");
    if (typeof ml.setMaxParallelImageRequests === "function") {
      ml.setMaxParallelImageRequests(12);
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
