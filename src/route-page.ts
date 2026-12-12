import "./styles/base.css";
import "./styles/map.css";
import "./styles/accommodations.css";
import { Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { headerHTML, initChrome } from "./lib/chrome";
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
initChrome("route");

const listEl = document.querySelector<HTMLUListElement>("#stage-list")!;
const layoutEl = document.querySelector<HTMLElement>("#map-layout")!;
const sheetToggle = document.querySelector<HTMLButtonElement>("#sheet-toggle")!;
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
let alpineMode = false;
let stays: Stay[] = [];
let stayMarkers: Marker[] = [];
let staysVisible = false;
let stayPopup: Popup | null = null;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function setSheet(mode: "closed" | "peek" | "open"): void {
  layoutEl.classList.remove("sheet-open", "sheet-peek");
  if (mode === "open") layoutEl.classList.add("sheet-open");
  if (mode === "peek") layoutEl.classList.add("sheet-peek");
  sheetToggle.setAttribute("aria-expanded", mode !== "closed" ? "true" : "false");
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

function renderRegionPills(): void {
  regionPills.innerHTML = REGIONS.map(
    (r) =>
      `<button type="button" data-region="${r.id}" aria-pressed="${activeRegion === r.id}">${escapeHtml(r.short)}</button>`,
  ).join("");
  regionPills.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region")!;
      activeRegion = activeRegion === id ? null : id;
      renderRegionPills();
      renderList();
      if (activeRegion) {
        const region = REGIONS.find((r) => r.id === activeRegion)!;
        progressive?.setForceDetail(true);
        map.flyTo({ center: region.center, zoom: Math.max(region.zoom, 8.6), speed: 0.8 });
        const first = stages.find((s) => region.stageIds.includes(String(s.id)) && !s.rest);
        if (first) void selectStage(first, false);
      } else {
        progressive?.setForceDetail(false);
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
  progressive?.setForceDetail(true);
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
    if (alpineMode) await addSlopeRoute(map, feature);
    showElevation(stage, feature);
  } else {
    map.flyTo({ center: [stage.lon, stage.lat], zoom: 11, speed: 0.85 });
    elevDock.hidden = true;
  }

  if (window.matchMedia("(max-width: 959px)").matches) setSheet("open");

  if (openPopup) {
    new Popup({ offset: 18, maxWidth: "280px" })
      .setLngLat([stage.lon, stage.lat])
      .setHTML(
        `<strong style="font-family:var(--font-display);color:#062038">${escapeHtml(stage.title)}</strong>
         <div style="font-size:0.9rem;margin:0.35rem 0;color:#6c757d">${formatShortDate(stage.date)}${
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

function renderStayMarkers(): void {
  clearStayMarkers();
  if (!staysVisible) return;
  for (const stay of geocodedStays(stays)) {
    if (stay.lat == null || stay.lon == null) continue;
    const el = document.createElement("button");
    el.type = "button";
    el.className = `vf-stay-marker${isPilgrimStyle(stay.category) ? "" : " is-bnb"}`;
    el.setAttribute("aria-label", `${stay.name}, ${categoryLabel(stay.category)}`);
    el.textContent = isPilgrimStyle(stay.category) ? "P" : "B";
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      stayPopup?.remove();
      stayPopup = new Popup({ offset: 16, maxWidth: "280px" })
        .setLngLat([stay.lon!, stay.lat!])
        .setHTML(
          `<strong style="font-family:var(--font-display);color:#062038">${escapeHtml(stay.name)}</strong>
           <div style="font-size:0.85rem;margin:0.3rem 0;color:#4f575e">${escapeHtml(categoryLabel(stay.category))} · ${escapeHtml(distanceLabel(stay.distance_from_trail_m))}</div>
           <div style="display:flex;flex-wrap:wrap;gap:0.35rem;margin-top:0.45rem">
             <a href="./stage.html?id=${encodeURIComponent(stay.primary_stage || stay.stage_ids[0] || "")}">Open stage</a>
             ${stay.website ? `<a href="${escapeHtml(stay.website)}" target="_blank" rel="noopener noreferrer">Website</a>` : ""}
             ${stay.booking_search_url ? `<a href="${escapeHtml(stay.booking_search_url)}" target="_blank" rel="noopener noreferrer">Booking.com</a>` : ""}
           </div>`,
        )
        .addTo(map);
      map.flyTo({ center: [stay.lon!, stay.lat!], zoom: Math.max(map.getZoom(), 11), speed: 0.85 });
    });
    stayMarkers.push(new Marker({ element: el, anchor: "center" }).setLngLat([stay.lon, stay.lat]).addTo(map));
  }
}

async function reapplyLayers(): Promise<void> {
  const fc = await addRouteLayers(
    map,
    dataUrl("data/geojson/stages-overview.geojson"),
    alpineMode ? { line: "#e76f51", halo: "#1b4332" } : undefined,
  );
  for (const f of fc.features) {
    const id = String(f.properties?.id ?? "");
    if (id) stageFeatures.set(id, f);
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
  renderStayMarkers();
}

async function boot(): Promise<void> {
  stages = await getStages();
  stays = await getAccommodations();
  map = createMap(document.querySelector("#map")!);
  document.querySelector("#zoom-in")!.addEventListener("click", () => map.zoomIn());
  document.querySelector("#zoom-out")!.addEventListener("click", () => map.zoomOut());
  enableLocate(map, document.querySelector("#locate-me")!);

  const staysToggle = document.querySelector<HTMLButtonElement>("#toggle-stays")!;
  staysToggle.addEventListener("click", () => {
    staysVisible = !staysVisible;
    staysToggle.setAttribute("aria-pressed", staysVisible ? "true" : "false");
    renderStayMarkers();
  });

  sheetToggle.addEventListener("click", () => {
    if (layoutEl.classList.contains("sheet-open")) setSheet("peek");
    else if (layoutEl.classList.contains("sheet-peek")) setSheet("closed");
    else setSheet("open");
  });
  if (window.matchMedia("(max-width: 959px)").matches) setSheet("peek");

  map.on("load", async () => {
    await reapplyLayers();
    fitToCollection(map, await fetch(dataUrl("data/geojson/stages-overview.geojson")).then((r) => r.json()), 48, true);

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

    const params = new URLSearchParams(location.search);
    const region = params.get("region");
    const focus = params.get("id");
    if (region && REGIONS.some((r) => r.id === region)) {
      activeRegion = region;
      renderRegionPills();
      const r = REGIONS.find((x) => x.id === region)!;
      progressive.setForceDetail(true);
      map.flyTo({ center: r.center, zoom: Math.max(r.zoom, 8.6), speed: 0.8 });
      renderList();
    }
    if (focus) {
      const stage = stages.find((s) => String(s.id) === focus);
      if (stage) void selectStage(stage, true);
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
      renderStayMarkers();
      if (activeId) {
        const stage = stages.find((s) => String(s.id) === activeId);
        if (stage) void selectStage(stage, false);
      }
    });
  };

  document.querySelector("#basemap-editorial")!.addEventListener("click", () => void setMode("editorial"));
  document.querySelector("#basemap-alpine")!.addEventListener("click", () => void setMode("alpine"));
  document.querySelector("#basemap-topo")!.addEventListener("click", () => void setMode("topo"));
}

boot().catch(console.error);
