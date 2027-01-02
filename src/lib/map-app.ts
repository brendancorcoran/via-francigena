import {
  Map as MapLibreMap,
  Marker,
  LngLatBounds,
  Popup,
  setWorkerUrl,
  setMaxParallelImageRequests,
  type GeoJSONSource,
  type LngLatBoundsLike,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import "../styles/maplibre-overrides.css";
import { editorialStyle, topoStyle, ROUTE_COLOR, ROUTE_HALO } from "./map-styles";
import { dataUrl } from "./paths";
import { REGIONS } from "./regions";
import { slopeColorExpression, slopeSegments } from "./slope";
import type { Stage } from "./types";
import { isArrivalDay, stageBadgeText } from "./stage-kind";
import { flushMapDestroys, trackMap } from "../runtime/map-registry";
import { fetchJson, fetchJsonOrNull } from "../runtime/fetch";
import {
  clearMapExpandedLock,
  clearMapExpandedScrollLock,
  MAP_EXPANDED_LOCK,
  MAP_EXPANDED_SHELL,
} from "./map-expand-lock";
import { iconClose, iconCompassNeedle, iconExpand } from "./map-icons";
import {
  STAGE_MARKER_PIN_PX,
  stageMarkerScaleForZoom,
  stageMarkerShowsLabel,
} from "./stage-marker-scale";

export { Marker, Popup, LngLatBounds, MapLibreMap };
export { STAGE_MARKER_PIN_PX, stageMarkerScaleForZoom, stageMarkerShowsLabel };
export {
  clearMapExpandedLock,
  clearMapExpandedScrollLock,
  MAP_EXPANDED_LOCK,
  MAP_EXPANDED_SHELL,
};

setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-csp-worker.js", import.meta.url).href);
// Default is 16. Editorial OpenFreeMap needs concurrent PBF + glyphs + sprites +
// NE2 rasters; the old cap of 6 was tuned for dual Esri rasters and starved
// vector basemap paint behind GeoJSON overlays on mid-tier mobile.
setMaxParallelImageRequests(12);

export type BasemapId = "editorial" | "topo";

export function styleFor(basemap: BasemapId): StyleSpecification {
  if (basemap === "topo") return topoStyle();
  return editorialStyle();
}

/**
 * MapLibre's compact AttributionControl starts with `maplibregl-compact-show`
 * (full text visible). Force the `(i)` chip collapsed until the user opens it.
 */
export function forceCollapsedAttribution(map: MapLibreMap): void {
  let userExpanded = false;
  let tries = 0;

  const collapse = (): void => {
    if (userExpanded) return;
    const el = map.getContainer().querySelector(".maplibregl-ctrl-attrib");
    if (!(el instanceof HTMLElement)) return;
    // Vector TileJSON attribution can populate after first paint — retry while empty
    // so we do not leave the control expanded once text arrives.
    if (el.classList.contains("maplibregl-attrib-empty")) {
      if (tries < 40) {
        tries += 1;
        window.setTimeout(schedule, 100);
      }
      return;
    }
    el.classList.add("maplibregl-compact");
    el.classList.remove("maplibregl-compact-show");
    // MapLibre compact-collapsed state keeps the <details open> attribute.
    el.setAttribute("open", "");
  };

  const schedule = (): void => {
    requestAnimationFrame(collapse);
  };

  if (map.loaded()) schedule();
  else map.once("load", schedule);
  // `_updateCompact` re-expands on resize — re-collapse unless the user opened `(i)`.
  map.on("resize", schedule);
  map.once("idle", schedule);

  map.getContainer().addEventListener(
    "click",
    (e) => {
      const t = e.target as Element | null;
      if (!t?.closest?.(".maplibregl-ctrl-attrib-button, summary.maplibregl-ctrl-attrib-button")) {
        return;
      }
      requestAnimationFrame(() => {
        const el = map.getContainer().querySelector(".maplibregl-ctrl-attrib");
        userExpanded = Boolean(el?.classList.contains("maplibregl-compact-show"));
      });
    },
    true,
  );
}

/** Mobile cooperative-gesture overlay copy (locale patch). */
export const COOP_GESTURE_MOBILE_HELP =
  "Use two fingers to move the map, or tap Expand to move it with one finger.";

export function createMap(
  container: HTMLElement,
  basemap: BasemapId = "editorial",
  opts: {
    pitch?: number;
    bearing?: number;
    zoom?: number;
    center?: [number, number];
    /** Override default cooperative gestures (true). Fullscreen route map uses false. */
    cooperativeGestures?: boolean;
  } = {},
): MapLibreMap {
  if (!(container instanceof HTMLElement)) {
    throw new TypeError("createMap: container must be an HTMLElement still in the document");
  }
  // Flush any deferred unmount teardowns before opening a new WebGL context
  // (avoids stacking contexts on fast Route ↔ Planner hops).
  flushMapDestroys();
  const map = new MapLibreMap({
    container,
    style: styleFor(basemap),
    center: opts.center ?? [10.2, 44.2],
    zoom: opts.zoom ?? 5.5,
    pitch: opts.pitch ?? 0,
    bearing: opts.bearing ?? 0,
    attributionControl: { compact: true },
    // Inline maps: one finger / wheel scrolls the page; two fingers or
    // Ctrl/Cmd+scroll move the map (MapLibre hint overlay). Expanded maps
    // disable this in enableMapExpand for one-finger pan.
    cooperativeGestures: opts.cooperativeGestures ?? true,
    locale: {
      "CooperativeGesturesHandler.MobileHelpText": COOP_GESTURE_MOBILE_HELP,
    },
    maxPitch: 70,
    // Two-finger twist (and right/Ctrl-drag) rotate — compass reset-north needs this.
    dragRotate: true,
    touchPitch: true,
    // Drop in-flight tiles while the user pans/zooms — frees connections for nav.
    cancelPendingTileRequestsWhileZooming: true,
    // Needed so QA / headless captures can sample navy route pixels from the canvas.
    // Without this, WebGL readback is blank even when the route is painted.
    canvasContextAttributes: { preserveDrawingBuffer: true },
  });
  trackMap(map);
  forceCollapsedAttribution(map);
  // Ensure pinch-rotate stays on (MapLibre can leave rotation disabled after some handlers).
  try {
    map.touchZoomRotate.enable();
    map.touchZoomRotate.enableRotation();
    map.dragRotate.enable();
    map.touchPitch.enable();
  } catch {
    /* handlers optional in tests / teardown */
  }
  // Test/debug hook: SPA regression inspects pitch, layers, and terrain.
  (map.getContainer() as HTMLElement & { __vfMap?: MapLibreMap }).__vfMap = map;
  map.once("remove", () => {
    const el = map.getContainer() as HTMLElement & { __vfMap?: MapLibreMap };
    if (el.__vfMap === map) delete el.__vfMap;
  });
  return map;
}

/** Sync resize + double rAF — recovers MapLibre after 0×0 / late layout. */
export function resizeMapSoon(map: MapLibreMap): void {
  map.resize();
  requestAnimationFrame(() => {
    map.resize();
    requestAnimationFrame(() => map.resize());
  });
}

export type MapExpandControl = {
  button: HTMLButtonElement;
  isExpanded: () => boolean;
  setExpanded: (next: boolean) => void;
  collapse: () => void;
  /** Collapse, drop document scroll-lock, and detach listeners (call on view unmount). */
  dispose: () => void;
};

export type MapCompassControl = {
  button: HTMLButtonElement;
  dispose: () => void;
};

export type MapZoomControl = {
  stack: HTMLElement;
  zoomIn: HTMLButtonElement;
  zoomOut: HTMLButtonElement;
  compass: MapCompassControl;
  dispose: () => void;
};

/** Degrees — treat as "north / flat" so the compass can hide (Google Maps style). */
const COMPASS_IDLE_EPS = 0.5;

export type { CollapsibleMapTools } from "./map-tools-ui";
export { enableCollapsibleMapTools } from "./map-tools-ui";

/** Host for slope/layers + zoom column in the map's top-right corner. */
function ensureMapTrStack(shell: HTMLElement): HTMLElement {
  const routeTr = shell.querySelector<HTMLElement>(".route-map-tr-controls");
  if (routeTr) return routeTr;

  let tr = shell.querySelector<HTMLElement>(".map-tr-stack");
  if (tr) return tr;

  tr = document.createElement("div");
  tr.className = "map-tr-stack";
  const legend = shell.querySelector<HTMLElement>(
    "[data-slope-legend], .stage-slope-legend, .planner-slope-legend",
  );
  if (legend && legend.parentElement === shell) {
    shell.insertBefore(tr, legend);
    tr.appendChild(legend);
  } else {
    shell.appendChild(tr);
  }
  return tr;
}

/**
 * Google Maps-style reset-north compass under the +/− zoom pill.
 * Hidden (no layout reservation) when bearing≈0 and pitch≈0; fades in on
 * rotate/pitch; needle tracks −bearing; tap calls resetNorthPitch then hides.
 */
export function enableCompassControl(map: MapLibreMap, shell: HTMLElement): MapCompassControl {
  try {
    map.touchZoomRotate.enable();
    map.touchZoomRotate.enableRotation();
    map.dragRotate.enable();
    map.touchPitch.enable();
  } catch {
    /* handlers optional */
  }

  let btn = shell.querySelector<HTMLButtonElement>("button.map-compass");
  let created = false;
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "map-compass";
    btn.setAttribute("aria-label", "Reset map north");
    btn.title = "Reset bearing to north";
    btn.innerHTML = `<span class="map-compass__icon" aria-hidden="true">${iconCompassNeedle(18)}</span>`;
    created = true;
  }
  const icon = btn.querySelector<HTMLElement>(".map-compass__icon") || btn;

  const tr = ensureMapTrStack(shell);
  const zoom = tr.querySelector<HTMLElement>(".map-zoom-stack");
  if (btn.parentElement !== tr) {
    if (zoom?.nextSibling) tr.insertBefore(btn, zoom.nextSibling);
    else if (zoom) tr.appendChild(btn);
    else tr.appendChild(btn);
  } else if (zoom && btn.previousElementSibling !== zoom) {
    // Keep compass directly under zoom (layers → zoom → compass).
    tr.insertBefore(btn, zoom.nextSibling);
  }

  const isIdle = (): boolean => {
    try {
      return (
        Math.abs(map.getBearing()) < COMPASS_IDLE_EPS && Math.abs(map.getPitch()) < COMPASS_IDLE_EPS
      );
    } catch {
      return true;
    }
  };

  const sync = (): void => {
    try {
      const bearing = map.getBearing();
      icon.style.transform = `rotate(${-bearing}deg)`;
      const show = !isIdle();
      btn.classList.toggle("is-visible", show);
      btn.setAttribute("aria-hidden", show ? "false" : "true");
      btn.tabIndex = show ? 0 : -1;
    } catch {
      /* mid-teardown */
    }
  };

  const onClick = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    try {
      // Keep visible through the ease; rotate/pitchend → sync hides at idle.
      btn.classList.add("is-visible");
      map.resetNorthPitch({ duration: 420 });
    } catch {
      /* mid-teardown */
    }
  };

  map.on("rotate", sync);
  map.on("pitch", sync);
  map.on("rotateend", sync);
  map.on("pitchend", sync);
  btn.addEventListener("click", onClick);
  sync();

  return {
    button: btn,
    dispose: () => {
      map.off("rotate", sync);
      map.off("pitch", sync);
      map.off("rotateend", sync);
      map.off("pitchend", sync);
      btn.removeEventListener("click", onClick);
      if (created) btn.remove();
    },
  };
}

/**
 * Parchment +/− zoom stack for MapLibre shells (Route / Stage / Planner).
 * Reuses existing `#zoom-in` / `#zoom-out` (or `.map-zoom-in` / `.map-zoom-out`)
 * when present; otherwise builds a joined top-right stack under the layers control.
 * Animates with MapLibre's default ease so hop budgets stay stable.
 * Also mounts the reset-north compass under the zoom pill.
 */
export function enableZoomControls(
  map: MapLibreMap,
  shell: HTMLElement,
  opts: {
    zoomIn?: HTMLButtonElement | null;
    zoomOut?: HTMLButtonElement | null;
  } = {},
): MapZoomControl {
  let stack =
    shell.querySelector<HTMLElement>(".map-zoom-stack") ||
    shell.querySelector<HTMLElement>("#map-zoom-stack");
  let zoomIn =
    opts.zoomIn ||
    shell.querySelector<HTMLButtonElement>("#zoom-in, .map-zoom-in");
  let zoomOut =
    opts.zoomOut ||
    shell.querySelector<HTMLButtonElement>("#zoom-out, .map-zoom-out");
  let created = false;
  let createdTrHost: HTMLElement | null = null;

  if (!zoomIn || !zoomOut) {
    stack = document.createElement("div");
    stack.className = "map-zoom-stack map-zoom-stack--joined";
    stack.setAttribute("aria-label", "Zoom");
    zoomIn = document.createElement("button");
    zoomIn.type = "button";
    zoomIn.className = "map-zoom-in";
    zoomIn.setAttribute("aria-label", "Zoom in");
    zoomIn.textContent = "+";
    zoomOut = document.createElement("button");
    zoomOut.type = "button";
    zoomOut.className = "map-zoom-out";
    zoomOut.setAttribute("aria-label", "Zoom out");
    zoomOut.textContent = "−";
    stack.append(zoomIn, zoomOut);
    const tr = ensureMapTrStack(shell);
    tr.appendChild(stack);
    // Only auto-created Stage/Planner hosts are eligible for dispose teardown.
    if (tr.classList.contains("map-tr-stack") && !shell.querySelector(".route-map-tr-controls")) {
      createdTrHost = tr;
    }
    created = true;
  } else if (stack) {
    zoomIn.classList.add("map-zoom-in");
    zoomOut.classList.add("map-zoom-out");
    stack.classList.add("map-zoom-stack--joined");
    stack.classList.remove("map-glass", "map-glass--tl", "map-glass--tr");
    const tr = ensureMapTrStack(shell);
    if (stack.parentElement !== tr) tr.appendChild(stack);
  }

  const onIn = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    try {
      map.zoomIn({ duration: 280 });
    } catch {
      /* mid-teardown */
    }
  };
  const onOut = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    try {
      map.zoomOut({ duration: 280 });
    } catch {
      /* mid-teardown */
    }
  };
  zoomIn.addEventListener("click", onIn);
  zoomOut.addEventListener("click", onOut);

  const compass = enableCompassControl(map, shell);

  return {
    stack: stack!,
    zoomIn,
    zoomOut,
    compass,
    dispose: () => {
      compass.dispose();
      zoomIn?.removeEventListener("click", onIn);
      zoomOut?.removeEventListener("click", onOut);
      if (created) stack?.remove();
      // Drop empty host we created (leave legends that were re-parented alone).
      if (createdTrHost && createdTrHost.childElementCount === 0) createdTrHost.remove();
    },
  };
}

/**
 * Full-viewport Expand / Close for Stage, Route, and Planner map shells.
 * `shell` is the framed container that becomes `position: fixed; inset: 0`.
 *
 * Important: callers MUST `dispose()` on view unmount. Navigating away while
 * expanded used to leave `html.map-expanded-lock` stuck (body class was wiped
 * by the router, but `<html>` kept `overflow: hidden`), which blanked the map
 * canvas area and made the page unscrollable after "View details" / Back.
 */
export function enableMapExpand(map: MapLibreMap, shell: HTMLElement): MapExpandControl {
  shell.classList.add("map-expand-host");

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "map-expand-btn";
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-label", "Expand map to full screen");
  if (shell.id) btn.setAttribute("aria-controls", shell.id);
  btn.innerHTML = `<span class="map-expand-btn__icon" aria-hidden="true">${iconExpand()}</span><span class="map-expand-btn__label">Expand</span>`;

  let expanded = false;
  let disposed = false;
  /** True when this session pushed a mapExpand history entry. */
  let pushedExpand = false;
  /** When true, setExpanded(false) is from popstate — do not replaceState again. */
  let collapsingFromPop = false;

  const setCooperativeGestures = (enabled: boolean): void => {
    try {
      const handler = map.cooperativeGestures;
      if (!handler) return;
      if (enabled) handler.enable();
      else handler.disable();
    } catch {
      /* map mid-teardown */
    }
  };

  const readState = (): Record<string, unknown> => {
    const st = history.state;
    return st && typeof st === "object" ? { ...(st as Record<string, unknown>) } : {};
  };

  const pushExpandHistory = (): void => {
    if (pushedExpand) return;
    const prev = readState();
    history.pushState({ ...prev, mapExpand: true }, "", `${location.pathname}${location.search}${location.hash}`);
    pushedExpand = true;
  };

  /** Close/Escape: strip mapExpand from this entry so Back cannot re-expand. */
  const clearExpandHistory = (): void => {
    if (!pushedExpand && !(readState() as { mapExpand?: boolean }).mapExpand) return;
    const prev = readState();
    const { mapExpand: _me, ...rest } = prev as { mapExpand?: boolean } & Record<string, unknown>;
    history.replaceState(rest, "", `${location.pathname}${location.search}${location.hash}`);
    pushedExpand = false;
  };

  const setExpanded = (next: boolean): void => {
    if (disposed) return;
    if (expanded === next) return;
    expanded = next;
    shell.classList.toggle(MAP_EXPANDED_SHELL, next);
    document.documentElement.classList.toggle(MAP_EXPANDED_LOCK, next);
    document.body.classList.toggle(MAP_EXPANDED_LOCK, next);
    // Belt-and-suspenders: never leave html lock on after collapse even if
    // another expand instance raced body.className replacement.
    if (!next) clearMapExpandedLock();
    // Expanded = one-finger pan; collapsed = restore two-finger / Ctrl+scroll.
    setCooperativeGestures(!next);
    btn.setAttribute("aria-expanded", String(next));
    btn.setAttribute("aria-label", next ? "Close full-screen map" : "Expand map to full screen");
    btn.innerHTML = next
      ? `<span class="map-expand-btn__icon" aria-hidden="true">${iconClose()}</span><span class="map-expand-btn__label">Close</span>`
      : `<span class="map-expand-btn__icon" aria-hidden="true">${iconExpand()}</span><span class="map-expand-btn__label">Expand</span>`;
    if (next) {
      pushExpandHistory();
    } else if (!collapsingFromPop) {
      // On-screen Close / Escape — tidy history without history.back().
      clearExpandHistory();
    }
    try {
      resizeMapSoon(map);
    } catch {
      /* map may already be mid-teardown */
    }
  };

  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setExpanded(!expanded);
  });

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && expanded) {
      e.preventDefault();
      setExpanded(false);
    }
  };
  document.addEventListener("keydown", onKey);

  const onPop = (): void => {
    if (disposed) return;
    const st = history.state as { mapExpand?: boolean } | null;
    if (expanded && !st?.mapExpand) {
      collapsingFromPop = true;
      try {
        setExpanded(false);
      } finally {
        collapsingFromPop = false;
        pushedExpand = false;
      }
    }
  };
  window.addEventListener("popstate", onPop);

  shell.appendChild(btn);
  return {
    button: btn,
    isExpanded: () => expanded,
    setExpanded,
    collapse: () => setExpanded(false),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onPop);
      if (expanded) {
        expanded = false;
        shell.classList.remove(MAP_EXPANDED_SHELL);
        setCooperativeGestures(true);
        clearExpandHistory();
      }
      clearMapExpandedLock();
      btn.remove();
    },
  };
}

/**
 * Resolve when the current style is usable for overlays (initial map boot).
 * Prefer this after `createMap` — the style is already loading from the
 * constructor, so `isStyleLoaded()` / `once("style.load")` is correct.
 */
export function whenStyleReady(map: MapLibreMap): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    if (map.isStyleLoaded()) {
      finish();
      return;
    }
    map.once("style.load", finish);
    // Style may have completed between the check and the listener attach.
    if (map.isStyleLoaded()) {
      map.off("style.load", finish);
      finish();
    }
  });
}

/**
 * Swap basemap and restore camera once the new style is ready.
 *
 * Critical: attach `style.load` BEFORE `setStyle`. Object styles (editorial)
 * can emit `style.load` synchronously during `setStyle`, so a listener
 * registered afterwards never runs and overlays never come back.
 * `diff: false` forces a full style swap so `style.load` is reliable.
 */
export async function setBasemap(map: MapLibreMap, basemap: BasemapId): Promise<void> {
  const center = map.getCenter();
  const zoom = map.getZoom();
  const bearing = map.getBearing();
  const pitch = map.getPitch();
  // Style swap drops deferred hillshade — allow scheduleTerrariumHillshade again.
  hillshadeArmed.delete(map);
  await new Promise<void>((resolve, reject) => {
    const onLoad = () => resolve();
    map.once("style.load", onLoad);
    try {
      map.setStyle(styleFor(basemap), { diff: false });
    } catch (err) {
      map.off("style.load", onLoad);
      reject(err);
    }
  });
  map.jumpTo({ center, zoom, bearing, pitch });
}

/** True when the map still has a live style (not removed / mid-teardown). */
export function mapStyleAlive(map: MapLibreMap | null | undefined): boolean {
  try {
    return Boolean(map && map.getStyle?.());
  } catch {
    return false;
  }
}

export async function addRouteLayers(
  map: MapLibreMap,
  geojsonUrlOrData:
    | string
    | GeoJSON.FeatureCollection = dataUrl("data/geojson/stages-overview.geojson"),
  colors: { line?: string; halo?: string } = {},
): Promise<GeoJSON.FeatureCollection> {
  const data =
    typeof geojsonUrlOrData === "string"
      ? await fetchJson<GeoJSON.FeatureCollection>(geojsonUrlOrData)
      : geojsonUrlOrData;
  // Navigation can destroy the map while fetchJson is in flight — getSource throws
  // when style is gone ("Cannot read properties of undefined (reading 'getSource')").
  if (!mapStyleAlive(map)) return data;
  const line = colors.line ?? ROUTE_COLOR;
  const halo = colors.halo ?? ROUTE_HALO;

  try {
    if (map.getSource("vf-route")) {
      (map.getSource("vf-route") as GeoJSONSource).setData(data);
    } else {
      map.addSource("vf-route", { type: "geojson", data });
      const before = firstLabelLayerId(map);
      map.addLayer(
        {
          id: "vf-route-halo",
          type: "line",
          source: "vf-route",
          paint: { "line-color": halo, "line-width": 7, "line-opacity": 0.55 },
          layout: { "line-join": "round", "line-cap": "round" },
        },
        before,
      );
      map.addLayer(
        {
          id: "vf-route-line",
          type: "line",
          source: "vf-route",
          paint: { "line-color": line, "line-width": 3.5, "line-opacity": 0.95 },
          layout: { "line-join": "round", "line-cap": "round" },
        },
        before,
      );
    }
    ensureMapOverlayOrder(map);
    // Do NOT schedule hillshade here — DEM decode during waitForRoutePaint
    // starves the GeoJSON worker and, under virtual time, deadlocks the wait
    // (network never idle → timers never advance). Callers use
    // settleEditorialOverlays() after the camera is final.
  } catch {
    /* map torn down mid-apply */
  }
  // Fresh overview load is never stage-aligned (clears prior select swap hooks).
  try {
    map.getContainer().dataset.routePaint = "pending";
  } catch {
    /* ignore */
  }
  const host =
    map.getContainer().closest("#stage-map-wrap, #map-wrap, .stage-map, .map-shell") ||
    map.getContainer();
  if (host instanceof HTMLElement) host.dataset.routePaint = "pending";
  if (host instanceof HTMLElement) {
    delete host.dataset.overviewAligned;
    delete host.dataset.overviewAlignedPts;
  }
  return data;
}

export const REGION_FILL_LAYER = "vf-regions-fill";
export const REGION_LINE_LAYER = "vf-regions-outline";
export const REGION_SOURCE = "vf-regions";

function regionColorExpression(): unknown[] {
  const expr: unknown[] = ["match", ["get", "id"]];
  for (const region of REGIONS) {
    expr.push(region.id, region.accent);
  }
  expr.push(REGIONS[0]?.accent ?? "#97b4d3");
  return expr;
}

function lerp(a: number, b: number, t: number): number {
  return Number((a + (b - a) * t).toFixed(3));
}

/** t=0 Switzerland (light) → t=1 Lazio (dark). */
function regionRampMatch(
  selectedId: string | null,
  allStart: number,
  allEnd: number,
  selectedStart: number,
  selectedEnd: number,
  otherStart: number,
  otherEnd: number,
): unknown {
  const last = Math.max(1, REGIONS.length - 1);
  const expr: unknown[] = ["match", ["get", "id"]];
  for (let i = 0; i < REGIONS.length; i += 1) {
    const t = i / last;
    const value = selectedId
      ? REGIONS[i].id === selectedId
        ? lerp(selectedStart, selectedEnd, t)
        : lerp(otherStart, otherEnd, t)
      : lerp(allStart, allEnd, t);
    expr.push(REGIONS[i].id, value);
  }
  expr.push(selectedId ? lerp(otherStart, otherEnd, 0) : lerp(allStart, allEnd, 0));
  return expr;
}

/**
 * Whole-route + selected fill ramp (Switzerland → Lazio). Same values in both modes
 * so selection never darkens the wash. Kept light (~½ of the pre-redesign 0.28→0.12
 * ramp) so basemap place names stay readable under the tint. Exported for QA.
 * Hues come from region.accent — pill dots / list bars are untouched.
 */
export const REGION_FILL_OPACITY_ALL = { start: 0.15, end: 0.07 } as const;

/** Dim non-selected regions when one is focused (still lighter than the old wash). */
const REGION_FILL_OPACITY_OTHER = { start: 0.055, end: 0.03 } as const;

/**
 * Selected fill uses the same ramp as whole-route — never darken on selection.
 * Selection is marked by outline only (see regionLine*).
 */
function regionFillOpacity(selectedId: string | null): unknown {
  const { start, end } = REGION_FILL_OPACITY_ALL;
  return regionRampMatch(
    selectedId,
    start,
    end,
    start,
    end,
    REGION_FILL_OPACITY_OTHER.start,
    REGION_FILL_OPACITY_OTHER.end,
  );
}

/** Subtle outline emphasis for the selected region (parchment / navy / bronze theme). */
function regionLineOpacity(selectedId: string | null): unknown {
  return regionRampMatch(selectedId, 0.5, 0.28, 0.62, 0.4, 0.22, 0.1);
}

function regionLineWidth(selectedId: string | null): unknown {
  return regionRampMatch(selectedId, 1.25, 1.0, 1.45, 1.2, 0.9, 0.75);
}

/** First symbol/label layer id — overlays must stay below place names. */
function firstLabelLayerId(map: MapLibreMap): string | undefined {
  const prefer = [
    "waterway_line_label",
    "water_name_point_label",
    "water_name_line_label",
    "label_other",
    "label_village",
    "label_town",
    "label_city",
  ];
  for (const id of prefer) {
    if (mapHasLayer(map, id)) return id;
  }
  try {
    // Prefer OpenMapTiles place labels; never treat our overlays as the beforeId target.
    return map
      .getStyle?.()
      ?.layers?.find(
        (l) =>
          l.type === "symbol" &&
          typeof l.id === "string" &&
          !l.id.startsWith("vf-"),
      )?.id;
  } catch {
    return undefined;
  }
}

const TERRARIUM_SOURCE = "terrarium";
const HILLSHADE_LAYER = "hillshade";

const terrariumSourceSpec = {
  type: "raster-dem" as const,
  tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
  encoding: "terrarium" as const,
  tileSize: 256,
  maxzoom: 15,
  attribution: "AWS Terrain Tiles (Terrarium)",
};

const hillshadeLayerSpec = {
  id: HILLSHADE_LAYER,
  type: "hillshade" as const,
  source: TERRARIUM_SOURCE,
  // z8+ — below that NE2 + vector cover the overview; sparse DEM tiles at
  // z6–7 flash as pale rectangles over overzoomed NE2 (planner/follow VT).
  minzoom: 8,
  // Start at 0 — scheduleTerrariumHillshade reveals after idle to avoid
  // single-tile pale rectangles over overzoomed NE2.
  paint: {
    "hillshade-exaggeration": 0,
    "hillshade-shadow-color": "#5c4a32",
    "hillshade-highlight-color": "#f7f2e8",
    "hillshade-accent-color": "#8a7355",
    "hillshade-illumination-direction": 315,
    "hillshade-illumination-anchor": "viewport" as const,
  },
};

/** Insert terrarium DEM + hillshade above NE2, below vector fills / route / labels. */
export function ensureTerrariumHillshade(
  map: MapLibreMap,
  opts: { ignoreZoom?: boolean } = {},
): void {
  if (!mapStyleAlive(map) || hillshadePaused.has(map)) return;
  try {
    // Don't register the DEM source below the layer minzoom — even an unused
    // raster-dem source can pull tiles and starve GeoJSON under virtual time.
    // Resume after a region fit may settle below z8; put the layer back if it
    // was already armed so callers still see hillshade on the style.
    if (!opts.ignoreZoom && typeof map.getZoom === "function" && map.getZoom() < 8) return;
    if (!map.getSource(TERRARIUM_SOURCE)) {
      map.addSource(TERRARIUM_SOURCE, terrariumSourceSpec);
    }
    if (!mapHasLayer(map, HILLSHADE_LAYER)) {
      const before = [
        "park",
        "water",
        "landcover_ice_shelf",
        "landcover_glacier",
        "landuse_residential",
        "landcover_wood",
        REGION_FILL_LAYER,
        "vf-route-halo",
        "vf-route-line",
        firstLabelLayerId(map),
      ].find((id) => id && mapHasLayer(map, id));
      map.addLayer(hillshadeLayerSpec as never, before);
    }
    ensureMapOverlayOrder(map);
    // Hillshade insert used to bury vf-slope under navy — reassert grade paint.
    reassertSlopeOverlay(map);
  } catch {
    /* style mid-teardown */
  }
}

const hillshadeArmed = new WeakSet<object>();
/** Region camera moves drop DEM work so hillshade decode cannot stall the hop. */
const hillshadePaused = new WeakSet<object>();
/** Hillshade had already been added before the current region camera move. */
const hillshadeWasPresent = new WeakSet<object>();

const HILLSHADE_EXAGGERATION = [
  "interpolate",
  ["linear"],
  ["zoom"],
  8,
  0.1,
  10,
  0.2,
  12,
  0.26,
] as unknown as never;

/**
 * Drop hillshade + DEM for the duration of a region camera move.
 * Terrarium PNG decode (createImageBitmap) blocked the main thread under 4× CPU,
 * worst on the long jump into Tuscany.
 */
export function pauseTerrariumHillshade(map: MapLibreMap): void {
  if (!mapStyleAlive(map)) return;
  hillshadePaused.add(map);
  try {
    if (mapHasLayer(map, HILLSHADE_LAYER) || map.getSource(TERRARIUM_SOURCE)) {
      hillshadeWasPresent.add(map);
    }
    if (mapHasLayer(map, HILLSHADE_LAYER)) map.removeLayer(HILLSHADE_LAYER);
    if (map.getSource(TERRARIUM_SOURCE)) map.removeSource(TERRARIUM_SOURCE);
  } catch {
    /* style mid-teardown */
  }
}

function revealTerrariumHillshade(map: MapLibreMap): void {
  try {
    if (!mapHasLayer(map, HILLSHADE_LAYER)) return;
    map.setPaintProperty(HILLSHADE_LAYER, "hillshade-exaggeration", 0);
    let reveals = 0;
    const reveal = (): void => {
      try {
        if (!mapHasLayer(map, HILLSHADE_LAYER) || hillshadePaused.has(map)) return;
        const demReady =
          typeof map.isSourceLoaded === "function" ? map.isSourceLoaded(TERRARIUM_SOURCE) : true;
        if (!demReady && reveals < 8) {
          reveals += 1;
          map.once("idle", reveal);
          return;
        }
        map.setPaintProperty(HILLSHADE_LAYER, "hillshade-exaggeration", HILLSHADE_EXAGGERATION);
      } catch {
        /* ignore */
      }
    };
    map.once("idle", reveal);
    window.setTimeout(reveal, 2200);
  } catch {
    /* ignore */
  }
}

/** Re-add DEM hillshade after the region camera has settled. */
export function resumeTerrariumHillshade(map: MapLibreMap): void {
  if (!mapStyleAlive(map)) return;
  hillshadePaused.delete(map);
  const restoreBelowMinzoom = hillshadeWasPresent.has(map);
  hillshadeWasPresent.delete(map);
  let zoom = 8;
  try {
    zoom = map.getZoom();
  } catch {
    return;
  }
  if (!restoreBelowMinzoom && zoom < 8) return;
  ensureTerrariumHillshade(map, { ignoreZoom: restoreBelowMinzoom });
  revealTerrariumHillshade(map);
}

/** Resolves when resumed DEM tiles are loaded, no DEM source is active, or timeout. */
export function waitTerrariumReady(map: MapLibreMap, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve) => {
    if (!mapStyleAlive(map) || hillshadePaused.has(map)) {
      resolve();
      return;
    }
    // A region fit can restore hillshade below z8. Still wait for those tiles
    // so the next chooser tap does not start while PNG decode is on the main thread.
    if (!map.getSource(TERRARIUM_SOURCE)) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      try {
        map.off("idle", onIdle);
      } catch {
        /* ignore */
      }
      resolve();
    };
    const onIdle = (): void => {
      try {
        if (map.isSourceLoaded(TERRARIUM_SOURCE)) finish();
      } catch {
        finish();
      }
    };
    try {
      if (map.isSourceLoaded(TERRARIUM_SOURCE)) {
        finish();
        return;
      }
      map.on("idle", onIdle);
    } catch {
      finish();
      return;
    }
    window.setTimeout(finish, timeoutMs);
  });
}

/**
 * Add hillshade after the camera has settled (post fitBounds/flyTo).
 * Soft-starts exaggeration at 0 until the next idle so a single DEM tile
 * cannot flash as a pale rectangle over overzoomed NE2.
 */
export function scheduleTerrariumHillshade(map: MapLibreMap): void {
  if (!mapStyleAlive(map) || hillshadeArmed.has(map)) return;
  hillshadeArmed.add(map);
  let done = false;
  let waitingZoom = false;
  let waitingPause = false;
  const run = (): void => {
    if (done || !mapStyleAlive(map)) return;
    // A region camera move pauses DEM. Do not mark the schedule done while
    // paused, or a zoom-in during the fly can permanently skip hillshade.
    if (hillshadePaused.has(map)) {
      if (waitingPause) return;
      waitingPause = true;
      window.setTimeout(() => {
        waitingPause = false;
        run();
      }, 120);
      return;
    }
    // Defer DEM registration until the camera is past hillshade minzoom.
    if (typeof map.getZoom === "function" && map.getZoom() < 8) {
      if (waitingZoom) return;
      waitingZoom = true;
      const onZoom = (): void => {
        if (map.getZoom() >= 8) {
          waitingZoom = false;
          try {
            map.off("zoomend", onZoom);
          } catch {
            /* ignore */
          }
          run();
        }
      };
      try {
        map.on("zoomend", onZoom);
      } catch {
        /* ignore */
      }
      return;
    }
    done = true;
    try {
      map.off("idle", onIdle);
    } catch {
      /* ignore */
    }
    ensureTerrariumHillshade(map);
    try {
      if (mapHasLayer(map, HILLSHADE_LAYER)) {
        map.setPaintProperty(HILLSHADE_LAYER, "hillshade-exaggeration", 0);
        let reveals = 0;
        const reveal = (): void => {
          try {
            if (!mapHasLayer(map, HILLSHADE_LAYER)) return;
            // Wait until DEM tiles for the settled camera have landed — revealing
            // on the first idle flashes one pale hillshade rectangle over NE2.
            const demReady =
              typeof map.isSourceLoaded === "function"
                ? map.isSourceLoaded(TERRARIUM_SOURCE)
                : true;
            if (!demReady && reveals < 8) {
              reveals += 1;
              map.once("idle", reveal);
              return;
            }
            map.setPaintProperty(HILLSHADE_LAYER, "hillshade-exaggeration", HILLSHADE_EXAGGERATION);
          } catch {
            /* ignore */
          }
        };
        map.once("idle", reveal);
        window.setTimeout(reveal, 2200);
      }
    } catch {
      /* ignore */
    }
  };
  const onIdle = (): void => {
    try {
      // Prefer idle after route is queryable so DEM doesn't race the first paint.
      if (map.querySourceFeatures("vf-route").length > 0 || map.getLayer("vf-route-line")) {
        run();
      }
    } catch {
      /* ignore */
    }
  };
  try {
    map.on("idle", onIdle);
  } catch {
    /* ignore */
  }
  window.setTimeout(run, 2800);
  map.once("remove", () => {
    done = true;
  });
}

/**
 * Shared post-overlay settle: wait for GeoJSON route paint, then arm hillshade.
 * Call AFTER the final camera move (fitBounds / jumpTo / flyTo) so DEM tiles
 * match the settled viewport (avoids one sharp hillshade square on blurry NE2).
 */
export async function settleEditorialOverlays(
  map: MapLibreMap,
  opts: { timeoutMs?: number; scheduleHillshade?: boolean } = {},
): Promise<boolean> {
  const ok = await waitForRoutePaint(map, opts.timeoutMs ?? 12000);
  if (opts.scheduleHillshade !== false) {
    scheduleTerrariumHillshade(map);
  }
  return ok;
}

/**
 * Keep terrarium hillshade under vector landcover / regions / route / labels.
 * Never use hillshade as a region `beforeId` — that parks fills under the DEM.
 */
export function ensureMapOverlayOrder(map: MapLibreMap): void {
  if (!mapStyleAlive(map)) return;
  try {
    const aboveRelief = [
      "park",
      "water",
      "landcover_ice_shelf",
      "landcover_glacier",
      "landuse_residential",
      "landcover_wood",
    ].find((id) => mapHasLayer(map, id));
    if (mapHasLayer(map, HILLSHADE_LAYER) && aboveRelief) {
      map.moveLayer(HILLSHADE_LAYER, aboveRelief);
    }
    const beforeLabels = firstLabelLayerId(map);
    // Order bottom→top among editorial overlays. `vf-slope` MUST sit above the
    // navy route/stage lines — ensureTerrariumHillshade used to move `vf-route-line`
    // after `vf-slope`, which painted plain navy over grade colours (Mode A).
    for (const id of [
      REGION_FILL_LAYER,
      REGION_LINE_LAYER,
      "vf-route-halo",
      "vf-route-line",
      "vf-stage-halo",
      "vf-stage-line",
      "vf-slope",
    ]) {
      if (!mapHasLayer(map, id)) continue;
      if (beforeLabels && beforeLabels !== id) map.moveLayer(id, beforeLabels);
      else map.moveLayer(id);
    }
  } catch {
    /* style mid-teardown */
  }
}

/**
 * Wait until the GeoJSON route has been ingested by the MapLibre worker and
 * (when possible) appears in the rendered feature index. Hides the
 * markers-only / blurry-NE2 race under heavy DEM+vector tile load.
 *
 * Under Chrome `--virtual-time-budget` / CDP `advance`, `setTimeout` fires in
 * virtual time before the GeoJSON *worker thread* (real time) finishes tiling.
 * Arming a fail clock on main-thread `serialize().data` alone therefore
 * resolves false while the worker is still catching up — which is exactly the
 * desktop follow@1440 marker-only failure. Only start the fail clock once
 * `isSourceLoaded("vf-route")` (worker ack). Keep kicking; never use an
 * absolute VT ceiling that can beat the worker.
 */
export function waitForRoutePaint(map: MapLibreMap, timeoutMs = 10000): Promise<boolean> {
  return new Promise((resolve) => {
    if (!mapStyleAlive(map)) {
      resolve(false);
      return;
    }
    let settled = false;
    let onIdle: (() => void) | null = null;
    let kicks = 0;
    let workerAcked = false;
    let failTimer: ReturnType<typeof window.setTimeout> | null = null;
    let wallWorker: Worker | null = null;

    const sourceHasData = (): boolean => {
      try {
        const data = (map.getSource("vf-route") as GeoJSONSource | undefined)?.serialize?.()?.data as
          | { features?: unknown[] }
          | undefined;
        return Boolean(data && Array.isArray(data.features) && data.features.length > 0);
      } catch {
        return false;
      }
    };

    const sourceWorkerLoaded = (): boolean => {
      try {
        if (!sourceHasData()) return false;
        // isSourceLoaded is the worker handshake; serialize().data alone is not.
        if (typeof map.isSourceLoaded === "function" && map.isSourceLoaded("vf-route")) return true;
        return map.querySourceFeatures("vf-route").length > 0;
      } catch {
        return false;
      }
    };

    const kickGeoJson = (): void => {
      if (!mapStyleAlive(map)) return;
      kicks += 1;
      try {
        const src = map.getSource("vf-route") as GeoJSONSource | undefined;
        const data = src?.serialize?.()?.data;
        if (src && data) {
          src.setData(data as GeoJSON.FeatureCollection);
          map.triggerRepaint?.();
        }
      } catch {
        /* ignore */
      }
    };

    const probe = (): boolean => {
      try {
        if (!map.getLayer("vf-route-line")) return false;
        // Worker ingestion — querySourceFeatures is 0 until GeoJSON is tiled.
        if (map.querySourceFeatures("vf-route").length > 0) return true;
        const wrap = map.getContainer();
        const W = wrap.clientWidth;
        const H = wrap.clientHeight;
        if (W > 8 && H > 8) {
          if (
            map.queryRenderedFeatures(
              [
                [2, 2],
                [Math.max(3, W - 2), Math.max(3, H - 2)],
              ],
              { layers: ["vf-route-line", "vf-route-halo"] },
            ).length > 0
          ) {
            return true;
          }
        }
      } catch {
        /* ignore */
      }
      return false;
    };

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (failTimer != null) window.clearTimeout(failTimer);
      try {
        wallWorker?.terminate();
      } catch {
        /* ignore */
      }
      wallWorker = null;
      if (onIdle) {
        try {
          map.off("idle", onIdle);
          map.off("data", onIdle);
          map.off("sourcedata", onIdle);
          map.off("render", onIdle);
        } catch {
          /* ignore */
        }
      }
      // Deterministic QA/screenshot signal — prefer this over fixed VT budgets.
      try {
        const host = map.getContainer();
        host.dataset.routePaint = ok ? "ready" : "failed";
        const shell =
          host.closest<HTMLElement>("#follow-map, #map-canvas-wrap, #stage-map-wrap, #map-wrap") ||
          host;
        shell.dataset.routePaint = ok ? "ready" : "failed";
      } catch {
        /* map mid-teardown */
      }
      resolve(ok);
    };

    const armFailClock = (): void => {
      // Only after the worker acks — never on main-thread data alone.
      if (failTimer != null || !workerAcked) return;
      failTimer = window.setTimeout(() => finish(probe()), timeoutMs);
    };

    onIdle = () => {
      if (probe()) {
        finish(true);
        return;
      }
      if (sourceHasData() && kicks < 64) kickGeoJson();
      if (sourceWorkerLoaded()) {
        workerAcked = true;
        armFailClock();
      }
    };

    if (probe()) {
      finish(true);
      return;
    }
    kickGeoJson();
    try {
      map.on("idle", onIdle);
      map.on("data", onIdle);
      map.on("sourcedata", onIdle);
      map.on("render", onIdle);
    } catch {
      /* ignore */
    }
    const tick = (): void => {
      if (settled) return;
      if (probe()) {
        finish(true);
        return;
      }
      if (sourceHasData() && kicks < 64) kickGeoJson();
      if (sourceWorkerLoaded()) {
        workerAcked = true;
        armFailClock();
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    // Staggered kicks — more than before so desktop VT can still land the line.
    for (const ms of [200, 500, 1000, 2000, 4000, 8000, 12000, 20000]) {
      window.setTimeout(() => {
        if (!settled) kickGeoJson();
      }, ms);
    }
    // Wall-clock ceiling via a Worker timer (workers are NOT virtual-time
    // gated). A main-thread setTimeout under CDP `advance` fires in a few ms
    // of wall time and beats the GeoJSON worker; this must not.
    try {
      const wallMs = Math.max(timeoutMs * 3, 45000);
      const blob = new Blob(
        [`setTimeout(() => postMessage("vf-route-paint-wall"), ${wallMs});`],
        { type: "application/javascript" },
      );
      const url = URL.createObjectURL(blob);
      wallWorker = new Worker(url);
      URL.revokeObjectURL(url);
      wallWorker.onmessage = () => finish(probe());
    } catch {
      // Worker unavailable — last-resort main-thread ceiling (VT-sensitive).
      window.setTimeout(() => finish(probe()), Math.max(timeoutMs * 3, 45000));
    }
    map.once("remove", () => finish(false));
  });
}

/** Insert region fills under labels + the route so pins and the path stay sharp. */
function regionLayerBeforeId(map: MapLibreMap): string | undefined {
  // Do NOT return "hillshade" — regions inserted before DEM sit under relief and vanish.
  return firstLabelLayerId(map);
}

export function setRegionEmphasis(map: MapLibreMap, selectedId: string | null): void {
  if (!mapStyleAlive(map) || !mapHasLayer(map, REGION_FILL_LAYER)) return;
  try {
    map.setPaintProperty(REGION_FILL_LAYER, "fill-opacity", regionFillOpacity(selectedId));
    if (mapHasLayer(map, REGION_LINE_LAYER)) {
      map.setPaintProperty(REGION_LINE_LAYER, "line-opacity", regionLineOpacity(selectedId));
      map.setPaintProperty(REGION_LINE_LAYER, "line-width", regionLineWidth(selectedId));
    }
  } catch {
    /* style mid-switch or map removed */
  }
}

export async function addRegionLayers(
  map: MapLibreMap,
  geojsonUrl = dataUrl("data/geojson/regions.geojson"),
  selectedId: string | null = null,
): Promise<GeoJSON.FeatureCollection | null> {
  const data = await fetchJsonOrNull<GeoJSON.FeatureCollection>(geojsonUrl);
  if (!data || !mapStyleAlive(map)) return data;
  const fillColor = regionColorExpression();
  const before = regionLayerBeforeId(map);
  try {
    if (map.getSource(REGION_SOURCE)) {
      (map.getSource(REGION_SOURCE) as GeoJSONSource).setData(data);
    } else {
      map.addSource(REGION_SOURCE, { type: "geojson", data });
    }
    if (!map.getLayer(REGION_FILL_LAYER)) {
      map.addLayer(
        {
          id: REGION_FILL_LAYER,
          type: "fill",
          source: REGION_SOURCE,
          paint: {
            "fill-color": fillColor as never,
            "fill-opacity": regionFillOpacity(selectedId) as never,
            "fill-antialias": true,
          },
        },
        before,
      );
    }
    if (!map.getLayer(REGION_LINE_LAYER)) {
      map.addLayer(
        {
          id: REGION_LINE_LAYER,
          type: "line",
          source: REGION_SOURCE,
          layout: { "line-join": "round", "line-cap": "round" },
          paint: {
            "line-color": fillColor as never,
            "line-opacity": regionLineOpacity(selectedId) as never,
            "line-width": regionLineWidth(selectedId) as never,
          },
        },
        before,
      );
    } else {
      setRegionEmphasis(map, selectedId);
    }
    ensureMapOverlayOrder(map);
  } catch {
    /* map torn down mid-apply */
  }
  return data;
}

export function featureHasElevations(feature: GeoJSON.Feature | null | undefined): boolean {
  const elevs = feature?.properties?.elevations;
  return Array.isArray(elevs) && elevs.length > 1;
}

function slopeFeaturesFromTrack(feature: GeoJSON.Feature): GeoJSON.Feature[] {
  if (feature.geometry?.type !== "LineString") return [];
  const elevs = (feature.properties?.elevations as number[]) || [];
  if (elevs.length < 2) return [];
  // sampleEvery=1 keeps short steep pitches (Alpine pitches vanish if over-smoothed)
  return slopeSegments(feature.geometry.coordinates, elevs, 1).features;
}

function markSlopeHost(map: MapLibreMap, fc: GeoJSON.FeatureCollection): void {
  let ge9 = 0;
  let ge13 = 0;
  let gentle = 0;
  let moderate = 0;
  let steep = 0;
  for (const feat of fc.features) {
    const abs = Math.abs(Number(feat.properties?.slope) || 0);
    if (abs < 6) gentle += 1;
    else if (abs < 13) moderate += 1;
    else steep += 1;
    if (abs >= 9) ge9 += 1;
    if (abs >= 13) ge13 += 1;
  }
  try {
    // Prefer #map-layout over #map-canvas-wrap so SPA/QA that query layout
    // (or #map.closest("#map-layout")) still see data-slope=ready.
    const host =
      map
        .getContainer()
        .closest(
          "#stage-map-wrap, #map-layout, #map-canvas-wrap, #map-wrap, #planner-map-wrap, .stage-map, .map-shell",
        ) || map.getContainer();
    if (host instanceof HTMLElement) {
      host.dataset.slope = "ready";
      host.dataset.slopeSegments = String(fc.features.length);
      host.dataset.slopeGe9 = String(ge9);
      host.dataset.slopeGe13 = String(ge13);
      host.dataset.slopeGentle = String(gentle);
      host.dataset.slopeModerate = String(moderate);
      host.dataset.slopeSteep = String(steep);
    }
  } catch {
    /* map gone */
  }
}

/** Apply (or refresh) the grade-coloured overlay and keep it above navy lines. */
function applySlopeFeatureCollection(map: MapLibreMap, fc: GeoJSON.FeatureCollection): boolean {
  if (!fc.features.length || !mapStyleAlive(map)) return false;
  try {
    const before = firstLabelLayerId(map);
    if (map.getSource("vf-slope")) {
      (map.getSource("vf-slope") as GeoJSONSource).setData(fc);
      if (mapHasLayer(map, "vf-slope")) {
        map.setPaintProperty("vf-slope", "line-color", slopeColorExpression());
        map.setPaintProperty("vf-slope", "line-width", 5.5);
        map.setPaintProperty("vf-slope", "line-opacity", 0.95);
      }
    } else {
      map.addSource("vf-slope", { type: "geojson", data: fc });
      map.addLayer(
        {
          id: "vf-slope",
          type: "line",
          source: "vf-slope",
          paint: {
            "line-color": slopeColorExpression(),
            "line-width": 5.5,
            "line-opacity": 0.95,
          },
          layout: { "line-join": "round", "line-cap": "round" },
        },
        before,
      );
    }
    // Re-assert stack after every apply — hillshade / region inserts reorder layers.
    ensureMapOverlayOrder(map);
    markSlopeHost(map, fc);
    return true;
  } catch {
    return false;
  }
}

export async function addSlopeRoute(
  map: MapLibreMap,
  feature: GeoJSON.Feature,
): Promise<boolean> {
  const features = slopeFeaturesFromTrack(feature);
  if (!features.length) return false;
  return applySlopeFeatureCollection(map, { type: "FeatureCollection", features });
}

/** Colour one or more stage tracks (planner multi-stage selection). */
export async function addSlopeRoutes(
  map: MapLibreMap,
  tracks: GeoJSON.Feature[],
): Promise<boolean> {
  const features: GeoJSON.Feature[] = [];
  for (const track of tracks) {
    features.push(...slopeFeaturesFromTrack(track));
  }
  if (!features.length) return false;
  return applySlopeFeatureCollection(map, { type: "FeatureCollection", features });
}

/** Re-stack + re-paint slope after deferred hillshade / style churn. */
export function reassertSlopeOverlay(map: MapLibreMap): void {
  if (!mapStyleAlive(map) || !mapHasLayer(map, "vf-slope")) return;
  try {
    map.setPaintProperty("vf-slope", "line-color", slopeColorExpression());
    map.setPaintProperty("vf-slope", "line-opacity", 0.95);
    ensureMapOverlayOrder(map);
  } catch {
    /* style mid-teardown */
  }
}

export function removeSlopeRoute(map: MapLibreMap): void {
  if (!mapStyleAlive(map)) return;
  try {
    if (map.getLayer("vf-slope")) map.removeLayer("vf-slope");
    if (map.getSource("vf-slope")) map.removeSource("vf-slope");
    const host =
      map
        .getContainer()
        .closest(
          "#stage-map-wrap, #map-layout, #map-canvas-wrap, #map-wrap, #planner-map-wrap, .stage-map, .map-shell",
        ) || map.getContainer();
    if (host instanceof HTMLElement) {
      delete host.dataset.slope;
      delete host.dataset.slopeSegments;
      delete host.dataset.slopeGe9;
      delete host.dataset.slopeGe13;
      delete host.dataset.slopeGentle;
      delete host.dataset.slopeModerate;
      delete host.dataset.slopeSteep;
    }
  } catch {
    /* map gone */
  }
}

export function addStageFeature(
  map: MapLibreMap,
  feature: GeoJSON.Feature,
  colors: { line?: string; halo?: string } = {},
): void {
  const fc: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [feature] };
  const line = colors.line ?? ROUTE_COLOR;
  const halo = colors.halo ?? ROUTE_HALO;
  // Stage geojson can resolve after navigation destroyed the map.
  if (!mapStyleAlive(map)) return;

  try {
    if (map.getSource("vf-stage")) {
      (map.getSource("vf-stage") as GeoJSONSource).setData(fc);
    } else {
      map.addSource("vf-stage", { type: "geojson", data: fc });
      map.addLayer({
        id: "vf-stage-halo",
        type: "line",
        source: "vf-stage",
        paint: { "line-color": halo, "line-width": 8, "line-opacity": 0.55 },
        layout: { "line-join": "round", "line-cap": "round" },
      });
      map.addLayer({
        id: "vf-stage-line",
        type: "line",
        source: "vf-stage",
        paint: { "line-color": line, "line-width": 4 },
        layout: { "line-join": "round", "line-cap": "round" },
      });
    }
  } catch {
    /* style torn down mid-apply */
  }
}

export async function addSingleStageTrack(
  map: MapLibreMap,
  stageId: string,
  colors: { line?: string; halo?: string } = {},
): Promise<GeoJSON.Feature | null> {
  const url = dataUrl(`data/geojson/stage-${stageId}.geojson`);
  const feature = await fetchJsonOrNull<GeoJSON.Feature>(url);
  if (!feature) return null;
  addStageFeature(map, feature, colors);
  return feature;
}

export function fitToFeature(
  map: MapLibreMap,
  feature: GeoJSON.Feature,
  pad = 48,
  fly = false,
  maxZoom = 11,
): void {
  const bounds = new LngLatBounds();
  const geom = feature.geometry;
  if (geom.type === "LineString") {
    for (const c of geom.coordinates) bounds.extend(c as [number, number]);
  } else if (geom.type === "Point") {
    bounds.extend(geom.coordinates as [number, number]);
  }
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds as LngLatBoundsLike, {
      padding: pad,
      // Cap 1–2 levels below the old z13 so stage focus keeps surrounding context.
      maxZoom,
      duration: fly ? 1100 : 0,
    });
  }
}

export function fitToCollection(
  map: MapLibreMap,
  fc: GeoJSON.FeatureCollection,
  pad = 40,
  fly = false,
): void {
  const bounds = new LngLatBounds();
  for (const f of fc.features) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === "LineString") {
      for (const c of g.coordinates) bounds.extend(c as [number, number]);
    } else if (g.type === "Point") {
      bounds.extend(g.coordinates as [number, number]);
    }
  }
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds as LngLatBoundsLike, {
      padding: pad,
      duration: fly ? 700 : 0,
      maxZoom: 12,
    });
  }
}

export function flyToStage(map: MapLibreMap, stage: Stage, zoom = 11): void {
  map.flyTo({
    center: [stage.lon, stage.lat],
    zoom,
    speed: 0.85,
    curve: 1.4,
    essential: true,
  });
}

export function createStageMarker(
  stage: Stage,
  onClick?: (stage: Stage) => void,
  className = "",
): Marker {
  // Root is a positioned group so the stay-occlusion badge can be a real <button>
  // sibling (nested interactive content inside one <button> is invalid HTML).
  const el = document.createElement("div");
  const kindClass = stage.rest
    ? isArrivalDay(stage)
      ? " is-arrival"
      : " is-rest"
    : "";
  el.className = `vf-marker${kindClass}${className ? ` ${className}` : ""}`;
  el.setAttribute("data-stage-id", String(stage.id));
  el.setAttribute("role", "group");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "vf-marker__btn";
  btn.setAttribute("aria-label", `${stage.title}, ${stage.date}`);
  const pin = document.createElement("span");
  pin.className = "vf-marker__pin";
  pin.textContent = stageBadgeText(stage);
  btn.appendChild(pin);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick?.(stage);
  });
  el.appendChild(btn);
  return new Marker({ element: el, anchor: "center" }).setLngLat([stage.lon, stage.lat]);
}

export type MilestonePlacement = "stack" | "start" | "end";

export function createMilestoneMarker(
  label: string,
  lat: number,
  lon: number,
  onClick?: () => void,
  placement: MilestonePlacement = "stack",
): Marker {
  const el = document.createElement("button");
  el.type = "button";
  el.className =
    placement === "stack" ? "vf-milestone" : `vf-milestone vf-milestone--home vf-milestone--${placement}`;
  el.setAttribute("aria-label", label);
  el.innerHTML = `<span class="vf-milestone__dot"></span><span class="vf-milestone__label">${label}</span>`;
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick?.();
  });
  // Home start/end pins sit on the route point; labels are offset via CSS.
  const anchor = placement === "stack" ? "bottom" : "center";
  return new Marker({ element: el, anchor }).setLngLat([lon, lat]);
}

/** Tiny dots along the route at overview zoom (non-interactive). */
export function createStageDot(stage: Stage): Marker {
  const el = document.createElement("div");
  el.className = "vf-stage-dot";
  el.setAttribute("aria-hidden", "true");
  return new Marker({ element: el, anchor: "center" }).setLngLat([stage.lon, stage.lat]);
}

export type MarkerMode = "overview" | "detail";

export class ProgressiveMarkers {
  private stageMarkers: Marker[] = [];
  private stages: Stage[] = [];
  private milestoneMarkers: Marker[] = [];
  private stageDots: Marker[] = [];
  private mode: MarkerMode = "overview";
  private forceDetail = false;
  private activeStageId: string | null = null;
  private onSync: (() => void) | null = null;
  private zoomRaf = 0;
  private readonly scheduleZoomFrame = (): void => {
    if (this.zoomRaf) return;
    this.zoomRaf = requestAnimationFrame(this.onZoomFrame);
  };
  private readonly onZoomFrame = (): void => {
    this.zoomRaf = 0;
    const next = this.desired();
    if (next !== this.mode) this.sync();
    else if (next === "detail") this.applyZoomStyle();
  };
  private readonly onZoomEnd = (): void => {
    this.sync();
  };

  constructor(
    private map: MapLibreMap,
    stages: Stage[],
    milestones: { label: string; lat: number; lon: number; onClick?: () => void }[],
    onStageClick?: (stage: Stage) => void,
    options?: { onSync?: () => void },
  ) {
    this.stages = stages;
    this.onSync = options?.onSync ?? null;
    this.stageMarkers = stages.map((s) => createStageMarker(s, onStageClick));
    this.stageDots = stages.filter((s) => !s.rest).map((s) => createStageDot(s));
    this.milestoneMarkers = milestones.map((m) =>
      createMilestoneMarker(m.label, m.lat, m.lon, m.onClick),
    );
    this.map.on("zoom", this.scheduleZoomFrame);
    this.map.on("zoomend", this.onZoomEnd);
    this.sync();
  }

  setForceDetail(force: boolean): void {
    this.forceDetail = force;
    this.sync();
  }

  /** Highlight the focused stage pin (slightly larger + always numbered). */
  setActiveStageId(id: string | null): void {
    this.activeStageId = id == null ? null : String(id);
    if (this.mode === "detail") this.applyZoomStyle();
  }

  setOnSync(cb: (() => void) | null): void {
    this.onSync = cb;
  }

  /** Visible numbered stage pins (detail mode only) for stay-occlusion checks. */
  getVisibleStagePins(): { id: string; lon: number; lat: number; element: HTMLElement }[] {
    if (this.desired() !== "detail") return [];
    return this.stages.map((s, i) => ({
      id: String(s.id),
      lon: s.lon,
      lat: s.lat,
      element: this.stageMarkers[i].getElement(),
    }));
  }

  /** Re-append detail stage pins so they stack above later-added stay markers. */
  elevateDetailMarkers(): void {
    if (this.desired() !== "detail") return;
    this.stageMarkers.forEach((m) => m.addTo(this.map));
    this.applyZoomStyle();
  }

  private desired(): MarkerMode {
    if (this.forceDetail) return "detail";
    return this.map.getZoom() >= 8.5 ? "detail" : "overview";
  }

  /** Transform-only zoom styling — no layout writes. */
  private applyZoomStyle(): void {
    let zoom = 9;
    try {
      zoom = this.map.getZoom();
    } catch {
      return;
    }
    const baseScale = stageMarkerScaleForZoom(zoom);
    for (let i = 0; i < this.stageMarkers.length; i += 1) {
      const stage = this.stages[i];
      const id = String(stage.id);
      const el = this.stageMarkers[i].getElement();
      const isActive = this.activeStageId === id;
      const scale = isActive ? Math.max(baseScale * 1.15, 0.32) : baseScale;
      const showLabel = stageMarkerShowsLabel(zoom, id, isActive);
      el.style.setProperty("--vf-marker-scale", scale.toFixed(4));
      el.classList.toggle("is-active", isActive);
      el.classList.toggle("is-dot", !showLabel);
      el.dataset.markerScale = scale.toFixed(4);
    }
  }

  sync(): void {
    const next = this.desired();
    const modeChanged = next !== this.mode;
    this.mode = next;
    if (modeChanged) {
      if (next === "overview") {
        this.stageMarkers.forEach((m) => m.remove());
        this.milestoneMarkers.forEach((m) => m.addTo(this.map));
        this.stageDots.forEach((m) => m.addTo(this.map));
      } else {
        this.milestoneMarkers.forEach((m) => m.remove());
        this.stageDots.forEach((m) => m.remove());
        this.stageMarkers.forEach((m) => m.addTo(this.map));
      }
      this.onSync?.();
    } else if (next === "detail") {
      // Force-detail can turn on while already in detail — ensure pins are mounted.
      this.stageMarkers.forEach((m) => {
        if (!m.getElement().isConnected) m.addTo(this.map);
      });
    }
    if (next === "detail") this.applyZoomStyle();
  }

  destroy(): void {
    this.onSync = null;
    if (this.zoomRaf) {
      cancelAnimationFrame(this.zoomRaf);
      this.zoomRaf = 0;
    }
    this.map.off("zoom", this.scheduleZoomFrame);
    this.map.off("zoomend", this.onZoomEnd);
    [...this.stageMarkers, ...this.milestoneMarkers, ...this.stageDots].forEach((m) => m.remove());
  }
}

/** Safe layer probe — never throw when style was removed / map destroyed. */
export function mapHasLayer(map: MapLibreMap, id: string): boolean {
  try {
    if (!map || !map.getStyle?.()) return false;
    return Boolean(map.getLayer(id));
  } catch {
    return false;
  }
}

/**
 * Pure helper: replace one overview stage LineString with higher-detail coords
 * (or return overview unchanged). Overview tracks are stride-decimated and can
 * diverge from `stage-*.geojson` by tens/hundreds of metres at bends.
 */
export function alignOverviewFeatureCollection(
  overview: GeoJSON.FeatureCollection,
  replaceId: string | null = null,
  detailed: GeoJSON.Feature | null = null,
): GeoJSON.FeatureCollection {
  if (
    !replaceId ||
    !detailed ||
    detailed.geometry.type !== "LineString" ||
    !Array.isArray(detailed.geometry.coordinates) ||
    detailed.geometry.coordinates.length < 2
  ) {
    return overview;
  }
  const coords = detailed.geometry.coordinates.map(
    (c) => [Number(c[0]), Number(c[1])] as [number, number],
  );
  return {
    type: "FeatureCollection",
    features: overview.features.map((f) => {
      if (String(f.properties?.id ?? "") !== replaceId) return f;
      return {
        ...f,
        geometry: { type: "LineString" as const, coordinates: coords },
      };
    }),
  };
}

/**
 * Push an aligned (or restored) overview FeatureCollection into `vf-route`
 * so halo/line stay concentric with `vf-slope` for the focused stage.
 */
export function setRouteOverviewData(
  map: MapLibreMap,
  overview: GeoJSON.FeatureCollection,
  replaceId: string | null = null,
  detailed: GeoJSON.Feature | null = null,
): void {
  if (!mapStyleAlive(map)) return;
  let src: GeoJSONSource | undefined;
  try {
    src = map.getSource("vf-route") as GeoJSONSource | undefined;
  } catch {
    return;
  }
  if (!src) return;
  try {
    const aligned = alignOverviewFeatureCollection(overview, replaceId, detailed);
    src.setData(aligned);
    const host =
      map
        .getContainer()
        .closest(
          "#stage-map-wrap, #map-layout, #map-canvas-wrap, #map-wrap, #planner-map-wrap, .stage-map, .map-shell",
        ) || map.getContainer();
    if (host instanceof HTMLElement) {
      if (replaceId && detailed?.geometry?.type === "LineString") {
        host.dataset.overviewAligned = replaceId;
        const feat = aligned.features.find((f) => String(f.properties?.id ?? "") === replaceId);
        const n =
          feat?.geometry?.type === "LineString" ? feat.geometry.coordinates.length : 0;
        host.dataset.overviewAlignedPts = String(n);
      } else {
        delete host.dataset.overviewAligned;
        delete host.dataset.overviewAlignedPts;
      }
    }
  } catch {
    /* style torn down mid-apply */
  }
}

/** Hide overview halo+line (Alpine full-route slope uses a different geometry). */
export function concealOverviewRoute(map: MapLibreMap): void {
  if (!mapHasLayer(map, "vf-route-line")) return;
  try {
    map.setPaintProperty("vf-route-line", "line-opacity", 0);
    if (mapHasLayer(map, "vf-route-halo")) {
      map.setPaintProperty("vf-route-halo", "line-opacity", 0);
    }
  } catch {
    /* style mid-switch or map removed */
  }
}

export function highlightStageLine(map: MapLibreMap, stageId: string | null): void {
  if (!mapHasLayer(map, "vf-route-line")) return;
  try {
    if (!stageId) {
      map.setPaintProperty("vf-route-line", "line-opacity", 0.95);
      map.setPaintProperty("vf-route-line", "line-width", 3.5);
      map.setPaintProperty("vf-route-line", "line-color", "#062038");
      if (mapHasLayer(map, "vf-route-halo")) map.setPaintProperty("vf-route-halo", "line-opacity", 0.55);
      return;
    }
    // Selected stage: gold; others dimmed navy.
    map.setPaintProperty("vf-route-line", "line-color", [
      "case",
      ["==", ["get", "id"], stageId],
      "#c7ad73",
      "#062038",
    ]);
    map.setPaintProperty("vf-route-line", "line-opacity", [
      "case",
      ["==", ["get", "id"], stageId],
      1,
      0.22,
    ]);
    map.setPaintProperty("vf-route-line", "line-width", [
      "case",
      ["==", ["get", "id"], stageId],
      5.5,
      2.2,
    ]);
    // Dim halo for non-focused stages so simplified chords don't read as a
    // second track beside the detailed slope/line of the selection.
    if (mapHasLayer(map, "vf-route-halo")) {
      map.setPaintProperty("vf-route-halo", "line-opacity", [
        "case",
        ["==", ["get", "id"], stageId],
        0.55,
        0.12,
      ]);
    }
  } catch {
    /* style mid-switch or map removed */
  }
}

export function highlightRegionStages(map: MapLibreMap, stageIds: string[]): void {
  if (!mapHasLayer(map, "vf-route-line")) return;
  try {
    if (!stageIds.length) {
      highlightStageLine(map, null);
      return;
    }
    map.setPaintProperty("vf-route-line", "line-opacity", [
      "case",
      ["in", ["get", "id"], ["literal", stageIds]],
      1,
      0.15,
    ]);
    map.setPaintProperty("vf-route-line", "line-width", [
      "case",
      ["in", ["get", "id"], ["literal", stageIds]],
      5,
      2,
    ]);
  } catch {
    /* style mid-switch or map removed */
  }
}

export function pointAlongTrack(
  feature: GeoJSON.Feature,
  distanceKm: number,
): [number, number] | null {
  const props = feature.properties || {};
  const distances = (props.distances_m as number[]) || [];
  const geom = feature.geometry;
  if (geom.type !== "LineString" || !distances.length) return null;
  const target = distanceKm * 1000;
  let i = 0;
  while (i < distances.length - 1 && distances[i] < target) i += 1;
  const c = geom.coordinates[Math.min(i, geom.coordinates.length - 1)];
  return [c[0], c[1]];
}

export function enableLocate(map: MapLibreMap, button: HTMLButtonElement): void {
  button.addEventListener("click", () => {
    if (!navigator.geolocation) {
      button.title = "Geolocation not available";
      return;
    }
    button.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { longitude, latitude } = pos.coords;
        map.flyTo({ center: [longitude, latitude], zoom: 12 });
        new Marker({ color: "#1a2433" })
          .setLngLat([longitude, latitude])
          .setPopup(new Popup().setText("Your location"))
          .addTo(map);
        button.disabled = false;
      },
      () => {
        button.disabled = false;
        button.title = "Could not get location";
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });
}
