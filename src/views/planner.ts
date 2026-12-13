import "../styles/base.css";
import "../styles/planner.css";
import "../styles/map.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatShortDate, getStages } from "../lib/stages";
import { REGIONS } from "../lib/regions";
import { buildLegGpx, computeLeg, downloadBlob } from "../lib/gpx";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import { clearMapExpandedLock } from "../lib/map-expand-lock";
import { destroyAllMaps } from "../runtime/map-registry";
import { loadStageFeature } from "../spa/store";
import type { ViewModule, ViewContext } from "../spa/types";
import { plannerTemplate } from "./templates/planner";

type MapApp = typeof import("../lib/map-app");
type MapLibreMap = import("maplibre-gl").Map;
type MapExpandControl = import("../lib/map-app").MapExpandControl;

let stages: Stage[] = [];
let mapApp: MapApp | null = null;
let map: MapLibreMap | null = null;
let plannerMapExpand: MapExpandControl | null = null;
let activeRegion: string | null = null;
let mapReady = false;
let mapBootPromise: Promise<void> | null = null;
let resizeHandler: (() => void) | null = null;
let abort: AbortController | null = null;
let io: IntersectionObserver | null = null;
let rootEl: HTMLElement | null = null;
let mapBootTimer: ReturnType<typeof setTimeout> | null = null;
let resizeTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped on every mount/unmount so stale async callbacks become silent no-ops. */
let sessionGen = 0;
/** Same settle idea as Route — don't parse MapLibre during rapid Planner hops. */
const MAP_BOOT_DELAY_MS = 1600;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function q<T extends Element>(sel: string): T | null {
  return (rootEl?.querySelector(sel) ?? null) as T | null;
}

function sessionAlive(gen: number): boolean {
  return gen === sessionGen && !abort?.signal.aborted;
}

function fillSelects(preferredStart?: string, preferredEnd?: string): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel) return;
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
  const chapterGrid = q<HTMLElement>("#chapter-grid");
  if (!chapterGrid) return;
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
      // Region focus needs the map — boot immediately (cancel settle delay).
      if (mapBootTimer != null) {
        window.clearTimeout(mapBootTimer);
        mapBootTimer = null;
      }
      if (activeRegion) {
        const region = REGIONS.find((r) => r.id === activeRegion)!;
        const walking = region.stageIds.filter((sid) => {
          const s = stages.find((x) => String(x.id) === sid);
          return s && !s.rest;
        });
        const startSel = q<HTMLSelectElement>("#start-stage");
        const endSel = q<HTMLSelectElement>("#end-stage");
        if (walking.length && startSel && endSel) {
          startSel.value = walking[0];
          endSel.value = walking[walking.length - 1];
        }
      }
      void ensureMap().then(() => showLeg());
    });
  });
}

async function showLeg(): Promise<void> {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  const summary = q<HTMLElement>("#planner-summary");
  const dlBtn = q<HTMLButtonElement>("#download-leg-gpx");
  if (!startSel || !endSel || !summary || !dlBtn) return;

  const leg = computeLeg(stages, startSel.value, endSel.value);
  if (!leg) {
    summary.textContent = "Choose an end stage on or after the start stage.";
    dlBtn.disabled = true;
    return;
  }
  dlBtn.disabled = false;
  const set = (id: string, v: string) => {
    const el = q<HTMLElement>(id);
    if (el) el.textContent = v;
  };
  set("#stat-days", String(leg.days));
  set("#stat-rest", String(leg.restDays));
  set("#stat-km", String(leg.totalKm));
  set("#stat-miles", String(leg.totalMiles));
  set("#stat-ascent", String(leg.totalAscent));
  set("#stat-descent", String(leg.totalDescent));
  summary.textContent = `${leg.start.title} → ${leg.end.title} · ${leg.walking.length} walking stages`;

  const gen = sessionGen;
  const liveMap = map;
  const liveApp = mapApp;
  if (!mapReady || !liveMap || !liveApp || !sessionAlive(gen)) return;

  const legIds = leg.stages.map((s) => String(s.id));
  try {
    liveApp.highlightRegionStages(liveMap, legIds);
  } catch {
    return;
  }

  const bounds = new liveApp.LngLatBounds();
  const features = await Promise.all(
    leg.walking.map((s) => loadStageFeature(s, abort?.signal)),
  );
  // Fast nav away while GeoJSON loads — do not touch a torn-down map.
  if (!sessionAlive(gen) || map !== liveMap || !mapReady) return;

  features.forEach((f, i) => {
    const s = leg.walking[i];
    if (f?.geometry.type === "LineString") {
      for (const c of f.geometry.coordinates) bounds.extend(c as [number, number]);
    } else {
      bounds.extend([s.lon, s.lat]);
    }
  });
  if (!bounds.isEmpty()) {
    try {
      if (!liveApp.mapStyleAlive(liveMap)) return;
      const isMobile = window.matchMedia("(max-width: 639px)").matches;
      liveMap.fitBounds(bounds, {
        padding: isMobile
          ? { top: 48, bottom: 48, left: 36, right: 36 }
          : { top: 72, bottom: 72, left: 80, right: 80 },
        duration: 0,
        maxZoom: isMobile ? 7 : 7.5,
      });
    } catch {
      return;
    }
  }
  requestAnimationFrame(() => {
    if (sessionAlive(gen) && map === liveMap) map?.resize();
  });
}

async function bootMap(): Promise<void> {
  const gen = sessionGen;
  if (map || !sessionAlive(gen)) return;
  mapApp = await import("../lib/map-app");
  if (!sessionAlive(gen) || map) return;
  const host = q<HTMLElement>("#planner-map");
  if (!host) return;
  map = mapApp.createMap(host, "editorial", {
    center: [10.2, 44.2],
    zoom: 5.4,
  });
  const plannerShell = q<HTMLElement>("#planner-map-wrap");
  if (plannerShell) {
    plannerMapExpand?.dispose();
    plannerMapExpand = mapApp.enableMapExpand(map, plannerShell);
  }

  const onStyleReady = async () => {
    if (!sessionAlive(gen) || !map || !mapApp) return;
    const liveMap = map;
    const liveApp = mapApp;
    try {
      liveMap.resize();
    } catch {
      return;
    }
    await liveApp.addRouteLayers(liveMap, dataUrl("data/geojson/stages-overview.geojson"));
    if (!sessionAlive(gen) || map !== liveMap) return;
    mapReady = true;
    await showLeg();
    if (!sessionAlive(gen) || map !== liveMap) return;
    requestAnimationFrame(() => {
      if (sessionAlive(gen) && map === liveMap) map?.resize();
    });
  };
  if (map.isStyleLoaded()) void onStyleReady();
  else map.once("style.load", () => void onStyleReady());

  resizeHandler = () => {
    if (sessionAlive(gen)) map?.resize();
  };
  window.addEventListener("resize", resizeHandler);
  if (resizeTimer != null) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    if (sessionAlive(gen)) map?.resize();
  }, 400);
}

function ensureMap(): Promise<void> {
  if (!mapBootPromise) mapBootPromise = bootMap();
  return mapBootPromise;
}

function lazyLoadPlannerMap(): void {
  if (mapBootTimer != null) window.clearTimeout(mapBootTimer);
  const gen = sessionGen;
  // Fixed settle delay (not IntersectionObserver-alone): on mobile the map
  // is often in/near the viewport, so IO fired during stress Route↔Planner
  // hops and MapLibre parse stole the next gesture's main thread.
  mapBootTimer = window.setTimeout(() => {
    mapBootTimer = null;
    if (!sessionAlive(gen)) return;
    const host = q<HTMLElement>("#planner-map-wrap") || q("#planner-map");
    if (!host) {
      void ensureMap();
      return;
    }
    if (!("IntersectionObserver" in window)) {
      void ensureMap();
      return;
    }
    io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io?.disconnect();
          io = null;
          if (sessionAlive(gen)) void ensureMap();
        }
      },
      { rootMargin: "200px 0px" },
    );
    io.observe(host);
  }, MAP_BOOT_DELAY_MS);
}

export const plannerView: ViewModule = {
  id: "planner",
  title: "Pilgrimage Planner | Via Francigena 2027",
  template: plannerTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    rootEl = root;
    sessionGen += 1;
    abort = new AbortController();
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });
    map = null;
    mapApp = null;
    mapReady = false;
    mapBootPromise = null;
    activeRegion = null;

    const crumb = q("#planner-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Pilgrimage Planner" },
      ]);
    }

    // Stages are almost always warm from Route/Home; keep this await for
    // direct planner.html cold loads but never block on map teardown.
    stages = await getStages();
    if (abort.signal.aborted) return;
    fillSelects(); // populates #start-stage — hop-ready marker for stress suite
    renderChapters();

    const form = q<HTMLFormElement>("#planner-form");
    const startSel = q<HTMLSelectElement>("#start-stage");
    const endSel = q<HTMLSelectElement>("#end-stage");
    const dlBtn = q<HTMLButtonElement>("#download-leg-gpx");
    const gpxStatus = q<HTMLElement>("#gpx-status");

    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      void showLeg();
    });
    startSel?.addEventListener("change", () => {
      activeRegion = null;
      renderChapters();
      void showLeg();
    });
    endSel?.addEventListener("change", () => {
      activeRegion = null;
      renderChapters();
      void showLeg();
    });

    dlBtn?.addEventListener("click", async () => {
      if (!startSel || !endSel || !gpxStatus || !dlBtn) return;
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
        window.setTimeout(() => {
          if (gpxStatus) gpxStatus.textContent = "";
        }, 4000);
      }
    });

    void showLeg();
    lazyLoadPlannerMap();
  },
  unmount() {
    sessionGen += 1;
    abort?.abort();
    abort = null;
    if (mapBootTimer != null) {
      window.clearTimeout(mapBootTimer);
      mapBootTimer = null;
    }
    if (resizeTimer != null) {
      window.clearTimeout(resizeTimer);
      resizeTimer = null;
    }
    io?.disconnect();
    io = null;
    if (resizeHandler) window.removeEventListener("resize", resizeHandler);
    resizeHandler = null;
    try {
      plannerMapExpand?.dispose();
    } catch {
      /* ignore */
    }
    plannerMapExpand = null;
    clearMapExpandedLock();
    mapReady = false;
    mapBootPromise = null;
    map = null;
    mapApp = null;
    rootEl = null;
    destroyAllMaps();
  },
};
