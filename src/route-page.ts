import "./styles/base.css";
import "./styles/map.css";
import "./styles/accommodations.css";
import { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { breadcrumbHTML, type Crumb } from "./lib/breadcrumbs";
import { formatShortDate, getStages } from "./lib/stages";
import { REGIONS, regionForStage } from "./lib/regions";
import { resolveMilestones } from "./lib/milestones";
import {
  addRouteLayers,
  addSlopeRoute,
  createMap,
  enableLocate,
  fitToCollection,
  fitToFeature,
  highlightRegionStages,
  highlightStageLine,
  pointAlongTrack,
  ProgressiveMarkers,
  setBasemap,
  type BasemapId,
} from "./lib/map-app";
import { setTerrainMode, enableTerrain } from "./lib/terrain";
import { buildElevationPoints, renderElevationChart } from "./lib/elevation";
import { dataUrl } from "./lib/paths";
import {
  categoryLabel,
  distanceLabel,
  geocodedStays,
  getAccommodations,
  isPilgrimStyle,
  type Stay,
} from "./lib/accommodations";
import type { Stage } from "./lib/types";
import type { Chart } from "chart.js";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("route");

const listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
const layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
const elevDock = document.querySelector<HTMLElement>("#elevation-dock")!;
const elevTitle = document.querySelector<HTMLElement>("#elev-title")!;
const elevCanvas = document.querySelector<HTMLCanvasElement>("#elev-chart")!;
const elevLive = document.querySelector<HTMLElement>("#elev-live");
const slopeLegend = document.querySelector<HTMLElement>("#slope-legend");
const qInput = document.querySelector<HTMLInputElement>("#filter-q")!;
const typeSelect = document.querySelector<HTMLSelectElement>("#filter-type")!;
const diffSelect = document.querySelector<HTMLSelectElement>("#filter-difficulty")!;
const regionPills = document.querySelector<HTMLElement>("#region-pills")!;

let stages: Stage[] = [];
let map: MapLibreMap;
let progressive: ProgressiveMarkers | null = null;
let activeId: string | null = null;
let activeRegion: string | null = null;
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
let staysLoading: Promise<void> | null = null;
let activeStayId: string | null = null;
let staysToggleBtn: HTMLButtonElement | null = null;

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
  if (activeRegion && regionForStage(stage).id !== activeRegion) return false;
  return true;
}

function syncRegionUrl(regionId: string | null): void {
  const url = new URL(location.href);
  if (regionId) url.searchParams.set("region", regionId);
  else url.searchParams.delete("region");
  history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

function regionFeatureCollection(regionId: string): GeoJSON.FeatureCollection {
  const region = REGIONS.find((r) => r.id === regionId);
  const ids = new Set(region?.stageIds ?? []);
  const features = (overviewFc?.features ?? []).filter((f) => ids.has(String(f.properties?.id ?? "")));
  return { type: "FeatureCollection", features };
}

function renderRouteBreadcrumb(): void {
  const host = document.querySelector("#route-breadcrumb");
  if (!host) return;
  const items: Crumb[] = [
    { label: "Home", href: "./index.html" },
    { label: "Route Map", href: activeRegion ? "./route.html" : undefined },
  ];
  if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) items.push({ label: region.name });
  }
  host.innerHTML = breadcrumbHTML(items);
  // Soft-clear region when clicking "Route Map" while a region is selected
  host.querySelectorAll("a[href='./route.html']").forEach((a) => {
    a.addEventListener("click", (e) => {
      if (!activeRegion) return;
      e.preventDefault();
      applyRegion(null, { updateUrl: true, animate: true });
    });
  });
}

/** Instant in-memory region filter — no network, no map teardown. */
function applyRegion(regionId: string | null, opts: { updateUrl?: boolean; animate?: boolean } = {}): void {
  const { updateUrl = true, animate = true } = opts;
  activeRegion = regionId;
  activeId = null;
  elevDock.hidden = true;
  elevChart?.destroy();
  elevChart = null;
  scrubMarker?.remove();
  scrubMarker = null;

  if (updateUrl) syncRegionUrl(regionId);
  renderRouteBreadcrumb();
  renderRegionPills();
  renderList();

  if (!map) return;

  if (regionId) {
    const region = REGIONS.find((r) => r.id === regionId)!;
    progressive?.setForceDetail(true);
    highlightRegionStages(map, region.stageIds);
    const fc = regionFeatureCollection(regionId);
    if (fc.features.length) {
      fitToCollection(map, fc, 56, animate);
    } else {
      map.flyTo({
        center: region.center,
        zoom: Math.max(region.zoom, 8.6),
        speed: animate ? 0.9 : 2.5,
        duration: animate ? undefined : 0,
      });
    }
  } else {
    progressive?.setForceDetail(false);
    highlightStageLine(map, null);
    if (overviewFc) fitToCollection(map, overviewFc, 48, animate);
  }
}

function renderRegionPills(): void {
  regionPills.innerHTML = REGIONS.map(
    (r) =>
      `<button type="button" data-region="${r.id}" aria-pressed="${activeRegion === r.id}">${escapeHtml(r.short)}</button>`,
  ).join("");
  regionPills.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region")!;
      applyRegion(activeRegion === id ? null : id, { updateUrl: true, animate: true });
    });
  });
}

function renderList(): void {
  const visible = stages.filter(matchesFilters);
  listEl.innerHTML = "";
  if (!visible.length) {
    listEl.innerHTML = `<li class="muted" style="padding:1rem">No stages match these filters.</li>`;
    return;
  }
  for (const stage of visible) {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = `./stage.html?id=${encodeURIComponent(stage.id)}`;
    a.dataset.id = String(stage.id);
    a.className = "stage-list__card";
    if (activeId === String(stage.id)) a.classList.add("is-active");
    a.innerHTML = `
      <span class="idx ${stage.rest ? "rest" : ""}">${stage.rest ? "R" : stage.id}</span>
      <span class="meta">
        <strong>${escapeHtml(stage.title)}</strong>
        <span>${formatShortDate(stage.date)}${
          stage.rest
            ? " · Rest day"
            : ` · ${stage.distance.toFixed(1)} km / ${stage.distanceMiles.toFixed(1)} mi · ${escapeHtml(stage.difficulty)}`
        }</span>
      </span>
      <span class="stage-list__actions">
        <button type="button" class="stage-list__map-btn" data-map-focus aria-label="Show ${escapeHtml(stage.title)} on map" title="Show on map">⌖</button>
        <span class="stage-list__open">View stage ›</span>
      </span>`;
    a.addEventListener("mouseenter", () => {
      if (!window.matchMedia("(hover: hover)").matches) return;
      highlightStageLine(map, String(stage.id));
    });
    a.addEventListener("mouseleave", () => {
      if (!window.matchMedia("(hover: hover)").matches) return;
      if (activeId) highlightStageLine(map, activeId);
      else if (activeRegion) {
        const region = REGIONS.find((r) => r.id === activeRegion);
        if (region) highlightRegionStages(map, region.stageIds);
        else highlightStageLine(map, null);
      } else highlightStageLine(map, null);
    });
    a.querySelector("[data-map-focus]")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void selectStage(stage, true);
    });
    // Primary click navigates to stage detail (default <a> behaviour)
    li.appendChild(a);
    listEl.appendChild(li);
  }
}

function featureHasElevation(feature: GeoJSON.Feature | null | undefined): boolean {
  const elevs = feature?.properties?.elevations;
  return Array.isArray(elevs) && elevs.length > 0;
}

async function loadStageFeature(stage: Stage): Promise<GeoJSON.Feature | null> {
  const id = String(stage.id);
  const cached = stageFeatures.get(id);
  if (featureHasElevation(cached)) return cached!;

  const feature = await fetch(dataUrl(`data/geojson/stage-${stage.id}.geojson`))
    .then((r) => (r.ok ? (r.json() as Promise<GeoJSON.Feature>) : null))
    .catch(() => null);
  if (feature) stageFeatures.set(id, feature);
  return feature;
}

async function selectStage(stage: Stage, openPopup: boolean): Promise<void> {
  activeId = String(stage.id);
  progressive?.setForceDetail(true);
  highlightStageLine(map, activeId);
  renderList();

  const feature = await loadStageFeature(stage);

  if (feature) {
    fitToFeature(map, feature, 64, true);
    if (alpineMode) await addSlopeRoute(map, feature);
    showElevation(stage, feature);
  } else {
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 11, speed: 0.85 });
    elevDock.hidden = true;
  }

  if (openPopup) {
    new Popup({ offset: 18, maxWidth: "300px", className: "vf-stage-popup" })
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
}

function showElevation(stage: Stage, feature: GeoJSON.Feature): void {
  const props = feature.properties || {};
  const points = buildElevationPoints(
    (props.distances_m as number[]) || [],
    (props.elevations as number[]) || [],
  );
  if (!points.length) {
    elevDock.hidden = true;
    return;
  }
  elevDock.hidden = false;
  elevTitle.textContent = `Elevation · ${stage.title}`;
  elevChart?.destroy();
  elevChart = renderElevationChart(
    elevCanvas,
    points,
    (detail) => {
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
      const ll = pointAlongTrack(feature, detail.distanceKm);
      if (!ll) return;
      if (!scrubMarker) {
        const el = document.createElement("div");
        el.className = "scrub-dot";
        scrubMarker = new Marker({ element: el }).setLngLat(ll).addTo(map);
      } else scrubMarker.setLngLat(ll);
    },
    alpineMode ? "#e76f51" : "#062038",
    alpineMode ? "rgba(231,111,81,0.18)" : "rgba(6,32,56,0.18)",
  );
}

function clearStayMarkers(): void {
  stayMarkers.forEach((m) => m.remove());
  stayMarkers = [];
  stayPopup?.remove();
  stayPopup = null;
}

function stayPopupHtml(stay: Stay): string {
  return `<strong style="font-family:var(--font-display);color:#062038">${escapeHtml(stay.name)}</strong>
           <div style="font-size:0.85rem;margin:0.3rem 0;color:#4f575e">${escapeHtml(categoryLabel(stay.category))} · ${escapeHtml(distanceLabel(stay.distance_from_trail_m))}</div>
           <div style="display:flex;flex-wrap:wrap;gap:0.35rem;margin-top:0.45rem">
             <a href="./stage.html?id=${encodeURIComponent(stay.primary_stage || stay.stage_ids[0] || "")}">Open stage</a>
             ${stay.website ? `<a href="${escapeHtml(stay.website)}" target="_blank" rel="noopener noreferrer">Website</a>` : ""}
             ${stay.booking_search_url ? `<a href="${escapeHtml(stay.booking_search_url)}" target="_blank" rel="noopener noreferrer">Booking.com</a>` : ""}
           </div>`;
}

function openStayPopup(stay: Stay, opts: { fly?: boolean } = {}): void {
  const { fly = true } = opts;
  if (stay.lat == null || stay.lon == null) return;
  activeStayId = stay.id;
  stayPopup?.remove();
  stayPopup = new Popup({ offset: 16, maxWidth: "280px" })
    .setLngLat([stay.lon, stay.lat])
    .setHTML(stayPopupHtml(stay))
    .addTo(map);
  if (fly) {
    map.flyTo({ center: [stay.lon, stay.lat], zoom: Math.max(map.getZoom(), 11), speed: 0.85 });
  }
  stayMarkers.forEach((m) => {
    const el = m.getElement();
    el.classList.toggle("is-active", el.getAttribute("data-stay") === stay.id);
  });
}

function renderStayMarkers(): void {
  clearStayMarkers();
  if (!staysVisible || !staysLoaded) return;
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
      openStayPopup(stay);
    });
    stayMarkers.push(new Marker({ element: el, anchor: "center" }).setLngLat([stay.lon, stay.lat]).addTo(map));
  }
}

async function ensureStaysLoaded(): Promise<void> {
  if (staysLoaded) return;
  if (!staysLoading) {
    staysLoading = getAccommodations()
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
    activeStayId = null;
    return;
  }
  if (staysToggleBtn) staysToggleBtn.disabled = true;
  try {
    await ensureStaysLoaded();
    renderStayMarkers();
  } finally {
    if (staysToggleBtn) staysToggleBtn.disabled = false;
  }
}

/**
 * Deep-link handler for ?stay=<id>: enable Accommodations, focus the pin, open popup.
 * Optionally highlights the stay's primary stage without fitting the camera to the stage.
 */
async function focusStayDeepLink(stayId: string): Promise<boolean> {
  await setAccommodationsVisible(true);
  const stay = stays.find((s) => s.id === stayId);
  if (!stay) return false;

  const stageId = String(stay.primary_stage || stay.stage_ids[0] || "");
  if (stageId) {
    const stage = stages.find((s) => String(s.id) === stageId);
    if (stage) {
      activeId = stageId;
      progressive?.setForceDetail(true);
      highlightStageLine(map, activeId);
      renderList();
      renderRouteBreadcrumb();
    }
  }

  if (stay.lat == null || stay.lon == null) return true;
  openStayPopup(stay, { fly: true });
  return true;
}

async function reapplyLayers(): Promise<void> {
  const fc = await addRouteLayers(
    map,
    dataUrl("data/geojson/stages-overview.geojson"),
    alpineMode ? { line: "#e76f51", halo: "#1b4332" } : undefined,
  );
  overviewFc = fc;
  for (const f of fc.features) {
    const id = String(f.properties?.id ?? "");
    // Keep fuller stage tracks (with elev) if already fetched; overview is line-only.
    if (id && !featureHasElevation(stageFeatures.get(id))) stageFeatures.set(id, f);
  }
  if (alpineMode) {
    const full = await fetch(dataUrl("data/geojson/full-route.geojson")).then((r) =>
      r.ok ? r.json() : null,
    );
    if (full) await addSlopeRoute(map, full);
    enableTerrain(map);
    slopeLegend!.hidden = false;
  } else {
    slopeLegend!.hidden = true;
  }
  if (activeId) highlightStageLine(map, activeId);
  else if (activeRegion) {
    const region = REGIONS.find((r) => r.id === activeRegion);
    if (region) highlightRegionStages(map, region.stageIds);
  }
  if (staysVisible) renderStayMarkers();
}

/** Client-side region switches from header/footer links while already on route.html. */
function wireRegionLinks(): void {
  document.addEventListener(
    "click",
    (e) => {
      const target = e.target as Element | null;
      const anchor = target?.closest?.("a") as HTMLAnchorElement | null;
      if (!anchor || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (anchor.target === "_blank" || anchor.hasAttribute("download")) return;

      let url: URL;
      try {
        url = new URL(anchor.href, location.href);
      } catch {
        return;
      }
      if (url.origin !== location.origin) return;
      if (!/\/route\.html$/i.test(url.pathname)) return;

      // Stay/stage deep links need a full navigation (or dedicated handlers) — don't
      // soft-nav them as a bare region clear.
      if (url.searchParams.has("stay") || url.searchParams.has("id")) return;

      const region = url.searchParams.get("region");
      // Same-page route.html navigation → soft switch (or clear).
      e.preventDefault();
      document.body.classList.remove("nav-open");
      document.querySelector("#site-nav")?.classList.remove("is-open");
      document.querySelector("#nav-toggle")?.setAttribute("aria-expanded", "false");
      const panel = document.querySelector<HTMLElement>("#nav-regions");
      panel?.setAttribute("hidden", "");
      panel?.classList.remove("is-open");
      document.querySelector("#nav-regions-toggle")?.setAttribute("aria-expanded", "false");

      if (region && REGIONS.some((r) => r.id === region)) {
        applyRegion(region, { updateUrl: true, animate: true });
      } else {
        applyRegion(null, { updateUrl: true, animate: true });
      }
      layoutEl.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    true,
  );
}

async function boot(): Promise<void> {
  stages = await getStages();
  // Accommodations are lazy — only fetched when the layer toggle is turned ON.
  map = createMap(document.querySelector("#map")!);
  document.querySelector("#zoom-in")!.addEventListener("click", () => map.zoomIn());
  document.querySelector("#zoom-out")!.addEventListener("click", () => map.zoomOut());
  enableLocate(map, document.querySelector("#locate-me")!);
  wireRegionLinks();

  staysToggleBtn = document.querySelector<HTMLButtonElement>("#toggle-stays")!;
  staysToggleBtn.addEventListener("click", () => {
    void setAccommodationsVisible(!staysVisible);
  });

  map.on("load", async () => {
    await reapplyLayers();

    const milestones = resolveMilestones(stages).map((m) => ({
      label: m.label,
      lat: m.lat,
      lon: m.lon,
      onClick: () => {
        const stage = stages.find((s) => String(s.id) === m.stageId);
        if (stage) void selectStage(stage, true);
      },
    }));
    progressive = new ProgressiveMarkers(map, stages, milestones, (s) => void selectStage(s, true));
    renderList();
    renderRegionPills();
    renderRouteBreadcrumb();

    const params = new URLSearchParams(location.search);
    const region = params.get("region");
    const focus = params.get("id");
    const stayFocus = params.get("stay");

    if (stayFocus) {
      // Accommodation deep link: turn Accommodations on and focus the pin.
      // Skip overview/stage camera so the stay flyTo wins.
      if (region && REGIONS.some((r) => r.id === region)) {
        applyRegion(region, { updateUrl: false, animate: false });
      }
      await focusStayDeepLink(stayFocus);
    } else {
      if (region && REGIONS.some((r) => r.id === region)) {
        applyRegion(region, { updateUrl: false, animate: true });
      } else if (overviewFc) {
        fitToCollection(map, overviewFc, 48, true);
      }
      if (focus) {
        const stage = stages.find((s) => String(s.id) === focus);
        if (stage) void selectStage(stage, true);
      }
    }
  });

  for (const el of [qInput, typeSelect, diffSelect]) {
    el.addEventListener("input", renderList);
    el.addEventListener("change", renderList);
  }

  const setMode = async (id: BasemapId) => {
    alpineMode = id === "alpine";
    document.querySelector("#basemap-editorial")!.setAttribute("aria-pressed", id === "editorial" ? "true" : "false");
    document.querySelector("#basemap-alpine")!.setAttribute("aria-pressed", id === "alpine" ? "true" : "false");
    document.querySelector("#basemap-topo")!.setAttribute("aria-pressed", id === "topo" ? "true" : "false");
    setBasemap(map, id === "alpine" ? "alpine" : id);
    map.once("style.load", async () => {
      await reapplyLayers();
      progressive?.destroy();
      const milestones = resolveMilestones(stages).map((m) => ({
        label: m.label,
        lat: m.lat,
        lon: m.lon,
        onClick: () => {
          const stage = stages.find((s) => String(s.id) === m.stageId);
          if (stage) void selectStage(stage, true);
        },
      }));
      progressive = new ProgressiveMarkers(map, stages, milestones, (s) => void selectStage(s, true));
      if (alpineMode) await setTerrainMode(map, true);
      else await setTerrainMode(map, false);
      if (staysVisible) renderStayMarkers();
      if (activeId) {
        const stage = stages.find((s) => String(s.id) === activeId);
        if (stage) void selectStage(stage, false);
      } else if (activeRegion) {
        applyRegion(activeRegion, { updateUrl: false, animate: false });
      }
    });
  };

  document.querySelector("#basemap-editorial")!.addEventListener("click", () => void setMode("editorial"));
  document.querySelector("#basemap-alpine")!.addEventListener("click", () => void setMode("alpine"));
  document.querySelector("#basemap-topo")!.addEventListener("click", () => void setMode("topo"));
}

boot().catch(console.error);
