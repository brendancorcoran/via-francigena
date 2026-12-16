import "../styles/base.css";
import "../styles/map.css";
import "../styles/route-section-tabs.css";
import { routeSectionTabsHTML } from "../lib/route-section-tabs";
import { destroyAllMaps } from "../runtime/map-registry";
import { loadStageFeature as storeLoadStageFeature } from "../spa/store";
import type { ViewModule, ViewContext } from "../spa/types";
import { routeTemplate } from "./templates/route";
import { formatShortDate, getStages } from "../lib/stages";
import {
  REGIONS,
  formatRegionDateRange,
  regionForStage,
  regionGroupSummary,
  regionView,
} from "../lib/regions";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import type { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import type { MapExpandControl } from "../lib/map-app";
import { clearMapExpandedLock } from "../lib/map-expand-lock";
import { iconChevronRight, iconMapPin } from "../lib/map-icons";
import {
  buildRegionElevationProfile,
  computeLocalElevScale,
  computeSharedElevScale,
  renderRegionElevationStrip,
  type SharedElevScale,
} from "../lib/region-elevation";
import { wireSlopeLegend } from "../lib/slope-legend";

const ELEV_EXPANDED_KEY = "vf.route.elevExpanded";
/** Mobile map-overlay elev preference (separate so desktop “on” does not force mobile on). */
const MAP_ELEV_EXPANDED_KEY = "vf.route.mapElevOn";
/** Cached pilgrimage-wide elev domain for the All-route elev strip. */
let sharedElevScale: SharedElevScale | null = null;

let listEl!: HTMLUListElement;
let layoutEl!: HTMLElement;
let slopeLegend: HTMLElement | null = null;
let unwireSlopeLegend: (() => void) | null = null;
let regionElevEl: HTMLElement | null = null;
let mapElevStripEl: HTMLElement | null = null;
let elevToggleBtn: HTMLButtonElement | null = null;
let mapElevToggleBtn: HTMLButtonElement | null = null;
let mapControlsFab: HTMLButtonElement | null = null;
let mapWholeRouteBtn: HTMLButtonElement | null = null;
let mapRegionLabelEl: HTMLElement | null = null;
let mapCanvasWrapEl: HTMLElement | null = null;
let qInput!: HTMLInputElement;
let typeSelect!: HTMLSelectElement;
let diffSelect!: HTMLSelectElement;
let regionPills!: HTMLElement;
let regionPillsScroller: HTMLElement | null = null;
let regionPillsPrev: HTMLButtonElement | null = null;
let regionPillsNext: HTMLButtonElement | null = null;
let unwireRegionPillsScroll: (() => void) | null = null;
let unwireMapStickyTop: (() => void) | null = null;
let mapLoadingEl: HTMLElement | null = null;
let resizeHandler: (() => void) | null = null;
let stickyTopRaf: number | null = null;
let stickyTopScrollHandler: (() => void) | null = null;
let viewAbort: AbortController | null = null;
let goFn: ViewContext["go"] | null = null;
let replaceUrlFn: ViewContext["replaceUrl"] | null = null;
/** Whether the top elevation strip is expanded (user preference / default). */
let elevStripExpanded = true;
/** Last viewport bucket for elev-host switching (mobile ≤959 vs desktop). */
let lastElevHostMobile: boolean | null = null;

/** Mobile Interactive map layout (sticky map + accordion). Desktop unchanged at ≥960px. */
function isMobileRouteLayout(): boolean {
  return window.matchMedia("(max-width: 959px)").matches;
}

function bindDom(): void {
  listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
  layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
  slopeLegend = document.querySelector<HTMLElement>("#slope-legend");
  unwireSlopeLegend?.();
  unwireSlopeLegend = wireSlopeLegend(slopeLegend);
  regionElevEl = document.querySelector<HTMLElement>("#region-elev");
  mapElevStripEl = document.querySelector<HTMLElement>("#map-elev-strip");
  elevToggleBtn = document.querySelector<HTMLButtonElement>("#elev-toggle");
  mapElevToggleBtn = document.querySelector<HTMLButtonElement>("#map-elev-toggle");
  mapControlsFab = document.querySelector<HTMLButtonElement>("#map-controls-fab");
  mapWholeRouteBtn = document.querySelector<HTMLButtonElement>("#map-whole-route");
  mapRegionLabelEl = document.querySelector<HTMLElement>("#map-region-label");
  mapCanvasWrapEl = document.querySelector<HTMLElement>("#map-canvas-wrap");
  qInput = document.querySelector<HTMLInputElement>("#filter-q")!;
  typeSelect = document.querySelector<HTMLSelectElement>("#filter-type")!;
  diffSelect = document.querySelector<HTMLSelectElement>("#filter-difficulty")!;
  regionPills = document.querySelector<HTMLElement>("#region-pills")!;
  regionPillsScroller = document.querySelector<HTMLElement>("#region-pills-scroller");
  regionPillsPrev = document.querySelector<HTMLButtonElement>("#region-pills-prev");
  regionPillsNext = document.querySelector<HTMLButtonElement>("#region-pills-next");
  mapLoadingEl = document.querySelector<HTMLElement>("#map-loading");
}

/** Active elev strip host: map overlay on mobile, panel strip on desktop. */
function activeElevHost(): HTMLElement | null {
  return isMobileRouteLayout() ? mapElevStripEl : regionElevEl;
}

function inactiveElevHost(): HTMLElement | null {
  return isMobileRouteLayout() ? regionElevEl : mapElevStripEl;
}

function clearElevHostShell(el: HTMLElement | null): void {
  if (!el) return;
  el.hidden = true;
  el.classList.remove("is-expanded");
  el.classList.add("is-collapsed");
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = "";
}

/** Fit padding when framing a region — ≥6% of the shorter map side on mobile. */
function regionFitPadding(): number {
  if (!isMobileRouteLayout()) return 56;
  const wrap = mapCanvasWrapEl ?? document.querySelector<HTMLElement>("#map-canvas-wrap");
  if (!wrap) return 56;
  return Math.max(40, Math.round(0.06 * Math.min(wrap.clientWidth, wrap.clientHeight)));
}

function scheduleMapLayoutInvalidate(): void {
  requestAnimationFrame(() => {
    fitMapLayoutToViewport();
    // Sticky 55vh map + elev strip / tools can settle a frame later.
    setTimeout(() => fitMapLayoutToViewport(), 120);
  });
}

/**
 * Keep the sticky map flush under the visible site header — or at the
 * viewport top when the header has scrolled away (its sticky containing
 * block is only #app-chrome-header, so it does not stay pinned).
 */
function syncMapStickyTop(): void {
  if (!isMobileRouteLayout()) {
    document.documentElement.style.removeProperty("--map-sticky-top");
    return;
  }
  const header = document.querySelector<HTMLElement>(".site-header");
  const bottom = header ? header.getBoundingClientRect().bottom : 0;
  const top = Math.max(0, Math.round(bottom));
  document.documentElement.style.setProperty("--map-sticky-top", `${top}px`);
}

function scheduleSyncMapStickyTop(): void {
  if (stickyTopRaf != null) return;
  stickyTopRaf = requestAnimationFrame(() => {
    stickyTopRaf = null;
    syncMapStickyTop();
  });
}

function wireMapStickyTop(): () => void {
  syncMapStickyTop();
  const onScroll = (): void => scheduleSyncMapStickyTop();
  stickyTopScrollHandler = onScroll;
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  window.addEventListener("orientationchange", onScroll);
  return () => {
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
    window.removeEventListener("orientationchange", onScroll);
    if (stickyTopScrollHandler === onScroll) stickyTopScrollHandler = null;
    if (stickyTopRaf != null) {
      cancelAnimationFrame(stickyTopRaf);
      stickyTopRaf = null;
    }
    document.documentElement.style.removeProperty("--map-sticky-top");
  };
}

function syncMobileMapChrome(): void {
  const mobile = isMobileRouteLayout();
  if (mapControlsFab) {
    mapControlsFab.hidden = !mobile;
    if (!mobile) {
      mapControlsFab.setAttribute("aria-expanded", "false");
      mapCanvasWrapEl?.classList.remove("is-map-tools-open");
    }
  }
  if (mapWholeRouteBtn) mapWholeRouteBtn.hidden = !mobile;
  if (mapElevToggleBtn) mapElevToggleBtn.hidden = !mobile;
}

function updateMapRegionLabel(): void {
  if (!mapRegionLabelEl) return;
  if (!isMobileRouteLayout() || !activeRegion) {
    mapRegionLabelEl.hidden = true;
    mapRegionLabelEl.textContent = "";
    mapCanvasWrapEl?.classList.remove("is-map-region-open");
    return;
  }
  const region = REGIONS.find((r) => r.id === activeRegion);
  if (!region) {
    mapRegionLabelEl.hidden = true;
    mapRegionLabelEl.textContent = "";
    mapCanvasWrapEl?.classList.remove("is-map-region-open");
    return;
  }
  const range = formatRegionDateRange(stagesInActiveRegion(region.id));
  const name = region.short || region.groupLabel;
  mapRegionLabelEl.textContent = range ? `${name} · ${range}` : name;
  mapRegionLabelEl.hidden = false;
  mapCanvasWrapEl?.classList.add("is-map-region-open");
}

/** When crossing the 959px breakpoint, move elev content to the active host. */
function syncElevHostForViewport(): void {
  const mobile = isMobileRouteLayout();
  syncMobileMapChrome();
  updateMapRegionLabel();
  if (lastElevHostMobile === mobile) return;
  lastElevHostMobile = mobile;
  // No stored pref → viewport-aware default (mobile off, desktop on).
  if (readElevExpandedPref() === null) {
    elevStripExpanded = !mobile;
  }
  regionElevDestroy?.();
  regionElevDestroy = null;
  clearElevHostShell(regionElevEl);
  clearElevHostShell(mapElevStripEl);
  syncElevToggleUi();
  if (elevStripExpanded) void updateElevStrip();
}

/** Keep map + RHS elevation dock inside the desktop viewport below chrome/splash.
 *  Never apply fixed heights on narrow/mobile — the stage list must flow above <footer>.
 *  Still invalidate MapLibre size so sticky 55vh / elev-strip layout stays correct. */
function fitMapLayoutToViewport(): void {
  if (!window.matchMedia("(min-width: 960px)").matches) {
    layoutEl.style.removeProperty("height");
    layoutEl.style.removeProperty("max-height");
  } else {
    const top = layoutEl.getBoundingClientRect().top;
    const available = Math.floor(window.innerHeight - top - 4);
    const h = Math.max(420, available);
    layoutEl.style.height = `${h}px`;
    layoutEl.style.maxHeight = `${h}px`;
  }
  // Percentage-sized #map needs an explicit MapLibre resize after layout height changes.
  if (map && mapApp) {
    try {
      mapApp.resizeMapSoon(map);
    } catch {
      try {
        map.resize();
      } catch {
        /* mid-teardown */
      }
    }
  }
}

let stages: Stage[] = [];
let map: MapLibreMap | null = null;
let progressive: {
  setForceDetail: (v: boolean) => void;
  setActiveStageId: (id: string | null) => void;
  elevateDetailMarkers: () => void;
  getVisibleStagePins: () => { id: string; lon: number; lat: number; element: HTMLElement }[];
  setOnSync: (cb: (() => void) | null) => void;
  destroy: () => void;
} | null = null;
let activeId: string | null = null;
let activeRegion: string | null = null;
/** Region ids whose stage groups are collapsed in the All-stages list. */
const collapsedRegions = new Set<string>();
/** Canonical collapse set while search/type/difficulty filters are narrowing the list. */
let collapseBeforeFilter: Set<string> | null = null;
let stageFeatures = new Map<string, GeoJSON.Feature>();
let overviewFc: GeoJSON.FeatureCollection | null = null;
let stagePopup: Popup | null = null;
let mapReady = false;
let mapInitPromise: Promise<void> | null = null;
let MarkerCtor: typeof Marker | null = null;
let PopupCtor: typeof Popup | null = null;
/** Pending deferred map boot — cleared on unmount / eager init. */
let mapBootTimer: ReturnType<typeof setTimeout> | null = null;
/** Last map-control gesture (performance.now()) while settle boot is armed. */
let lastMapBootInteractionMs = 0;
let routeMapExpand: MapExpandControl | null = null;
let mapResizeObserver: ResizeObserver | null = null;
let regionElevDestroy: (() => void) | null = null;
let regionElevMarker: Marker | null = null;
let regionElevGen = 0;
/**
 * Do not kick off MapLibre (~1MB parse + WebGL) the instant the stage list
 * paints. Profile of stress `route→planner ×1` under 4× CPU showed the hop
 * itself (~18ms to `#start-stage`) was fine — the hamburger *toggle tap* took
 * ~400ms because Route map boot still owned the main thread. Repeats were
 * fast once that cold parse had finished. Delay auto-boot so list→Planner
 * navigation stays snappy; deep links / On map / zoom still boot eagerly.
 */
const MAP_BOOT_DELAY_MS = 1600;
const MAP_BOOT_INTERACTION_QUIET_MS = 750;
/** Wall-clock ceiling so #map-loading cannot hang forever (VT / slow WebGL / background tabs). */
const MAP_VEIL_FAILSAFE_MS = 12000;
let mapVeilFailsafeWorker: Worker | null = null;
let mapVeilFailsafeTimer: ReturnType<typeof window.setTimeout> | null = null;

function clearMapVeilFailsafe(): void {
  if (mapVeilFailsafeTimer != null) {
    window.clearTimeout(mapVeilFailsafeTimer);
    mapVeilFailsafeTimer = null;
  }
  if (mapVeilFailsafeWorker) {
    try {
      mapVeilFailsafeWorker.terminate();
    } catch {
      /* ignore */
    }
    mapVeilFailsafeWorker = null;
  }
}

function armMapVeilFailsafe(): void {
  clearMapVeilFailsafe();
  // Workers are not gated by Chrome --virtual-time-budget; main-thread timers are.
  try {
    const blob = new Blob(
      [`setTimeout(() => postMessage("vf-map-veil-failsafe"), ${MAP_VEIL_FAILSAFE_MS});`],
      { type: "application/javascript" },
    );
    const url = URL.createObjectURL(blob);
    mapVeilFailsafeWorker = new Worker(url);
    URL.revokeObjectURL(url);
    mapVeilFailsafeWorker.onmessage = () => hideMapLoading();
  } catch {
    mapVeilFailsafeTimer = window.setTimeout(() => hideMapLoading(), MAP_VEIL_FAILSAFE_MS);
  }
}

function showMapLoading(label = "Loading map…"): void {
  if (!mapLoadingEl) return;
  const text = mapLoadingEl.querySelector(".map-loading__label");
  if (text) text.textContent = label;
  mapLoadingEl.hidden = false;
  mapLoadingEl.classList.remove("is-done");
  mapLoadingEl.setAttribute("aria-busy", "true");
  armMapVeilFailsafe();
}

function hideMapLoading(): void {
  if (!mapLoadingEl) return;
  clearMapVeilFailsafe();
  mapLoadingEl.classList.add("is-done");
  mapLoadingEl.setAttribute("aria-busy", "false");
  // Hide immediately so headless VT screenshots never capture a stuck veil after
  // the canvas has painted; keep a short fade via .is-done opacity when visible.
  mapLoadingEl.hidden = true;
}

/** At most one MapLibre popup on the Route map. */
function closeAllMapPopups(): void {
  stagePopup?.remove();
  stagePopup = null;
}

type MapApp = typeof import("../lib/map-app");
let mapApp: MapApp | null = null;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function matchesFilters(stage: Stage): boolean {
  const q = qInput.value.trim().toLowerCase();
  if (q && !`${stage.title} ${stage.start} ${stage.end} ${stage.id}`.toLowerCase().includes(q)) {
    return false;
  }
  if (typeSelect.value === "walking" && stage.rest) return false;
  if (typeSelect.value === "rest" && !stage.rest) return false;
  if (diffSelect.value !== "all" && stage.difficulty !== diffSelect.value) return false;
  // Region pills control expand/collapse + map focus, not list filtering.
  return true;
}

function filtersNarrowStages(): boolean {
  return (
    qInput.value.trim().length > 0 ||
    typeSelect.value !== "all" ||
    diffSelect.value !== "all"
  );
}

function syncCollapseSnapshot(): void {
  if (collapseBeforeFilter) collapseBeforeFilter = new Set(collapsedRegions);
}

/** Region-pill / accordion selection: expand the chosen region, collapse the others.
 *  null = All: desktop expands every chapter; mobile collapses all (accordion closed). */
function applyRegionCollapseState(regionId: string | null): void {
  if (!regionId) {
    if (isMobileRouteLayout()) {
      collapsedRegions.clear();
      for (const region of REGIONS) collapsedRegions.add(region.id);
    } else {
      collapsedRegions.clear();
    }
  } else {
    collapsedRegions.clear();
    for (const region of REGIONS) {
      if (region.id !== regionId) collapsedRegions.add(region.id);
    }
  }
  syncCollapseSnapshot();
}

function visibleRegionIds(visible: Stage[]): Set<string> {
  const ids = new Set<string>();
  for (const stage of visible) ids.add(regionForStage(stage).id);
  return ids;
}

function setAllVisibleRegionsExpanded(expanded: boolean): void {
  const ids = visibleRegionIds(stages.filter(matchesFilters));
  if (expanded) {
    for (const id of ids) collapsedRegions.delete(id);
  } else {
    for (const id of ids) collapsedRegions.add(id);
  }
  syncCollapseSnapshot();
  renderList();
}

function anyRegionExpanded(): boolean {
  return REGIONS.some((region) => !collapsedRegions.has(region.id));
}

/** On search / type / difficulty changes, expand every region that still has matches. */
function expandRegionsMatchingFilters(): void {
  if (!filtersNarrowStages()) return;
  for (const stage of stages.filter(matchesFilters)) {
    collapsedRegions.delete(regionForStage(stage).id);
  }
}

function updateExpandCollapseToolbar(visibleIds: Set<string>): void {
  const expandBtn = document.querySelector<HTMLButtonElement>("#expand-all-regions");
  const collapseBtn = document.querySelector<HTMLButtonElement>("#collapse-all-regions");
  if (!expandBtn || !collapseBtn) return;
  if (!visibleIds.size) {
    expandBtn.disabled = true;
    collapseBtn.disabled = true;
    return;
  }
  let expandedCount = 0;
  for (const id of visibleIds) {
    if (!collapsedRegions.has(id)) expandedCount += 1;
  }
  expandBtn.disabled = expandedCount === visibleIds.size;
  collapseBtn.disabled = expandedCount === 0;
}

function scrollRegionHeaderIntoView(regionId: string): void {
  // Sticky map already keeps the list under the viewport on mobile — do not jump.
  if (isMobileRouteLayout()) return;
  const header = listEl.querySelector<HTMLElement>(
    `.stage-region-group[data-region="${CSS.escape(regionId)}"] .stage-region-header`,
  );
  header?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/** Keep the tapped region header at the same screen Y after accordion re-render (mobile). */
function anchorRegionHeaderAfterRender(regionId: string, beforeTop: number): void {
  const header = listEl.querySelector<HTMLElement>(
    `.stage-region-group[data-region="${CSS.escape(regionId)}"] .stage-region-header`,
  );
  if (!header) return;
  const delta = header.getBoundingClientRect().top - beforeTop;
  if (delta) window.scrollBy(0, delta);
}

function syncRegionUrl(regionId: string | null): void {
  const url = new URL(location.href);
  if (regionId) url.searchParams.set("region", regionId);
  else url.searchParams.delete("region");
  // Drop unrelated deep-link params so Back/Forward region steps stay clean.
  url.searchParams.delete("id");
  url.searchParams.delete("stay");
  url.searchParams.delete("accommodations");
  const next = `${url.pathname}${url.search}${url.hash}`;
  const cur = `${location.pathname}${location.search}${location.hash}`;
  if (next === cur) return;
  // pushState (not replace) so browser Back/Forward restores prior region filter.
  history.pushState({ spa: true }, "", next);
}

function regionFeatureCollection(regionId: string): GeoJSON.FeatureCollection {
  const region = REGIONS.find((r) => r.id === regionId);
  const ids = new Set(region?.stageIds ?? []);
  const features = (overviewFc?.features ?? []).filter((f) => ids.has(String(f.properties?.id ?? "")));
  return { type: "FeatureCollection", features };
}

function renderRouteSplashChrome(): void {
  const title = document.querySelector("#route-splash-title");
  const sub = document.querySelector<HTMLElement>("#route-splash-sub");
  if (title) title.textContent = "Interactive map";
  if (sub) {
    sub.textContent = "Aigle to Rome · choose a region to see its stages and places to stay";
    sub.hidden = false;
  }
}

/** Restore stride-decimated overview geometries after a focused-stage swap. */
function restoreOverviewGeometries(): void {
  if (!map || !mapApp || !overviewFc) return;
  mapApp.setRouteOverviewData(map, overviewFc);
}

function paintRegionEmphasis(): void {
  if (!map || !mapApp) return;
  mapApp.setRegionEmphasis(map, activeRegion);
}

/** Instant in-memory region focus — no network, no map teardown. */
function applyRegion(
  regionId: string | null,
  opts: { updateUrl?: boolean; animate?: boolean; collapseOthers?: boolean } = {},
): void {
  const { updateUrl = true, animate = true, collapseOthers = true } = opts;
  const mobile = isMobileRouteLayout();
  let anchorTop: number | null = null;
  if (mobile && regionId) {
    const header = listEl.querySelector<HTMLElement>(
      `.stage-region-group[data-region="${CSS.escape(regionId)}"] .stage-region-header`,
    );
    if (header) anchorTop = header.getBoundingClientRect().top;
  }

  activeRegion = regionId;
  activeId = null;

  // Pill / All selection drives group expand/collapse; heading-to-All can leave other groups open.
  if (collapseOthers) applyRegionCollapseState(regionId);
  else if (!regionId) {
    // Mobile whole-route / accordion close: collapse every chapter even when
    // collapseOthers is false (e.g. desktop heading path reused on mobile).
    if (mobile) applyRegionCollapseState(null);
    else syncCollapseSnapshot();
  }
  if (filtersNarrowStages()) expandRegionsMatchingFilters();

  if (updateUrl) syncRegionUrl(regionId);
  renderRouteSplashChrome();
  renderRegionPills();
  renderList();
  void updateElevStrip();
  updateMapRegionLabel();

  if (regionId) {
    if (mobile && anchorTop != null) {
      // Keep the tapped header under the finger — no scrollIntoView on mobile.
      anchorRegionHeaderAfterRender(regionId, anchorTop);
    } else if (!mobile) {
      // Scroll after paint so the sticky header target exists in the list.
      requestAnimationFrame(() => scrollRegionHeaderIntoView(regionId));
    }
  }

  if (!map || !mapApp) return;

  // Restore overview coords; slope is reapplied below for region (or cleared for All).
  restoreOverviewGeometries();

  if (regionId) {
    const region = REGIONS.find((r) => r.id === regionId)!;
    progressive?.setActiveStageId(null);
    progressive?.setForceDetail(true);
    mapApp.highlightRegionStages(map, region.stageIds);
    const fc = regionFeatureCollection(regionId);
    if (fc.features.length) {
      mapApp.fitToCollection(map, fc, regionFitPadding(), animate);
    } else {
      const view = regionView(stages, regionId);
      map.flyTo({
        center: view.center,
        zoom: view.zoom,
        speed: animate ? 0.9 : 2.5,
        duration: animate ? undefined : 0,
      });
    }
    // Region zoom: colour every walking stage in the chapter (All stays navy).
    void colourRegionSlope(regionId);
  } else {
    progressive?.setActiveStageId(null);
    progressive?.setForceDetail(false);
    mapApp.highlightStageLine(map, null);
    mapApp.removeSlopeRoute(map);
    if (slopeLegend) slopeLegend.hidden = true;
    if (overviewFc) mapApp.fitToCollection(map, overviewFc, 48, animate);
  }
  paintRegionEmphasis();
}

/** Grade-colour all walking stages in a region (legend visible). Generation-guarded. */
let regionSlopeGen = 0;
async function colourRegionSlope(regionId: string): Promise<void> {
  if (!map || !mapApp) return;
  const gen = ++regionSlopeGen;
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return;
  const walking = stages.filter((s) => region.stageIds.includes(String(s.id)) && !s.rest);
  const features = await Promise.all(walking.map((s) => loadStageFeature(s)));
  if (gen !== regionSlopeGen || !map || !mapApp) return;
  // A later stage focus / All clear supersedes this paint.
  if (activeId || activeRegion !== regionId) return;
  const tracks = features.filter(
    (f): f is GeoJSON.Feature => Boolean(f && mapApp!.featureHasElevations(f)),
  );
  if (!tracks.length) {
    mapApp.removeSlopeRoute(map);
    if (slopeLegend) slopeLegend.hidden = true;
    return;
  }
  const ok = await mapApp.addSlopeRoutes(map, tracks);
  if (gen !== regionSlopeGen || !map || !mapApp) return;
  if (activeId || activeRegion !== regionId) return;
  if (slopeLegend) slopeLegend.hidden = !ok;
  mapApp.reassertSlopeOverlay(map);
}

function syncRegionPillsScrollChrome(): void {
  const scroller = regionPillsScroller;
  const row = regionPills;
  const prev = regionPillsPrev;
  const next = regionPillsNext;
  if (!scroller || !row || !prev || !next) return;

  // Desktop wraps — arrows/fades are CSS-hidden; clear attrs for cleanliness.
  if (window.matchMedia("(min-width: 900px)").matches) {
    scroller.removeAttribute("data-fade-left");
    scroller.removeAttribute("data-fade-right");
    prev.hidden = true;
    next.hidden = true;
    return;
  }

  const maxScroll = Math.max(0, row.scrollWidth - row.clientWidth);
  const left = row.scrollLeft;
  const canScroll = maxScroll > 4;
  const atStart = left <= 2;
  const atEnd = left >= maxScroll - 2;

  scroller.toggleAttribute("data-fade-left", canScroll && !atStart);
  scroller.toggleAttribute("data-fade-right", canScroll && !atEnd);
  prev.hidden = !(canScroll && !atStart);
  next.hidden = !(canScroll && !atEnd);
}

function wireRegionPillsScroll(): () => void {
  const row = regionPills;
  const prev = regionPillsPrev;
  const next = regionPillsNext;
  if (!row || !prev || !next) return () => {};

  const scrollByViewport = (dir: 1 | -1): void => {
    const delta = Math.max(120, Math.round(row.clientWidth * 0.85)) * dir;
    row.scrollBy({ left: delta, behavior: "smooth" });
  };

  const onScroll = (): void => {
    syncRegionPillsScrollChrome();
  };
  const onResize = (): void => {
    syncRegionPillsScrollChrome();
  };
  const onPrev = (): void => {
    scrollByViewport(-1);
  };
  const onNext = (): void => {
    scrollByViewport(1);
  };

  row.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onResize);
  prev.addEventListener("click", onPrev);
  next.addEventListener("click", onNext);
  // Layout after paint so scrollWidth is accurate.
  requestAnimationFrame(() => syncRegionPillsScrollChrome());
  setTimeout(syncRegionPillsScrollChrome, 80);

  return () => {
    row.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onResize);
    prev.removeEventListener("click", onPrev);
    next.removeEventListener("click", onNext);
  };
}

function renderRegionPills(): void {
  const allPressed = activeRegion == null;
  const allBtn = `<button type="button" data-region="" class="region-pills__all" aria-pressed="${allPressed}">All</button>`;
  const regionBtns = REGIONS.map(
    (r) =>
      `<button type="button" data-region="${r.id}" aria-pressed="${activeRegion === r.id}" style="--region-accent:${r.accent}">` +
      `<span class="region-pills__dot" aria-hidden="true"></span>${escapeHtml(r.short)}</button>`,
  ).join("");
  regionPills.innerHTML = allBtn + regionBtns;
  regionPills.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region") || null;
      if (!id) {
        applyRegion(null, { updateUrl: true, animate: true });
        return;
      }
      applyRegion(activeRegion === id ? null : id, { updateUrl: true, animate: true });
    });
  });
  requestAnimationFrame(() => syncRegionPillsScrollChrome());
}

function updateFiltersBadge(): void {
  const badge = document.querySelector<HTMLElement>("#filters-badge");
  if (!badge) return;
  let active = 0;
  if (typeSelect.value !== "all") active += 1;
  if (diffSelect.value !== "all") active += 1;
  badge.hidden = active === 0;
  badge.textContent = String(active);
  badge.setAttribute("aria-label", `${active} filter${active === 1 ? "" : "s"} active`);
}

function ensureRegionExpanded(regionId: string): void {
  collapsedRegions.delete(regionId);
}

function scrollStageCardIntoView(stageId: string): void {
  // Sticky map is already on-screen on mobile — skip page scroll for stage focus.
  if (isMobileRouteLayout()) return;
  const card = listEl.querySelector<HTMLElement>(`.stage-list__card[data-id="${CSS.escape(stageId)}"]`);
  card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function isNarrowTouchViewport(): boolean {
  return window.matchMedia("(max-width: 959px), (hover: none)").matches;
}

function stagesInActiveRegion(regionId: string): Stage[] {
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return [];
  const ids = new Set(region.stageIds);
  return stages.filter((s) => ids.has(String(s.id)));
}

function scrollMapIntoView(): void {
  document
    .querySelector<HTMLElement>("#map-canvas-wrap")
    ?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function clearRegionElevStrip(): void {
  regionElevGen += 1;
  regionElevDestroy?.();
  regionElevDestroy = null;
  regionElevMarker?.remove();
  regionElevMarker = null;
  clearElevHostShell(regionElevEl);
  clearElevHostShell(mapElevStripEl);
}

function elevPrefStorageKey(): string {
  return isMobileRouteLayout() ? MAP_ELEV_EXPANDED_KEY : ELEV_EXPANDED_KEY;
}

function readElevExpandedPref(): boolean | null {
  try {
    const raw = sessionStorage.getItem(elevPrefStorageKey());
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    /* private mode */
  }
  return null;
}

function writeElevExpandedPref(expanded: boolean): void {
  try {
    sessionStorage.setItem(elevPrefStorageKey(), expanded ? "1" : "0");
  } catch {
    /* private mode */
  }
}

function syncElevStripDom(): void {
  const host = activeElevHost();
  const unused = inactiveElevHost();
  if (unused && unused !== host) {
    unused.hidden = true;
    unused.classList.remove("is-expanded");
    unused.classList.add("is-collapsed");
    unused.setAttribute("aria-hidden", "true");
  }
  mapCanvasWrapEl?.classList.toggle(
    "is-map-elev-on",
    Boolean(isMobileRouteLayout() && elevStripExpanded),
  );
  if (!host) return;
  host.classList.toggle("is-expanded", elevStripExpanded);
  host.classList.toggle("is-collapsed", !elevStripExpanded);
  host.hidden = !elevStripExpanded;
  host.setAttribute("aria-hidden", elevStripExpanded ? "false" : "true");
}

function syncElevToggleUi(): void {
  if (elevToggleBtn) {
    elevToggleBtn.setAttribute("aria-expanded", String(elevStripExpanded));
    const chev = elevToggleBtn.querySelector(".stage-list-toolbar__elev-chevron");
    if (chev) chev.textContent = elevStripExpanded ? "▾" : "▸";
  }
  if (mapElevToggleBtn) {
    mapElevToggleBtn.setAttribute("aria-pressed", String(elevStripExpanded));
  }
  syncElevStripDom();
}

function setElevStripExpanded(expanded: boolean, persist = true): void {
  elevStripExpanded = expanded;
  if (persist) writeElevExpandedPref(expanded);
  syncElevToggleUi();
  if (!expanded) {
    regionElevDestroy?.();
    regionElevDestroy = null;
    regionElevMarker?.remove();
    regionElevMarker = null;
    const host = activeElevHost();
    if (host) host.innerHTML = "";
    clearElevHostShell(inactiveElevHost());
    // Re-sync host visibility after clearing unused (clearElevHostShell is fine for unused).
    syncElevStripDom();
    scheduleMapLayoutInvalidate();
    return;
  }
  void updateElevStrip().finally(() => scheduleMapLayoutInvalidate());
}

function stageElevLabel(stage: Stage): string {
  const place = [stage.start, stage.end].filter(Boolean).join(" – ");
  const id = String(stage.id);
  return place ? `Stage ${id} · ${place}` : `Stage ${id}`;
}

function bindElevScrub(): (detail: {
  distanceKm: number;
  elevation: number;
  stageId: string;
  stageDistanceKm: number;
} | null) => void {
  return (detail) => {
    if (!map || !mapApp || !MarkerCtor) return;
    if (!detail) {
      regionElevMarker?.remove();
      regionElevMarker = null;
      restoreStageHighlight();
      return;
    }
    const feature = stageFeatures.get(detail.stageId);
    if (!feature) return;
    const ll = mapApp.pointAlongTrack(feature, detail.stageDistanceKm);
    if (!ll) return;
    if (!regionElevMarker) {
      regionElevMarker = new MarkerCtor({ color: "#c7ad73" }).setLngLat(ll).addTo(map);
    } else {
      regionElevMarker.setLngLat(ll);
    }
    mapApp.highlightStageLine(map, detail.stageId);
    progressive?.setActiveStageId(detail.stageId);
  };
}

/**
 * Top elevation strip only:
 * - All / reset / no region → whole pilgrimage (Aigle→Rome), region bands + ticks
 * - Region selected → that region's stages with stage-number ticks
 * - Stage selected → that stage with a small stage label
 */
async function updateElevStrip(): Promise<void> {
  const host = activeElevHost();
  const unused = inactiveElevHost();
  // Keep only one elev host populated when switching mobile ↔ desktop.
  if (unused && unused !== host && unused.innerHTML) {
    unused.innerHTML = "";
    unused.hidden = true;
    unused.classList.remove("is-expanded");
    unused.classList.add("is-collapsed");
    unused.setAttribute("aria-hidden", "true");
  }
  if (!host) return;
  if (!elevStripExpanded) {
    host.hidden = true;
    return;
  }

  const gen = ++regionElevGen;
  const focused = activeId ? stages.find((s) => String(s.id) === activeId) : null;
  const regionId = focused ? null : activeRegion;
  const sourceStages = focused
    ? [focused]
    : regionId
      ? stagesInActiveRegion(regionId)
      : stages;
  const walking = sourceStages.filter((s) => !s.rest);
  if (!walking.length) {
    clearRegionElevStrip();
    return;
  }

  // Reserve strip height immediately so async feature loads do not shove the list.
  host.hidden = false;
  host.classList.add("is-expanded");
  host.classList.remove("is-collapsed");
  host.setAttribute("aria-hidden", "false");
  const pendingTitle = focused
    ? stageElevLabel(focused)
    : regionId
      ? "Elevation"
      : "Elevation · Aigle to Rome";
  if (!host.querySelector(".region-elev__title")) {
    host.innerHTML = `<div class="region-elev__head"><span class="region-elev__title">${escapeHtml(pendingTitle)}</span><span class="region-elev__live" aria-live="polite"></span></div><p class="elev-touch-hint">Slide sideways along the profile to follow it on the map.</p>`;
  } else {
    const titleEl = host.querySelector(".region-elev__title");
    if (titleEl) titleEl.textContent = pendingTitle;
    if (!host.querySelector(".elev-touch-hint")) {
      const hint = document.createElement("p");
      hint.className = "elev-touch-hint";
      hint.textContent = "Slide sideways along the profile to follow it on the map.";
      host.appendChild(hint);
    }
  }

  await Promise.all(walking.map((s) => loadStageFeature(s)));
  if (gen !== regionElevGen || !elevStripExpanded) return;
  if (activeElevHost() !== host) return;

  const profile = buildRegionElevationProfile(sourceStages, stageFeatures, {
    boundaryMode: focused || regionId ? "stage" : "region",
    regions: REGIONS,
  });
  if (!profile) {
    clearRegionElevStrip();
    return;
  }

  // All-route: shared pilgrimage scale. Region/stage: local min→max (padded,
  // ≥300 m span) so flat terrain is readable; axis labels show real min/max.
  let scaleOpts: {
    scaleMin?: number;
    scaleMax?: number;
    labelMin?: number;
    labelMax?: number;
  } = {};
  if (focused || regionId) {
    const local = computeLocalElevScale(profile.minElev, profile.maxElev, {
      minSpan: 300,
    });
    scaleOpts = {
      scaleMin: local.min,
      scaleMax: local.max,
      labelMin: profile.minElev,
      labelMax: profile.maxElev,
    };
  } else {
    const scale = await ensureSharedElevScale();
    if (gen !== regionElevGen || !elevStripExpanded) return;
    if (activeElevHost() !== host) return;
    if (scale) {
      scaleOpts = {
        scaleMin: scale.min,
        scaleMax: scale.max,
        labelMin: scale.min,
        labelMax: scale.max,
      };
    }
  }

  regionElevDestroy?.();
  regionElevDestroy = null;
  const control = renderRegionElevationStrip(
    host,
    profile,
    bindElevScrub(),
    {
      title: pendingTitle,
      ariaLabel: focused
        ? `Elevation profile for ${pendingTitle}`
        : regionId
          ? "Region elevation profile"
          : "Full route elevation profile from Aigle to Rome",
      ...scaleOpts,
    },
  );
  regionElevDestroy = control.destroy;
}

/** Load every walking stage once and cache the shared elev domain. */
async function ensureSharedElevScale(): Promise<SharedElevScale | null> {
  if (sharedElevScale) return sharedElevScale;
  const walking = stages.filter((s) => !s.rest);
  await Promise.all(walking.map((s) => loadStageFeature(s)));
  const scale = computeSharedElevScale(
    stageFeatures,
    walking.map((s) => String(s.id)),
  );
  if (scale) sharedElevScale = scale;
  return sharedElevScale;
}

function restoreStageHighlight(): void {
  if (!map || !mapApp) return;
  if (activeId) {
    mapApp.highlightStageLine(map, activeId);
    progressive?.setActiveStageId(activeId);
    return;
  }
  progressive?.setActiveStageId(null);
  if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) mapApp.highlightRegionStages(map, region.stageIds);
    else mapApp.highlightStageLine(map, null);
  } else {
    mapApp.highlightStageLine(map, null);
  }
}

function appendStageCard(host: HTMLElement, stage: Stage): void {
  const li = document.createElement("li");
  const card = document.createElement("article");
  card.dataset.id = String(stage.id);
  card.className = "stage-list__card";
  // Slim row: badge + title/meta + View stage link; row/pin zoom the map.
  // (avoid role=button here — nested controls trip axe nested-interactive).
  if (activeId === String(stage.id)) card.classList.add("is-active");
  const metaBits = stage.rest
    ? `${formatShortDate(stage.date)} · Rest day`
    : `${formatShortDate(stage.date)} · ${stage.distance.toFixed(1)} km · ${escapeHtml(stage.difficulty)}`;
  card.innerHTML = `
      <div class="stage-list__body">
        <span class="idx ${stage.rest ? "rest" : ""}">${stage.rest ? "R" : stage.id}</span>
        <span class="meta">
          <span class="stage-list__title-row">
            <strong>${escapeHtml(stage.title)}</strong>
            <span class="stage-list__actions">
              <button type="button" class="stage-list__map-btn" data-map-focus aria-label="Show ${escapeHtml(stage.title)} on map" title="Show on map">
                <span class="stage-list__map-btn-icon" aria-hidden="true">${iconMapPin(15)}</span>
                <span class="stage-list__map-btn-label">On map</span>
              </button>
              <a class="stage-list__open" href="./stage.html?id=${encodeURIComponent(stage.id)}" aria-label="View stage"><span class="stage-list__open-label">View stage </span><span class="stage-list__open-arrow" aria-hidden="true">${iconChevronRight(20, 2.5)}</span><span class="stage-list__open-text">›</span></a>
            </span>
          </span>
          <span class="meta-row">${metaBits}</span>
        </span>
      </div>`;
  const focusStage = (btn?: HTMLElement | null): void => {
    btn?.classList.add("is-busy");
    btn?.setAttribute("aria-busy", "true");
    // Optimistic UI: mark the card + elev strip before MapLibre finishes booting.
    activeId = String(stage.id);
    ensureRegionExpanded(regionForStage(stage).id);
    renderList();
    void updateElevStrip();
    void (async () => {
      try {
        if (!mapReady) {
          showMapLoading("Loading map…");
          await initMap();
        }
        await selectStage(stage, true);
        // Sticky map is already visible on ≤959px — do not scroll the page.
        if (!isMobileRouteLayout() && isNarrowTouchViewport()) scrollMapIntoView();
      } finally {
        btn?.classList.remove("is-busy");
        btn?.removeAttribute("aria-busy");
        if (mapReady) hideMapLoading();
      }
    })();
  };
  card.addEventListener("mouseenter", () => {
    if (!map || !mapApp) return;
    if (!window.matchMedia("(hover: hover)").matches) return;
    mapApp.highlightStageLine(map, String(stage.id));
    progressive?.setActiveStageId(String(stage.id));
  });
  card.addEventListener("mouseleave", () => {
    if (!window.matchMedia("(hover: hover)").matches) return;
    restoreStageHighlight();
  });
  card.addEventListener("click", (e) => {
    const target = e.target as Element | null;
    // Only “View stage ›” navigates; everything else zooms the map.
    if (target?.closest?.("a.stage-list__open")) return;
    if (target?.closest?.("[data-map-focus]")) return;
    e.preventDefault();
    focusStage();
  });
  card.querySelector("[data-map-focus]")?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    focusStage(e.currentTarget as HTMLElement);
  });
  card.querySelector("a.stage-list__open")?.addEventListener("click", (e) => {
    e.stopPropagation();
  });
  li.appendChild(card);
  host.appendChild(li);
}

function renderList(): void {
  const visible = stages.filter(matchesFilters);
  listEl.innerHTML = "";
  listEl.dataset.ready = "1";
  updateFiltersBadge();
  if (!visible.length) {
    listEl.innerHTML = `<li class="muted" style="padding:1rem">No stages match these filters.</li>`;
    updateExpandCollapseToolbar(new Set());
    return;
  }

  const byRegion = new Map<string, Stage[]>();
  for (const stage of visible) {
    const rid = regionForStage(stage).id;
    const bucket = byRegion.get(rid);
    if (bucket) bucket.push(stage);
    else byRegion.set(rid, [stage]);
  }

  for (const region of REGIONS) {
    const regionStages = byRegion.get(region.id);
    if (!regionStages?.length) continue;

    const expanded = !collapsedRegions.has(region.id);
    const group = document.createElement("li");
    group.className = "stage-region-group";
    group.dataset.region = region.id;
    group.style.setProperty("--region-accent", region.accent);

    const header = document.createElement("button");
    header.type = "button";
    header.className = "stage-region-header";
    header.setAttribute("aria-expanded", String(expanded));
    header.setAttribute(
      "aria-controls",
      `stage-region-stages-${region.id}`,
    );
    header.innerHTML = `
      <span class="stage-region-header__accent" aria-hidden="true"></span>
      <span class="stage-region-header__chevron" aria-hidden="true"></span>
      <span class="stage-region-header__name">${escapeHtml(region.groupLabel)}</span>
      <span class="stage-region-header__meta">${escapeHtml(regionGroupSummary(regionStages))}</span>`;
    if (activeRegion === region.id) group.classList.add("is-selected");
    header.addEventListener("click", () => {
      // Mobile accordion: one open chapter; tap open again → whole-route.
      if (isMobileRouteLayout()) {
        if (activeRegion === region.id && !collapsedRegions.has(region.id)) {
          applyRegion(null, { updateUrl: true, animate: true });
          return;
        }
        applyRegion(region.id, { updateUrl: true, animate: true });
        return;
      }
      if (collapsedRegions.has(region.id)) {
        applyRegion(region.id, { updateUrl: true, animate: true });
        return;
      }
      collapsedRegions.add(region.id);
      const noneLeft = !anyRegionExpanded();
      if (activeRegion === region.id || noneLeft) {
        // Keep the collapsed set the user just built — do not re-expand via All.
        applyRegion(null, { updateUrl: true, animate: true, collapseOthers: false });
        return;
      }
      syncCollapseSnapshot();
      renderList();
    });

    const stagesUl = document.createElement("ul");
    stagesUl.className = "stage-region-stages";
    stagesUl.id = `stage-region-stages-${region.id}`;
    stagesUl.hidden = !expanded;
    if (expanded) {
      for (const stage of regionStages) appendStageCard(stagesUl, stage);
    }

    group.appendChild(header);
    group.appendChild(stagesUl);
    listEl.appendChild(group);
  }

  updateExpandCollapseToolbar(visibleRegionIds(visible));
}

function featureHasElevation(feature: GeoJSON.Feature | null | undefined): boolean {
  const elevs = feature?.properties?.elevations;
  return Array.isArray(elevs) && elevs.length > 0;
}

async function loadStageFeature(stage: Stage): Promise<GeoJSON.Feature | null> {
  // Rest days have no track files (stage-A.geojson etc.) — never 404.
  if (stage.rest) return null;
  const id = String(stage.id);
  const cached = stageFeatures.get(id);
  if (featureHasElevation(cached)) return cached!;

  const feature = await storeLoadStageFeature(stage);
  if (feature) stageFeatures.set(id, feature);
  return feature;
}

async function selectStage(stage: Stage, openPopup: boolean): Promise<void> {
  // Supersede any in-flight region multi-stage slope paint.
  regionSlopeGen += 1;
  // Mark selection + elev strip immediately so list/UI update even while the map boots.
  activeId = String(stage.id);
  ensureRegionExpanded(regionForStage(stage).id);
  renderList();
  scrollStageCardIntoView(activeId);
  void updateElevStrip();

  if (!map || !mapApp || !PopupCtor) return;
  progressive?.setForceDetail(true);
  progressive?.setActiveStageId(activeId);
  mapApp.highlightStageLine(map, activeId);
  // Always dismiss any open stage popup before focusing a new stage.
  closeAllMapPopups();

  // Pin the popup before the track/slope fetch so "On map" is not gated on
  // GeoJSON + Chart.js work (that path can exceed SPA's 15s selector budget on CI).
  if (openPopup) {
    const meta = stage.rest
      ? `${formatShortDate(stage.date)} · Rest`
      : `${formatShortDate(stage.date)} · ${stage.distance.toFixed(1)} km`;
    stagePopup = new PopupCtor({
      offset: 14,
      maxWidth: "240px",
      className: "vf-stage-popup",
    })
      .setLngLat([stage.lon, stage.lat])
      .setHTML(
        `<div class="vf-stage-popup__body">
           <strong class="vf-stage-popup__title">${escapeHtml(stage.title)}</strong>
           <div class="vf-stage-popup__meta">${meta}</div>
           <a class="vf-popup-cta" href="/stage.html?id=${encodeURIComponent(stage.id)}">Open Stage ${escapeHtml(String(stage.id))} →</a>
         </div>`,
      )
      .addTo(map);
  }

  const feature = await loadStageFeature(stage);

  if (feature) {
    // Align overview line/halo with the detailed stage track BEFORE slope paint
    // so navy + grade colours stay concentric (overview is stride-decimated).
    if (overviewFc) {
      mapApp.setRouteOverviewData(map, overviewFc, activeId, feature);
    }
    // Generous padding + lower maxZoom so the stage keeps surrounding context.
    mapApp.fitToFeature(map, feature, 110, true, 11);
    // Colour the focused stage by grade whenever elevs exist.
    if (mapApp.featureHasElevations(feature)) {
      const ok = await mapApp.addSlopeRoute(map, feature);
      if (slopeLegend) slopeLegend.hidden = !ok;
      // Elevation chart import can yield; reassert stack after async gap.
      mapApp.reassertSlopeOverlay(map);
    } else {
      mapApp.removeSlopeRoute(map);
      if (slopeLegend) slopeLegend.hidden = true;
    }
    void updateElevStrip();
    if (mapApp.featureHasElevations(feature)) {
      mapApp.reassertSlopeOverlay(map);
    }
  } else {
    restoreOverviewGeometries();
    mapApp.removeSlopeRoute(map);
    if (slopeLegend) slopeLegend.hidden = true;
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 10, speed: 0.85 });
    void updateElevStrip();
  }
}

/**
 * Legacy `route.html?stay=` bookmarks redirected into the stage explorer,
 * where accommodation lives. Only loads the catalog when that param is present.
 */
async function redirectLegacyStayDeepLink(
  stayId: string,
  go: ViewContext["go"],
): Promise<boolean> {
  try {
    const { getAccommodations } = await import("../lib/accommodations");
    const catalog = await getAccommodations();
    const stay = catalog.find((s) => s.id === stayId);
    const stageId = String(stay?.primary_stage || stay?.stage_ids[0] || "");
    if (!stageId) return false;
    go(`./stage.html?id=${encodeURIComponent(stageId)}&stay=${encodeURIComponent(stayId)}`, {
      replace: true,
    });
    return true;
  } catch (err) {
    console.warn("Legacy stay deep-link redirect failed", err);
    return false;
  }
}

async function reapplyLayers(): Promise<void> {
  if (!map || !mapApp) return;
  const [fc] = await Promise.all([
    mapApp.addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson")),
    mapApp.addRegionLayers(map, dataUrl("data/geojson/regions.geojson"), activeRegion),
  ]);
  overviewFc = fc;
  for (const f of fc.features) {
    const id = String(f.properties?.id ?? "");
    if (id && !featureHasElevation(stageFeatures.get(id))) stageFeatures.set(id, f);
  }
  if (activeId) {
    const focused = stages.find((s) => String(s.id) === activeId);
    const feat = focused ? await loadStageFeature(focused) : null;
    if (feat) {
      mapApp.setRouteOverviewData(map, fc, activeId, feat);
      if (mapApp.featureHasElevations(feat)) {
        await mapApp.addSlopeRoute(map, feat);
        slopeLegend!.hidden = false;
      } else {
        mapApp.removeSlopeRoute(map);
        slopeLegend!.hidden = true;
      }
    } else {
      mapApp.removeSlopeRoute(map);
      slopeLegend!.hidden = true;
    }
  } else if (activeRegion) {
    await colourRegionSlope(activeRegion);
  } else {
    mapApp.removeSlopeRoute(map);
    slopeLegend!.hidden = true;
  }
  if (activeId) mapApp.highlightStageLine(map, activeId);
  else if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) mapApp.highlightRegionStages(map, region.stageIds);
  } else {
    mapApp.highlightStageLine(map, null);
  }
  paintRegionEmphasis();
}

async function initMap(): Promise<void> {
  cancelDeferredMapBoot();
  if (mapInitPromise) return mapInitPromise;
  mapInitPromise = doInitMap();
  return mapInitPromise;
}

async function doInitMap(): Promise<void> {
  showMapLoading("Loading map…");
  try {
    const params = new URLSearchParams(location.search);
    const regionParam = params.get("region");
    const initialRegion =
      regionParam && REGIONS.some((r) => r.id === regionParam) ? regionParam : null;

    const mapMod = await import("../lib/map-app");
    if (viewAbort?.signal.aborted) return;
    mapApp = mapMod;
    MarkerCtor = mapApp.Marker;
    PopupCtor = mapApp.Popup;

    // Always boot at overview zoom so GeoJSON can paint before a region
    // fitBounds (high-zoom createMap starved the worker under headless VT).
    const mapOpts = { center: [10.2, 44.2] as [number, number], zoom: 5.5 };

    const mapEl = document.querySelector<HTMLElement>("#map");
    if (!mapEl || viewAbort?.signal.aborted) return;
    // Desktop layout height is set via fitMapLayoutToViewport — ensure it lands
    // before MapLibre samples the container (avoids a 0×h WebGL canvas).
    fitMapLayoutToViewport();
    map = mapApp.createMap(mapEl, "editorial", mapOpts);
    try {
      mapApp.resizeMapSoon(map);
    } catch {
      try {
        map.resize();
      } catch {
        /* continue */
      }
    }
    const mapCanvasWrap = document.querySelector<HTMLElement>("#map-canvas-wrap");
    if (mapCanvasWrap) {
      routeMapExpand?.dispose();
      routeMapExpand = mapApp.enableMapExpand(map, mapCanvasWrap);
      if (typeof ResizeObserver !== "undefined") {
        mapResizeObserver?.disconnect();
        mapResizeObserver = new ResizeObserver(() => {
          if (!map || !mapApp) return;
          try {
            mapApp.resizeMapSoon(map);
          } catch {
            try {
              map.resize();
            } catch {
              /* mid-teardown */
            }
          }
        });
        mapResizeObserver.observe(mapCanvasWrap);
      }
    }
    // Tools pill is wired in mountRoute (before MapLibre) — reuse that handle.
    document.querySelector("#zoom-in")?.addEventListener("click", () => map?.zoomIn());
    document.querySelector("#zoom-out")?.addEventListener("click", () => map?.zoomOut());
    const locateBtn = document.querySelector<HTMLButtonElement>("#locate-me");
    if (locateBtn) mapApp.enableLocate(map, locateBtn);

    // whenStyleReady closes the race where style.load fires between isStyleLoaded()
    // and once("style.load") — that miss left the "Loading map…" veil forever.
    await mapApp.whenStyleReady(map);
    if (!map || !mapApp || viewAbort?.signal.aborted) return;
    try {
      mapApp.resizeMapSoon(map);
    } catch {
      try {
        map.resize();
      } catch {
        /* continue */
      }
    }
    await reapplyLayers();

    // Lift the veil as soon as the MapLibre canvas + overlays exist.
    // waitForRoutePaint can stall under Chrome --virtual-time-budget until a
    // ~45s wall-clock Worker ceiling (GeoJSON worker is real-time; VT advances
    // timers without waiting for it). Holding #map-loading through that wait
    // left live route.html stuck on "Loading map…" in VT harnesses even though
    // the canvas was already painted underneath.
    hideMapLoading();

    // Best-effort GeoJSON worker ack — do not gate mapReady / veil on this.
    await mapApp.waitForRoutePaint(map, 12000);

    const { resolveMilestones } = await import("../lib/milestones");
    const milestones = resolveMilestones(stages).map((m) => ({
      label: m.label,
      lat: m.lat,
      lon: m.lon,
      onClick: () => {
        const stage = stages.find((s) => String(s.id) === m.stageId);
        if (stage) void selectStage(stage, true);
      },
    }));
    progressive?.destroy();
    progressive = new mapApp.ProgressiveMarkers(
      map,
      stages,
      milestones,
      (s) => void selectStage(s, true),
    );

    const focus = params.get("id");

    // Camera first, then DEM — hillshade tiles must match the settled viewport.
    // When both region + id are present, do NOT call applyRegion first: it clears
    // activeId / removes vf-slope, and a fire-and-forget selectStage left the veil
    // path and deep-link slope racing (headless verify saw overview zoom, no slope).
    if (focus) {
      const stage = stages.find((s) => String(s.id) === focus);
      if (stage) {
        await selectStage(stage, true);
      } else if (initialRegion) {
        applyRegion(initialRegion, { updateUrl: false, animate: false });
      } else if (overviewFc) {
        mapApp.fitToCollection(map, overviewFc, 48, false);
      }
    } else if (initialRegion) {
      applyRegion(initialRegion, { updateUrl: false, animate: false });
    } else if (overviewFc) {
      mapApp.fitToCollection(map, overviewFc, 48, false);
    }
    mapApp.scheduleTerrariumHillshade(map);

    mapReady = true;
  } finally {
    hideMapLoading();
  }
}

function cancelDeferredMapBoot(): void {
  if (mapBootTimer != null) {
    window.clearTimeout(mapBootTimer);
    mapBootTimer = null;
  }
}

/** Settle-delay auto-boot; yields again if a gesture was recent when it fires. */
function scheduleDeferredMapBoot(delayMs = MAP_BOOT_DELAY_MS): void {
  cancelDeferredMapBoot();
  mapBootTimer = window.setTimeout(() => {
    mapBootTimer = null;
    if (viewAbort?.signal.aborted || mapInitPromise || mapReady) return;
    const since = performance.now() - lastMapBootInteractionMs;
    if (lastMapBootInteractionMs > 0 && since < MAP_BOOT_INTERACTION_QUIET_MS) {
      scheduleDeferredMapBoot(MAP_BOOT_INTERACTION_QUIET_MS - since);
      return;
    }
    showMapLoading();
    void initMap();
  }, delayMs);
}

function resetRouteState(): void {
  cancelDeferredMapBoot();
  lastMapBootInteractionMs = 0;
  try {
    routeMapExpand?.dispose();
  } catch {
    /* ignore */
  }
  routeMapExpand = null;
  clearMapExpandedLock();
  clearRegionElevStrip();
  stages = [];
  map = null;
  progressive = null;
  activeId = null;
  activeRegion = null;
  collapsedRegions.clear();
  sharedElevScale = null;
  collapseBeforeFilter = null;
  stageFeatures = new Map();
  overviewFc = null;
  stagePopup = null;
  mapReady = false;
  mapInitPromise = null;
  MarkerCtor = null;
  PopupCtor = null;
  mapApp = null;
}

async function mountRoute(_root: HTMLElement, ctx: ViewContext): Promise<void> {
  resetRouteState();
  viewAbort = new AbortController();
  ctx.signal.addEventListener("abort", () => viewAbort?.abort(), { once: true });
  goFn = ctx.go;
  replaceUrlFn = ctx.replaceUrl;
  const tabsHost = document.querySelector("#route-section-tabs");
  if (tabsHost) tabsHost.innerHTML = routeSectionTabsHTML("map");
  bindDom();

  const params = ctx.params;
  const legacyStay = params.get("stay");
  if (legacyStay) {
    // Accommodation lives on the stage explorer — redirect legacy bookmarks.
    const redirected = await redirectLegacyStayDeepLink(legacyStay, ctx.go);
    if (redirected || viewAbort.signal.aborted) return;
  }

  const region = params.get("region");
  if (region && REGIONS.some((r) => r.id === region)) {
    activeRegion = region;
    applyRegionCollapseState(region);
  } else if (isMobileRouteLayout()) {
    // Mobile default: accordion closed, whole-route map.
    applyRegionCollapseState(null);
  } else {
    // Owner default: all region chapters expanded on load (All view).
    collapsedRegions.clear();
    syncCollapseSnapshot();
  }

  if (mapLoadingEl) {
    // Deferred boot: don't leave the loading veil up for 1.6s (axe contrast +
    // empty-map CLS).
    mapLoadingEl.hidden = true;
    mapLoadingEl.setAttribute("aria-busy", "false");
  }

  // Elevation strip: desktop default on, mobile default off; session pref wins.
  // Pre-paint (route.html + template) keeps the desktop strip in-flow with reserved
  // height so expanding after load does not spike CLS.
  const elevPref = readElevExpandedPref();
  elevStripExpanded = elevPref ?? !isMobileRouteLayout();
  lastElevHostMobile = isMobileRouteLayout();
  syncMobileMapChrome();
  syncElevToggleUi();

  // Reserve strip shell before stages fetch (CLS) — active host only.
  const elevHost = activeElevHost();
  if (elevStripExpanded && elevHost) {
    if (!elevHost.querySelector(".region-elev__title")) {
      elevHost.innerHTML = `<div class="region-elev__head"><span class="region-elev__title">Elevation</span><span class="region-elev__live" aria-live="polite"></span></div><p class="elev-touch-hint">Slide sideways along the profile to follow it on the map.</p>`;
    }
  } else {
    clearElevHostShell(inactiveElevHost());
  }

  stages = await getStages();
  if (viewAbort.signal.aborted) return;
  const focusId = params.get("id");
  if (focusId) {
    const focused = stages.find((s) => String(s.id) === focusId);
    if (focused) {
      activeId = String(focused.id);
      collapsedRegions.delete(regionForStage(focused).id);
    }
  }
  renderRouteSplashChrome();
  renderRegionPills();
  unwireRegionPillsScroll?.();
  unwireRegionPillsScroll = wireRegionPillsScroll();
  unwireMapStickyTop?.();
  unwireMapStickyTop = wireMapStickyTop();
  renderList();
  void updateElevStrip();
  updateMapRegionLabel();

  const onFilterChange = (): void => {
    const narrowing = filtersNarrowStages();
    if (narrowing) {
      if (!collapseBeforeFilter) collapseBeforeFilter = new Set(collapsedRegions);
      expandRegionsMatchingFilters();
    } else if (collapseBeforeFilter) {
      collapsedRegions.clear();
      for (const id of collapseBeforeFilter) collapsedRegions.add(id);
      collapseBeforeFilter = null;
    }
    renderList();
  };
  for (const el of [qInput, typeSelect, diffSelect]) {
    el.addEventListener("input", onFilterChange);
    el.addEventListener("change", onFilterChange);
  }
  // type=search fires `search` when cleared (native × / Esc); do not rely on input alone.
  qInput.addEventListener("search", onFilterChange);

  document.querySelector<HTMLButtonElement>("#expand-all-regions")?.addEventListener("click", () => {
    setAllVisibleRegionsExpanded(true);
  });
  document.querySelector<HTMLButtonElement>("#collapse-all-regions")?.addEventListener("click", () => {
    setAllVisibleRegionsExpanded(false);
  });
  elevToggleBtn?.addEventListener("click", () => {
    setElevStripExpanded(!elevStripExpanded);
  });
  mapElevToggleBtn?.addEventListener("click", () => {
    setElevStripExpanded(!elevStripExpanded);
  });
  mapControlsFab?.addEventListener("click", () => {
    if (!mapCanvasWrapEl || !mapControlsFab) return;
    const open = !mapCanvasWrapEl.classList.contains("is-map-tools-open");
    mapCanvasWrapEl.classList.toggle("is-map-tools-open", open);
    mapControlsFab.setAttribute("aria-expanded", String(open));
    scheduleMapLayoutInvalidate();
  });
  mapWholeRouteBtn?.addEventListener("click", () => {
    applyRegion(null, { updateUrl: true, animate: true });
  });

  const filtersToggle = document.querySelector<HTMLButtonElement>("#filters-toggle");
  const filtersExtra = document.querySelector<HTMLElement>("#filters-extra");
  filtersToggle?.addEventListener("click", () => {
    if (!filtersExtra || !filtersToggle) return;
    const open = filtersExtra.hasAttribute("hidden");
    filtersExtra.toggleAttribute("hidden", !open);
    filtersToggle.setAttribute("aria-expanded", String(open));
    const chev = filtersToggle.querySelector(".filters-toggle__chevron");
    if (chev) chev.textContent = open ? "▴" : "▾";
  });

  const searchToggle = document.querySelector<HTMLButtonElement>("#search-toggle");
  const searchWrap = document.querySelector<HTMLElement>("#filter-q-wrap");
  const openSearch = (open: boolean): void => {
    if (!searchToggle || !searchWrap) return;
    searchWrap.toggleAttribute("hidden", !open);
    searchToggle.setAttribute("aria-expanded", String(open));
    searchToggle.classList.toggle("is-active", open);
    if (open) {
      // Defer focus until the search field is visible.
      requestAnimationFrame(() => qInput.focus());
    }
  };
  searchToggle?.addEventListener("click", () => {
    if (!searchWrap || !searchToggle) return;
    openSearch(searchWrap.hasAttribute("hidden"));
  });
  // Keep the field expanded while a query is active (e.g. after SPA update).
  if (qInput.value.trim()) openSearch(true);

  fitMapLayoutToViewport();
  resizeHandler = () => {
    syncElevHostForViewport();
    syncMapStickyTop();
    fitMapLayoutToViewport();
  };
  window.addEventListener("resize", resizeHandler);
  window.addEventListener("orientationchange", resizeHandler);
  requestAnimationFrame(() => fitMapLayoutToViewport());
  setTimeout(fitMapLayoutToViewport, 120);

  // Eager map controls: first interaction should not wait for the settle delay.
  const bootMapNow = () => {
    cancelDeferredMapBoot();
    void initMap();
  };
  document.querySelector("#zoom-in")?.addEventListener("click", bootMapNow, { once: true });
  document.querySelector("#zoom-out")?.addEventListener("click", bootMapNow, { once: true });
  document.querySelector("#locate-me")?.addEventListener("click", bootMapNow, { once: true });
  mapControlsFab?.addEventListener("click", bootMapNow, { once: true });
  mapWholeRouteBtn?.addEventListener("click", bootMapNow, { once: true });
  mapElevToggleBtn?.addEventListener("click", bootMapNow, { once: true });
  document.querySelector("#reset-map")?.addEventListener("click", () => {
    void (async () => {
      cancelDeferredMapBoot();
      showMapLoading();
      try {
        await initMap();
        applyRegion(null, { updateUrl: true, animate: true });
      } finally {
        hideMapLoading();
      }
    })();
  });
  document.querySelector("#map-canvas-wrap")?.addEventListener(
    "pointerdown",
    bootMapNow,
    { once: true, passive: true },
  );

  // Fixed delay — NOT requestIdleCallback (ric races hamburger→Planner under 4×).
  lastMapBootInteractionMs = 0;
  scheduleDeferredMapBoot();
}

async function updateRoute(ctx: ViewContext): Promise<boolean> {
  goFn = ctx.go;
  replaceUrlFn = ctx.replaceUrl;
  const stayId = ctx.params.get("stay");
  if (stayId) {
    return redirectLegacyStayDeepLink(stayId, ctx.go);
  }
  const region = ctx.params.get("region");
  const focusId = ctx.params.get("id");

  showMapLoading("Loading map…");
  try {
    if (!mapReady) await initMap();
    if (focusId) {
      const stage = stages.find((s) => String(s.id) === focusId);
      if (stage) await selectStage(stage, true);
      return true;
    }
    if (region && REGIONS.some((r) => r.id === region)) {
      applyRegion(region, { updateUrl: false, animate: true });
    } else if (!region) {
      applyRegion(null, { updateUrl: false, animate: true });
    }
    // Sticky map is already in view on mobile — skip page scroll.
    if (!isMobileRouteLayout()) {
      layoutEl?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    return true;
  } finally {
    hideMapLoading();
  }
}

function unmountRoute(): void {
  viewAbort?.abort();
  viewAbort = null;
  unwireSlopeLegend?.();
  unwireSlopeLegend = null;
  unwireRegionPillsScroll?.();
  unwireRegionPillsScroll = null;
  unwireMapStickyTop?.();
  unwireMapStickyTop = null;
  cancelDeferredMapBoot();
  if (resizeHandler) {
    window.removeEventListener("resize", resizeHandler);
    window.removeEventListener("orientationchange", resizeHandler);
  }
  resizeHandler = null;
  lastElevHostMobile = null;
  mapCanvasWrapEl?.classList.remove("is-map-tools-open", "is-map-region-open", "is-map-elev-on");
  mapResizeObserver?.disconnect();
  mapResizeObserver = null;

  // Capture handles then defer teardown so Route → Planner can paint
  // `#start-stage` before Marker/WebGL cleanup burns the main thread
  // (first cold hop was the only stress failure under 4× CPU in CI).
  const prog = progressive;
  const popup = stagePopup;
  progressive = null;
  stagePopup = null;

  // Detach map event listeners BEFORE destroyAllMaps — otherwise zoom/move
  // handlers (ProgressiveMarkers) can race the style teardown and surface
  // "Cannot read properties of undefined (reading 'getSource')".
  try {
    prog?.setOnSync(null);
  } catch {
    /* ignore */
  }
  try {
    prog?.destroy();
  } catch {
    /* ignore */
  }

  const deferredCleanup = () => {
    try {
      popup?.remove();
    } catch {
      /* ignore */
    }
  };
  requestAnimationFrame(() => {
    requestAnimationFrame(deferredCleanup);
  });

  destroyAllMaps();
  resetRouteState();
}

export const routeView: ViewModule = {
  id: "route",
  title: "Route map | Via Francigena 2027",
  bodyClass: "map-page",
  template: routeTemplate,
  mount: mountRoute,
  unmount: unmountRoute,
  update: updateRoute,
};
