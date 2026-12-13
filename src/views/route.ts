import "../styles/base.css";
import "../styles/map.css";
import "../styles/accommodations.css";
import { breadcrumbHTML, type Crumb } from "../lib/breadcrumbs";
import { destroyAllMaps } from "../runtime/map-registry";
import { loadStageFeature as storeLoadStageFeature } from "../spa/store";
import type { ViewModule, ViewContext } from "../spa/types";
import { routeTemplate } from "./templates/route";
import { formatShortDate, getStages } from "../lib/stages";
import { REGIONS, regionForStage, regionGroupSummary, regionView } from "../lib/regions";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import type { Chart } from "chart.js";
import type { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import type { BasemapId, MapExpandControl } from "../lib/map-app";
import type { Stay } from "../lib/accommodations";
import {
  enableCollapsibleMapTools,
  type CollapsibleMapTools,
} from "../lib/map-tools-ui";
import { clearMapExpandedLock } from "../lib/map-expand-lock";
import { fetchJsonOrNull } from "../runtime/fetch";

/** Keep scheme-less websites from becoming relative hrefs (no accommodations import). */
function websiteHref(raw: string | undefined | null): string {
  const url = String(raw || "").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (/^\/\//.test(url)) return `https:${url}`;
  return `https://${url}`;
}

let listEl!: HTMLUListElement;
let layoutEl!: HTMLElement;
let elevDock!: HTMLElement;
let elevTitle!: HTMLElement;
let elevCanvas!: HTMLCanvasElement;
let elevLive: HTMLElement | null = null;
let slopeLegend: HTMLElement | null = null;
let qInput!: HTMLInputElement;
let typeSelect!: HTMLSelectElement;
let diffSelect!: HTMLSelectElement;
let regionPills!: HTMLElement;
let mapLoadingEl: HTMLElement | null = null;
let resizeHandler: (() => void) | null = null;
let viewAbort: AbortController | null = null;
let goFn: ViewContext["go"] | null = null;
let replaceUrlFn: ViewContext["replaceUrl"] | null = null;

function bindDom(): void {
  listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
  layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
  elevDock = document.querySelector<HTMLElement>("#elevation-dock")!;
  elevTitle = document.querySelector<HTMLElement>("#elev-title")!;
  elevCanvas = document.querySelector<HTMLCanvasElement>("#elev-chart")!;
  elevLive = document.querySelector<HTMLElement>("#elev-live");
  slopeLegend = document.querySelector<HTMLElement>("#slope-legend");
  qInput = document.querySelector<HTMLInputElement>("#filter-q")!;
  typeSelect = document.querySelector<HTMLSelectElement>("#filter-type")!;
  diffSelect = document.querySelector<HTMLSelectElement>("#filter-difficulty")!;
  regionPills = document.querySelector<HTMLElement>("#region-pills")!;
  mapLoadingEl = document.querySelector<HTMLElement>("#map-loading");
}

/** Keep map + RHS elevation dock inside the desktop viewport below chrome/splash.
 *  Never apply fixed heights on narrow/mobile — the stage list must flow above <footer>. */
function fitMapLayoutToViewport(): void {
  if (!window.matchMedia("(min-width: 960px)").matches) {
    layoutEl.style.removeProperty("height");
    layoutEl.style.removeProperty("max-height");
    return;
  }
  const top = layoutEl.getBoundingClientRect().top;
  const available = Math.floor(window.innerHeight - top - 4);
  const h = Math.max(420, available);
  layoutEl.style.height = `${h}px`;
  layoutEl.style.maxHeight = `${h}px`;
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
let stayOcclusion: import("../lib/map-occlusion").StayOcclusionController | null = null;
let activeId: string | null = null;
let activeRegion: string | null = null;
/** Region ids whose stage groups are collapsed in the All-stages list. */
const collapsedRegions = new Set<string>();
/** Canonical collapse set while search/type/difficulty filters are narrowing the list. */
let collapseBeforeFilter: Set<string> | null = null;
let elevChart: Chart | null = null;
let scrubMarker: Marker | null = null;
let stageFeatures = new Map<string, GeoJSON.Feature>();
let overviewFc: GeoJSON.FeatureCollection | null = null;
let alpineMode = false;
let stays: Stay[] = [];
let staysLoaded = false;
let stayMarkers: Marker[] = [];
let staysVisible = false;
let stayPopup: Popup | null = null;
let stagePopup: Popup | null = null;
let staysLoading: Promise<void> | null = null;
let activeStayId: string | null = null;
let staysToggleBtn: HTMLButtonElement | null = null;
let mapReady = false;
let mapInitPromise: Promise<void> | null = null;
let MarkerCtor: typeof Marker | null = null;
let PopupCtor: typeof Popup | null = null;
/** Pending deferred map boot — cleared on unmount / eager init. */
let mapBootTimer: ReturnType<typeof setTimeout> | null = null;
/** Last Stays/control gesture (performance.now()) while settle boot is armed. */
let lastMapBootInteractionMs = 0;
let routeMapTools: CollapsibleMapTools | null = null;
let routeMapExpand: MapExpandControl | null = null;
/**
 * Do not kick off MapLibre (~1MB parse + WebGL) the instant the stage list
 * paints. Profile of stress `route→planner ×1` under 4× CPU showed the hop
 * itself (~18ms to `#start-stage`) was fine — the hamburger *toggle tap* took
 * ~400ms because Route map boot still owned the main thread. Repeats were
 * fast once that cold parse had finished. Delay auto-boot so list→Planner
 * navigation stays snappy; deep links / On map / zoom still boot eagerly.
 * Stays taps stay sync-only and reschedule this timer so they never collide
 * with cold MapLibre parse (CI: `stays toggle ×2` 1183ms at the 1600ms mark).
 */
const MAP_BOOT_DELAY_MS = 1600;
const MAP_BOOT_INTERACTION_QUIET_MS = 750;

function showMapLoading(label = "Loading map…"): void {
  if (!mapLoadingEl) return;
  const text = mapLoadingEl.querySelector(".map-loading__label");
  if (text) text.textContent = label;
  mapLoadingEl.hidden = false;
  mapLoadingEl.classList.remove("is-done");
  mapLoadingEl.setAttribute("aria-busy", "true");
}

function hideMapLoading(): void {
  if (!mapLoadingEl) return;
  mapLoadingEl.classList.add("is-done");
  mapLoadingEl.setAttribute("aria-busy", "false");
  window.setTimeout(() => {
    if (mapLoadingEl?.classList.contains("is-done")) mapLoadingEl.hidden = true;
  }, 320);
}

/** At most one MapLibre popup on the Route map (stage or stay). */
function closeAllMapPopups(): void {
  stagePopup?.remove();
  stagePopup = null;
  stayPopup?.remove();
  stayPopup = null;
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

function collapseEveryRegion(): void {
  collapsedRegions.clear();
  for (const region of REGIONS) collapsedRegions.add(region.id);
}

function syncCollapseSnapshot(): void {
  if (collapseBeforeFilter) collapseBeforeFilter = new Set(collapsedRegions);
}

/** Region-pill selection: expand the chosen region, collapse the other seven (All collapses all 8). */
function applyRegionCollapseState(regionId: string | null): void {
  if (!regionId) {
    collapseEveryRegion();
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
  const header = listEl.querySelector<HTMLElement>(
    `.stage-region-group[data-region="${CSS.escape(regionId)}"] .stage-region-header`,
  );
  header?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function syncRegionUrl(regionId: string | null): void {
  const url = new URL(location.href);
  if (regionId) url.searchParams.set("region", regionId);
  else url.searchParams.delete("region");
  // Drop unrelated deep-link params so Back/Forward region steps stay clean.
  url.searchParams.delete("stay");
  url.searchParams.delete("id");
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

function renderRouteBreadcrumb(): void {
  const host = document.querySelector("#route-breadcrumb");
  const sub = document.querySelector("#route-splash-sub");
  if (!host) return;
  const items: Crumb[] = [
    { label: "Home", href: "./index.html" },
    { label: "Route Map", href: activeRegion ? "./route.html" : undefined },
  ];
  if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) items.push({ label: region.name });
    if (sub && region) {
      sub.textContent = `${region.name} — stages in this region of the road.`;
    }
  } else if (sub) {
    sub.textContent = "Fifty walking stages and ten rest days across eight regions.";
  }
  host.innerHTML = breadcrumbHTML(items);
  host.querySelectorAll("a[href='./route.html']").forEach((a) => {
    a.addEventListener("click", (e) => {
      if (!activeRegion) return;
      e.preventDefault();
      applyRegion(null, { updateUrl: true, animate: true });
    });
  });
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
  activeRegion = regionId;
  activeId = null;
  elevDock.hidden = true;
  elevChart?.destroy();
  elevChart = null;
  scrubMarker?.remove();
  scrubMarker = null;

  // Pill / All selection drives group expand/collapse; heading-to-All can leave other groups open.
  if (collapseOthers) applyRegionCollapseState(regionId);
  else if (!regionId) syncCollapseSnapshot();
  if (filtersNarrowStages()) expandRegionsMatchingFilters();

  if (updateUrl) syncRegionUrl(regionId);
  renderRouteBreadcrumb();
  renderRegionPills();
  renderList();

  if (regionId) {
    // Scroll after paint so the sticky header target exists in the list.
    requestAnimationFrame(() => scrollRegionHeaderIntoView(regionId));
  }

  if (!map || !mapApp) return;

  // Drop per-stage slope + restore overview coords so we never leave a detailed
  // stage track under a region/overview paint pass.
  mapApp.removeSlopeRoute(map);
  if (slopeLegend) slopeLegend.hidden = true;
  restoreOverviewGeometries();

  if (regionId) {
    const region = REGIONS.find((r) => r.id === regionId)!;
    progressive?.setActiveStageId(null);
    progressive?.setForceDetail(true);
    mapApp.highlightRegionStages(map, region.stageIds);
    const fc = regionFeatureCollection(regionId);
    if (fc.features.length) {
      mapApp.fitToCollection(map, fc, 56, animate);
    } else {
      const view = regionView(stages, regionId);
      map.flyTo({
        center: view.center,
        zoom: view.zoom,
        speed: animate ? 0.9 : 2.5,
        duration: animate ? undefined : 0,
      });
    }
  } else {
    progressive?.setActiveStageId(null);
    progressive?.setForceDetail(false);
    mapApp.highlightStageLine(map, null);
    if (overviewFc) mapApp.fitToCollection(map, overviewFc, 48, animate);
  }
  paintRegionEmphasis();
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
  const card = listEl.querySelector<HTMLElement>(`.stage-list__card[data-id="${CSS.escape(stageId)}"]`);
  card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function appendStageCard(host: HTMLElement, stage: Stage): void {
  const li = document.createElement("li");
  const card = document.createElement("article");
  card.dataset.id = String(stage.id);
  card.className = "stage-list__card";
  // Clickable card body focuses the map; interactive children are the map button + View stage link
  // (avoid role=button here — nested controls trip axe nested-interactive).
  if (activeId === String(stage.id)) card.classList.add("is-active");
  card.innerHTML = `
      <div class="stage-list__body">
        <span class="idx ${stage.rest ? "rest" : ""}">${stage.rest ? "R" : stage.id}</span>
        <span class="meta">
          <strong>${escapeHtml(stage.title)}</strong>
          <span class="meta-row">${formatShortDate(stage.date)}${
            stage.rest
              ? " · Rest day"
              : ` · ${stage.distance.toFixed(1)} km · ${escapeHtml(stage.difficulty)}`
          }</span>
        </span>
      </div>
      <div class="stage-list__actions">
        <button type="button" class="stage-list__map-btn" data-map-focus aria-label="Show ${escapeHtml(stage.title)} on map" title="Show on map">⌖ On map</button>
        <a class="stage-list__open" href="./stage.html?id=${encodeURIComponent(stage.id)}">View stage ›</a>
      </div>`;
  const focusStage = (btn?: HTMLElement | null): void => {
    btn?.classList.add("is-busy");
    btn?.setAttribute("aria-busy", "true");
    void (async () => {
      try {
        if (!mapReady) {
          showMapLoading("Loading map…");
          await initMap();
        }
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
  });
  card.addEventListener("mouseleave", () => {
    if (!map || !mapApp) return;
    if (!window.matchMedia("(hover: hover)").matches) return;
    if (activeId) mapApp.highlightStageLine(map, activeId);
    else if (activeRegion) {
      const region = REGIONS.find((r) => r.id === activeRegion);
      if (region) mapApp.highlightRegionStages(map, region.stageIds);
      else mapApp.highlightStageLine(map, null);
    } else mapApp.highlightStageLine(map, null);
  });
  card.addEventListener("click", (e) => {
    const target = e.target as Element | null;
    if (target?.closest?.("a.stage-list__open, [data-map-focus]")) return;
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
      <span class="stage-region-header__chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
      <span class="stage-region-header__name">${escapeHtml(region.groupLabel)}</span>
      <span class="stage-region-header__meta">${escapeHtml(regionGroupSummary(regionStages))}</span>`;
    if (activeRegion === region.id) group.classList.add("is-selected");
    header.addEventListener("click", () => {
      if (collapsedRegions.has(region.id)) {
        applyRegion(region.id, { updateUrl: true, animate: true });
        return;
      }
      collapsedRegions.add(region.id);
      const noneLeft = !anyRegionExpanded();
      if (activeRegion === region.id || noneLeft) {
        applyRegion(null, { updateUrl: true, animate: true, collapseOthers: noneLeft });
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
  if (!map || !mapApp || !PopupCtor) return;
  activeId = String(stage.id);
  ensureRegionExpanded(regionForStage(stage).id);
  progressive?.setForceDetail(true);
  progressive?.setActiveStageId(activeId);
  mapApp.highlightStageLine(map, activeId);
  renderList();
  scrollStageCardIntoView(activeId);
  // Always dismiss any open stage/stay popup before focusing a new stage.
  closeAllMapPopups();

  // Pin the popup before the track/slope fetch so "On map" is not gated on
  // GeoJSON + Chart.js work (that path can exceed SPA's 15s selector budget on CI).
  if (openPopup) {
    stagePopup = new PopupCtor({ offset: 18, maxWidth: "300px", className: "vf-stage-popup" })
      .setLngLat([stage.lon, stage.lat])
      .setHTML(
        `<strong style="font-family:var(--font-display);color:#062038">${escapeHtml(stage.title)}</strong>
         <div style="font-size:0.9rem;margin:0.35rem 0;color:#6c757d">${formatShortDate(stage.date)}${
           stage.rest ? " · Rest" : ` · ${stage.distance.toFixed(1)} km`
         }</div>
         <a class="vf-popup-cta" href="./stage.html?id=${encodeURIComponent(stage.id)}">Open Stage ${escapeHtml(String(stage.id))} →</a>`,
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
    mapApp.fitToFeature(map, feature, 64, true);
    // Colour the focused stage by grade whenever elevs exist (Editorial or Alpine).
    if (mapApp.featureHasElevations(feature)) {
      await mapApp.addSlopeRoute(map, feature);
      if (slopeLegend) slopeLegend.hidden = false;
    } else if (!alpineMode) {
      mapApp.removeSlopeRoute(map);
      if (slopeLegend) slopeLegend.hidden = true;
    }
    await showElevation(stage, feature);
  } else {
    restoreOverviewGeometries();
    if (!alpineMode) {
      mapApp.removeSlopeRoute(map);
      if (slopeLegend) slopeLegend.hidden = true;
    }
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 11, speed: 0.85 });
    clearElevationDock();
  }
}

function clearElevationDock(): void {
  elevDock.hidden = true;
  elevChart?.destroy();
  elevChart = null;
  if (elevLive) elevLive.innerHTML = "";
  scrubMarker?.remove();
  scrubMarker = null;
}

async function showElevation(stage: Stage, feature: GeoJSON.Feature): Promise<void> {
  if (!map || !mapApp || !MarkerCtor) return;
  const { buildElevationPoints, renderElevationChart } = await import("../lib/elevation");
  if (!map || !elevCanvas?.isConnected) return;
  const props = feature.properties || {};
  const points = buildElevationPoints(
    (props.distances_m as number[]) || [],
    (props.elevations as number[]) || [],
  );
  if (!points.length) {
    clearElevationDock();
    return;
  }
  elevDock.hidden = false;
  elevTitle.textContent = `Elevation · ${stage.title}`;
  fitMapLayoutToViewport();
  elevChart?.destroy();
  elevChart = renderElevationChart(elevCanvas, points, (detail) => {
    if (elevLive) {
      elevLive.innerHTML = detail
        ? `<span><strong>${detail.distanceKm.toFixed(1)}</strong> km</span>
             <span><strong>${Math.round(detail.elevation)}</strong> m</span>
             <span><strong>${detail.gradePct >= 0 ? "+" : ""}${detail.gradePct}</strong>% grade</span>`
        : "";
    }
    if (!detail) {
      scrubMarker?.remove();
      scrubMarker = null;
      return;
    }
    const ll = mapApp!.pointAlongTrack(feature, detail.distanceKm);
    if (!ll || !map || !MarkerCtor) return;
    if (!scrubMarker) {
      const el = document.createElement("div");
      el.className = "scrub-dot";
      scrubMarker = new MarkerCtor({ element: el }).setLngLat(ll).addTo(map);
    } else scrubMarker.setLngLat(ll);
  }, {
    accent: alpineMode ? "#e76f51" : "#062038",
    fill: alpineMode ? "rgba(231,111,81,0.18)" : "rgba(6,32,56,0.18)",
    compact: true,
  });
}

function clearStayMarkers(): void {
  stayMarkers.forEach((m) => m.remove());
  stayMarkers = [];
  stayOcclusion?.setStayPins([]);
  stayOcclusion?.setEnabled(false);
  stayOcclusion?.refresh();
  // Keep stayPopup. Deferred renderStayMarkers() after focusStayDeepLink used to
  // open the ?stay= popup and then clearStayMarkers() would detach it ~1s later
  // (idle callback / timeout), so "View details" vanished before the click.
  // Leave stagePopup alone — toggling stays should not dismiss the focused stage popup.
}

function syncStayOcclusion(): void {
  if (!stayOcclusion || !progressive) return;
  stayOcclusion.setStagePins(progressive.getVisibleStagePins());
  if (!staysVisible || !stayMarkers.length) {
    stayOcclusion.setStayPins([]);
    stayOcclusion.setEnabled(false);
    stayOcclusion.refresh();
    return;
  }
  const stays = stayMarkers
    .map((m) => {
      const el = m.getElement();
      const id = el.getAttribute("data-stay") || "";
      const ll = m.getLngLat();
      return { id, lon: ll.lng, lat: ll.lat };
    })
    .filter((s) => s.id);
  stayOcclusion.setStayPins(stays);
  stayOcclusion.setEnabled(true);
  stayOcclusion.refresh();
}

function stayPopupHtml(
  stay: Stay,
  categoryLabel: (c: Stay["category"]) => string,
  distanceLabel: (m: number | null | undefined) => string,
  bookingHref: string,
): string {
  const stageId = stay.primary_stage || stay.stage_ids[0] || "";
  const cardHref = `./stage.html?id=${encodeURIComponent(stageId)}#stay-${encodeURIComponent(stay.id)}`;
  return `<strong style="font-family:var(--font-display);color:#062038">${escapeHtml(stay.name)}</strong>
           <div style="font-size:0.85rem;margin:0.3rem 0;color:#4f575e">${escapeHtml(categoryLabel(stay.category))} · ${escapeHtml(distanceLabel(stay.distance_from_trail_m))}</div>
           <div style="display:flex;flex-wrap:wrap;gap:0.35rem;margin-top:0.45rem">
             <a class="stay-jump-card" href="${cardHref}">View details →</a>
             <a href="./stage.html?id=${encodeURIComponent(stageId)}">Open stage</a>
             ${(() => {
               const site = websiteHref(stay.website);
               return site
                 ? `<a href="${escapeHtml(site)}" target="_blank" rel="noopener noreferrer">Website</a>`
                 : "";
             })()}
             ${bookingHref ? `<a class="stay-booking-direct" href="${escapeHtml(bookingHref)}" target="_blank" rel="noopener noreferrer">Booking.com</a>` : ""}
           </div>`;
}

async function openStayPopup(
  stay: Stay,
  opts: { fly?: boolean; jump?: boolean } = {},
): Promise<void> {
  const { fly = true, jump = false } = opts;
  if (!map || !PopupCtor || stay.lat == null || stay.lon == null) return;
  const { categoryLabel, distanceLabel, bookingUrlWithDates, stageBookingDates } = await import(
    "../lib/accommodations"
  );
  const stageId = stay.primary_stage || stay.stage_ids[0] || "";
  const dates = stageId ? stageBookingDates(stages, String(stageId)) : null;
  const bookingHref =
    stay.booking_url && dates
      ? bookingUrlWithDates(stay.booking_url, dates.checkin, dates.checkout)
      : stay.booking_url || "";
  activeStayId = stay.id;
  closeAllMapPopups();
  stayPopup = new PopupCtor({ offset: 16, maxWidth: "280px" })
    .setLngLat([stay.lon, stay.lat])
    .setHTML(stayPopupHtml(stay, categoryLabel, distanceLabel, bookingHref))
    .addTo(map);
  const targetZoom = Math.max(map.getZoom(), 14);
  if (jump) {
    map.jumpTo({ center: [stay.lon, stay.lat], zoom: targetZoom });
  } else if (fly) {
    map.flyTo({ center: [stay.lon, stay.lat], zoom: targetZoom, speed: 1.35 });
  }
  stayMarkers.forEach((m) => {
    const el = m.getElement();
    el.classList.toggle("is-active", el.getAttribute("data-stay") === stay.id);
  });
}

async function renderStayMarkers(): Promise<void> {
  clearStayMarkers();
  if (!staysVisible || !staysLoaded || !map || !MarkerCtor || !PopupCtor) return;
  const { categoryLabel, distanceLabel, geocodedStays, isPilgrimStyle } = await import("../lib/accommodations");
  for (const stay of geocodedStays(stays)) {
    if (stay.lat == null || stay.lon == null) continue;
    const el = document.createElement("button");
    el.type = "button";
    el.className = `vf-stay-marker${isPilgrimStyle(stay.category) ? "" : " is-bnb"}${
      activeStayId === stay.id ? " is-active" : ""
    }`;
    el.setAttribute("data-stay", stay.id);
    el.setAttribute("aria-label", `${stay.name}, ${categoryLabel(stay.category)}`);
    el.textContent = isPilgrimStyle(stay.category) ? "P" : "B";
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      void openStayPopup(stay);
    });
    stayMarkers.push(new MarkerCtor({ element: el, anchor: "center" }).setLngLat([stay.lon, stay.lat]).addTo(map));
  }
  // Stay pins are added after stage pins; re-stack stages so numbers stay on top.
  progressive?.elevateDetailMarkers();
  syncStayOcclusion();
}

async function ensureStaysLoaded(): Promise<void> {
  if (staysLoaded) return;
  if (!staysLoading) {
    staysLoading = import("../lib/accommodations")
      .then((mod) => mod.getAccommodations())
      .then((data) => {
        stays = data;
        staysLoaded = true;
      })
      .finally(() => {
        staysLoading = null;
      });
  }
  await staysLoading;
}

/** Turn the Accommodations layer on (lazy-loads data) or off. */
async function setAccommodationsVisible(visible: boolean): Promise<void> {
  staysVisible = visible;
  staysToggleBtn?.setAttribute("aria-pressed", visible ? "true" : "false");
  if (!visible) {
    clearStayMarkers();
    stayPopup?.remove();
    stayPopup = null;
    activeStayId = null;
    return;
  }
  if (staysToggleBtn) staysToggleBtn.disabled = true;
  try {
    await ensureStaysLoaded();
    await renderStayMarkers();
  } finally {
    if (staysToggleBtn) staysToggleBtn.disabled = false;
  }
}

/**
 * Deep-link handler for ?stay=<id>: enable Accommodations, focus the pin, open popup.
 * Optionally highlights the stay's primary stage without fitting the camera to the stage.
 * When alreadyCentered, skip camera motion (map was created on the stay).
 */
async function focusStayDeepLink(
  stayId: string,
  opts: { alreadyCentered?: boolean; deferMarkers?: boolean } = {},
): Promise<boolean> {
  const { alreadyCentered = false, deferMarkers = true } = opts;
  staysVisible = true;
  staysToggleBtn?.setAttribute("aria-pressed", "true");
  await ensureStaysLoaded();
  const stay = stays.find((s) => s.id === stayId);
  if (!stay) {
    if (deferMarkers) void renderStayMarkers();
    else await renderStayMarkers();
    return false;
  }

  // Popup first — stage list / bulk markers are secondary.
  if (stay.lat != null && stay.lon != null) {
    await openStayPopup(stay, {
      fly: !alreadyCentered,
      jump: false,
    });
  }

  const stageId = String(stay.primary_stage || stay.stage_ids[0] || "");
  if (stageId && map && mapApp) {
    const stage = stages.find((s) => String(s.id) === stageId);
    if (stage) {
      activeId = stageId;
      ensureRegionExpanded(regionForStage(stage).id);
      progressive?.setForceDetail(true);
      mapApp.highlightStageLine(map, activeId);
      renderList();
      renderRouteBreadcrumb();
    }
  }

  if (deferMarkers) {
    const ric = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof ric === "function") {
      ric(() => {
        void renderStayMarkers();
      }, { timeout: 900 });
    } else {
      window.setTimeout(() => {
        void renderStayMarkers();
      }, 0);
    }
  } else {
    await renderStayMarkers();
  }
  return true;
}

async function reapplyLayers(): Promise<void> {
  if (!map || !mapApp) return;
  const [fc] = await Promise.all([
    mapApp.addRouteLayers(
      map,
      dataUrl("data/geojson/stages-overview.geojson"),
      alpineMode ? { line: "#e76f51", halo: "#1b4332" } : undefined,
    ),
    mapApp.addRegionLayers(map, dataUrl("data/geojson/regions.geojson"), activeRegion),
  ]);
  overviewFc = fc;
  for (const f of fc.features) {
    const id = String(f.properties?.id ?? "");
    if (id && !featureHasElevation(stageFeatures.get(id))) stageFeatures.set(id, f);
  }
  if (alpineMode) {
    const { enableTerrain } = await import("../lib/terrain");
    enableTerrain(map);
    slopeLegend!.hidden = false;
    // Prefer the focused stage's detailed track (aligned with overview swap).
    // Otherwise full-route slope diverges from stride-decimated overview — hide it.
    const focused = activeId ? stages.find((s) => String(s.id) === activeId) : null;
    const feat = focused ? await loadStageFeature(focused) : null;
    if (feat && mapApp.featureHasElevations(feat)) {
      mapApp.setRouteOverviewData(map, fc, activeId, feat);
      await mapApp.addSlopeRoute(map, feat);
    } else {
      const full = await fetchJsonOrNull<GeoJSON.Feature>(dataUrl("data/geojson/full-route.geojson"));
      if (full) await mapApp.addSlopeRoute(map, full);
      mapApp.concealOverviewRoute(map);
    }
  } else if (activeId) {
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
  } else {
    mapApp.removeSlopeRoute(map);
    slopeLegend!.hidden = true;
  }
  if (activeId) mapApp.highlightStageLine(map, activeId);
  else if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) mapApp.highlightRegionStages(map, region.stageIds);
  } else if (!alpineMode) {
    mapApp.highlightStageLine(map, null);
  }
  paintRegionEmphasis();
  if (staysVisible) await renderStayMarkers();
}

function stayIdFromUrl(): string | null {
  const params = new URLSearchParams(location.search);
  return params.get("stay");
}

function wantsStaysFromUrl(): boolean {
  const params = new URLSearchParams(location.search);
  return Boolean(params.get("stay") || params.get("accommodations") === "1");
}

async function initMap(): Promise<void> {
  cancelDeferredMapBoot();
  if (mapInitPromise) return mapInitPromise;
  mapInitPromise = doInitMap();
  return mapInitPromise;
}

async function doInitMap(): Promise<void> {
  showMapLoading(stayIdFromUrl() ? "Finding stay…" : "Loading map…");

  const params = new URLSearchParams(location.search);
  const stayFocus = stayIdFromUrl();
  const regionParam = params.get("region");
  const initialRegion =
    regionParam && REGIONS.some((r) => r.id === regionParam) ? regionParam : null;

  // Parallelize MapLibre + stay data so ?stay= can open centered on the pin
  // (avoids Europe overview tiles + a long flyTo).
  const mapAppP = earlyMapApp || import("../lib/map-app");
  earlyMapApp = null;
  const staysP =
    stayFocus || wantsStaysFromUrl() ? ensureStaysLoaded() : Promise.resolve();
  const [mapMod] = await Promise.all([mapAppP, staysP]);
  if (viewAbort?.signal.aborted) return;
  mapApp = mapMod;
  MarkerCtor = mapApp.Marker;
  PopupCtor = mapApp.Popup;

  const deepStay = stayFocus ? stays.find((s) => s.id === stayFocus) : undefined;
  const stayCentered =
    Boolean(deepStay) && deepStay?.lat != null && deepStay?.lon != null;

  const mapOpts = stayCentered
    ? { center: [deepStay!.lon, deepStay!.lat] as [number, number], zoom: 14 }
    : initialRegion != null
      ? (() => {
          const view = regionView(stages, initialRegion);
          return { center: view.center, zoom: view.zoom };
        })()
      : { center: [10.2, 44.2] as [number, number], zoom: 5.5 };

  const mapEl = document.querySelector<HTMLElement>("#map");
  if (!mapEl || viewAbort?.signal.aborted) return;
  map = mapApp.createMap(mapEl, "editorial", mapOpts);
  const mapCanvasWrap = document.querySelector<HTMLElement>("#map-canvas-wrap");
  if (mapCanvasWrap) {
    routeMapExpand?.dispose();
    routeMapExpand = mapApp.enableMapExpand(map, mapCanvasWrap);
  }
  // Tools pill is wired in mountRoute (before MapLibre) — reuse that handle.
  document.querySelector("#zoom-in")?.addEventListener("click", () => map?.zoomIn());
  document.querySelector("#zoom-out")?.addEventListener("click", () => map?.zoomOut());
  const locateBtn = document.querySelector<HTMLButtonElement>("#locate-me");
  if (locateBtn) mapApp.enableLocate(map, locateBtn);

  const onStyleReady = async () => {
    if (!map || !mapApp) return;
    try {
      // Attach occlusion after style is ready — never await between createMap and
      // the style.load listener (MapLibre can fire style.load during createMap).
      stayOcclusion?.destroy();
      const { createStayOcclusionController } = await import("../lib/map-occlusion");
      stayOcclusion = createStayOcclusionController(map);

      await reapplyLayers();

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
        { onSync: () => syncStayOcclusion() },
      );

      const focus = params.get("id");

      if (stayFocus) {
        if (initialRegion) {
          applyRegion(initialRegion, { updateUrl: false, animate: false });
        }
        await focusStayDeepLink(stayFocus, {
          alreadyCentered: stayCentered,
          deferMarkers: true,
        });
      } else {
        if (initialRegion) {
          applyRegion(initialRegion, { updateUrl: false, animate: false });
        } else if (overviewFc) {
          mapApp.fitToCollection(map, overviewFc, 48, false);
        }
        if (focus) {
          const stage = stages.find((s) => String(s.id) === focus);
          if (stage) void selectStage(stage, true);
        }
        if (wantsStaysFromUrl()) {
          await setAccommodationsVisible(true);
        }
      }

      mapReady = true;
      // Honour Stays taps that happened before MapLibre finished booting.
      // Stay deep-links already ran focusStayDeepLink (popup first) — don't
      // re-enter setAccommodationsVisible or we can lose the popup race.
      if (staysVisible && !stayFocus) await setAccommodationsVisible(true);
    } finally {
      hideMapLoading();
    }
  };

  // Prefer style.load so overlays are not held until first tiles finish painting.
  if (map.isStyleLoaded()) void onStyleReady();
  else map.once("style.load", () => void onStyleReady());

  let modeGen = 0;
  const setMode = async (id: BasemapId) => {
    if (!map || !mapApp) return;
    // Route map exposes 2D | 3D Terrain only (same labels as Stage maps).
    const next: BasemapId = id === "alpine" ? "alpine" : "editorial";
    const gen = ++modeGen;
    alpineMode = next === "alpine";
    document.querySelector("#basemap-editorial")!.setAttribute("aria-pressed", next === "editorial" ? "true" : "false");
    document.querySelector("#basemap-alpine")!.setAttribute("aria-pressed", next === "alpine" ? "true" : "false");
    routeMapTools?.setModeLabel(next === "alpine" ? "3D" : "2D");
    // Await setBasemap's whenStyleReady — do NOT attach a second style.load
    // after setStyle (object styles can finish before once() is registered).
    await mapApp.setBasemap(map, next);
    if (gen !== modeGen || !map || !mapApp) return;
    await reapplyLayers();
    if (gen !== modeGen || !map || !mapApp) return;
    progressive?.destroy();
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
    progressive = new mapApp.ProgressiveMarkers(
      map,
      stages,
      milestones,
      (s) => void selectStage(s, true),
      { onSync: () => syncStayOcclusion() },
    );
    const { setTerrainMode } = await import("../lib/terrain");
    await setTerrainMode(map, alpineMode);
    if (gen !== modeGen || !map || !mapApp) return;
    if (staysVisible) await renderStayMarkers();
    else syncStayOcclusion();
    if (activeId) {
      const stage = stages.find((s) => String(s.id) === activeId);
      if (stage) void selectStage(stage, false);
    } else if (activeRegion) {
      applyRegion(activeRegion, { updateUrl: false, animate: false });
    }
  };

  document.querySelector("#basemap-editorial")!.addEventListener("click", () => void setMode("editorial"));
  document.querySelector("#basemap-alpine")!.addEventListener("click", () => void setMode("alpine"));
}

let earlyMapApp: Promise<MapApp> | null = null;


function cancelDeferredMapBoot(): void {
  if (mapBootTimer != null) {
    window.clearTimeout(mapBootTimer);
    mapBootTimer = null;
  }
}

/** Push deferred MapLibre boot out of the current gesture (Stays under 4× CPU). */
function noteMapBootInteraction(): void {
  lastMapBootInteractionMs = performance.now();
  if (mapBootTimer != null) scheduleDeferredMapBoot(MAP_BOOT_INTERACTION_QUIET_MS);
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
  try {
    routeMapTools?.destroy();
  } catch {
    /* ignore */
  }
  routeMapTools = null;
  stages = [];
  map = null;
  progressive = null;
  stayOcclusion = null;
  activeId = null;
  activeRegion = null;
  collapseEveryRegion();
  collapseBeforeFilter = null;
  elevChart = null;
  scrubMarker = null;
  stageFeatures = new Map();
  overviewFc = null;
  alpineMode = false;
  stays = [];
  staysLoaded = false;
  stayMarkers = [];
  staysVisible = false;
  stayPopup = null;
  stagePopup = null;
  staysLoading = null;
  activeStayId = null;
  staysToggleBtn = null;
  mapReady = false;
  mapInitPromise = null;
  MarkerCtor = null;
  PopupCtor = null;
  mapApp = null;
  earlyMapApp = null;
}

async function mountRoute(_root: HTMLElement, ctx: ViewContext): Promise<void> {
  resetRouteState();
  viewAbort = new AbortController();
  ctx.signal.addEventListener("abort", () => viewAbort?.abort(), { once: true });
  goFn = ctx.go;
  replaceUrlFn = ctx.replaceUrl;
  bindDom();

  const params = ctx.params;
  const region = params.get("region");
  if (region && REGIONS.some((r) => r.id === region)) {
    activeRegion = region;
    applyRegionCollapseState(region);
  } else {
    collapseEveryRegion();
  }

  const stayFocusEarly = params.get("stay");
  if (stayFocusEarly) {
    void ensureStaysLoaded();
    earlyMapApp = import("../lib/map-app");
  } else if (mapLoadingEl) {
    // Deferred boot: don't leave the loading veil up for 1.6s (axe contrast +
    // empty-map CLS). Stay deep-links keep the spinner from first paint.
    mapLoadingEl.hidden = true;
    mapLoadingEl.setAttribute("aria-busy", "false");
  }

  stages = await getStages();
  if (viewAbort.signal.aborted) return;
  const focusId = params.get("id");
  if (focusId) {
    const focused = stages.find((s) => String(s.id) === focusId);
    if (focused) collapsedRegions.delete(regionForStage(focused).id);
  }
  renderRouteBreadcrumb();
  renderRegionPills();
  renderList();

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

  document.querySelector("#elev-close")?.addEventListener("click", () => {
    clearElevationDock();
    fitMapLayoutToViewport();
  });

  staysToggleBtn = document.querySelector<HTMLButtonElement>("#toggle-stays")!;
  staysToggleBtn.addEventListener("pointerdown", noteMapBootInteraction, { passive: true });
  staysToggleBtn.addEventListener("click", () => {
    // Sync UI only. Do NOT fetch accommodations.json or boot MapLibre here.
    // Reschedule settle boot so parse never lands on this tap (stays ×2 flake).
    noteMapBootInteraction();
    const next = staysToggleBtn!.getAttribute("aria-pressed") !== "true";
    staysToggleBtn!.setAttribute("aria-pressed", String(next));
    staysVisible = next;
    if (mapReady) void setAccommodationsVisible(next);
  });

  fitMapLayoutToViewport();
  resizeHandler = () => fitMapLayoutToViewport();
  window.addEventListener("resize", resizeHandler);
  requestAnimationFrame(() => fitMapLayoutToViewport());
  setTimeout(fitMapLayoutToViewport, 120);

  // Eager map controls: first interaction should not wait for the settle delay.
  // Wire 2D▾ panel immediately — must not wait on MapLibre (QA + SPA click it
  // before the deferred map boot; a once-boot listener ate that click before).
  const toolsPanel = document.querySelector<HTMLElement>("#route-map-tools");
  routeMapTools = toolsPanel ? enableCollapsibleMapTools(toolsPanel) : null;

  const bootMapNow = () => {
    cancelDeferredMapBoot();
    void initMap();
  };
  document.querySelector("#zoom-in")?.addEventListener("click", bootMapNow, { once: true });
  document.querySelector("#zoom-out")?.addEventListener("click", bootMapNow, { once: true });
  document.querySelector("#locate-me")?.addEventListener("click", bootMapNow, { once: true });
  // Opening terrain controls should warm the map, but never replace the toggle handler.
  document.querySelector("#route-map-tools-toggle")?.addEventListener("click", () => {
    void initMap();
  });
  document.querySelector("#map-canvas-wrap")?.addEventListener(
    "pointerdown",
    bootMapNow,
    { once: true, passive: true },
  );

  if (stayFocusEarly) {
    bootMapNow();
  } else {
    // Fixed delay — NOT requestIdleCallback (ric races hamburger→Planner under 4×).
    lastMapBootInteractionMs = 0;
    scheduleDeferredMapBoot();
  }
}

async function updateRoute(ctx: ViewContext): Promise<boolean> {
  goFn = ctx.go;
  replaceUrlFn = ctx.replaceUrl;
  const stayId = ctx.params.get("stay");
  const region = ctx.params.get("region");
  const focusId = ctx.params.get("id");

  showMapLoading(stayId ? "Finding stay…" : "Loading map…");
  try {
    if (!mapReady) await initMap();
    if (stayId) {
      await focusStayDeepLink(stayId, { alreadyCentered: false, deferMarkers: true });
      layoutEl?.scrollIntoView({ behavior: "smooth", block: "start" });
      return true;
    }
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
    if (ctx.params.get("accommodations") === "1") {
      await setAccommodationsVisible(true);
    }
    layoutEl?.scrollIntoView({ behavior: "smooth", block: "start" });
    return true;
  } finally {
    hideMapLoading();
  }
}

function unmountRoute(): void {
  viewAbort?.abort();
  viewAbort = null;
  cancelDeferredMapBoot();
  if (resizeHandler) window.removeEventListener("resize", resizeHandler);
  resizeHandler = null;

  // Capture handles then defer teardown so Route → Planner can paint
  // `#start-stage` before Chart/Marker/WebGL cleanup burns the main thread
  // (first cold hop was the only stress failure under 4× CPU in CI).
  const chart = elevChart;
  const scrub = scrubMarker;
  const prog = progressive;
  const occlusion = stayOcclusion;
  const markers = stayMarkers.slice();
  const popups = [stayPopup, stagePopup];
  elevChart = null;
  scrubMarker = null;
  progressive = null;
  stayOcclusion = null;
  stayMarkers = [];
  stayPopup = null;
  stagePopup = null;

  // Detach map event listeners BEFORE destroyAllMaps — otherwise zoom/move
  // handlers (occlusion + ProgressiveMarkers) can race the style teardown and
  // surface "Cannot read properties of undefined (reading 'getSource')".
  try {
    prog?.setOnSync(null);
  } catch {
    /* ignore */
  }
  try {
    occlusion?.destroy();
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
      chart?.destroy();
    } catch {
      /* ignore */
    }
    try {
      scrub?.remove();
    } catch {
      /* ignore */
    }
    for (const p of popups) {
      try {
        p?.remove();
      } catch {
        /* ignore */
      }
    }
    for (const m of markers) {
      try {
        m.remove();
      } catch {
        /* ignore */
      }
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
