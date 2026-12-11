import "../styles/base.css";
import "../styles/journey.css";
import "../styles/switcher.css";
import { Map as MapLibreMap, LngLatBounds } from "maplibre-gl";
import { footerHTML, headerHTML, initChrome } from "../lib/chrome";
import { formatShortDate, getStages } from "../lib/stages";
import { buildLegGpx, computeLeg, downloadBlob } from "../lib/gpx";
import {
  addRouteLayers,
  createMap,
  createStageMarker,
  highlightRegionStages,
} from "../lib/map-app";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML(
  `<a data-page="planner" href="./planner.html">Leg planner</a>`,
);
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("planner");

const startSel = document.querySelector<HTMLSelectElement>("#start-stage")!;
const endSel = document.querySelector<HTMLSelectElement>("#end-stage")!;
const form = document.querySelector<HTMLFormElement>("#planner-form")!;
const statsEl = document.querySelector<HTMLElement>("#planner-stats")!;
const summary = document.querySelector("#planner-summary")!;
const dlBtn = document.querySelector<HTMLButtonElement>("#download-leg-gpx")!;
const gpxStatus = document.querySelector("#gpx-status")!;

let stages: Stage[] = [];
let map: MapLibreMap;
let lastLegIds: string[] = [];

function fillSelects(): void {
  const opts = stages
    .map(
      (s) =>
        `<option value="${s.id}">${s.rest ? "Rest · " : ""}${s.title} (${formatShortDate(s.date)})</option>`,
    )
    .join("");
  startSel.innerHTML = opts;
  endSel.innerHTML = opts;
  startSel.value = "1";
  endSel.value = "5";
}

async function showLeg(): Promise<void> {
  const leg = computeLeg(stages, startSel.value, endSel.value);
  if (!leg) {
    summary.textContent = "Choose an end stage on or after the start stage.";
    statsEl.hidden = true;
    dlBtn.hidden = true;
    return;
  }
  statsEl.hidden = false;
  dlBtn.hidden = false;
  document.querySelector("#stat-days")!.textContent = String(leg.days);
  document.querySelector("#stat-rest")!.textContent = String(leg.restDays);
  document.querySelector("#stat-km")!.textContent = String(leg.totalKm);
  document.querySelector("#stat-miles")!.textContent = String(leg.totalMiles);
  document.querySelector("#stat-ascent")!.textContent = String(leg.totalAscent);
  document.querySelector("#stat-descent")!.textContent = String(leg.totalDescent);
  summary.textContent = `${leg.start.title} → ${leg.end.title} · ${leg.walking.length} walking stages`;

  lastLegIds = leg.stages.map((s) => String(s.id));
  highlightRegionStages(map, lastLegIds);

  // Fit to walking stage features
  const bounds = new LngLatBounds();
  for (const s of leg.walking) {
    const res = await fetch(dataUrl(`data/geojson/stage-${s.id}.geojson`));
    if (!res.ok) {
      bounds.extend([s.lon, s.lat]);
      continue;
    }
    const f = (await res.json()) as GeoJSON.Feature;
    if (f.geometry.type === "LineString") {
      for (const c of f.geometry.coordinates) bounds.extend(c as [number, number]);
    }
  }
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds, { padding: 56, duration: 1000, maxZoom: 11 });
  }
}

async function boot(): Promise<void> {
  stages = await getStages();
  fillSelects();
  map = createMap(document.querySelector("#leg-map")!, "editorial", {
    center: [10.2, 44.2],
    zoom: 5.4,
  });

  map.on("load", async () => {
    map.resize();
    await addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"), {
      line: "#b23a48",
      halo: "#c9a227",
    });
    stages.forEach((s) => createStageMarker(s).addTo(map));
    await showLeg();
    requestAnimationFrame(() => map.resize());
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void showLeg();
  });
  startSel.addEventListener("change", () => void showLeg());
  endSel.addEventListener("change", () => void showLeg());

  dlBtn.addEventListener("click", async () => {
    const leg = computeLeg(stages, startSel.value, endSel.value);
    if (!leg) return;
    gpxStatus.textContent = "Building GPX…";
    dlBtn.disabled = true;
    try {
      const blob = await buildLegGpx(leg);
      downloadBlob(
        blob,
        `via-francigena-${leg.start.id}-to-${leg.end.id}.gpx`,
      );
      gpxStatus.textContent = "Download started.";
    } catch (err) {
      console.error(err);
      gpxStatus.textContent = "Could not build GPX.";
    } finally {
      dlBtn.disabled = false;
      setTimeout(() => {
        gpxStatus.textContent = "";
      }, 4000);
    }
  });
}

boot().catch(console.error);
