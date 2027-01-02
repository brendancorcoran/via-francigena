import "../styles/base.css";
import "../styles/map.css";
import "../styles/route-section-tabs.css";
import { routeSectionTabsHTML } from "../lib/route-section-tabs";
import { destroyAllMaps } from "../runtime/map-registry";
import { pushSpaState, replaceSpaState } from "../spa/router";
import { loadStageFeature as storeLoadStageFeature } from "../spa/store";
import type { ViewModule, ViewContext } from "../spa/types";
import { routeTemplate } from "./templates/route";
import { calendarTodayISO } from "../lib/calendar-today";
import { resolveFollowFocus } from "../lib/follow-day";
import { formatShortDate, getStages } from "../lib/stages";
import { isArrivalDay, nonWalkingLabel, stageBadgeText } from "../lib/stage-kind";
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
import { clearMapExpandedLock } from "../lib/map-expand-lock";
import { iconChevronRight, iconMapPin } from "../lib/map-icons";
import { wireSlopeLegend } from "../lib/slope-legend";
import type { ElevProfileFile } from "../lib/elev-profile";
import type { ElevStripTapDetail } from "../lib/map-elev-strip";
import { getStageImages, imageForStage, imageUrl } from "../lib/stage-images";

/** Lazy elev / town-label helpers — keep out of the eager home app chunk. */
type ElevProfileMod = typeof import("../lib/elev-profile");
type MapElevStripMod = typeof import("../lib/map-elev-strip");
type TownLabelsMod = typeof import("../lib/route-town-labels");
let elevProfileCached: ElevProfileMod | null = null;
let mapElevStripCached: MapElevStripMod | null = null;
let townLabelsCached: TownLabelsMod | null = null;
async function elevProfileMod(): Promise<ElevProfileMod> {
  return (elevProfileCached ??= await import("../lib/elev-profile"));
}
async function mapElevStripMod(): Promise<MapElevStripMod> {
  return (mapElevStripCached ??= await import("../lib/map-elev-strip"));
}
async function townLabelsMod(): Promise<TownLabelsMod> {
  return (townLabelsCached ??= await import("../lib/route-town-labels"));
}

/** Map elev strip preference (localStorage; default ON). */
const MAP_ELEV_ON_KEY = "vf.route.mapElevOn";

let listEl!: HTMLUListElement;
let layoutEl!: HTMLElement;
let slopeLegend: HTMLElement | null = null;
let unwireSlopeLegend: (() => void) | null = null;
let mapElevStripEl: HTMLElement | null = null;
let mapElevPlotEl: HTMLElement | null = null;
let mapElevHideBtn: HTMLButtonElement | null = null;
let mapElevToggleBtn: HTMLButtonElement | null = null;
let mapSlopeToggleBtn: HTMLButtonElement | null = null;
let mapLocateBtn: HTMLButtonElement | null = null;
let mapWholeRouteBtn: HTMLButtonElement | null = null;
let mapRegionLabelEl: HTMLElement | null = null;
let mapCanvasWrapEl: HTMLElement | null = null;
let mapStageCardEl: HTMLElement | null = null;
let mapCloseBtn: HTMLButtonElement | null = null;
let mapChooseRegionBtn: HTMLButtonElement | null = null;
let regionChooserEl: HTMLElement | null = null;
let regionChooserList: HTMLElement | null = null;
let regionChooserWhole: HTMLButtonElement | null = null;
let regionChooserWholeMeta: HTMLElement | null = null;
let regionChooserToday: HTMLButtonElement | null = null;
let routeParams: URLSearchParams = new URLSearchParams();
let mapLoadingEl: HTMLElement | null = null;
let resizeHandler: (() => void) | null = null;
let viewAbort: AbortController | null = null;
let replaceUrlFn: ViewContext["replaceUrl"] | null = null;
/**
 * Bumps when the user picks a stage/region so a still-running updateRoute from
 * Back/Forward cannot applyRegion/closeStageCard over the newer interaction.
 */
let routeSyncGen = 0;
/** Whether the map elev strip is shown (user preference / default ON). */
let elevStripOn = true;
/** Slope colour overlay enabled (map options). */
let slopeColoursOn = true;
/** Mobile fullscreen history sentinel pushed this session (`history.state.mapFs`). */
let pushedMapFs = false;
/**
 * How many history entries since (and including) the mapFs sentinel were pushed
 * this session. Close uses this to exit the map in one go without stepping
 * back through region/stage picks.
 */
let mapFsStackDepth = 0;
/** True while Close/Back is navigating away — block soft updates from re-applying FS. */
let leavingMapFs = false;
let popstateHandler: ((e: PopStateEvent) => void) | null = null;
/** Suppress URL writes while restoring from query / soft update. */
let suppressUrlSync = false;

/** Mobile Interactive map layout (fullscreen map). Desktop unchanged at ≥960px. */
function isMobileRouteLayout(): boolean {
  return window.matchMedia("(max-width: 959px)").matches;
}

function bindDom(): void {
  listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
  layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
  slopeLegend = document.querySelector<HTMLElement>("#slope-legend");
  unwireSlopeLegend?.();
  unwireSlopeLegend = wireSlopeLegend(slopeLegend);
  mapElevStripEl = document.querySelector<HTMLElement>("#map-elev-strip");
  mapElevPlotEl = document.querySelector<HTMLElement>("#map-elev-plot");
  mapElevHideBtn = document.querySelector<HTMLButtonElement>("#map-elev-hide");
  mapElevToggleBtn = document.querySelector<HTMLButtonElement>("#map-elev-toggle");
  mapSlopeToggleBtn = document.querySelector<HTMLButtonElement>("#map-slope-toggle");
  mapLocateBtn = document.querySelector<HTMLButtonElement>("#locate-me");
  mapWholeRouteBtn = document.querySelector<HTMLButtonElement>("#map-whole-route");
  mapRegionLabelEl = document.querySelector<HTMLElement>("#map-region-label");
  mapCanvasWrapEl = document.querySelector<HTMLElement>("#map-canvas-wrap");
  mapStageCardEl = document.querySelector<HTMLElement>("#map-stage-card");
  mapCloseBtn = document.querySelector<HTMLButtonElement>("#map-close");
  mapChooseRegionBtn = document.querySelector<HTMLButtonElement>("#map-choose-region");
  regionChooserEl = document.querySelector<HTMLElement>("#region-chooser");
  regionChooserList = document.querySelector<HTMLElement>("#region-chooser-list");
  regionChooserWhole = document.querySelector<HTMLButtonElement>("#region-chooser-whole");
  regionChooserWholeMeta = document.querySelector<HTMLElement>("#region-chooser-whole-meta");
  regionChooserToday = document.querySelector<HTMLButtonElement>("#region-chooser-today");
  mapLoadingEl = document.querySelector<HTMLElement>("#map-loading");
}

/** Map "Today" — Stage 1 before the walk, today's entry during, Rome after. */
function focusTodayStage(): void {
  if (!stages.length) return;
  const today = calendarTodayISO(routeParams);
  const focus = resolveFollowFocus(stages, today);
  void selectStage(focus.mapStage, true);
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
    scheduleMapCornerBtnLift();
    setTimeout(() => {
      fitMapLayoutToViewport();
      scheduleMapCornerBtnLift();
    }, 120);
  });
}

/** Run after the current frame so URL/card/region fit paint first. */
function scheduleAfterPaint(fn: () => void): void {
  window.setTimeout(fn, 0);
}

function setRouteMapFullscreen(on: boolean): void {
  if (leavingMapFs && on) return;
  document.documentElement.classList.toggle("route-map-fs", on);
  document.body.classList.toggle("route-map-fs", on);
  const topbar = document.querySelector<HTMLElement>("#route-map-topbar");
  if (topbar) topbar.hidden = !on;
}

/** Whole route peeks from behind an open stage card — hide it while the card is up. */
function syncWholeRouteBtnVisibility(): void {
  if (!mapWholeRouteBtn) return;
  const mobile = isMobileRouteLayout();
  mapWholeRouteBtn.hidden = !(mobile && Boolean(activeRegion) && !stageCardOpen());
}

function syncMobileMapChrome(): void {
  if (leavingMapFs) return;
  const mobile = isMobileRouteLayout();
  setRouteMapFullscreen(mobile);
  syncWholeRouteBtnVisibility();
  updateMapRegionLabel();
}

function updateMapRegionLabel(): void {
  if (!mapRegionLabelEl) return;
  // Pill tracks the selected region only — Whole route + open stage keeps it hidden.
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

/**
 * Mirror visualViewport into CSS vars so fullscreen map chrome (strip, card,
 * Hide) stays above Android Chrome's bottom toolbar — 100dvh alone is not enough
 * when the address bar is visible.
 */
function syncVisualViewportCss(): void {
  const root = document.documentElement;
  const vv = window.visualViewport;
  const height = vv && vv.height > 0 ? vv.height : window.innerHeight;
  const top = vv ? vv.offsetTop : 0;
  root.style.setProperty("--vf-vv-height", `${Math.round(height)}px`);
  root.style.setProperty("--vf-vv-top", `${Math.round(top)}px`);
}

/** Keep map + RHS stage panel inside the desktop viewport below chrome/splash.
 *  On mobile, sync visualViewport CSS vars for fullscreen map height. */
function fitMapLayoutToViewport(): void {
  syncVisualViewportCss();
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
/** Region ids whose stage groups are collapsed (default: all collapsed = whole route). */
const collapsedRegions = new Set<string>();
let stageFeatures = new Map<string, GeoJSON.Feature>();
let overviewFc: GeoJSON.FeatureCollection | null = null;
let elevTapPopup: Popup | null = null;
let mapReady = false;
let mapInitPromise: Promise<void> | null = null;
let MarkerCtor: typeof Marker | null = null;
let PopupCtor: typeof Popup | null = null;
/** Pending deferred map boot — cleared on unmount / eager init. */
let mapBootTimer: ReturnType<typeof setTimeout> | null = null;
/** Last map-control gesture (performance.now()) while settle boot is armed. */
let lastMapBootInteractionMs = 0;
let mapResizeObserver: ResizeObserver | null = null;
let mapElevDestroy: (() => void) | null = null;
let stageCardElevDestroy: (() => void) | null = null;
let elevTapMarker: Marker | null = null;
let mapElevGen = 0;
let elevProfileCache: ElevProfileFile | null = null;
/** Region chooser rows are static for a stages load — fill once. */
let regionChooserFilled = false;
/**
 * Do not kick off MapLibre (~1MB parse + WebGL) the instant the stage list
 * paints. Delay auto-boot so list→Planner navigation stays snappy.
 */
const MAP_BOOT_DELAY_MS = 1600;
const MAP_BOOT_INTERACTION_QUIET_MS = 750;
/** Wall-clock ceiling so #map-loading cannot hang forever. */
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
  mapLoadingEl.hidden = true;
}

function clearElevTapMarker(): void {
  elevTapPopup?.remove();
  elevTapPopup = null;
  elevTapMarker?.remove();
  elevTapMarker = null;
}

function closeStageCard(opts: { updateUrl?: boolean } = {}): void {
  if (!mapStageCardEl) return;
  // Invalidate in-flight openStageCard / selectStage paints from a prior tap.
  routeSyncGen += 1;
  // Region hops call this with the card already closed. Rebuilding the elev
  // strip here doubled that work on every chooser tap.
  if (mapStageCardEl.hidden && opts.updateUrl === false) return;
  stageCardElevDestroy?.();
  stageCardElevDestroy = null;
  mapStageCardEl.hidden = true;
  mapStageCardEl.innerHTML = "";
  mapCanvasWrapEl?.classList.remove("is-stage-card-open");
  // Only the Whole-route button — full syncMobileMapChrome would re-enable
  // route-map-fs during unmount (after setRouteMapFullscreen(false)).
  syncWholeRouteBtnVisibility();
  syncElevStripDom();
  scheduleMapCornerBtnLift();
  // Revert strip to region / whole-route (cached profile — no extra network).
  if (elevStripOn) void updateElevStrip().finally(() => scheduleMapLayoutInvalidate());
  else scheduleMapLayoutInvalidate();
  if (opts.updateUrl === false) return;
  const curStage = stageIdFromParams(new URLSearchParams(location.search));
  if (!curStage) return;
  // Dismiss directly: clear ?stage= + mapStage via replaceState.
  // Never history.back() — that walked prior region/stage picks.
  syncStageUrl(null, { push: false });
}

type MapApp = typeof import("../lib/map-app");
let mapApp: MapApp | null = null;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Filters removed from template — always match (no-op). */
function matchesFilters(_stage: Stage): boolean {
  return true;
}

/** Accordion: expand chosen region, collapse others. null = all collapsed (whole route). */
function applyRegionCollapseState(regionId: string | null): void {
  collapsedRegions.clear();
  for (const region of REGIONS) {
    if (!regionId || region.id !== regionId) collapsedRegions.add(region.id);
  }
}

/**
 * Deterministic Back/hop signal: URL can update before the accordion DOM does
 * under soft update. Tests wait on `data-active-region` instead of fixed timers.
 */
function publishActiveRegionSignal(regionId: string | null): void {
  const value = regionId || "";
  if (listEl) listEl.dataset.activeRegion = value;
  if (layoutEl) layoutEl.dataset.activeRegion = value;
}

/**
 * Camera settle after a region fit. Hop timers wait on data-active-region;
 * the next chooser tap must not start while the previous 700ms fly still
 * occupies the main thread (CI saw region hops at 2.2–3.8s under 4× CPU).
 */
let regionFocusGen = 0;
/** In-flight slope / elev work for the current region focus (settled with the camera). */
let regionSlopeWork: Promise<void> = Promise.resolve();
let regionElevWork: Promise<void> = Promise.resolve();

function markRegionFocusPending(): void {
  regionFocusGen += 1;
  if (listEl) listEl.dataset.regionFocus = "pending";
  if (layoutEl) layoutEl.dataset.regionFocus = "pending";
}

function publishRegionFocusSignal(regionId: string | null, gen: number): void {
  if (gen !== regionFocusGen) return;
  const value = regionId || "";
  if (listEl) listEl.dataset.regionFocus = value;
  if (layoutEl) layoutEl.dataset.regionFocus = value;
}

function settleRegionFocusAfterCamera(regionId: string | null): void {
  const gen = regionFocusGen;
  const m = map;
  const publish = () => publishRegionFocusSignal(regionId, gen);
  if (!m || viewAbort?.signal.aborted) {
    publish();
    return;
  }
  const publishWhenIdle = (): void => {
    if (gen !== regionFocusGen || map !== m) return;
    // Camera moveend is not enough: slope colouring, the elev strip, and
    // resumed hillshade DEM decode still run on the main thread.
    mapApp?.resumeTerrariumHillshade(m);
    void Promise.all([
      regionSlopeWork,
      regionElevWork,
      mapApp?.waitTerrariumReady(m) ?? Promise.resolve(),
    ])
      .catch(() => {})
      .finally(() => publish());
  };
  const arm = (): void => {
    if (gen !== regionFocusGen || map !== m) return;
    if (m.isMoving()) {
      m.once("moveend", publishWhenIdle);
      return;
    }
    publishWhenIdle();
  };
  // fitBounds can start the camera on the following frame.
  if (m.isMoving()) arm();
  else requestAnimationFrame(arm);
}

function scrollRegionHeaderIntoView(regionId: string): void {
  if (isMobileRouteLayout()) return;
  const header = listEl.querySelector<HTMLElement>(
    `.stage-region-group[data-region="${CSS.escape(regionId)}"] .stage-region-header`,
  );
  header?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

type MapHistoryState = {
  spa?: boolean;
  mapFs?: boolean;
  vfMapFs?: boolean;
  /** True when this entry was pushed for an open stage card. */
  mapStage?: boolean;
  idx?: number;
  [key: string]: unknown;
};

function historyHasMapFs(state: unknown = history.state): boolean {
  const st = state as MapHistoryState | null;
  return Boolean(st?.mapFs || st?.vfMapFs);
}

/** Preserve spa idx / stay* while keeping or setting the mapFs sentinel. */
function mapHistoryState(extra: MapHistoryState = {}): MapHistoryState {
  const prev =
    history.state && typeof history.state === "object"
      ? ({ ...(history.state as object) } as MapHistoryState)
      : {};
  const keepFs = pushedMapFs || historyHasMapFs() || Boolean(extra.mapFs);
  return { ...prev, spa: true, ...extra, ...(keepFs ? { mapFs: true } : {}) };
}

/** Build the next route.html href after mutating search params. */
function nextMapHref(mutate: (url: URL) => void): string | null {
  const url = new URL(location.href);
  mutate(url);
  url.searchParams.delete("id");
  url.searchParams.delete("stay");
  url.searchParams.delete("accommodations");
  const next = `${url.pathname}${url.search}${url.hash}`;
  const cur = `${location.pathname}${location.search}${location.hash}`;
  return next === cur ? null : next;
}

/** Keep mapFs on SPA history writes when the phone map sentinel is active. */
function mapFsPatch(): { mapFs?: true } {
  return pushedMapFs || historyHasMapFs() ? { mapFs: true } : {};
}

/**
 * replaceState for soft URL sync (clear stage without a view hop, deep-link
 * landings). Preserves SPA idx + mapFs via replaceSpaState.
 */
function replaceMapUrl(mutate: (url: URL) => void, patch: Record<string, unknown> = {}): void {
  if (suppressUrlSync) return;
  const next = nextMapHref(mutate);
  if (!next) return;
  replaceSpaState(next, { ...mapFsPatch(), ...patch }, { saveScroll: false });
  if (mapFsPatch().mapFs) pushedMapFs = true;
}

/**
 * pushState for a meaningful map step (region change, stage card open).
 * Hardware Back walks these entries; on-screen Close/× must not.
 */
function pushMapUrl(mutate: (url: URL) => void, patch: Record<string, unknown> = {}): void {
  if (suppressUrlSync) return;
  const next = nextMapHref(mutate);
  if (!next) return;
  const fs = Boolean(mapFsPatch().mapFs || patch.mapFs);
  pushSpaState(next, { ...mapFsPatch(), ...patch });
  if (fs) {
    pushedMapFs = true;
    mapFsStackDepth += 1;
  }
}

/**
 * Region focus: push when the region identity changes so Back undoes it.
 * Re-selecting the same region is a no-op (no duplicate entry). Explicit
 * `push: false` keeps replaceState for soft restores.
 */
function syncRegionUrl(regionId: string | null, opts: { push?: boolean } = {}): void {
  const cur = new URLSearchParams(location.search).get("region");
  const changing = (cur || null) !== (regionId || null);
  if (!changing) {
    // Same region — still drop a stale ?stage= via replace (no new entry).
    if (stageIdFromParams(new URLSearchParams(location.search))) {
      replaceMapUrl((url) => {
        url.searchParams.delete("stage");
        if (regionId) url.searchParams.set("region", regionId);
        else url.searchParams.delete("region");
      });
    }
    return;
  }
  const write = opts.push === false ? replaceMapUrl : pushMapUrl;
  write((url) => {
    if (regionId) url.searchParams.set("region", regionId);
    else url.searchParams.delete("region");
    // Changing region clears the open stage card deep link.
    url.searchParams.delete("stage");
  });
}

/**
 * Stage card URL: first open pushes so hardware Back can close the card.
 * Switching cards (or closing via ×) uses replaceState so only one card entry
 * sits on the stack — × must never history.back() through prior picks.
 */
function syncStageUrl(stageId: string | null, opts: { push?: boolean } = {}): void {
  const cur = stageIdFromParams(new URLSearchParams(location.search));
  const changing = (cur || null) !== (stageId || null);
  if (!changing) return;
  const st = history.state as MapHistoryState | null;
  // Default: push when opening a stage on a non-card entry; replace when
  // clearing or replacing an already-open card entry.
  const opening = stageId !== null;
  const alreadyCard = Boolean(st?.mapStage);
  const shouldPush = opts.push ?? (opening && !alreadyCard);
  if (opening) {
    const write = shouldPush ? pushMapUrl : replaceMapUrl;
    write(
      (url) => {
        url.searchParams.set("stage", stageId);
        if (activeRegion) url.searchParams.set("region", activeRegion);
        else url.searchParams.delete("region");
      },
      { mapStage: true },
    );
    return;
  }
  // Close × / dismiss: replace current entry, drop mapStage flag.
  const next = nextMapHref((url) => {
    url.searchParams.delete("stage");
  });
  if (!next) {
    // URL already clear of ?stage= — still strip the flag.
    replaceSpaState(`${location.pathname}${location.search}${location.hash}`, {}, {
      saveScroll: false,
      drop: ["mapStage"],
    });
    return;
  }
  replaceSpaState(next, mapFsPatch(), { saveScroll: false, drop: ["mapStage"] });
  if (mapFsPatch().mapFs) pushedMapFs = true;
}

function stageIdFromParams(params: URLSearchParams): string | null {
  return params.get("stage") || params.get("id");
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
  if (title) title.textContent = "Map";
  if (sub) {
    sub.textContent = "Aigle to Rome · choose a region to see its stages and places to stay";
    sub.hidden = false;
  }
}

/** Restore stride-decimated overview geometries after a focused-stage swap. */
function restoreOverviewGeometries(): void {
  if (!map || !mapApp || !overviewFc) return;
  const host =
    map.getContainer().closest<HTMLElement>("#map-layout, #map-canvas-wrap, #map-wrap") ||
    map.getContainer();
  // Region hops do not swap in a detailed stage track. Re-pushing the overview
  // collection re-tiles every stage line and showed up as repeated vf-route sourcedata.
  if (host instanceof HTMLElement && !host.dataset.overviewAligned && map.getSource("vf-route")) {
    return;
  }
  mapApp.setRouteOverviewData(map, overviewFc);
}

function paintRegionEmphasis(): void {
  if (!map || !mapApp) return;
  mapApp.setRegionEmphasis(map, activeRegion);
}

/** MapLibre focus for the current activeRegion — deferred off the chooser tap path. */
function applyRegionMapFocus(regionId: string | null, animate: boolean): void {
  if (!map || !mapApp || viewAbort?.signal.aborted) return;
  if (activeRegion !== regionId) return;

  // Drop DEM hillshade for the camera move. Terrarium PNG decode otherwise
  // blocks the main thread on the long jump into a large region such as Tuscany.
  mapApp.pauseTerrariumHillshade(map);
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
    paintRegionEmphasis();
    if (slopeColoursOn) {
      regionSlopeWork = new Promise((resolve) => {
        scheduleAfterPaint(() => {
          if (viewAbort?.signal.aborted || activeRegion !== regionId) {
            resolve();
            return;
          }
          void colourRegionSlope(regionId).finally(() => resolve());
        });
      });
    } else {
      regionSlopeWork = Promise.resolve();
      safeRemoveSlopeRoute();
      if (slopeLegend) slopeLegend.hidden = true;
    }
  } else {
    regionSlopeWork = Promise.resolve();
    progressive?.setActiveStageId(null);
    progressive?.setForceDetail(false);
    mapApp.highlightStageLine(map, null);
    safeRemoveSlopeRoute();
    if (slopeLegend) slopeLegend.hidden = true;
    if (overviewFc) mapApp.fitToCollection(map, overviewFc, 48, animate);
    paintRegionEmphasis();
  }
}

/** Instant in-memory region focus — no network, no map teardown. */
function applyRegion(
  regionId: string | null,
  opts: { updateUrl?: boolean; animate?: boolean; collapseOthers?: boolean } = {},
): void {
  const { updateUrl = true, animate = true, collapseOthers = true } = opts;

  activeRegion = regionId;
  activeId = null;
  if (collapseOthers) applyRegionCollapseState(regionId);
  markRegionFocusPending();

  // Publish URL before card/list/map work so SPA hop ready checks settle early.
  // Chooser taps are timed until ?region= updates — keep that path sync + tiny.
  if (updateUrl) syncRegionUrl(regionId);

  closeStageCard({ updateUrl: false });
  clearElevTapMarker();
  renderRouteSplashChrome();
  renderList();
  publishActiveRegionSignal(regionId);
  syncMobileMapChrome();

  if (regionId && !isMobileRouteLayout()) {
    requestAnimationFrame(() => scrollRegionHeaderIntoView(regionId));
  }

  if (!map || !mapApp) {
    // Region chooser must not pay MapLibre boot; start it after URL/list settle.
    // Leave data-region-focus=pending until initMap applies the camera fit.
    if (!mapReady && !mapInitPromise) {
      showMapLoading();
      void initMap();
    }
    scheduleAfterPaint(() => {
      if (viewAbort?.signal.aborted) return;
      regionElevWork = updateElevStrip();
    });
    return;
  }

  // Marker remount + fit are the expensive part under 4× CPU — defer so the
  // chooser click handler returns as soon as URL + list chrome are updated.
  scheduleAfterPaint(() => {
    if (viewAbort?.signal.aborted || activeRegion !== regionId) return;
    applyRegionMapFocus(regionId, animate);
    regionElevWork = updateElevStrip();
    settleRegionFocusAfterCamera(regionId);
  });
}

/** Grade-colour all walking stages in a region (legend visible). Generation-guarded. */
let regionSlopeGen = 0;
/** Walking-stage tracks already fetched for a region slope overlay. */
const regionSlopeTrackCache = new Map<string, GeoJSON.Feature[]>();

function safeRemoveSlopeRoute(): void {
  const app = mapApp;
  const m = map;
  if (!app || !m) return;
  try {
    app.removeSlopeRoute(m);
  } catch {
    /* mid-teardown */
  }
}

async function colourRegionSlope(regionId: string): Promise<void> {
  const app = mapApp;
  const m = map;
  if (!m || !app || !slopeColoursOn) return;
  const gen = ++regionSlopeGen;
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return;
  const walking = stages.filter((s) => region.stageIds.includes(String(s.id)) && !s.rest);
  let tracks = regionSlopeTrackCache.get(regionId);
  if (!tracks) {
    const features = await Promise.all(walking.map((s) => loadStageFeature(s)));
    if (gen !== regionSlopeGen || map !== m || mapApp !== app) return;
    if (activeId || activeRegion !== regionId || !slopeColoursOn) return;
    tracks = features.filter(
      (f): f is GeoJSON.Feature => Boolean(f && app.featureHasElevations(f)),
    );
    regionSlopeTrackCache.set(regionId, tracks);
  }
  if (gen !== regionSlopeGen || map !== m || mapApp !== app) return;
  if (activeId || activeRegion !== regionId || !slopeColoursOn) return;
  if (!tracks.length) {
    safeRemoveSlopeRoute();
    if (slopeLegend) slopeLegend.hidden = true;
    return;
  }
  const ok = await app.addSlopeRoutes(m, tracks);
  if (gen !== regionSlopeGen || map !== m || mapApp !== app) return;
  if (activeId || activeRegion !== regionId || !slopeColoursOn) return;
  if (slopeLegend) slopeLegend.hidden = !ok;
  try {
    app.reassertSlopeOverlay(m);
  } catch {
    /* mid-teardown */
  }
}

function ensureRegionExpanded(regionId: string): void {
  collapsedRegions.delete(regionId);
}

function scrollStageCardIntoView(stageId: string): void {
  if (isMobileRouteLayout()) return;
  const card = listEl.querySelector<HTMLElement>(
    `.stage-list__card[data-id="${CSS.escape(stageId)}"]`,
  );
  card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function stagesInActiveRegion(regionId: string): Stage[] {
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return [];
  const ids = new Set(region.stageIds);
  return stages.filter((s) => ids.has(String(s.id)));
}

function clearMapElevStrip(): void {
  mapElevGen += 1;
  mapElevDestroy?.();
  mapElevDestroy = null;
  clearElevTapMarker();
  if (mapElevPlotEl) mapElevPlotEl.innerHTML = "";
  syncElevStripDom();
}

function readElevOnPref(): boolean | null {
  try {
    const raw = localStorage.getItem(MAP_ELEV_ON_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    /* private mode */
  }
  return null;
}

function writeElevOnPref(on: boolean): void {
  try {
    localStorage.setItem(MAP_ELEV_ON_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}

function stageCardOpen(): boolean {
  return Boolean(mapStageCardEl && !mapStageCardEl.hidden);
}

/** Card elev only when the bottom strip is hidden — never both (no duplicate profile). */
function stageCardElevShouldShow(): boolean {
  return stageCardOpen() && !elevStripOn;
}

/**
 * Bottom strip visibility follows elevStripOn on mobile and desktop alike.
 * Stage card no longer replaces the strip; Hide swaps strip ↔ card elev.
 */
function syncElevStripDom(): void {
  const show = elevStripOn;
  mapCanvasWrapEl?.classList.toggle("is-map-elev-on", show);
  if (!mapElevStripEl) return;
  mapElevStripEl.classList.toggle("is-expanded", show);
  mapElevStripEl.classList.toggle("is-collapsed", !show);
  mapElevStripEl.hidden = !show;
  mapElevStripEl.setAttribute("aria-hidden", show ? "false" : "true");
  syncStageCardElevVisibility();
}

/** Show/hide #map-stage-card-elev without layout thrash (fixed [hidden] collapse in CSS). */
function syncStageCardElevVisibility(): void {
  const host = mapStageCardEl?.querySelector<HTMLElement>("#map-stage-card-elev");
  if (!host) return;
  const show = stageCardElevShouldShow();
  host.hidden = !show;
  host.setAttribute("aria-hidden", show ? "false" : "true");
  mapStageCardEl?.classList.toggle("has-elev", show);
  if (!show) {
    stageCardElevDestroy?.();
    stageCardElevDestroy = null;
    host.innerHTML = "";
  }
}

async function syncStageCardElevContent(): Promise<void> {
  syncStageCardElevVisibility();
  if (!stageCardElevShouldShow() || !activeId) return;
  const stage = stages.find((s) => String(s.id) === activeId);
  if (stage) await renderStageCardElev(stage);
}

/**
 * Lift bottom-left / bottom-right corner buttons above the stage card and/or
 * elev strip. Uses measured chrome so flush stacking and Hide placement stay clear.
 */
function syncMapCornerBtnLift(): void {
  const wrap = mapCanvasWrapEl;
  if (!wrap) return;
  // Elev-strip clearance is CSS (--map-elev-chrome) when no stage card — first paint
  // stays stable. With a stage card open, measure the full stack (card ± strip).
  const wrapRect = wrap.getBoundingClientRect();
  if (!(wrapRect.height > 0)) {
    wrap.style.setProperty("--map-corner-lift", "0px");
    return;
  }
  let extra = 0;
  if (mapStageCardEl && !mapStageCardEl.hidden) {
    const cardTop = mapStageCardEl.getBoundingClientRect().top;
    if (Number.isFinite(cardTop)) {
      extra = Math.max(0, Math.round(wrapRect.bottom - cardTop));
    }
  }
  wrap.style.setProperty("--map-corner-lift", `${extra}px`);
}

function scheduleMapCornerBtnLift(): void {
  requestAnimationFrame(() => {
    syncMapCornerBtnLift();
    requestAnimationFrame(() => syncMapCornerBtnLift());
  });
}

function syncElevToggleUi(): void {
  if (mapElevToggleBtn) {
    // Clear pressed/active while the elevation profile is open — the strip (and
    // aria-expanded) carry the open state; the corner icon stays visually quiet.
    mapElevToggleBtn.setAttribute("aria-pressed", "false");
    mapElevToggleBtn.setAttribute("aria-expanded", elevStripOn ? "true" : "false");
  }
  syncElevStripDom();
  scheduleMapCornerBtnLift();
}

function setElevStripOn(on: boolean, persist = true): void {
  elevStripOn = on;
  if (persist) writeElevOnPref(on);
  syncElevToggleUi();
  if (!on) {
    mapElevDestroy?.();
    mapElevDestroy = null;
    clearElevTapMarker();
    if (mapElevPlotEl) mapElevPlotEl.innerHTML = "";
    syncElevStripDom();
    // Strip hidden → paint stage elev inside the open card (live toggle).
    void syncStageCardElevContent().finally(() => scheduleMapLayoutInvalidate());
    return;
  }
  // Strip on → clear card elev and refresh the bottom strip.
  syncStageCardElevVisibility();
  void updateElevStrip().finally(() => scheduleMapLayoutInvalidate());
}

async function ensureElevProfile(): Promise<ElevProfileFile | null> {
  if (elevProfileCache) return elevProfileCache;
  try {
    const { loadElevProfile } = await elevProfileMod();
    elevProfileCache = await loadElevProfile(viewAbort?.signal);
    return elevProfileCache;
  } catch (err) {
    console.warn("Elevation profile load failed", err);
    return null;
  }
}

function approxLngLatAlongStage(stage: Stage, stageKm: number): [number, number] {
  const dist = Number.isFinite(stage.distance) && stage.distance > 0 ? stage.distance : 1;
  const t = Math.min(1, Math.max(0, stageKm / dist));
  const endLon = Number.isFinite(stage.endLon) ? stage.endLon : stage.lon;
  const endLat = Number.isFinite(stage.endLat) ? stage.endLat : stage.lat;
  return [stage.lon + (endLon - stage.lon) * t, stage.lat + (endLat - stage.lat) * t];
}

/** Pan only when the scrub marker would leave the padded viewport (no zoom). */
function panMapIfMarkerOffscreen(ll: [number, number]): void {
  if (!map) return;
  try {
    const p = map.project(ll);
    const canvas = map.getCanvas();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const pad = 56;
    if (p.x >= pad && p.x <= w - pad && p.y >= pad && p.y <= h - pad) return;
    map.panTo(ll, { duration: 0, essential: true });
  } catch {
    /* map mid-teardown */
  }
}

/**
 * Continuous elev-strip scrub (hover / drag / tap). Reuses the marker; prefers
 * cached stage GeoJSON so scrub stays sync + hop-budget friendly.
 */
function onElevStripScrub(detail: ElevStripTapDetail): void {
  if (!detail || !map || !mapApp || !MarkerCtor || !PopupCtor) return;
  const stageId = detail.stageId || activeId;
  if (!stageId) return;
  const stage = stages.find((s) => String(s.id) === stageId);
  if (!stage) return;

  // Stage-strip samples are stage-local; region/whole convert via stage offsetKm.
  const stageEntry = elevProfileCache?.stages[String(stageId)];
  const stageKm =
    stageCardOpen() && activeId === String(stageId)
      ? detail.distanceKm
      : stageEntry
        ? Math.max(0, detail.wholeKm - stageEntry.offsetKm)
        : detail.distanceKm;

  let ll: [number, number] | null = null;
  const cached = stageFeatures.get(String(stageId));
  if (cached) ll = mapApp.pointAlongTrack(cached, stageKm);
  if (!ll) ll = approxLngLatAlongStage(stage, stageKm);

  // Warm the cache without blocking this scrub frame.
  if (!cached && !stage.rest) void loadStageFeature(stage);

  const place =
    elevProfileCache?.stages[String(stageId)]?.place ||
    stage.end ||
    stage.start ||
    stage.title;
  const tip = `${place} · ${Math.round(detail.elevation)} m · ${stageKm.toFixed(1)} km`;

  if (!elevTapMarker) {
    elevTapMarker = new MarkerCtor({ color: "#c7ad73" }).setLngLat(ll).addTo(map);
    elevTapMarker.getElement().classList.add("vf-elev-tap-marker");
  } else {
    elevTapMarker.setLngLat(ll);
  }

  if (!elevTapPopup) {
    elevTapPopup = new PopupCtor({
      offset: 12,
      closeButton: false,
      maxWidth: "220px",
      className: "vf-elev-tap-popup",
    })
      .setLngLat(ll)
      .setText(tip)
      .addTo(map);
  } else {
    elevTapPopup.setLngLat(ll).setText(tip);
    try {
      if (typeof elevTapPopup.isOpen === "function" && !elevTapPopup.isOpen()) {
        elevTapPopup.addTo(map);
      }
    } catch {
      elevTapPopup.addTo(map);
    }
  }

  panMapIfMarkerOffscreen(ll);
}

/**
 * Bottom elevation strip:
 * - whole route by default (region colour bands)
 * - active region → region view
 * - open stage card → that stage's profile (0…stage km, local y-scale)
 * - card close / region change → back to region or whole
 * Fix 6: while strip is on, card elev stays hidden (no duplicate).
 */
async function updateElevStrip(): Promise<void> {
  const run = updateElevStripBody();
  regionElevWork = run;
  return run;
}

async function updateElevStripBody(): Promise<void> {
  syncElevStripDom();
  if (!elevStripOn) return;

  const plot = mapElevPlotEl;
  if (!plot || !mapElevStripEl) return;

  const gen = ++mapElevGen;
  const profile = await ensureElevProfile();
  if (gen !== mapElevGen || !elevStripOn) return;
  if (!profile) {
    clearMapElevStrip();
    return;
  }

  const { getRegionElevView, getWholeElevView, getStageElevView } = await elevProfileMod();
  const { renderMapElevStrip } = await mapElevStripMod();
  if (gen !== mapElevGen || !elevStripOn) return;

  const stageId = stageCardOpen() && activeId ? activeId : null;
  const stageView = stageId ? getStageElevView(profile, stageId) : null;
  const stage = stageId ? stages.find((s) => String(s.id) === stageId) : null;

  const view =
    stageView ??
    (activeRegion
      ? getRegionElevView(profile, activeRegion) ?? getWholeElevView(profile)
      : getWholeElevView(profile));

  const title = stageView
    ? `Elevation · ${stageView.place || stage?.title || `Stage ${stageId}`}`
    : activeRegion
      ? "Elevation"
      : "Elevation · Aigle to Rome";
  const ariaLabel = stageView
    ? `Elevation profile for ${stageView.place || stage?.title || `stage ${stageId}`}`
    : activeRegion
      ? "Region elevation profile"
      : "Full route elevation profile from Aigle to Rome";

  mapElevDestroy?.();
  mapElevDestroy = null;
  const control = renderMapElevStrip(plot, view, (d) => onElevStripScrub(d), {
    title,
    ariaLabel,
    showAxisTitles: true,
    placeForStage: (id) => profile.stages[String(id)]?.place,
  });
  mapElevDestroy = control.destroy;
  syncElevStripDom();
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

async function renderStageCardElev(stage: Stage): Promise<void> {
  const host = mapStageCardEl?.querySelector<HTMLElement>("#map-stage-card-elev");
  if (!host || !stageCardElevShouldShow()) return;
  stageCardElevDestroy?.();
  stageCardElevDestroy = null;
  const profile = await ensureElevProfile();
  if (!profile || String(stage.id) !== activeId || !stageCardElevShouldShow()) return;
  const { getStageElevView } = await elevProfileMod();
  const { renderMapElevStrip } = await mapElevStripMod();
  if (String(stage.id) !== activeId || !stageCardElevShouldShow()) return;
  const view = getStageElevView(profile, String(stage.id));
  if (!view) {
    host.innerHTML = "";
    return;
  }
  host.hidden = false;
  host.setAttribute("aria-hidden", "false");
  const control = renderMapElevStrip(host, view, (d) => onElevStripScrub(d), {
    title: "Stage elevation",
    ariaLabel: `Elevation profile for ${stage.title}`,
    showAxisTitles: true,
  });
  stageCardElevDestroy = control.destroy;
}

function stageCardMeta(stage: Stage): string {
  return stage.rest
    ? `${formatShortDate(stage.date)} · ${nonWalkingLabel(stage)}`
    : `${formatShortDate(stage.date)} · ${stage.distance.toFixed(1)} km · ${escapeHtml(stage.difficulty)}`;
}

/** Paint title + CTA immediately — thumb / elev fill in after first useful paint. */
function paintStageCardShell(stage: Stage, thumbHtml = ""): void {
  if (!mapStageCardEl) return;
  mapStageCardEl.innerHTML = `
    <div class="map-stage-card__row">
      ${thumbHtml}
      <div class="map-stage-card__body">
        <button type="button" class="map-stage-card__close" id="map-stage-card-close" aria-label="Close">✕</button>
        <strong class="map-stage-card__title">${escapeHtml(stage.title)}</strong>
        <div class="map-stage-card__meta">${stageCardMeta(stage)}</div>
        <a class="map-stage-card__cta" href="/stage.html?id=${encodeURIComponent(stage.id)}">View stage ›</a>
      </div>
    </div>
    <div class="map-stage-card__elev" id="map-stage-card-elev" hidden></div>`;
  mapStageCardEl.hidden = false;
  mapCanvasWrapEl?.classList.add("is-stage-card-open");
  syncWholeRouteBtnVisibility();
  scheduleMapCornerBtnLift();
  mapStageCardEl.querySelector("#map-stage-card-close")?.addEventListener("click", () => {
    activeId = null;
    closeStageCard({ updateUrl: true });
    restoreStageHighlight();
    renderList();
  });
}

async function fillStageCardThumb(stage: Stage): Promise<void> {
  if (!mapStageCardEl || String(stage.id) !== activeId) return;
  try {
    const bundle = await getStageImages();
    if (String(stage.id) !== activeId) return;
    const img = imageForStage(bundle, stage.id);
    const src = img ? imageUrl(img.local_url || img.thumb_url || img.full_url, 160) : "";
    if (!src) return;
    const row = mapStageCardEl.querySelector(".map-stage-card__row");
    if (!row || row.querySelector(".map-stage-card__thumb")) return;
    const thumb = document.createElement("img");
    thumb.className = "map-stage-card__thumb";
    thumb.src = src;
    thumb.alt = "";
    thumb.width = 68;
    thumb.height = 68;
    thumb.loading = "lazy";
    thumb.decoding = "async";
    row.insertBefore(thumb, row.firstChild);
    scheduleMapCornerBtnLift();
  } catch {
    /* photos optional */
  }
}

async function openStageCard(stage: Stage, opts: { pushUrl?: boolean } = {}): Promise<void> {
  if (!mapStageCardEl) return;
  // Soft history restore sets suppressUrlSync and owns card visibility. Painting
  // here would reopen the card without ?stage= (Map Back flake).
  if (suppressUrlSync) return;
  const gen = routeSyncGen;
  // Publish ?stage= immediately — do not wait on optional stage photos / elev.
  // Default push so Back closes the card; cross-region already pushed region first.
  syncStageUrl(String(stage.id), { push: opts.pushUrl ?? true });
  if (suppressUrlSync || gen !== routeSyncGen) return;
  paintStageCardShell(stage);
  if (gen !== routeSyncGen) {
    closeStageCard({ updateUrl: false });
    return;
  }
  syncElevStripDom();
  // Strip switches to this stage's profile (cached); card elev only if strip is Hide'd.
  if (elevStripOn) void updateElevStrip();
  void syncStageCardElevContent();
  scheduleMapLayoutInvalidate();
  void fillStageCardThumb(stage);
}

function appendStageCard(host: HTMLElement, stage: Stage): void {
  const li = document.createElement("li");
  const card = document.createElement("article");
  card.dataset.id = String(stage.id);
  card.className = "stage-list__card";
  if (activeId === String(stage.id)) {
    card.classList.add("is-selected");
    card.classList.add("is-active");
  }
  const metaBits = stage.rest
    ? `${formatShortDate(stage.date)} · ${nonWalkingLabel(stage)}`
    : `${formatShortDate(stage.date)} · ${stage.distance.toFixed(1)} km · ${escapeHtml(stage.difficulty)}`;
  const idxKind = stage.rest ? (isArrivalDay(stage) ? "arrival" : "rest") : "";
  card.innerHTML = `
      <div class="stage-list__body">
        <span class="idx ${idxKind}">${stageBadgeText(stage)}</span>
        <span class="meta">
          <span class="stage-list__title-row">
            <strong>${escapeHtml(stage.title)}</strong>
            <span class="stage-list__actions">
              <button type="button" class="stage-list__map-btn" data-map-focus aria-label="Show ${escapeHtml(stage.title)} on map" title="Show on map">
                <span class="stage-list__map-btn-icon" aria-hidden="true">${iconMapPin(15)}</span>
                <span class="stage-list__map-btn-label">Show on map</span>
              </button>
              <a class="stage-list__open" href="./stage.html?id=${encodeURIComponent(stage.id)}" aria-label="View stage"><span class="stage-list__open-label">View stage </span><span class="stage-list__open-arrow" aria-hidden="true">${iconChevronRight(20, 2.5)}</span><span class="stage-list__open-text">›</span></a>
            </span>
          </span>
          <span class="meta-row">${metaBits}</span>
        </span>
      </div>`;
  const focusStage = (btn?: HTMLElement | null): void => {
    // Invalidate in-flight Back/Forward updateRoute before we open a card.
    routeSyncGen += 1;
    const syncGen = routeSyncGen;
    btn?.classList.add("is-busy");
    btn?.setAttribute("aria-busy", "true");
    activeId = String(stage.id);
    ensureRegionExpanded(regionForStage(stage).id);
    renderList();
    // Paint the card + ?stage= immediately — do not wait on MapLibre/tiles
    // (stalled tiles otherwise leave Back→stage-focus hanging with no card).
    void openStageCard(stage);
    void (async () => {
      try {
        if (syncGen !== routeSyncGen) return;
        if (!mapReady) {
          showMapLoading("Loading map…");
          await initMap();
        }
        if (syncGen !== routeSyncGen) return;
        await selectStage(stage, true);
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

/** Sync expand/selection without rebuilding the whole accordion (avoids hop jank). */
function trySyncListState(): boolean {
  if (listEl.dataset.ready !== "1") return false;
  const groups = [...listEl.querySelectorAll<HTMLElement>(".stage-region-group[data-region]")];
  if (!groups.length) return false;

  // Whole route row is outside [data-region] groups — keep pressed/selected in sync.
  const wholeGroup = listEl.querySelector<HTMLElement>(".stage-region-group--whole");
  const wholeBtn = listEl.querySelector<HTMLButtonElement>("#stage-list-whole-route");
  if (wholeGroup && wholeBtn) {
    wholeGroup.classList.toggle("is-selected", !activeRegion);
    wholeBtn.setAttribute("aria-pressed", String(!activeRegion));
  }

  for (const group of groups) {
    const rid = group.dataset.region;
    if (!rid) return false;
    const expanded = !collapsedRegions.has(rid);
    const header = group.querySelector<HTMLButtonElement>(".stage-region-header");
    const stagesUl = group.querySelector<HTMLUListElement>(".stage-region-stages");
    if (!header || !stagesUl) return false;
    header.setAttribute("aria-expanded", String(expanded));
    group.classList.toggle("is-selected", activeRegion === rid);
    if (expanded) {
      stagesUl.hidden = false;
      if (stagesUl.childElementCount === 0) {
        const regionStages = stages.filter(
          (s) => matchesFilters(s) && regionForStage(s).id === rid,
        );
        for (const stage of regionStages) appendStageCard(stagesUl, stage);
      } else {
        for (const card of stagesUl.querySelectorAll<HTMLElement>(".stage-list__card")) {
          const on = card.dataset.id === activeId;
          card.classList.toggle("is-selected", on);
          card.classList.toggle("is-active", on);
        }
      }
    } else {
      stagesUl.hidden = true;
      // Drop cards when collapsed so global `.stage-list__card` queries only see
      // the open region (matches prior full-rebuild DOM shape).
      if (stagesUl.childElementCount) stagesUl.replaceChildren();
    }
  }
  return true;
}

function renderList(): void {
  if (trySyncListState()) return;

  const visible = stages.filter(matchesFilters);
  listEl.innerHTML = "";
  listEl.dataset.ready = "1";
  if (!visible.length) {
    listEl.innerHTML = `<li class="muted" style="padding:1rem">No stages match.</li>`;
    return;
  }

  // Desktop sidebar: Whole route first (same action as mobile chooser / map-whole-route).
  const wholeGroup = document.createElement("li");
  wholeGroup.className = "stage-region-group stage-region-group--whole";
  wholeGroup.style.setProperty("--region-accent", "#062038");
  if (!activeRegion) wholeGroup.classList.add("is-selected");
  const wholeBtn = document.createElement("button");
  wholeBtn.type = "button";
  wholeBtn.id = "stage-list-whole-route";
  wholeBtn.className = "stage-region-header stage-region-header--whole";
  wholeBtn.setAttribute("aria-pressed", String(!activeRegion));
  wholeBtn.innerHTML = `
      <span class="stage-region-header__accent" aria-hidden="true"></span>
      <span class="stage-region-header__chevron stage-region-header__chevron--spacer" aria-hidden="true"></span>
      <span class="stage-region-header__name">Whole route</span>
      <span class="stage-region-header__meta">${escapeHtml(regionGroupSummary(visible))}</span>`;
  wholeBtn.addEventListener("click", () => {
    applyRegion(null, { updateUrl: true, animate: true });
  });
  wholeGroup.appendChild(wholeBtn);
  listEl.appendChild(wholeGroup);

  // Today — same row chrome as Whole route; focuses the calendar day's stage.
  const todayGroup = document.createElement("li");
  todayGroup.className = "stage-region-group stage-region-group--whole stage-region-group--today";
  todayGroup.style.setProperty("--region-accent", "#7b6432");
  const todayBtn = document.createElement("button");
  todayBtn.type = "button";
  todayBtn.id = "stage-list-today";
  todayBtn.className = "stage-region-header stage-region-header--whole";
  todayBtn.setAttribute("aria-pressed", "false");
  todayBtn.innerHTML = `
      <span class="stage-region-header__accent" aria-hidden="true"></span>
      <span class="stage-region-header__chevron stage-region-header__chevron--spacer" aria-hidden="true"></span>
      <span class="stage-region-header__name">Today</span>
      <span class="stage-region-header__meta">Calendar day</span>`;
  todayBtn.addEventListener("click", () => {
    focusTodayStage();
  });
  todayGroup.appendChild(todayBtn);
  listEl.appendChild(todayGroup);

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
    header.setAttribute("aria-controls", `stage-region-stages-${region.id}`);
    header.innerHTML = `
      <span class="stage-region-header__accent" aria-hidden="true"></span>
      <span class="stage-region-header__chevron" aria-hidden="true"></span>
      <span class="stage-region-header__name">${escapeHtml(region.groupLabel)}</span>
      <span class="stage-region-header__meta">${escapeHtml(regionGroupSummary(regionStages))}</span>`;
    if (activeRegion === region.id) group.classList.add("is-selected");
    header.addEventListener("click", () => {
      // Accordion: opening one collapses others + applyRegion; closing open → whole route.
      if (activeRegion === region.id && !collapsedRegions.has(region.id)) {
        applyRegion(null, { updateUrl: true, animate: true });
        return;
      }
      applyRegion(region.id, { updateUrl: true, animate: true });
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
}

function featureHasElevation(feature: GeoJSON.Feature | null | undefined): boolean {
  const elevs = feature?.properties?.elevations;
  return Array.isArray(elevs) && elevs.length > 0;
}

async function loadStageFeature(stage: Stage): Promise<GeoJSON.Feature | null> {
  if (stage.rest) return null;
  const id = String(stage.id);
  const cached = stageFeatures.get(id);
  if (featureHasElevation(cached)) return cached!;

  const feature = await storeLoadStageFeature(stage);
  if (feature) stageFeatures.set(id, feature);
  return feature;
}

async function selectStage(stage: Stage, openCard: boolean): Promise<void> {
  // Capture at entry — Back's updateRoute bumps routeSyncGen to cancel us.
  const gen = routeSyncGen;
  regionSlopeGen += 1;
  activeId = String(stage.id);
  const stageRegionId = regionForStage(stage).id;
  // Region follows stage only when a region is already selected. Whole route
  // stays Whole route — pill/polygon/accordion do not flip to a chapter.
  const switchingRegion = Boolean(activeRegion) && activeRegion !== stageRegionId;
  if (switchingRegion) {
    // Apply the stage's region in memory only — do NOT push a region-only
    // history entry. openStageCard → syncStageUrl pushes one entry with both
    // region= + stage=. × then replaceState-clears stage (stays on this region);
    // hardware Back returns to the prior region. A separate region push would
    // leave a duplicate region entry after × so Back would appear to no-op.
    activeRegion = stageRegionId;
    applyRegionCollapseState(stageRegionId);
    paintRegionEmphasis();
    if (map && mapApp) {
      const region = REGIONS.find((r) => r.id === stageRegionId);
      if (region) mapApp.highlightRegionStages(map, region.stageIds);
    }
  } else if (activeRegion) {
    ensureRegionExpanded(activeRegion);
  } else {
    // Whole route: expand the stage's group in the list for desktop context only.
    ensureRegionExpanded(stageRegionId);
  }
  if (isMobileRouteLayout() && mapWholeRouteBtn) {
    mapWholeRouteBtn.hidden = !activeRegion;
  }
  renderList();
  scrollStageCardIntoView(activeId);
  clearElevTapMarker();

  if (gen !== routeSyncGen) return;

  if (!map || !mapApp) {
    if (openCard) void openStageCard(stage);
    syncMobileMapChrome();
    return;
  }
  progressive?.setForceDetail(true);
  progressive?.setActiveStageId(activeId);
  mapApp.highlightStageLine(map, activeId);

  if (openCard) void openStageCard(stage);

  const feature = await loadStageFeature(stage);
  if (
    gen !== routeSyncGen ||
    !map ||
    !mapApp ||
    viewAbort?.signal.aborted ||
    String(stage.id) !== activeId
  ) {
    return;
  }

  if (feature) {
    if (overviewFc) {
      mapApp.setRouteOverviewData(map, overviewFc, activeId, feature);
    }
    mapApp.fitToFeature(map, feature, 110, true, 11);
    if (slopeColoursOn && mapApp.featureHasElevations(feature)) {
      const ok = await mapApp.addSlopeRoute(map, feature);
      if (!map || !mapApp || viewAbort?.signal.aborted || String(stage.id) !== activeId) return;
      if (slopeLegend) slopeLegend.hidden = !ok;
      mapApp.reassertSlopeOverlay(map);
    } else {
      safeRemoveSlopeRoute();
      if (slopeLegend) slopeLegend.hidden = true;
    }
  } else {
    restoreOverviewGeometries();
    safeRemoveSlopeRoute();
    if (slopeLegend) slopeLegend.hidden = true;
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 10, speed: 0.85 });
  }
  syncMobileMapChrome();
}

/**
 * Legacy `route.html?stay=` bookmarks redirected into the stage explorer.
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

function scheduleTownLabels(): void {
  // Defer label work so stage-card / region fit paints first.
  scheduleAfterPaint(() => {
    void (async () => {
      if (!map || viewAbort?.signal.aborted) return;
      try {
        const towns = await townLabelsMod();
        if (!map || viewAbort?.signal.aborted) return;
        towns.lightenBasemapPlaceLabels(map);
        towns.ensureTownLabelsLayer(map, stages);
      } catch {
        /* optional polish */
      }
    })();
  });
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
  scheduleTownLabels();

  if (activeId) {
    const focused = stages.find((s) => String(s.id) === activeId);
    const feat = focused ? await loadStageFeature(focused) : null;
    if (!map || !mapApp || viewAbort?.signal.aborted) return;
    if (feat) {
      mapApp.setRouteOverviewData(map, fc, activeId, feat);
      if (slopeColoursOn && mapApp.featureHasElevations(feat)) {
        await mapApp.addSlopeRoute(map, feat);
        if (!map || !mapApp || viewAbort?.signal.aborted) return;
        if (slopeLegend) slopeLegend.hidden = false;
      } else {
        safeRemoveSlopeRoute();
        if (slopeLegend) slopeLegend.hidden = true;
      }
    } else {
      safeRemoveSlopeRoute();
      if (slopeLegend) slopeLegend.hidden = true;
    }
  } else if (activeRegion && slopeColoursOn) {
    await colourRegionSlope(activeRegion);
    if (!map || !mapApp || viewAbort?.signal.aborted) return;
  } else {
    safeRemoveSlopeRoute();
    if (slopeLegend) slopeLegend.hidden = true;
  }
  if (!map || !mapApp || viewAbort?.signal.aborted) return;
  if (activeId) mapApp.highlightStageLine(map, activeId);
  else if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) mapApp.highlightRegionStages(map, region.stageIds);
  } else {
    mapApp.highlightStageLine(map, null);
  }
  paintRegionEmphasis();
}

function setCooperativeGestures(enabled: boolean): void {
  if (!map) return;
  try {
    const handler = map.cooperativeGestures;
    if (!handler) return;
    if (enabled) handler.enable();
    else handler.disable();
  } catch {
    /* map mid-teardown */
  }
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

    const mapOpts = {
      center: [10.2, 44.2] as [number, number],
      zoom: 5.5,
      cooperativeGestures: !isMobileRouteLayout(),
    };

    const mapEl = document.querySelector<HTMLElement>("#map");
    if (!mapEl || viewAbort?.signal.aborted) return;
    mapEl.dataset.routePaint = "pending";
    fitMapLayoutToViewport();
    map = mapApp.createMap(mapEl, "editorial", mapOpts);
    // Belt-and-suspenders: keep gestures aligned if createMap ignored the opt.
    setCooperativeGestures(!isMobileRouteLayout());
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
    if (mapCanvasWrap && typeof ResizeObserver !== "undefined") {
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
    // Expand omitted — stage card needs the corner; mobile is already fullscreen.
    // Zoom stack is prerendered in route.html; wire animated +/- via shared helper.
    if (mapCanvasWrap) mapApp.enableZoomControls(map, mapCanvasWrap);
    const locateBtn = document.querySelector<HTMLButtonElement>("#locate-me");
    if (locateBtn) mapApp.enableLocate(map, locateBtn);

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
    if (!map || !mapApp || viewAbort?.signal.aborted) return;

    hideMapLoading();

    await mapApp.waitForRoutePaint(map, 12000);
    if (!map || !mapApp || viewAbort?.signal.aborted) return;

    const { resolveMilestones } = await import("../lib/milestones");
    if (!map || !mapApp || viewAbort?.signal.aborted) return;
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

    // Prefer LIVE URL / in-memory focus over the boot-start snapshot. Soft Back
    // + a stage tap during waitForRoutePaint used to lose the card when this
    // tail re-applied a stale region-only focus (closes card, flakes Map Back).
    const liveParams = new URLSearchParams(location.search);
    const focus = activeId || stageIdFromParams(liveParams) || stageIdFromParams(params);
    const regionToApply =
      activeRegion ||
      liveParams.get("region") ||
      initialRegion;

    if (focus) {
      const stage = stages.find((s) => String(s.id) === focus);
      if (stage) {
        await selectStage(stage, true);
      } else if (regionToApply) {
        applyRegion(regionToApply, { updateUrl: false, animate: false });
      } else if (overviewFc) {
        markRegionFocusPending();
        mapApp.fitToCollection(map, overviewFc, 48, false);
        settleRegionFocusAfterCamera(null);
      }
    } else if (regionToApply) {
      // Do not clobber a stage card opened while init was in flight.
      if (!activeId && !stageIdFromParams(liveParams)) {
        applyRegion(regionToApply, { updateUrl: false, animate: false });
      } else {
        markRegionFocusPending();
        applyRegionMapFocus(regionToApply, false);
        settleRegionFocusAfterCamera(regionToApply);
      }
    } else if (overviewFc) {
      markRegionFocusPending();
      mapApp.fitToCollection(map, overviewFc, 48, false);
      settleRegionFocusAfterCamera(null);
    }
    if (!map || !mapApp || viewAbort?.signal.aborted) return;
    mapApp.scheduleTerrariumHillshade(map);
    const prefetchSlopeTracks = (): void => {
      for (const stage of stages) {
        if (!stage.rest) void loadStageFeature(stage);
      }
    };
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(prefetchSlopeTracks, { timeout: 1800 });
    } else {
      window.setTimeout(prefetchSlopeTracks, 500);
    }

    mapReady = true;
  } finally {
    hideMapLoading();
    // Soft Back aborts mid-init: drop the settled promise so the re-armed
    // updateRoute can start a fresh boot instead of returning a dead no-op.
    if (!mapReady) mapInitPromise = null;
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

function fillRegionChooser(): void {
  if (regionChooserFilled && regionChooserList?.childElementCount) return;
  if (regionChooserWholeMeta) {
    regionChooserWholeMeta.textContent = regionGroupSummary(stages);
  }
  if (regionChooserWhole) {
    regionChooserWhole.classList.toggle("is-selected", !activeRegion);
    regionChooserWhole.setAttribute("aria-pressed", String(!activeRegion));
  }
  if (!regionChooserList) return;
  regionChooserList.innerHTML = REGIONS.map((r) => {
    const regionStages = stagesInActiveRegion(r.id);
    const selected = activeRegion === r.id;
    return `<li>
      <button type="button" class="region-chooser__row${selected ? " is-selected" : ""}" data-region="${escapeHtml(r.id)}" aria-pressed="${selected}">
        <span class="region-chooser__accent" style="background:${escapeHtml(r.accent)}" aria-hidden="true"></span>
        <span class="region-chooser__body">
          <span class="region-chooser__name">${escapeHtml(r.groupLabel)}</span>
          <span class="region-chooser__meta">${escapeHtml(regionGroupSummary(regionStages))}</span>
        </span>
      </button>
    </li>`;
  }).join("");
  regionChooserList.querySelectorAll<HTMLButtonElement>("button[data-region]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region");
      closeRegionChooser();
      if (id) applyRegion(id, { updateUrl: true, animate: true });
    });
  });
  regionChooserFilled = true;
}

function openRegionChooser(): void {
  if (!regionChooserEl) return;
  fillRegionChooser();
  regionChooserEl.hidden = false;
}

function closeRegionChooser(): void {
  if (!regionChooserEl) return;
  regionChooserEl.hidden = true;
}

function leaveMapToJourney(): void {
  leavingMapFs = true;
  pushedMapFs = false;
  mapFsStackDepth = 0;
  setRouteMapFullscreen(false);
  // journey.html is a standalone page (not in the SPA view map). Using go()
  // would pushState /journey.html then parseLocation → home.
  const href = new URL("./journey.html", location.href).href;
  location.assign(href);
}

function closeMapNavigation(): void {
  // On-screen Close must exit the map in ONE tap — never step back through
  // region/stage picks (that is reserved for the browser/hardware Back button).
  if (pushedMapFs || historyHasMapFs()) {
    leavingMapFs = true;
    const depth = Math.max(1, mapFsStackDepth || (historyHasMapFs() ? 1 : 0));
    mapFsStackDepth = 0;
    pushedMapFs = false;
    closeRegionChooser();
    setRouteMapFullscreen(false);
    // Keep the current region/stage URL on this entry, but strip mapFs so a
    // later Back into it cannot re-enter fullscreen.
    const url = `${location.pathname}${location.search}${location.hash}`;
    replaceSpaState(url, {}, { saveScroll: false, drop: ["mapFs", "vfMapFs", "mapStage"] });
    // Pop the mapFs stack + the under-route SPA entry to return to the opener
    // (journey/stage/…). One gesture — not N× history.back().
    history.go(-(depth + 1));
    return;
  }
  leaveMapToJourney();
}

function onMapFsPopState(e: PopStateEvent): void {
  if (leavingMapFs) return;
  const stillFs = historyHasMapFs(e.state);
  if (stillFs) {
    pushedMapFs = true;
    // Hardware Back undid one region/stage entry while staying on the map.
    if (mapFsStackDepth > 1) mapFsStackDepth -= 1;
    return;
  }
  if (!pushedMapFs) return;
  // Left the mapFs sentinel while the under-entry is still /route.html (SPA or
  // full load). One more Back returns to whoever opened Map (stage, journey, …).
  // Do not hard-navigate to journey here — that trapped stage→Map→Back on journey.
  pushedMapFs = false;
  mapFsStackDepth = 0;
  setRouteMapFullscreen(false);
  if (location.pathname.includes("route")) {
    history.back();
  }
}

/** True when /route.html was opened from another same-origin page (link/tab/SPA). */
function arrivedFromInSiteLink(): boolean {
  try {
    if (sessionStorage.getItem("vf-spa-hop") === "1") return true;
  } catch {
    /* private mode */
  }
  try {
    if (!document.referrer) return false;
    const ref = new URL(document.referrer);
    // Journey is a standalone page; Map tabs elsewhere use the SPA. Both count.
    return ref.origin === location.origin && !/route\.html/i.test(ref.pathname);
  } catch {
    return false;
  }
}

/**
 * Push one {mapFs:true} entry when the phone map opens from an in-site link/tab.
 * Cold landings / reloads on /route.html do not push — Close then goes to journey.
 */
function pushMapFsHistory(): void {
  if (leavingMapFs || !isMobileRouteLayout()) return;
  if (historyHasMapFs()) {
    pushedMapFs = true;
    if (mapFsStackDepth < 1) mapFsStackDepth = 1;
    return;
  }
  if (pushedMapFs) return;

  const nav = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  const navType = nav?.type || "navigate";
  if (navType === "reload" || navType === "back_forward") {
    pushedMapFs = historyHasMapFs();
    if (pushedMapFs && mapFsStackDepth < 1) mapFsStackDepth = 1;
    return;
  }

  if (!arrivedFromInSiteLink()) {
    pushedMapFs = false;
    return;
  }

  const url = `${location.pathname}${location.search}${location.hash}`;
  history.pushState(mapHistoryState({ mapFs: true }), "", url);
  pushedMapFs = true;
  mapFsStackDepth = 1;
}

function setSlopeColoursOn(on: boolean): void {
  slopeColoursOn = on;
  mapSlopeToggleBtn?.setAttribute("aria-pressed", String(on));
  slopeLegend?.classList.toggle("is-colours-off", !on);
  if (!map || !mapApp) return;
  if (!on) {
    safeRemoveSlopeRoute();
    // Keep Gradient at top-right so Slope colours can be turned back on.
    return;
  }
  if (activeId) {
    const stage = stages.find((s) => String(s.id) === activeId);
    if (stage) {
      void (async () => {
        const feature = await loadStageFeature(stage);
        if (!map || !mapApp || !slopeColoursOn || String(stage.id) !== activeId) return;
        if (feature && mapApp.featureHasElevations(feature)) {
          const ok = await mapApp.addSlopeRoute(map, feature);
          if (slopeLegend) slopeLegend.hidden = !ok;
          mapApp.reassertSlopeOverlay(map);
        }
      })();
    }
  } else if (activeRegion) {
    void colourRegionSlope(activeRegion);
  }
}

function resetRouteState(): void {
  cancelDeferredMapBoot();
  lastMapBootInteractionMs = 0;
  clearMapExpandedLock();
  clearMapElevStrip();
  stageCardElevDestroy?.();
  stageCardElevDestroy = null;
  // Invalidate in-flight slope / layer work before nulling map handles.
  regionSlopeGen += 1;
  mapElevGen += 1;
  stages = [];
  map = null;
  progressive = null;
  activeId = null;
  activeRegion = null;
  regionFocusGen += 1;
  // resetRouteState runs before bindDom on first mount — listEl may be unset.
  if (listEl) delete listEl.dataset.regionFocus;
  if (layoutEl) delete layoutEl.dataset.regionFocus;
  collapsedRegions.clear();
  elevProfileCache = null;
  regionSlopeTrackCache.clear();
  stageFeatures = new Map();
  overviewFc = null;
  elevTapPopup = null;
  mapReady = false;
  mapInitPromise = null;
  MarkerCtor = null;
  PopupCtor = null;
  mapApp = null;
  regionChooserFilled = false;
}

async function mountRoute(_root: HTMLElement, ctx: ViewContext): Promise<void> {
  resetRouteState();
  leavingMapFs = false;
  mapFsStackDepth = 0;
  viewAbort = new AbortController();
  ctx.signal.addEventListener("abort", () => viewAbort?.abort(), { once: true });
  replaceUrlFn = ctx.replaceUrl;
  const tabsHost = document.querySelector("#route-section-tabs");
  if (tabsHost) tabsHost.innerHTML = routeSectionTabsHTML("map");
  bindDom();

  const params = ctx.params;
  routeParams = params;
  const legacyStay = params.get("stay");
  if (legacyStay) {
    const redirected = await redirectLegacyStayDeepLink(legacyStay, ctx.go);
    if (redirected || viewAbort.signal.aborted) return;
  }

  // Default: all collapsed (whole route). ?region= / ?stage= deep links restore.
  const region = params.get("region");
  const focusId = stageIdFromParams(params);
  if (region && REGIONS.some((r) => r.id === region)) {
    activeRegion = region;
    applyRegionCollapseState(region);
  } else {
    applyRegionCollapseState(null);
  }

  if (mapLoadingEl) {
    mapLoadingEl.hidden = true;
    mapLoadingEl.setAttribute("aria-busy", "false");
  }

  const elevPref = readElevOnPref();
  elevStripOn = elevPref ?? true;
  slopeColoursOn = true;
  mapSlopeToggleBtn?.setAttribute("aria-pressed", "true");
  syncElevToggleUi();
  syncMobileMapChrome();
  pushMapFsHistory();
  popstateHandler = onMapFsPopState;
  window.addEventListener("popstate", popstateHandler);

  stages = await getStages();
  if (viewAbort.signal.aborted) return;
  let focusedStage: Stage | null = null;
  if (focusId) {
    focusedStage = stages.find((s) => String(s.id) === focusId) ?? null;
    if (focusedStage) {
      activeId = String(focusedStage.id);
      const rid = regionForStage(focusedStage).id;
      if (activeRegion) {
        // ?region= was present — stage's chapter wins over a mismatched region.
        activeRegion = rid;
        applyRegionCollapseState(rid);
      } else {
        // Whole-route deep link with ?stage= — keep Whole route selected.
        ensureRegionExpanded(rid);
      }
    }
  }
  renderRouteSplashChrome();
  renderList();
  publishActiveRegionSignal(activeRegion);
  syncMobileMapChrome();
  // Prefill chooser off the hop path so the first Choose-region tap is cheap.
  fillRegionChooser();

  // Deep link / Back restore: paint the stage card before map + elev boot so
  // one hop stays under the click budget (card no longer waits on MapLibre).
  if (focusedStage) {
    suppressUrlSync = true;
    try {
      paintStageCardShell(focusedStage);
      syncElevStripDom();
    } finally {
      suppressUrlSync = false;
    }
    void fillStageCardThumb(focusedStage);
  }

  mapCloseBtn?.addEventListener("click", () => closeMapNavigation());
  mapChooseRegionBtn?.addEventListener("click", () => openRegionChooser());
  document.querySelector("#region-chooser-close")?.addEventListener("click", () => closeRegionChooser());
  document
    .querySelector("#region-chooser-backdrop")
    ?.addEventListener("click", () => closeRegionChooser());
  regionChooserWhole?.addEventListener("click", () => {
    closeRegionChooser();
    applyRegion(null, { updateUrl: true, animate: true });
  });
  regionChooserToday?.addEventListener("click", () => {
    closeRegionChooser();
    focusTodayStage();
  });

  mapElevHideBtn?.addEventListener("click", () => setElevStripOn(false));
  mapElevToggleBtn?.addEventListener("click", () => setElevStripOn(!elevStripOn));
  mapSlopeToggleBtn?.addEventListener("click", () => setSlopeColoursOn(!slopeColoursOn));
  mapWholeRouteBtn?.addEventListener("click", () => {
    applyRegion(null, { updateUrl: true, animate: true });
  });

  fitMapLayoutToViewport();
  resizeHandler = () => {
    syncMobileMapChrome();
    setCooperativeGestures(!isMobileRouteLayout());
    syncElevStripDom();
    fitMapLayoutToViewport();
    scheduleMapCornerBtnLift();
  };
  window.addEventListener("resize", resizeHandler);
  window.addEventListener("orientationchange", resizeHandler);
  // Android Chrome toolbar: visualViewport shrinks while innerHeight may not.
  window.visualViewport?.addEventListener("resize", resizeHandler);
  window.visualViewport?.addEventListener("scroll", resizeHandler);
  requestAnimationFrame(() => fitMapLayoutToViewport());
  setTimeout(fitMapLayoutToViewport, 120);

  const bootMapNow = () => {
    cancelDeferredMapBoot();
    void initMap();
  };
  document.querySelector("#zoom-in")?.addEventListener("click", bootMapNow, { once: true });
  document.querySelector("#zoom-out")?.addEventListener("click", bootMapNow, { once: true });
  mapLocateBtn?.addEventListener("click", bootMapNow, { once: true });
  mapWholeRouteBtn?.addEventListener("click", bootMapNow, { once: true });
  mapElevToggleBtn?.addEventListener("click", bootMapNow, { once: true });
  // Do NOT boot MapLibre on Choose region — opening the sheet must stay cheap.
  // applyRegion() starts the map after the URL settles when a region is picked.
  // Reset map was removed — Whole route covers that action (sidebar / chooser / pill).
  document.querySelector("#map-canvas-wrap")?.addEventListener(
    "pointerdown",
    bootMapNow,
    { once: true, passive: true },
  );

  lastMapBootInteractionMs = 0;
  // Deep links need the map immediately; elev strip waits until after first paint.
  if (focusedStage || activeRegion) {
    showMapLoading();
    void initMap().finally(() => {
      scheduleAfterPaint(() => {
        if (!viewAbort?.signal.aborted) void updateElevStrip();
        if (focusedStage && String(focusedStage.id) === activeId) {
          void renderStageCardElev(focusedStage);
        }
      });
    });
  } else {
    scheduleDeferredMapBoot();
    scheduleAfterPaint(() => {
      if (!viewAbort?.signal.aborted) void updateElevStrip();
    });
  }
}

async function updateRoute(ctx: ViewContext): Promise<boolean> {
  replaceUrlFn = ctx.replaceUrl;
  // Soft Back/Forward aborts the previous ctx.signal, which also aborted
  // viewAbort via the mount listener. Re-arm so map init / selectStage stay live
  // (otherwise doInitMap early-returns, mapReady stays false, and later Back
  // steps race a dead abort signal).
  viewAbort = new AbortController();
  ctx.signal.addEventListener("abort", () => viewAbort?.abort(), { once: true });

  const stayId = ctx.params.get("stay");
  if (stayId) {
    return redirectLegacyStayDeepLink(stayId, ctx.go);
  }
  const region = ctx.params.get("region");
  const focusId = stageIdFromParams(ctx.params);
  // Invalidate in-flight focusStage→selectStage work from a prior tap. Without
  // this, Back closes the card and then the older selectStage re-opens it
  // (URL already cleared → Map Back waitForFunction hangs on card hidden).
  routeSyncGen += 1;
  const syncGenAtStart = routeSyncGen;

  suppressUrlSync = true;
  try {
    // Soft Back/forward with ?stage= — show the card before map work finishes.
    if (focusId) {
      const stage = stages.find((s) => String(s.id) === focusId);
      if (stage) {
        activeId = String(stage.id);
        const rid = regionForStage(stage).id;
        if (activeRegion) {
          activeRegion = rid;
          applyRegionCollapseState(rid);
        } else {
          // Whole-route + ?stage= — keep Whole route (Fix 12).
          ensureRegionExpanded(rid);
        }
        paintStageCardShell(stage);
        syncElevStripDom();
        void fillStageCardThumb(stage);
        publishActiveRegionSignal(activeRegion);
      }
    } else {
      // Reconcile accordion from ?region= BEFORE map work. Otherwise Back leaves
      // the previous region expanded while the URL already changed.
      if (activeId) {
        activeId = null;
        closeStageCard({ updateUrl: false });
        restoreStageHighlight();
      }
      if (region && REGIONS.some((r) => r.id === region)) {
        applyRegion(region, { updateUrl: false, animate: true });
      } else if (!region) {
        applyRegion(null, { updateUrl: false, animate: true });
      } else {
        publishActiveRegionSignal(activeRegion);
      }
    }
  } finally {
    // Release before map boot so a user stage tap can push ?stage= / open the
    // card while tiles are still loading.
    suppressUrlSync = false;
  }

  // NEVER await initMap/selectStage here. Soft updates run on the SPA activate
  // queue — blocking on MapLibre left later Back entries queued while the URL
  // had already changed, so the stage card stayed open with no ?stage=
  // (intermittent "Map + Planner Back" waitForFunction flake).
  if (focusId) {
    const stage = stages.find((s) => String(s.id) === focusId);
    if (stage) {
      void (async () => {
        if (!mapReady) await initMap();
        if (syncGenAtStart !== routeSyncGen) return;
        await selectStage(stage, true);
      })();
    }
  } else if (!mapReady) {
    void initMap();
  }
  if (!isMobileRouteLayout()) {
    layoutEl?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  return true;
}

function unmountRoute(): void {
  viewAbort?.abort();
  viewAbort = null;
  unwireSlopeLegend?.();
  unwireSlopeLegend = null;
  if (popstateHandler) {
    window.removeEventListener("popstate", popstateHandler);
    popstateHandler = null;
  }
  pushedMapFs = false;
  mapFsStackDepth = 0;
  leavingMapFs = false;
  setRouteMapFullscreen(false);
  closeRegionChooser();
  closeStageCard({ updateUrl: false });
  clearElevTapMarker();
  townLabelsCached?.removeTownLabelsLayer(map);
  cancelDeferredMapBoot();
  if (resizeHandler) {
    window.removeEventListener("resize", resizeHandler);
    window.removeEventListener("orientationchange", resizeHandler);
    window.visualViewport?.removeEventListener("resize", resizeHandler);
    window.visualViewport?.removeEventListener("scroll", resizeHandler);
  }
  resizeHandler = null;
  document.documentElement.style.removeProperty("--vf-vv-height");
  document.documentElement.style.removeProperty("--vf-vv-top");
  mapCanvasWrapEl?.classList.remove(
    "is-map-tools-open",
    "is-map-region-open",
    "is-map-elev-on",
    "is-stage-card-open",
  );
  mapResizeObserver?.disconnect();
  mapResizeObserver = null;

  const prog = progressive;
  progressive = null;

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

  destroyAllMaps();
  resetRouteState();
}

export const routeView: ViewModule = {
  id: "route",
  title: "Map | Via Francigena 2027",
  bodyClass: "map-page",
  template: routeTemplate,
  mount: mountRoute,
  unmount: unmountRoute,
  update: updateRoute,
};
