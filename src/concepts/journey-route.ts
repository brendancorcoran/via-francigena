import "../styles/base.css";
import "../styles/map.css";
import "../styles/journey.css";
import "../styles/switcher.css";
import { Map as MapLibreMap } from "maplibre-gl";
import { footerHTML, headerHTML, initChrome } from "../lib/chrome";
import { formatShortDate, getStages } from "../lib/stages";
import { REGIONS, stagesInRegion } from "../lib/regions";
import {
  addRouteLayers,
  createMap,
  createStageMarker,
  fitToCollection,
  highlightRegionStages,
} from "../lib/map-app";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import { Marker } from "maplibre-gl";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML(
  `<a data-page="planner" href="./planner.html">Leg planner</a>`,
);
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("route");

const grid = document.querySelector("#chapter-grid")!;
const blurb = document.querySelector("#chapter-blurb")!;
const list = document.querySelector("#chapter-stages")!;
let stages: Stage[] = [];
let map: MapLibreMap;
let markers: Marker[] = [];
let active = REGIONS[0].id;

function renderChapters(): void {
  grid.innerHTML = REGIONS.map(
    (r) =>
      `<button type="button" role="option" class="chapter-card${r.id === active ? " is-active" : ""}" data-id="${r.id}" aria-selected="${r.id === active}">
        <strong>${r.name}</strong>
        <span>${r.blurb}</span>
      </button>`,
  ).join("");
  grid.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      active = btn.getAttribute("data-id")!;
      void selectRegion(active);
    });
  });
}

function renderStages(): void {
  const region = REGIONS.find((r) => r.id === active)!;
  blurb.textContent = region.blurb;
  const subset = stagesInRegion(stages, active);
  list.innerHTML = subset
    .map(
      (s) => `<li><a href="./stage.html?id=${encodeURIComponent(s.id)}">
        <span class="idx ${s.rest ? "rest" : ""}">${s.rest ? "R" : s.id}</span>
        <span class="meta"><strong>${s.title}</strong>
        <span>${formatShortDate(s.date)}${s.rest ? " · Rest" : ` · ${s.distance.toFixed(1)} km`}</span></span>
        <span aria-hidden="true">›</span></a></li>`,
    )
    .join("");
}

async function selectRegion(id: string): Promise<void> {
  active = id;
  renderChapters();
  renderStages();
  const region = REGIONS.find((r) => r.id === id)!;
  highlightRegionStages(map, region.stageIds);
  map.flyTo({ center: region.center, zoom: region.zoom, speed: 0.75, curve: 1.4, essential: true });
  markers.forEach((m) => m.remove());
  const subset = stagesInRegion(stages, id);
  markers = subset.map((s) => createStageMarker(s).addTo(map));
}

async function boot(): Promise<void> {
  stages = await getStages();
  const param = new URLSearchParams(location.search).get("region");
  if (param && REGIONS.some((r) => r.id === param)) active = param;

  map = createMap(document.querySelector("#chapter-map")!, "editorial", {
    center: REGIONS[0].center,
    zoom: 6,
  });

  map.on("load", async () => {
    const fc = await addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"), {
      line: "#b23a48",
      halo: "#c9a227",
    });
    fitToCollection(map, fc, 40);
    renderChapters();
    await selectRegion(active);

    // Scroll-ish: IntersectionObserver on chapter cards when stacked
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!visible) return;
        const id = (visible.target as HTMLElement).getAttribute("data-id");
        if (id && id !== active && window.matchMedia("(max-width: 959px)").matches) {
          void selectRegion(id);
        }
      },
      { root: null, threshold: 0.6 },
    );
    grid.querySelectorAll(".chapter-card").forEach((el) => io.observe(el));
  });
}

boot().catch(console.error);
