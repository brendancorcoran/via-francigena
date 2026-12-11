import "./styles/base.css";
import "./styles/map.css";
import "./styles/switcher.css";
import { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { headerHTML, initChrome } from "./lib/chrome";
import { formatShortDate, getStages, regionFilterValue } from "./lib/stages";
import { REGIONS, regionForStage } from "./lib/regions";
import {
  addRouteLayers,
  createMap,
  createStageMarker,
  enableLocate,
  fitToCollection,
  fitToFeature,
  highlightStageLine,
  pointAlongTrack,
  setBasemap,
  type BasemapId,
} from "./lib/map-app";
import { buildElevationPoints, renderElevationChart } from "./lib/elevation";
import { dataUrl } from "./lib/paths";
import type { Stage } from "./lib/types";
import type { Chart } from "chart.js";

document.documentElement.dataset.concept = "editorial";
document.documentElement.dataset.root = "./";
document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
initChrome("route");

const listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
const layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
const sheetToggle = document.querySelector<HTMLButtonElement>("#sheet-toggle")!;
const elevDock = document.querySelector<HTMLElement>("#elevation-dock")!;
const elevTitle = document.querySelector<HTMLElement>("#elev-title")!;
const elevCanvas = document.querySelector<HTMLCanvasElement>("#elev-chart")!;
const elevLive = document.querySelector<HTMLElement>("#elev-live");
const qInput = document.querySelector<HTMLInputElement>("#filter-q")!;
const typeSelect = document.querySelector<HTMLSelectElement>("#filter-type")!;
const diffSelect = document.querySelector<HTMLSelectElement>("#filter-difficulty")!;
const regionSelect = document.querySelector<HTMLSelectElement>("#filter-region")!;
const regionPills = document.querySelector<HTMLElement>("#region-pills");

let stages: Stage[] = [];
let map: MapLibreMap;
let markers: Marker[] = [];
let activeId: string | null = null;
let activeRegion: string | null = null;
let elevChart: Chart | null = null;
let scrubMarker: Marker | null = null;
let stageFeatures = new Map<string, GeoJSON.Feature>();

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function matchesFilters(stage: Stage): boolean {
  const q = qInput.value.trim().toLowerCase();
  if (q) {
    const hay = `${stage.title} ${stage.start} ${stage.end} ${stage.id}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (typeSelect.value === "walking" && stage.rest) return false;
  if (typeSelect.value === "rest" && !stage.rest) return false;
  if (diffSelect.value !== "all" && stage.difficulty !== diffSelect.value) return false;
  if (regionSelect.value !== "all" && regionFilterValue(stage) !== regionSelect.value) return false;
  if (activeRegion && regionForStage(stage).id !== activeRegion) return false;
  return true;
}

function setSheet(mode: "closed" | "peek" | "open"): void {
  layoutEl.classList.remove("sheet-open", "sheet-peek");
  if (mode === "open") layoutEl.classList.add("sheet-open");
  if (mode === "peek") layoutEl.classList.add("sheet-peek");
  sheetToggle.setAttribute("aria-expanded", mode !== "closed" ? "true" : "false");
  sheetToggle.textContent =
    mode === "open" ? "Collapse stages" : mode === "peek" ? "Expand stages" : "Stages & filters";
}

function renderRegionPills(): void {
  if (!regionPills) return;
  regionPills.innerHTML = REGIONS.map(
    (r) =>
      `<button type="button" data-region="${r.id}" aria-pressed="${activeRegion === r.id ? "true" : "false"}">${escapeHtml(r.short)}</button>`,
  ).join("");
  regionPills.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region")!;
      activeRegion = activeRegion === id ? null : id;
      renderRegionPills();
      renderList();
      if (activeRegion) {
        const region = REGIONS.find((r) => r.id === activeRegion)!;
        map.flyTo({ center: region.center, zoom: region.zoom, speed: 0.8, curve: 1.35 });
        const first = stages.find((s) => region.stageIds.includes(String(s.id)) && !s.rest);
        if (first) void selectStage(first, false);
      }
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
      <span aria-hidden="true">›</span>`;
    a.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      void selectStage(stage, true);
    });
    li.appendChild(a);
    listEl.appendChild(li);
  }
}

async function selectStage(stage: Stage, openPopup: boolean): Promise<void> {
  activeId = String(stage.id);
  highlightStageLine(map, activeId);
  renderList();

  const feature =
    stageFeatures.get(activeId) ||
    (await fetch(dataUrl(`data/geojson/stage-${stage.id}.geojson`))
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null));

  if (feature) {
    stageFeatures.set(activeId, feature);
    fitToFeature(map, feature, 64, true);
    showElevation(stage, feature);
  } else {
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 11, speed: 0.85 });
    elevDock.hidden = true;
  }

  markers.forEach((m) => {
    const el = m.getElement();
    el.classList.toggle("is-active", el.getAttribute("aria-label")?.startsWith(stage.title) ?? false);
  });

  if (window.matchMedia("(max-width: 959px)").matches) setSheet("open");

  if (openPopup) {
    new Popup({ offset: 18, maxWidth: "280px" })
      .setLngLat([stage.lon, stage.lat])
      .setHTML(
        `<strong style="font-family:var(--font-display);color:#6b2030">${escapeHtml(stage.title)}</strong>
         <div style="font-size:0.9rem;margin:0.35rem 0;color:#5c4638">${formatShortDate(stage.date)}${
           stage.rest ? " · Rest" : ` · ${stage.distance.toFixed(1)} km`
         }</div>
         <a href="./stage.html?id=${encodeURIComponent(stage.id)}">Open stage details</a>`,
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
  elevDock.hidden = false;
  elevTitle.textContent = `Elevation · ${stage.title}`;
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
    const ll = pointAlongTrack(feature, detail.distanceKm);
    if (!ll) return;
    if (!scrubMarker) {
      const el = document.createElement("div");
      el.className = "scrub-dot";
      scrubMarker = new Marker({ element: el }).setLngLat(ll).addTo(map);
    } else scrubMarker.setLngLat(ll);
  });
}

function placeMarkers(): void {
  markers.forEach((m) => m.remove());
  markers = stages.map((stage) => {
    const marker = createStageMarker(stage, (s) => {
      void selectStage(s, true);
    });
    marker.addTo(map);
    return marker;
  });
}

async function boot(): Promise<void> {
  stages = await getStages();
  map = createMap(document.querySelector("#map")!);
  document.querySelector("#zoom-in")!.addEventListener("click", () => map.zoomIn());
  document.querySelector("#zoom-out")!.addEventListener("click", () => map.zoomOut());
  enableLocate(map, document.querySelector("#locate-me")!);

  sheetToggle.addEventListener("click", () => {
    if (layoutEl.classList.contains("sheet-open")) setSheet("peek");
    else if (layoutEl.classList.contains("sheet-peek")) setSheet("closed");
    else setSheet("open");
  });

  // Start mobile in peek so map stays primary
  if (window.matchMedia("(max-width: 959px)").matches) setSheet("peek");

  map.on("load", async () => {
    const fc = await addRouteLayers(map);
    for (const f of fc.features) {
      const id = String(f.properties?.id ?? "");
      if (id) stageFeatures.set(id, f);
    }
    fitToCollection(map, fc, 48, true);
    placeMarkers();
    renderList();
    renderRegionPills();

    const focus = new URLSearchParams(location.search).get("id");
    if (focus) {
      const stage = stages.find((s) => String(s.id) === focus);
      if (stage) void selectStage(stage, true);
    }
  });

  for (const el of [qInput, typeSelect, diffSelect, regionSelect]) {
    el.addEventListener("input", renderList);
    el.addEventListener("change", renderList);
  }

  const editorial = document.querySelector<HTMLButtonElement>("#basemap-editorial")!;
  const topo = document.querySelector<HTMLButtonElement>("#basemap-topo")!;
  const apply = async (id: BasemapId) => {
    editorial.setAttribute("aria-pressed", id === "editorial" ? "true" : "false");
    topo.setAttribute("aria-pressed", id === "topo" ? "true" : "false");
    setBasemap(map, id);
    map.once("style.load", async () => {
      const fc = await addRouteLayers(map);
      for (const f of fc.features) {
        const sid = String(f.properties?.id ?? "");
        if (sid) stageFeatures.set(sid, f);
      }
      placeMarkers();
      if (activeId) highlightStageLine(map, activeId);
    });
  };
  editorial.addEventListener("click", () => void apply("editorial"));
  topo.addEventListener("click", () => void apply("topo"));
}

boot().catch((err) => console.error(err));
