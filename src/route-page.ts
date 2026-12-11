import "./styles/base.css";
import "./styles/map.css";
import { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { headerHTML, initChrome } from "./lib/chrome";
import {
  formatShortDate,
  getStages,
  regionFilterValue,
} from "./lib/stages";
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
import type { Stage } from "./lib/types";
import type { Chart } from "chart.js";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
initChrome("route");

const listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
const layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
const sheetToggle = document.querySelector<HTMLButtonElement>("#sheet-toggle")!;
const elevDock = document.querySelector<HTMLElement>("#elevation-dock")!;
const elevTitle = document.querySelector<HTMLElement>("#elev-title")!;
const elevCanvas = document.querySelector<HTMLCanvasElement>("#elev-chart")!;
const qInput = document.querySelector<HTMLInputElement>("#filter-q")!;
const typeSelect = document.querySelector<HTMLSelectElement>("#filter-type")!;
const diffSelect = document.querySelector<HTMLSelectElement>("#filter-difficulty")!;
const regionSelect = document.querySelector<HTMLSelectElement>("#filter-region")!;

let stages: Stage[] = [];
let map: MapLibreMap;
let markers: Marker[] = [];
let activeId: string | null = null;
let elevChart: Chart | null = null;
let scrubMarker: Marker | null = null;
let stageFeatures = new Map<string, GeoJSON.Feature>();

function matchesFilters(stage: Stage): boolean {
  const q = qInput.value.trim().toLowerCase();
  if (q) {
    const hay = `${stage.title} ${stage.start} ${stage.end} ${stage.id}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  if (typeSelect.value === "walking" && stage.rest) return false;
  if (typeSelect.value === "rest" && !stage.rest) return false;
  if (diffSelect.value !== "all" && stage.difficulty !== diffSelect.value) return false;
  if (regionSelect.value !== "all" && regionFilterValue(stage) !== regionSelect.value) {
    return false;
  }
  return true;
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
      <span aria-hidden="true">›</span>
    `;
    a.addEventListener("click", (e) => {
      // Allow modified clicks to open normally; plain click focuses on map first
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      selectStage(stage, true);
    });
    a.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
        // default follow link on Enter is fine; also sync map
        selectStage(stage, false);
      }
    });
    li.appendChild(a);
    listEl.appendChild(li);
  }
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function selectStage(stage: Stage, openPopup: boolean): Promise<void> {
  activeId = String(stage.id);
  highlightStageLine(map, activeId);
  renderList();

  const feature =
    stageFeatures.get(activeId) ||
    (await fetch(`./data/geojson/stage-${stage.id}.geojson`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null));

  if (feature) {
    stageFeatures.set(activeId, feature);
    fitToFeature(map, feature, 60);
    showElevation(stage, feature);
  } else {
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 11 });
    elevDock.hidden = true;
  }

  markers.forEach((m) => {
    const el = m.getElement();
    el.classList.toggle("is-active", el.getAttribute("aria-label")?.startsWith(stage.title) ?? false);
  });

  if (openPopup) {
    const popup = new Popup({ offset: 18, maxWidth: "280px" })
      .setLngLat([stage.lon, stage.lat])
      .setHTML(
        `<strong style="font-family:var(--font-display);color:#6b2030">${escapeHtml(stage.title)}</strong>
         <div style="font-size:0.9rem;margin:0.35rem 0;color:#5c4638">${formatShortDate(stage.date)}${
           stage.rest ? " · Rest" : ` · ${stage.distance.toFixed(1)} km`
         }</div>
         <a href="./stage.html?id=${encodeURIComponent(stage.id)}">Open stage details</a>`,
      )
      .addTo(map);
    void popup;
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
  elevChart = renderElevationChart(elevCanvas, points, (distanceKm) => {
    if (distanceKm == null) {
      scrubMarker?.remove();
      scrubMarker = null;
      return;
    }
    const ll = pointAlongTrack(feature, distanceKm);
    if (!ll) return;
    if (!scrubMarker) {
      const el = document.createElement("div");
      el.className = "scrub-dot";
      scrubMarker = new Marker({ element: el }).setLngLat(ll).addTo(map);
    } else {
      scrubMarker.setLngLat(ll);
    }
  });
}

function placeMarkers(): void {
  markers.forEach((m) => m.remove());
  markers = stages.map((stage) => {
    const marker = createStageMarker(stage, (s) => {
      void selectStage(s, true);
      if (window.matchMedia("(max-width: 959px)").matches) {
        layoutEl.classList.add("sheet-open");
        sheetToggle.setAttribute("aria-expanded", "true");
      }
    });
    marker.addTo(map);
    return marker;
  });
}

function wireFilters(): void {
  for (const el of [qInput, typeSelect, diffSelect, regionSelect]) {
    el.addEventListener("input", renderList);
    el.addEventListener("change", renderList);
  }
}

function wireBasemap(): void {
  const editorial = document.querySelector<HTMLButtonElement>("#basemap-editorial")!;
  const topo = document.querySelector<HTMLButtonElement>("#basemap-topo")!;
  const apply = async (id: BasemapId) => {
    editorial.setAttribute("aria-pressed", id === "editorial" ? "true" : "false");
    topo.setAttribute("aria-pressed", id === "topo" ? "true" : "false");
    setBasemap(map, id);
    map.once("style.load", async () => {
      const fc = await addRouteLayers(map);
      for (const f of fc.features) {
        const id = String(f.properties?.id ?? "");
        if (id) stageFeatures.set(id, f);
      }
      placeMarkers();
      if (activeId) highlightStageLine(map, activeId);
    });
  };
  editorial.addEventListener("click", () => void apply("editorial"));
  topo.addEventListener("click", () => void apply("topo"));
}

async function boot(): Promise<void> {
  stages = await getStages();
  map = createMap(document.querySelector("#map")!);
  document.querySelector("#zoom-in")!.addEventListener("click", () => map.zoomIn());
  document.querySelector("#zoom-out")!.addEventListener("click", () => map.zoomOut());
  enableLocate(map, document.querySelector("#locate-me")!);

  sheetToggle.addEventListener("click", () => {
    const open = layoutEl.classList.toggle("sheet-open");
    sheetToggle.setAttribute("aria-expanded", open ? "true" : "false");
  });

  map.on("load", async () => {
    const fc = await addRouteLayers(map);
    for (const f of fc.features) {
      const id = String(f.properties?.id ?? "");
      if (id) stageFeatures.set(id, f);
    }
    fitToCollection(map, fc);
    placeMarkers();
    renderList();

    const params = new URLSearchParams(location.search);
    const focus = params.get("id");
    if (focus) {
      const stage = stages.find((s) => String(s.id) === focus);
      if (stage) void selectStage(stage, true);
    }
  });

  wireFilters();
  wireBasemap();
}

boot().catch((err) => console.error(err));
