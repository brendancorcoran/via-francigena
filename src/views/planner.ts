import "../styles/base.css";
import "../styles/planner.css";
import "../styles/map.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatShortDate, getStages } from "../lib/stages";
import { REGIONS } from "../lib/regions";
import { buildLegGpx, computeLeg, downloadBlob, type LegStats } from "../lib/gpx";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import {
  categoryLabel,
  getAccommodationsForStage,
  sortStays,
  stageDestinationCoords,
  staySourceStageId,
  type Stay,
} from "../lib/accommodations";
import { clearMapExpandedLock } from "../lib/map-expand-lock";
import { destroyAllMaps } from "../runtime/map-registry";
import { loadStageFeature } from "../spa/store";
import type { ViewModule, ViewContext } from "../spa/types";
import { plannerTemplate } from "./templates/planner";
import { getTravelHubs, townTravel, type TravelHubsFile, type TownTravel } from "../lib/travel-hubs";
import { wireSlopeLegend } from "../lib/slope-legend";

type MapApp = typeof import("../lib/map-app");
type MapLibreMap = import("maplibre-gl").Map;
type MapExpandControl = import("../lib/map-app").MapExpandControl;
type ProgressiveMarkers = import("../lib/map-app").ProgressiveMarkers;
type ElevChart = import("chart.js").Chart;

let stages: Stage[] = [];
let mapApp: MapApp | null = null;
let map: MapLibreMap | null = null;
let plannerMapExpand: MapExpandControl | null = null;
let progressive: ProgressiveMarkers | null = null;
let activeRegion: string | null = null;
let mapReady = false;
let mapBootPromise: Promise<void> | null = null;
let resizeHandler: (() => void) | null = null;
let abort: AbortController | null = null;
let io: IntersectionObserver | null = null;
let rootEl: HTMLElement | null = null;
let mapBootTimer: ReturnType<typeof setTimeout> | null = null;
let mapBootFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let resizeTimer: ReturnType<typeof setTimeout> | null = null;
let mapResizeObserver: ResizeObserver | null = null;
let elevChart: ElevChart | null = null;
let travelHubs: TravelHubsFile | null = null;
let ctxRef: ViewContext | null = null;
let unwireSlopeLegend: (() => void) | null = null;
let plannerSlopeLegend: HTMLElement | null = null;
/** Bumped on every mount/unmount so stale async callbacks become silent no-ops. */
let sessionGen = 0;
/** Same settle idea as Route — don't parse MapLibre during rapid Planner hops. */
const MAP_BOOT_DELAY_MS = 1600;
/** Absolute backstop if IntersectionObserver never reports the in-view map shell. */
const MAP_BOOT_FALLBACK_MS = 3200;

const DIFFICULTY_RANK: Record<string, number> = {
  Easy: 1,
  Average: 2,
  Demanding: 3,
  "Very Demanding": 4,
  Rest: 0,
};

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function q<T extends Element>(sel: string): T | null {
  return (rootEl?.querySelector(sel) ?? null) as T | null;
}

function sessionAlive(gen: number): boolean {
  return gen === sessionGen && !abort?.signal.aborted;
}

function stageIndex(id: string): number {
  return stages.findIndex((s) => String(s.id) === String(id));
}

function compareStageOrder(a: string, b: string): number {
  return stageIndex(a) - stageIndex(b);
}

function parseUrlSelection(params: URLSearchParams): { start?: string; end?: string } {
  const from = params.get("from") || params.get("start") || undefined;
  const to = params.get("to") || params.get("end") || undefined;
  if (from && stageIndex(from) < 0) return {};
  if (to && stageIndex(to) < 0) return { start: from };
  if (from && to && compareStageOrder(from, to) > 0) return { start: from };
  return { start: from, end: to };
}

function writeUrlSelection(startId: string, endId: string): void {
  if (!ctxRef) return;
  const url = new URL(window.location.href);
  url.searchParams.set("from", startId);
  url.searchParams.set("to", endId);
  ctxRef.replaceUrl(`${url.pathname}${url.search}${url.hash}`);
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
  const start = preferredStart && stageIndex(preferredStart) >= 0 ? preferredStart : "1";
  let end = preferredEnd && stageIndex(preferredEnd) >= 0 ? preferredEnd : "5";
  if (compareStageOrder(start, end) > 0) end = start;
  startSel.value = start;
  endSel.value = end;
}

function renderRegionPills(): void {
  const host = q<HTMLElement>("#region-pills");
  if (!host) return;
  const allPressed = activeRegion == null;
  const allBtn = `<button type="button" data-region="" class="region-pills__all" aria-pressed="${allPressed}">All</button>`;
  const regionBtns = REGIONS.map(
    (r) =>
      `<button type="button" data-region="${r.id}" aria-pressed="${activeRegion === r.id}" style="--region-accent:${r.accent}">` +
      `<span class="region-pills__dot" aria-hidden="true"></span>${escapeHtml(r.short)}</button>`,
  ).join("");
  host.innerHTML = allBtn + regionBtns;
  host.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-region") || "";
      if (!id) {
        activeRegion = null;
        renderRegionPills();
        void ensureMap().then(() => showSelection({ fitMap: true }));
        return;
      }
      const next = activeRegion === id ? null : id;
      activeRegion = next;
      renderRegionPills();
      if (mapBootTimer != null) {
        window.clearTimeout(mapBootTimer);
        mapBootTimer = null;
      }
      if (activeRegion) {
        applyRegionPreset(activeRegion);
      } else {
        void ensureMap().then(() => showSelection({ fitMap: true }));
      }
    });
  });
}

function applyRegionPreset(regionId: string): void {
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return;
  const regionStages = region.stageIds
    .map((sid) => stages.find((x) => String(x.id) === sid))
    .filter((s): s is Stage => Boolean(s));
  if (!regionStages.length) return;
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel) return;
  startSel.value = String(regionStages[0].id);
  endSel.value = String(regionStages[regionStages.length - 1].id);
  void ensureMap().then(() => showSelection({ fitMap: true }));
}

function currentSelection(): LegStats | null {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel) return null;
  return computeLeg(stages, startSel.value, endSel.value);
}

function setSelection(startId: string, endId: string, opts: { fitMap?: boolean } = {}): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel) return;
  if (stageIndex(startId) < 0 || stageIndex(endId) < 0) return;
  if (compareStageOrder(startId, endId) > 0) return;
  startSel.value = startId;
  endSel.value = endId;
  void showSelection(opts);
}

function hardestWalkingDay(leg: LegStats): Stage | null {
  if (!leg.walking.length) return null;
  return leg.walking.reduce((best, s) => {
    const rank = DIFFICULTY_RANK[s.difficulty] ?? 0;
    const bestRank = DIFFICULTY_RANK[best.difficulty] ?? 0;
    if (rank > bestRank) return s;
    if (rank < bestRank) return best;
    const score = (s.ascent || 0) + (s.distance || 0) * 10;
    const bestScore = (best.ascent || 0) + (best.distance || 0) * 10;
    return score > bestScore ? s : best;
  });
}

function updateSelectionChrome(leg: LegStats | null): void {
  const selEl = q<HTMLElement>("#planner-selection");
  const hint = q<HTMLElement>("#planner-tap-hint");
  const mapHint = q<HTMLElement>("#planner-map-hint");
  if (!leg) {
    if (selEl) selEl.textContent = "Choose an end stage on or after the start stage.";
    return;
  }
  const startLabel = `${leg.start.rest ? "Rest · " : ""}${leg.start.title}`;
  const endLabel = `${leg.end.rest ? "Rest · " : ""}${leg.end.title}`;
  if (selEl) {
    selEl.textContent = `Start: ${startLabel}  ·  End: ${endLabel}`;
  }
  if (hint) {
    hint.textContent =
      "Tap a marker to set start, then another for end. Dropdowns remain as a fallback.";
  }
  if (mapHint) {
    mapHint.textContent = "Gold markers mark your start and end.";
  }
}

function paintMarkerSelection(leg: LegStats | null): void {
  if (!map) return;
  const startId = leg ? String(leg.start.id) : null;
  const endId = leg ? String(leg.end.id) : null;
  const i0 = leg ? stageIndex(String(leg.start.id)) : -1;
  const i1 = leg ? stageIndex(String(leg.end.id)) : -1;
  const root = map.getContainer();
  root.querySelectorAll<HTMLElement>(".vf-marker").forEach((el) => {
    const id = el.getAttribute("data-stage-id");
    if (!id) return;
    const idx = stageIndex(id);
    const inRange = i0 >= 0 && i1 >= 0 && idx >= i0 && idx <= i1;
    el.classList.toggle("is-range-start", id === startId);
    el.classList.toggle("is-range-end", id === endId && id !== startId);
    el.classList.toggle("is-in-range", inRange);
    el.classList.toggle("is-out-of-range", Boolean(leg) && !inRange);
    el.classList.toggle("is-active", id === startId || id === endId);
  });
  progressive?.setActiveStageId(startId);
}

function onStageMarkerTap(stage: Stage): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel) return;
  const tapped = String(stage.id);
  const start = startSel.value;
  const end = endSel.value;
  // If current range is invalid or user taps before start → new start.
  if (!start || compareStageOrder(start, end) > 0 || compareStageOrder(tapped, start) < 0) {
    setSelection(tapped, tapped, { fitMap: false });
    return;
  }
  // Same as start: keep single-day selection.
  if (tapped === start) {
    setSelection(tapped, tapped, { fitMap: false });
    return;
  }
  // Otherwise extend / set end.
  setSelection(start, tapped, { fitMap: true });
}

async function recommendStay(stage: Stage): Promise<Stay | null> {
  const sheetId = staySourceStageId(stage, stages);
  const stays = await getAccommodationsForStage(sheetId);
  if (!stays.length) return null;
  const dest = stageDestinationCoords(stage);
  const sorted = sortStays(stays, "pilgrim_price", dest);
  return sorted[0] || null;
}

async function renderItinerary(leg: LegStats | null): Promise<void> {
  const list = q<HTMLOListElement>("#planner-days");
  if (!list) return;
  if (!leg) {
    list.innerHTML = "";
    return;
  }
  const gen = sessionGen;
  const rows = await Promise.all(
    leg.stages.map(async (s) => {
      const stay = await recommendStay(s);
      return { stage: s, stay };
    }),
  );
  if (!sessionAlive(gen)) return;

  list.innerHTML = rows
    .map(({ stage: s, stay }) => {
      const towns = s.rest
        ? escapeHtml(s.start)
        : `${escapeHtml(s.start)} → ${escapeHtml(s.end)}`;
      const meta = s.rest
        ? `<span>Rest day</span>`
        : `<span>${s.distance} km</span><span>${s.ascent} m ascent</span><span>${escapeHtml(s.difficulty)}</span>`;
      const stayHtml = stay
        ? `<div class="planner-day__stay">
            <strong>${escapeHtml(stay.name)}</strong>
            <div class="planner-day__stay-meta">${escapeHtml(categoryLabel(stay.category))}${stay.cost_note ? ` · ${escapeHtml(stay.cost_note)}` : ""}</div>
            <a class="planner-day__link" href="./stage.html?id=${encodeURIComponent(String(s.id))}">More stays on this stage ›</a>
          </div>`
        : `<div class="planner-day__stay"><span class="muted">No suggested stay listed yet.</span>
            <a class="planner-day__link" href="./stage.html?id=${encodeURIComponent(String(s.id))}">Open stage explorer ›</a></div>`;
      return `<li class="planner-day${s.rest ? " is-rest" : ""}">
        <div class="planner-day__head">
          <span class="planner-day__date">${escapeHtml(formatShortDate(s.date))}</span>
          <a class="planner-day__link" href="./stage.html?id=${encodeURIComponent(String(s.id))}">View stage ›</a>
        </div>
        <p class="planner-day__towns">${towns}</p>
        <div class="planner-day__meta">${meta}</div>
        ${stayHtml}
      </li>`;
    })
    .join("");
}

async function renderElevation(leg: LegStats | null): Promise<void> {
  const canvas = q<HTMLCanvasElement>("#planner-elev-chart");
  const empty = q<HTMLElement>("#planner-elev-empty");
  if (!canvas) return;
  if (elevChart) {
    try {
      elevChart.destroy();
    } catch {
      /* ignore */
    }
    elevChart = null;
  }
  if (!leg || !leg.walking.length) {
    canvas.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  const gen = sessionGen;
  const features = await Promise.all(leg.walking.map((s) => loadStageFeature(s, abort?.signal)));
  if (!sessionAlive(gen)) return;

  const distances_m: number[] = [];
  const elevations: number[] = [];
  let offset = 0;
  for (let i = 0; i < features.length; i += 1) {
    const f = features[i];
    const dists = (f?.properties?.distances_m as number[]) || [];
    const elevs = (f?.properties?.elevations as number[]) || [];
    const n = Math.min(dists.length, elevs.length);
    if (!n) continue;
    for (let j = 0; j < n; j += 1) {
      distances_m.push(offset + dists[j]);
      elevations.push(elevs[j]);
    }
    offset += dists[n - 1] || 0;
  }
  if (!elevations.length) {
    canvas.hidden = true;
    if (empty) empty.hidden = false;
    return;
  }
  canvas.hidden = false;
  if (empty) empty.hidden = true;
  const { buildElevationPoints, renderElevationChart } = await import("../lib/elevation");
  if (!sessionAlive(gen) || !canvas.isConnected) return;
  const points = buildElevationPoints(distances_m, elevations);
  elevChart = renderElevationChart(canvas, points, undefined, {
    accent: "#062038",
    fill: "rgba(6, 32, 56, 0.16)",
    compact: true,
  });
}

async function ensureTravelHubs(): Promise<TravelHubsFile> {
  if (travelHubs) return travelHubs;
  travelHubs = await getTravelHubs(abort?.signal);
  return travelHubs;
}

function hubTownKey(stage: Stage, which: "start" | "end"): string {
  return which === "start" ? stage.start : stage.end;
}

function renderHubBlock(title: string, town: string, hubs: TownTravel | undefined): string {
  const rail = hubs?.railway;
  const air = hubs?.airport;
  const tip = hubs?.tip;
  const railHtml = rail
    ? `<dt>Nearest railway</dt><dd>${escapeHtml(rail.name)}${rail.note ? ` <span class="muted">— ${escapeHtml(rail.note)}</span>` : ""}</dd>`
    : `<dt>Nearest railway</dt><dd class="muted">Not listed for this town</dd>`;
  const airCode = air?.code ? ` (${escapeHtml(air.code)})` : "";
  const airHtml = air
    ? `<dt>Nearest airport</dt><dd>${escapeHtml(air.name)}${airCode}${air.note ? ` <span class="muted">— ${escapeHtml(air.note)}</span>` : ""}</dd>`
    : `<dt>Nearest airport</dt><dd class="muted">Not listed for this town</dd>`;
  const tipHtml = tip ? `<p class="planner-hub__tip">${escapeHtml(tip)}</p>` : "";
  return `<article class="planner-hub">
    <h3>${escapeHtml(title)} · ${escapeHtml(town)}</h3>
    <dl>${railHtml}${airHtml}</dl>
    ${tipHtml}
  </article>`;
}

async function renderTravel(leg: LegStats | null): Promise<void> {
  const grid = q<HTMLElement>("#planner-travel-grid");
  const joinCta = q<HTMLAnchorElement>("#join-cta");
  if (!grid) return;
  if (!leg) {
    grid.innerHTML = "";
    if (joinCta) joinCta.href = "./join.html";
    return;
  }
  const data = await ensureTravelHubs();
  const startTown = hubTownKey(leg.start, "start");
  const endTown = hubTownKey(leg.end, "end");
  grid.innerHTML =
    renderHubBlock("Join at", startTown, townTravel(data, startTown)) +
    renderHubBlock("Leave from", endTown, townTravel(data, endTown));

  if (joinCta) {
    const params = new URLSearchParams({
      from: String(leg.start.id),
      to: String(leg.end.id),
      start: leg.start.date,
      end: leg.end.date,
      startTown,
      endTown,
    });
    joinCta.href = `./join.html?${params.toString()}`;
  }
}

function buildIcs(leg: LegStats): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Via Francigena 2027//Pilgrimage Planner//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  for (const s of leg.stages) {
    const day = s.date.replaceAll("-", "");
    // All-day events use exclusive DTEND (next calendar day).
    const endDate = new Date(`${s.date}T12:00:00Z`);
    endDate.setUTCDate(endDate.getUTCDate() + 1);
    const endDay = endDate.toISOString().slice(0, 10).replaceAll("-", "");
    const summary = s.rest
      ? `Rest · ${s.start}`
      : `${s.start} → ${s.end}`;
    const descParts = [
      s.title,
      s.rest ? "Rest day" : `${s.distance} km · ${s.ascent} m ascent · ${s.difficulty}`,
      `https://threescoreyearsandten.org/stage.html?id=${encodeURIComponent(String(s.id))}`,
    ];
    lines.push(
      "BEGIN:VEVENT",
      `UID:vf-2027-${s.id}-${day}@threescoreyearsandten.org`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${day}`,
      `DTEND;VALUE=DATE:${endDay}`,
      `SUMMARY:${summary.replace(/[,;\\]/g, " ")}`,
      `DESCRIPTION:${descParts.join("\\n").replace(/[,;]/g, " ")}`,
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

async function showSelection(opts: { fitMap?: boolean } = {}): Promise<void> {
  const fitMap = opts.fitMap !== false;
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  const summary = q<HTMLElement>("#planner-summary");
  const dlBtn = q<HTMLButtonElement>("#download-gpx");
  if (!startSel || !endSel || !summary || !dlBtn) return;

  const leg = computeLeg(stages, startSel.value, endSel.value);
  updateSelectionChrome(leg);
  if (!leg) {
    summary.textContent = "Choose an end stage on or after the start stage.";
    dlBtn.disabled = true;
    paintMarkerSelection(null);
    await renderItinerary(null);
    await renderElevation(null);
    await renderTravel(null);
    return;
  }
  dlBtn.disabled = false;
  writeUrlSelection(String(leg.start.id), String(leg.end.id));

  const hardest = hardestWalkingDay(leg);
  const avgKm =
    leg.walking.length > 0
      ? Math.round((leg.totalKm / leg.walking.length) * 10) / 10
      : 0;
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
  set("#stat-avg-km", String(avgKm));
  set(
    "#stat-hardest",
    hardest
      ? hardest.rest
        ? `Rest · ${hardest.start}`
        : `${hardest.id} · ${hardest.start}–${hardest.end}`
      : "—",
  );
  summary.textContent = `${leg.start.title} → ${leg.end.title} · ${leg.walking.length} walking stages`;

  void renderItinerary(leg);
  void renderElevation(leg);
  void renderTravel(leg);

  const gen = sessionGen;
  const liveMap = map;
  const liveApp = mapApp;
  if (!mapReady || !liveMap || !liveApp || !sessionAlive(gen)) {
    paintMarkerSelection(leg);
    return;
  }

  const legIds = leg.stages.map((s) => String(s.id));
  try {
    liveApp.highlightRegionStages(liveMap, legIds);
  } catch {
    return;
  }
  paintMarkerSelection(leg);
  progressive?.setForceDetail(true);

  const features = await Promise.all(
    leg.walking.map((s) => loadStageFeature(s, abort?.signal)),
  );
  if (!sessionAlive(gen) || map !== liveMap || !mapReady) return;

  // Grade colour for every walking stage that has elevations (partial OK).
  const slopeTracks = features.filter(
    (f): f is GeoJSON.Feature => Boolean(f && liveApp.featureHasElevations(f)),
  );
  if (slopeTracks.length) {
    const ok = await liveApp.addSlopeRoutes(liveMap, slopeTracks);
    if (plannerSlopeLegend) plannerSlopeLegend.hidden = !ok;
    liveApp.reassertSlopeOverlay(liveMap);
  } else {
    liveApp.removeSlopeRoute(liveMap);
    if (plannerSlopeLegend) plannerSlopeLegend.hidden = true;
  }

  if (!fitMap) {
    requestAnimationFrame(() => {
      if (sessionAlive(gen) && map === liveMap) {
        paintMarkerSelection(leg);
        try {
          liveApp.resizeMapSoon(liveMap);
        } catch {
          map?.resize();
        }
      }
    });
    return;
  }

  const bounds = new liveApp.LngLatBounds();
  features.forEach((f, i) => {
    const s = leg.walking[i];
    if (f?.geometry.type === "LineString") {
      for (const c of f.geometry.coordinates) bounds.extend(c as [number, number]);
    } else {
      bounds.extend([s.lon, s.lat]);
    }
  });
  // Include rest-day towns in the selection bounds.
  for (const s of leg.stages) {
    if (s.rest) bounds.extend([s.lon, s.lat]);
  }
  if (!bounds.isEmpty()) {
    try {
      if (!liveApp.mapStyleAlive(liveMap)) return;
      // Size the WebGL canvas before fitBounds so the first camera isn't computed at 0×0.
      try {
        liveApp.resizeMapSoon(liveMap);
      } catch {
        liveMap.resize();
      }
      const isMobile = window.matchMedia("(max-width: 639px)").matches;
      liveMap.fitBounds(bounds, {
        padding: isMobile
          ? { top: 48, bottom: 64, left: 36, right: 36 }
          : { top: 72, bottom: 72, left: 80, right: 80 },
        duration: 0,
        maxZoom: isMobile ? 7.2 : 7.8,
      });
    } catch {
      /* keep markers even if fit fails */
    }
  }
  requestAnimationFrame(() => {
    if (sessionAlive(gen) && map === liveMap) {
      paintMarkerSelection(leg);
      try {
        liveApp.resizeMapSoon(liveMap);
      } catch {
        map?.resize();
      }
    }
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
  // Prefer one-finger pan on planner (match concurrent route map direction).
  try {
    map.cooperativeGestures?.disable();
  } catch {
    /* ignore */
  }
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
      liveApp.resizeMapSoon(liveMap);
    } catch {
      try {
        liveMap.resize();
      } catch {
        /* continue — a failed resize must not leave the grey shell forever */
      }
    }
    await liveApp.addRouteLayers(liveMap, dataUrl("data/geojson/stages-overview.geojson"));
    if (!sessionAlive(gen) || map !== liveMap) return;
    await liveApp.waitForRoutePaint(liveMap, 12000);
    if (!sessionAlive(gen) || map !== liveMap) return;

    progressive?.destroy();
    progressive = new liveApp.ProgressiveMarkers(
      liveMap,
      stages,
      [],
      (stage) => onStageMarkerTap(stage),
    );
    progressive.setForceDetail(true);

    mapReady = true;
    await showSelection({ fitMap: true });
    if (!sessionAlive(gen) || map !== liveMap) return;
    // DEM after selection fitBounds so hillshade tiles match the viewport.
    liveApp.scheduleTerrariumHillshade(liveMap);
    liveApp.reassertSlopeOverlay(liveMap);
    requestAnimationFrame(() => {
      if (sessionAlive(gen) && map === liveMap) {
        paintMarkerSelection(currentSelection());
        try {
          liveApp.resizeMapSoon(liveMap);
        } catch {
          map?.resize();
        }
      }
    });
  };
  // whenStyleReady closes the isStyleLoaded → once("style.load") race.
  void mapApp.whenStyleReady(map).then(() => onStyleReady());

  resizeHandler = () => {
    if (sessionAlive(gen) && map && mapApp) {
      try {
        mapApp.resizeMapSoon(map);
      } catch {
        map.resize();
      }
    }
  };
  window.addEventListener("resize", resizeHandler);
  if (resizeTimer != null) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    if (sessionAlive(gen) && map && mapApp) {
      try {
        mapApp.resizeMapSoon(map);
      } catch {
        map?.resize();
      }
    }
  }, 400);

  // Recover when the sticky / mobile-first shell changes size after first paint.
  const shell = plannerShell || host;
  if (typeof ResizeObserver !== "undefined" && shell) {
    mapResizeObserver?.disconnect();
    mapResizeObserver = new ResizeObserver(() => {
      if (!sessionAlive(gen) || !map || !mapApp) return;
      try {
        mapApp.resizeMapSoon(map);
      } catch {
        map.resize();
      }
    });
    mapResizeObserver.observe(shell);
  }
}

function ensureMap(): Promise<void> {
  if (!mapBootPromise) mapBootPromise = bootMap();
  return mapBootPromise;
}

/** True when the map shell intersects (or nearly intersects) the viewport. */
function plannerMapNearViewport(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return false;
  const margin = 240;
  return rect.bottom >= -margin && rect.top <= window.innerHeight + margin;
}

function lazyLoadPlannerMap(): void {
  if (mapBootTimer != null) window.clearTimeout(mapBootTimer);
  if (mapBootFallbackTimer != null) window.clearTimeout(mapBootFallbackTimer);
  const gen = sessionGen;

  const bootNow = () => {
    if (!sessionAlive(gen)) return;
    io?.disconnect();
    io = null;
    if (mapBootFallbackTimer != null) {
      window.clearTimeout(mapBootFallbackTimer);
      mapBootFallbackTimer = null;
    }
    void ensureMap();
  };

  mapBootTimer = window.setTimeout(() => {
    mapBootTimer = null;
    if (!sessionAlive(gen)) return;
    const host = q<HTMLElement>("#planner-map-wrap") || q("#planner-map");
    if (!host) {
      bootNow();
      return;
    }
    // Prefer an immediate geometry check — IntersectionObserver alone can miss
    // sticky shells or never fire, leaving the grey #planner-map-wrap forever.
    if (plannerMapNearViewport(host)) {
      bootNow();
      return;
    }
    if (!("IntersectionObserver" in window)) {
      bootNow();
      return;
    }
    io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) bootNow();
      },
      { rootMargin: "200px 0px" },
    );
    io.observe(host);
  }, MAP_BOOT_DELAY_MS);

  // Absolute backstop: even if IO stays silent, still boot the map.
  mapBootFallbackTimer = window.setTimeout(() => {
    mapBootFallbackTimer = null;
    if (!sessionAlive(gen) || map || mapBootPromise) return;
    bootNow();
  }, MAP_BOOT_FALLBACK_MS);
}

function applyPreset(kind: string): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel || !stages.length) return;

  if (kind === "reset") {
    activeRegion = null;
    renderRegionPills();
    setSelection("1", "5", { fitMap: true });
    return;
  }
  if (kind === "whole") {
    activeRegion = null;
    renderRegionPills();
    setSelection(String(stages[0].id), String(stages[stages.length - 1].id), { fitMap: true });
    return;
  }
  if (kind === "week") {
    const i0 = stageIndex(startSel.value);
    const startIdx = i0 >= 0 ? i0 : 0;
    const endIdx = Math.min(stages.length - 1, startIdx + 6);
    setSelection(String(stages[startIdx].id), String(stages[endIdx].id), { fitMap: true });
    return;
  }
  if (kind === "region") {
    if (activeRegion) {
      applyRegionPreset(activeRegion);
      return;
    }
    const startStage = stages.find((s) => String(s.id) === startSel.value);
    if (!startStage) return;
    const region = REGIONS.find((r) => r.stageIds.includes(String(startStage.id)));
    if (!region) return;
    activeRegion = region.id;
    renderRegionPills();
    applyRegionPreset(region.id);
  }
}

export const plannerView: ViewModule = {
  id: "planner",
  title: "Pilgrimage Planner | Via Francigena 2027",
  template: plannerTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    rootEl = root;
    ctxRef = ctx;
    sessionGen += 1;
    abort = new AbortController();
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });
    map = null;
    mapApp = null;
    mapReady = false;
    mapBootPromise = null;
    progressive = null;
    activeRegion = null;
    elevChart = null;

    const crumb = q("#planner-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Pilgrimage Planner" },
      ]);
    }

    stages = await getStages();
    if (abort.signal.aborted) return;

    plannerSlopeLegend = q<HTMLElement>("#planner-slope-legend");
    unwireSlopeLegend?.();
    unwireSlopeLegend = wireSlopeLegend(plannerSlopeLegend);

    const fromUrl = parseUrlSelection(ctx.params);
    fillSelects(fromUrl.start, fromUrl.end);
    renderRegionPills();
    void ensureTravelHubs();

    const form = q<HTMLFormElement>("#planner-form");
    const startSel = q<HTMLSelectElement>("#start-stage");
    const endSel = q<HTMLSelectElement>("#end-stage");
    const dlBtn = q<HTMLButtonElement>("#download-gpx");
    const gpxStatus = q<HTMLElement>("#gpx-status");
    const copyBtn = q<HTMLButtonElement>("#copy-link");
    const calBtn = q<HTMLButtonElement>("#add-calendar");
    const printBtn = q<HTMLButtonElement>("#print-itinerary");

    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      void showSelection({ fitMap: true });
    });
    startSel?.addEventListener("change", () => {
      if (endSel && compareStageOrder(startSel.value, endSel.value) > 0) {
        endSel.value = startSel.value;
      }
      activeRegion = null;
      renderRegionPills();
      void showSelection({ fitMap: true });
    });
    endSel?.addEventListener("change", () => {
      if (startSel && compareStageOrder(startSel.value, endSel.value) > 0) {
        summaryInvalid();
        void showSelection({ fitMap: false });
        return;
      }
      activeRegion = null;
      renderRegionPills();
      void showSelection({ fitMap: true });
    });

    q("#preset-whole")?.addEventListener("click", () => applyPreset("whole"));
    q("#preset-week")?.addEventListener("click", () => applyPreset("week"));
    q("#preset-region")?.addEventListener("click", () => applyPreset("region"));
    q("#preset-reset")?.addEventListener("click", () => applyPreset("reset"));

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

    copyBtn?.addEventListener("click", async () => {
      const leg = currentSelection();
      if (!leg || !gpxStatus) return;
      writeUrlSelection(String(leg.start.id), String(leg.end.id));
      try {
        await navigator.clipboard.writeText(window.location.href);
        gpxStatus.textContent = "Link copied.";
      } catch {
        gpxStatus.textContent = "Could not copy — copy the address bar instead.";
      }
      window.setTimeout(() => {
        if (gpxStatus) gpxStatus.textContent = "";
      }, 3500);
    });

    calBtn?.addEventListener("click", () => {
      const leg = currentSelection();
      if (!leg || !gpxStatus) return;
      const ics = buildIcs(leg);
      downloadBlob(
        new Blob([ics], { type: "text/calendar;charset=utf-8" }),
        `via-francigena-${leg.start.id}-to-${leg.end.id}.ics`,
      );
      gpxStatus.textContent = "Calendar file downloaded.";
      window.setTimeout(() => {
        if (gpxStatus) gpxStatus.textContent = "";
      }, 3500);
    });

    printBtn?.addEventListener("click", () => {
      window.print();
    });

    void showSelection({ fitMap: true });
    lazyLoadPlannerMap();
  },
  update(ctx: ViewContext) {
    ctxRef = ctx;
    const fromUrl = parseUrlSelection(ctx.params);
    if (!fromUrl.start || !fromUrl.end) return true;
    const startSel = q<HTMLSelectElement>("#start-stage");
    const endSel = q<HTMLSelectElement>("#end-stage");
    if (!startSel || !endSel) return true;
    if (startSel.value === fromUrl.start && endSel.value === fromUrl.end) return true;
    fillSelects(fromUrl.start, fromUrl.end);
    void showSelection({ fitMap: true });
    return true;
  },
  unmount() {
    sessionGen += 1;
    abort?.abort();
    abort = null;
    ctxRef = null;
    unwireSlopeLegend?.();
    unwireSlopeLegend = null;
    plannerSlopeLegend = null;
    if (mapBootTimer != null) {
      window.clearTimeout(mapBootTimer);
      mapBootTimer = null;
    }
    if (mapBootFallbackTimer != null) {
      window.clearTimeout(mapBootFallbackTimer);
      mapBootFallbackTimer = null;
    }
    if (resizeTimer != null) {
      window.clearTimeout(resizeTimer);
      resizeTimer = null;
    }
    io?.disconnect();
    io = null;
    mapResizeObserver?.disconnect();
    mapResizeObserver = null;
    if (resizeHandler) window.removeEventListener("resize", resizeHandler);
    resizeHandler = null;
    if (elevChart) {
      try {
        elevChart.destroy();
      } catch {
        /* ignore */
      }
      elevChart = null;
    }
    try {
      progressive?.destroy();
    } catch {
      /* ignore */
    }
    progressive = null;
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

function summaryInvalid(): void {
  const summary = q<HTMLElement>("#planner-summary");
  if (summary) summary.textContent = "Choose an end stage on or after the start stage.";
}
