/**
 * MapLibre lifecycle registry.
 *
 * Every live Map instance is tracked and destroyed on:
 *  - pagehide / teardown
 *  - pointerdown on same-origin HTML navigations (before the document unloads)
 *
 * Destroying the map aborts in-flight tile/glyph requests and frees the WebGL
 * context — critical on Android Chrome when leaving Route/Stage/Planner.
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { onPageTeardown } from "./lifetime";

const live = new Set<MapLibreMap>();
let navArmed = false;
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
    /* maplibre not loaded yet — createMap will retry via track path */
  }
}

function isInternalHtmlNavigation(anchor: HTMLAnchorElement, event: Event): boolean {
  if (event.defaultPrevented) return false;
  const e = event as MouseEvent;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  if (anchor.target === "_blank" || anchor.hasAttribute("download")) return false;
  const href = anchor.getAttribute("href");
  if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:")) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(anchor.href, location.href);
  } catch {
    return false;
  }
  if (url.origin !== location.origin) return false;
  // Same-document hash / query soft-navs on route.html are handled elsewhere —
  // still destroy if the path changes (real navigation).
  const cur = location.pathname.replace(/\/$/, "") || "/";
  const next = url.pathname.replace(/\/$/, "") || "/";
  if (cur === next && url.search === location.search) return false;
  return /\.html$/i.test(url.pathname) || /\/via-francigena\/?$/i.test(url.pathname) || next.endsWith("/");
}

/**
 * Arm once: destroy maps before leaving the document so Android Chrome does not
 * stall the next navigation behind WebGL/tile teardown.
 */
export function armMapNavigationTeardown(): void {
  if (navArmed) return;
  navArmed = true;

  onPageTeardown(() => destroyAllMaps());

  // pointerdown fires before click — tear down WebGL ASAP when the user commits
  // to leaving (e.g. hamburger → Leg Planner while Route map is live).
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (live.size === 0) return;
      const target = event.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      if (!isInternalHtmlNavigation(anchor, event)) return;
      destroyAllMaps();
    },
    true,
  );

  document.addEventListener(
    "click",
    (event) => {
      if (live.size === 0) return;
      const target = event.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      if (!isInternalHtmlNavigation(anchor, event)) return;
      destroyAllMaps();
    },
    true,
  );
}
