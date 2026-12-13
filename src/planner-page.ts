import "./styles/base.css";
import "./styles/planner.css";
import "./styles/map.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { breadcrumbHTML } from "./lib/breadcrumbs";
import { formatShortDate, getStages } from "./lib/stages";
import { REGIONS } from "./lib/regions";
import { buildLegGpx, computeLeg, downloadBlob } from "./lib/gpx";
import { dataUrl } from "./lib/paths";
import type { Stage } from "./lib/types";
import { fetchJsonOrNull } from "./runtime/fetch";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("planner");
document.querySelector("#planner-breadcrumb")!.innerHTML = breadcrumbHTML([
  { label: "Home", href: "./index.html" },
  { label: "Leg Planner" },
]);

const startSel = document.querySelector<HTMLSelectElement>("#start-stage")!;
const endSel = document.querySelector<HTMLSelectElement>("#end-stage")!;
const form = document.querySelector<HTMLFormElement>("#planner-form")!;
const summary = document.querySelector("#planner-summary")!;
const dlBtn = document.querySelector<HTMLButtonElement>("#download-leg-gpx")!;
const gpxStatus = document.querySelector("#gpx-status")!;
const chapterGrid = document.querySelector<HTMLElement>("#chapter-grid")!;

type MapApp = typeof import("./lib/map-app");
type MapLibreMap = import("maplibre-gl").Map;

let stages: Stage[] = [];
let mapApp: MapApp | null = null;
let map: MapLibreMap | null = null;
let activeRegion: string | null = null;
let mapReady = false;
let mapBootPromise: Promise<void> | null = null;
const geoCache = new Map<string, GeoJSON.Feature>();

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function fillSelects(preferredStart?: string, preferredEnd?: string): void {
  const opts = stages
    .map(
      (s) =>
        `<option value="${s.id}">${s.rest ? "Rest · " : ""}${escapeHtml(s.title)} (${formatShortDate(s.date)})</option>`,
    )
    .join("");
  startSel.innerHTML = opts;
  endSel.innerHTML = opts;
  startSel.value = preferredStart || "1";
  endSel.value = preferredEnd || "5";
}

function renderChapters(): void {
  chapterGrid.innerHTML = REGIONS.map(
    (r) =>
      `<button type="button" class="chapter-card${activeRegion === r.id ? " is-active" : ""}" data-region="${r.id}" role="option" aria-selected="${activeRegion === r.id}">
        <strong>${escapeHtml(r.name)}</strong>
        <span>${escapeHtml(r.blurb)}</span>
      </button>`,
  ).join("");
  chapterGrid.querySelectorAll<HTMLButtonElement>(".chapter-card").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region")!;
      activeRegion = activeRegion === id ? null : id;
      renderChapters();
      if (!activeRegion) {
        void showLeg();
        return;
      }
      const region = REGIONS.find((r) => r.id === activeRegion)!;
      const walking = region.stageIds.filter((sid) => {
        const s = stages.find((x) => String(x.id) === sid);
        return s && !s.rest;
      });
      if (walking.length) {
        startSel.value = walking[0];
        endSel.value = walking[walking.length - 1];
      }
      void showLeg();
    });
  });
}

async function loadFeature(stageId: string): Promise<GeoJSON.Feature | null> {
  if (geoCache.has(stageId)) return geoCache.get(stageId)!;
  const feature = await fetchJsonOrNull<GeoJSON.Feature>(
    dataUrl(`data/geojson/stage-${stageId}.geojson`),
  );
  if (feature) geoCache.set(stageId, feature);
  return feature;
}

async function showLeg(): Promise<void> {
  const leg = computeLeg(stages, startSel.value, endSel.value);
  if (!leg) {
    summary.textContent = "Choose an end stage on or after the start stage.";
    dlBtn.disabled = true;
    return;
  }
  dlBtn.disabled = false;
  document.querySelector("#stat-days")!.textContent = String(leg.days);
  document.querySelector("#stat-rest")!.textContent = String(leg.restDays);
  document.querySelector("#stat-km")!.textContent = String(leg.totalKm);
  document.querySelector("#stat-miles")!.textContent = String(leg.totalMiles);
  document.querySelector("#stat-ascent")!.textContent = String(leg.totalAscent);
  document.querySelector("#stat-descent")!.textContent = String(leg.totalDescent);
  summary.textContent = `${leg.start.title} → ${leg.end.title} · ${leg.walking.length} walking stages`;

  if (!mapReady || !map || !mapApp) return;

  const legIds = leg.stages.map((s) => String(s.id));
  mapApp.highlightRegionStages(map, legIds);

  const bounds = new mapApp.LngLatBounds();
  const features = await Promise.all(leg.walking.map((s) => loadFeature(String(s.id))));
  features.forEach((f, i) => {
    const s = leg.walking[i];
    if (f?.geometry.type === "LineString") {
      for (const c of f.geometry.coordinates) bounds.extend(c as [number, number]);
    } else {
      bounds.extend([s.lon, s.lat]);
    }
  });
  if (!bounds.isEmpty()) {
    // Pull back so surrounding country / sea / region labels stay readable.
    const isMobile = window.matchMedia("(max-width: 639px)").matches;
    map.fitBounds(bounds, {
      padding: isMobile
        ? { top: 48, bottom: 48, left: 36, right: 36 }
        : { top: 72, bottom: 72, left: 80, right: 80 },
      duration: 0,
      maxZoom: isMobile ? 7 : 7.5,
    });
  }
  requestAnimationFrame(() => map?.resize());
}

async function bootMap(): Promise<void> {
  if (map) return;
  mapApp = await import("./lib/map-app");
  map = mapApp.createMap(document.querySelector("#planner-map")!, "editorial", {
    center: [10.2, 44.2],
    zoom: 5.4,
  });
  const plannerShell = document.querySelector<HTMLElement>("#planner-map-wrap");
  if (plannerShell) mapApp.enableMapExpand(map, plannerShell);

  const onStyleReady = async () => {
    map?.resize();
    await mapApp!.addRouteLayers(map!, dataUrl("data/geojson/stages-overview.geojson"));
    mapReady = true;
    await showLeg();
    requestAnimationFrame(() => map?.resize());
  };
  if (map.isStyleLoaded()) void onStyleReady();
  else map.once("style.load", () => void onStyleReady());

  window.addEventListener("resize", () => map?.resize());
  setTimeout(() => map?.resize(), 400);
}

function ensureMap(): Promise<void> {
  if (!mapBootPromise) mapBootPromise = bootMap();
  return mapBootPromise;
}

function lazyLoadPlannerMap(): void {
  const host = document.querySelector<HTMLElement>("#planner-map-wrap") || document.querySelector("#planner-map");
  if (!host) {
    void ensureMap();
    return;
  }
  if (!("IntersectionObserver" in window)) {
    void ensureMap();
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        void ensureMap();
      }
    },
    { rootMargin: "200px 0px" },
  );
  io.observe(host);
}

async function boot(): Promise<void> {
  stages = await getStages();
  fillSelects();
  renderChapters();

  // Form + chapter UI must work before MapLibre (~408KB) downloads.
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void showLeg();
  });
  startSel.addEventListener("change", () => {
    activeRegion = null;
    renderChapters();
    void showLeg();
  });
  endSel.addEventListener("change", () => {
    activeRegion = null;
    renderChapters();
    void showLeg();
  });

  dlBtn.addEventListener("click", async () => {
    const leg = computeLeg(stages, startSel.value, endSel.value);
    if (!leg) return;
    gpxStatus.textContent = "Building GPX…";
    dlBtn.disabled = true;
    try {
      const blob = await buildLegGpx(leg);
      downloadBlob(blob, `via-francigena-${leg.start.id}-to-${leg.end.id}.gpx`);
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

  // Paint summary from stage data immediately; defer MapLibre until near map.
  void showLeg();
  lazyLoadPlannerMap();
}

boot().catch(console.error);
