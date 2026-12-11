import "../styles/base.css";
import "../styles/map.css";
import "../styles/alpine.css";
import "../styles/switcher.css";
import { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { headerHTML, initChrome } from "../lib/chrome";
import { formatShortDate, getStages } from "../lib/stages";
import {
  addRouteLayers,
  addSlopeRoute,
  createMap,
  createStageMarker,
  enableLocate,
  fitToCollection,
  fitToFeature,
  highlightStageLine,
  pointAlongTrack,
} from "../lib/map-app";
import { setTerrainMode } from "../lib/terrain";
import { buildElevationPoints, renderElevationChart } from "../lib/elevation";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import type { Chart } from "chart.js";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
initChrome("route");

const listEl = document.querySelector("#stage-list")!;
const layoutEl = document.querySelector("#map-layout")!;
const sheetToggle = document.querySelector<HTMLButtonElement>("#sheet-toggle")!;
const elevDock = document.querySelector<HTMLElement>("#elevation-dock")!;
const elevTitle = document.querySelector("#elev-title")!;
const elevCanvas = document.querySelector<HTMLCanvasElement>("#elev-chart")!;
const elevLive = document.querySelector("#elev-live");
const qInput = document.querySelector<HTMLInputElement>("#filter-q")!;
const typeSelect = document.querySelector<HTMLSelectElement>("#filter-type")!;
const gpxLink = document.querySelector<HTMLAnchorElement>("#dl-full-gpx")!;
gpxLink.href = dataUrl("data/gpx/full-route.gpx");
gpxLink.setAttribute("download", "via-francigena-full.gpx");

let stages: Stage[] = [];
let map: MapLibreMap;
let markers: Marker[] = [];
let activeId: string | null = null;
let elevChart: Chart | null = null;
let scrubMarker: Marker | null = null;
let stageFeatures = new Map<string, GeoJSON.Feature>();
let terrainOn = false;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function setSheet(mode: "closed" | "peek" | "open"): void {
  layoutEl.classList.remove("sheet-open", "sheet-peek");
  if (mode === "open") layoutEl.classList.add("sheet-open");
  if (mode === "peek") layoutEl.classList.add("sheet-peek");
  sheetToggle.setAttribute("aria-expanded", mode !== "closed" ? "true" : "false");
  sheetToggle.textContent =
    mode === "open" ? "Collapse stages" : mode === "peek" ? "Expand stages" : "Stages & filters";
}

function matches(stage: Stage): boolean {
  const q = qInput.value.trim().toLowerCase();
  if (q && !`${stage.title} ${stage.start} ${stage.end}`.toLowerCase().includes(q)) return false;
  if (typeSelect.value === "walking" && stage.rest) return false;
  if (typeSelect.value === "rest" && !stage.rest) return false;
  return true;
}

function renderList(): void {
  const visible = stages.filter(matches);
  listEl.innerHTML = visible
    .map((stage) => {
      const active = activeId === String(stage.id) ? " is-active" : "";
      return `<li><a class="${active}" href="./stage.html?id=${encodeURIComponent(stage.id)}" data-id="${stage.id}">
        <span class="idx ${stage.rest ? "rest" : ""}">${stage.rest ? "R" : stage.id}</span>
        <span class="meta"><strong>${escapeHtml(stage.title)}</strong>
        <span>${formatShortDate(stage.date)}${stage.rest ? " · Rest" : ` · ${stage.distance.toFixed(1)} km · ${escapeHtml(stage.difficulty)}`}</span></span>
        <span aria-hidden="true">›</span></a></li>`;
    })
    .join("");
  listEl.querySelectorAll("a").forEach((a) => {
    a.addEventListener("click", (e) => {
      if ((e as MouseEvent).metaKey || (e as MouseEvent).ctrlKey) return;
      e.preventDefault();
      const stage = stages.find((s) => String(s.id) === a.getAttribute("data-id"));
      if (stage) void selectStage(stage, true);
    });
  });
}

async function paintSlopeFor(feature: GeoJSON.Feature): Promise<void> {
  await addSlopeRoute(map, feature);
}

async function selectStage(stage: Stage, popup: boolean): Promise<void> {
  activeId = String(stage.id);
  highlightStageLine(map, activeId);
  renderList();
  const feature =
    stageFeatures.get(activeId) ||
    (await fetch(dataUrl(`data/geojson/stage-${stage.id}.geojson`)).then((r) =>
      r.ok ? r.json() : null,
    ));
  if (feature) {
    stageFeatures.set(activeId, feature);
    fitToFeature(map, feature, 56, true);
    await paintSlopeFor(feature);
    showElev(stage, feature);
    if (terrainOn) map.easeTo({ pitch: 60, duration: 700 });
  }
  if (window.matchMedia("(max-width: 959px)").matches) setSheet("open");
  if (popup) {
    new Popup({ offset: 18 })
      .setLngLat([stage.lon, stage.lat])
      .setHTML(
        `<strong>${escapeHtml(stage.title)}</strong><div class="muted">${formatShortDate(stage.date)}</div>
         <a href="./stage.html?id=${encodeURIComponent(stage.id)}">Open stage</a>`,
      )
      .addTo(map);
  }
}

function showElev(stage: Stage, feature: GeoJSON.Feature): void {
  const points = buildElevationPoints(
    (feature.properties?.distances_m as number[]) || [],
    (feature.properties?.elevations as number[]) || [],
  );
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
    "#e76f51",
    "rgba(231, 111, 81, 0.18)",
  );
}

async function boot(): Promise<void> {
  stages = await getStages();
  map = createMap(document.querySelector("#map")!, "alpine", { pitch: 0 });
  document.querySelector("#zoom-in")!.addEventListener("click", () => map.zoomIn());
  document.querySelector("#zoom-out")!.addEventListener("click", () => map.zoomOut());
  enableLocate(map, document.querySelector("#locate-me")!);
  sheetToggle.addEventListener("click", () => {
    if (layoutEl.classList.contains("sheet-open")) setSheet("peek");
    else if (layoutEl.classList.contains("sheet-peek")) setSheet("closed");
    else setSheet("open");
  });

  const btn2d = document.querySelector<HTMLButtonElement>("#terrain-2d")!;
  const btn3d = document.querySelector<HTMLButtonElement>("#terrain-3d")!;
  const setT = async (on: boolean) => {
    terrainOn = on;
    btn2d.setAttribute("aria-pressed", on ? "false" : "true");
    btn3d.setAttribute("aria-pressed", on ? "true" : "false");
    await setTerrainMode(map, on);
  };
  btn2d.addEventListener("click", () => void setT(false));
  btn3d.addEventListener("click", () => void setT(true));

  qInput.addEventListener("input", renderList);
  typeSelect.addEventListener("change", renderList);

  map.on("load", async () => {
    const fc = await addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"), {
      line: "#e76f51",
      halo: "#1b4332",
    });
    for (const f of fc.features) {
      const id = String(f.properties?.id ?? "");
      if (id) stageFeatures.set(id, f);
    }
    // Slope colour full overview (merge walking features)
    const merged: GeoJSON.Feature = {
      type: "Feature",
      properties: {
        elevations: fc.features.flatMap((f) => (f.properties?.elevations as number[]) || []),
      },
      geometry: {
        type: "LineString",
        coordinates: fc.features.flatMap((f) =>
          f.geometry.type === "LineString" ? f.geometry.coordinates : [],
        ),
      },
    };
    // Prefer loading full-route for cleaner slope
    const fullRes = await fetch(dataUrl("data/geojson/full-route.geojson"));
    if (fullRes.ok) {
      const full = (await fullRes.json()) as GeoJSON.Feature;
      await addSlopeRoute(map, full);
    } else {
      await addSlopeRoute(map, merged);
    }

    fitToCollection(map, fc, 48, true);
    markers = stages.map((s) =>
      createStageMarker(s, (st) => void selectStage(st, true), "alpine-pin").addTo(map),
    );
    renderList();
    const focus = new URLSearchParams(location.search).get("id");
    if (focus) {
      const stage = stages.find((s) => String(s.id) === focus);
      if (stage) void selectStage(stage, true);
    }
  });
}

boot().catch(console.error);
