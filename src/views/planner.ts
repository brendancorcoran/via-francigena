import "../styles/base.css";
import "../styles/planner.css";
import "../styles/map.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { getStages } from "../lib/stages";
import { isArrivalDay, nonWalkingLabel } from "../lib/stage-kind";
import { REGIONS, regionForStage } from "../lib/regions";
import { buildLegGpx, computeLeg, downloadBlob, type LegStats } from "../lib/gpx";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";
import {
  clampIsoToWalk,
  describeJoinWindow,
  formatPlannerDay,
  isIsoWithinWalk,
  isValidIsoCalendarDate,
  oneWeekEndIndex,
  placeFinishLabel,
  placeStartLabel,
  selectionFromDateRange,
  summarizeSelection,
  WALK_END_ISO,
  WALK_START_ISO,
} from "../lib/planner-dates";

const DATE_MSG_REVERSED = "The end date must be on or after the start date.";
const DATE_MSG_RANGE = "Please choose dates between 29 May and 27 July 2027.";
const DATE_MSG_CHOOSE = "Choose dates within the walk (29 May to 27 July 2027).";
import {
  categoryLabel,
  formatSleepsLabel,
  getAccommodationsForStage,
  sanitizeCardCost,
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
type MapZoomControl = import("../lib/map-app").MapZoomControl;
type ProgressiveMarkers = import("../lib/map-app").ProgressiveMarkers;
type ElevChart = import("chart.js").Chart;
type PlannerMode = "dates" | "places";

let stages: Stage[] = [];
let mapApp: MapApp | null = null;
let map: MapLibreMap | null = null;
let plannerMapExpand: MapExpandControl | null = null;
let plannerMapZoom: MapZoomControl | null = null;
let progressive: ProgressiveMarkers | null = null;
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
/** Bumped when the selection changes or is cleared so stale showSelection writes are dropped. */
let selectionGen = 0;
let syncingControls = false;
let plannerMode: PlannerMode = "dates";
let dateHintTimer: ReturnType<typeof setTimeout> | null = null;
let dateHintStickyUntil = 0;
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
  // Same range already in the address — no duplicate history entry.
  if (url.searchParams.get("from") === startId && url.searchParams.get("to") === endId) {
    return;
  }
  // First write (mount / deep-link normalize) replaces so we do not insert a
  // phantom planner entry under the user's Back stack. Later range edits push.
  const hadRange = url.searchParams.has("from") || url.searchParams.has("to");
  url.searchParams.set("from", startId);
  url.searchParams.set("to", endId);
  const href = `${url.pathname}${url.search}${url.hash}`;
  if (hadRange) ctxRef.go(href);
  else ctxRef.replaceUrl(href);
}

function optionsGrouped(stagesList: Stage[], labelFn: (s: Stage) => string): string {
  const byRegion = new Map<string, Stage[]>();
  for (const region of REGIONS) {
    byRegion.set(region.id, []);
  }
  for (const s of stagesList) {
    const region = regionForStage(s);
    const list = byRegion.get(region.id);
    if (list) list.push(s);
    else byRegion.set(region.id, [s]);
  }
  const parts: string[] = [];
  for (const region of REGIONS) {
    const list = byRegion.get(region.id) || [];
    if (!list.length) continue;
    parts.push(`<optgroup label="${escapeHtml(region.name)}">`);
    for (const s of list) {
      parts.push(`<option value="${escapeHtml(String(s.id))}">${escapeHtml(labelFn(s))}</option>`);
    }
    parts.push("</optgroup>");
  }
  return parts.join("");
}

function rebuildStartOptions(preferredStart?: string): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  if (!startSel) return;
  startSel.innerHTML = optionsGrouped(stages, placeStartLabel);
  const start = preferredStart && stageIndex(preferredStart) >= 0 ? preferredStart : "1";
  startSel.value = start;
}

function rebuildEndOptions(startId: string, preferredEnd?: string): void {
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!endSel) return;
  const i0 = stageIndex(startId);
  const allowed = i0 >= 0 ? stages.slice(i0) : stages;
  endSel.innerHTML = optionsGrouped(allowed, placeFinishLabel);
  let end = preferredEnd && allowed.some((s) => String(s.id) === String(preferredEnd)) ? preferredEnd : startId;
  if (compareStageOrder(startId, end) > 0) end = startId;
  endSel.value = end;
}

function fillSelects(preferredStart?: string, preferredEnd?: string): void {
  const start = preferredStart && stageIndex(preferredStart) >= 0 ? preferredStart : "1";
  let end = preferredEnd && stageIndex(preferredEnd) >= 0 ? preferredEnd : "5";
  if (compareStageOrder(start, end) > 0) end = start;
  rebuildStartOptions(start);
  rebuildEndOptions(start, end);
  syncDateInputsFromSelection();
}

function setDateHint(msg: string, stickyMs = 0): void {
  const hint = q<HTMLElement>("#planner-date-hint");
  if (!hint) return;
  if (dateHintTimer != null) {
    window.clearTimeout(dateHintTimer);
    dateHintTimer = null;
  }
  hint.textContent = msg;
  dateHintStickyUntil = stickyMs > 0 && msg ? Date.now() + stickyMs : 0;
  if (stickyMs > 0 && msg) {
    dateHintTimer = window.setTimeout(() => {
      dateHintTimer = null;
      dateHintStickyUntil = 0;
      if (hint.textContent === msg) hint.textContent = "";
    }, stickyMs);
  }
}

function clearDateHintIfIdle(): void {
  if (Date.now() < dateHintStickyUntil) return;
  setDateHint("");
}

function bumpSelectionGen(): number {
  selectionGen += 1;
  return selectionGen;
}

/** Keep native date pickers within the walk and a valid from≤until range. */
function syncDateInputBounds(): void {
  const fromInput = q<HTMLInputElement>("#free-from");
  const untilInput = q<HTMLInputElement>("#free-until");
  if (!fromInput || !untilInput) return;

  const fromRaw = fromInput.value;
  const untilRaw = untilInput.value;
  const from = isValidIsoCalendarDate(fromRaw) ? fromRaw : "";
  const until = isValidIsoCalendarDate(untilRaw) ? untilRaw : "";

  fromInput.min = WALK_START_ISO;
  untilInput.max = WALK_END_ISO;
  // Greys out days before the chosen start in the until picker.
  untilInput.min = from || WALK_START_ISO;
  // free-from cannot go past an already-chosen until.
  fromInput.max = until || WALK_END_ISO;

  if (fromInput.max < fromInput.min) fromInput.max = fromInput.min;
  if (untilInput.min > untilInput.max) untilInput.min = untilInput.max;
}

function syncDateInputsFromSelection(): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  const fromInput = q<HTMLInputElement>("#free-from");
  const untilInput = q<HTMLInputElement>("#free-until");
  if (!startSel || !endSel || !fromInput || !untilInput) return;
  const start = stages.find((s) => String(s.id) === startSel.value);
  const end = stages.find((s) => String(s.id) === endSel.value);
  if (!start || !end) return;
  syncingControls = true;
  fromInput.value = start.date;
  untilInput.value = end.date;
  syncingControls = false;
  clearDateHintIfIdle();
  syncDateInputBounds();
}

/** Clear result stats so an invalid range never shows NaN or a stale plan. */
function clearPlanForInvalidDates(message: string): void {
  bumpSelectionGen();
  setDateHint(message);
  const summary = q<HTMLElement>("#planner-summary");
  const climbing = q<HTMLElement>("#planner-climbing");
  if (summary) summary.textContent = message;
  if (climbing) climbing.textContent = "";
  const set = (id: string, v: string) => {
    const el = q<HTMLElement>(id);
    if (el) el.textContent = v;
  };
  set("#stat-days", "—");
  set("#stat-rest", "—");
  set("#stat-km", "—");
  set("#stat-miles", "—");
  set("#stat-ascent", "—");
  set("#stat-descent", "—");
  set("#stat-avg-km", "—");
  set("#stat-hardest", "—");
  updateJoinLine(null);
  const dlBtn = q<HTMLButtonElement>("#download-gpx");
  if (dlBtn) dlBtn.disabled = true;
  paintMarkerSelection(null);
  void renderItinerary(null);
  void renderElevation(null);
  void renderTravel(null);
}

function setMode(mode: PlannerMode): void {
  plannerMode = mode;
  const tabDates = q<HTMLButtonElement>("#tab-dates");
  const tabPlaces = q<HTMLButtonElement>("#tab-places");
  const panelDates = q<HTMLElement>("#panel-dates");
  const panelPlaces = q<HTMLElement>("#panel-places");
  const datesOn = mode === "dates";
  if (tabDates) {
    tabDates.setAttribute("aria-selected", datesOn ? "true" : "false");
    tabDates.tabIndex = datesOn ? 0 : -1;
  }
  if (tabPlaces) {
    tabPlaces.setAttribute("aria-selected", datesOn ? "false" : "true");
    tabPlaces.tabIndex = datesOn ? -1 : 0;
  }
  if (panelDates) panelDates.hidden = !datesOn;
  if (panelPlaces) panelPlaces.hidden = datesOn;
  // Keep date fields and place selects aligned when returning to dates.
  if (datesOn) syncDateInputsFromSelection();
}

function currentSelection(): LegStats | null {
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  if (!startSel || !endSel) return null;
  return computeLeg(stages, startSel.value, endSel.value);
}

function setSelection(startId: string, endId: string, opts: { fitMap?: boolean } = {}): void {
  if (stageIndex(startId) < 0 || stageIndex(endId) < 0) return;
  if (compareStageOrder(startId, endId) > 0) return;
  bumpSelectionGen();
  rebuildStartOptions(startId);
  rebuildEndOptions(startId, endId);
  syncDateInputsFromSelection();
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

function updateJoinLine(leg: LegStats | null): void {
  const joinLine = q<HTMLElement>("#planner-join-line");
  if (!joinLine) return;
  if (!leg) {
    joinLine.textContent = "Choose dates within the walk (29 May to 27 July 2027).";
    return;
  }
  joinLine.textContent = describeJoinWindow(leg.start, leg.end, leg.walking.length);
}

function renderCalendarStrip(leg: LegStats | null): void {
  const host = q<HTMLElement>("#planner-calendar-days");
  const wrap = q<HTMLElement>("#planner-calendar-strip");
  if (!host || !wrap) return;
  if (!stages.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const i0 = leg ? stageIndex(String(leg.start.id)) : -1;
  const i1 = leg ? stageIndex(String(leg.end.id)) : -1;
  host.innerHTML = stages
    .map((s, idx) => {
      const region = regionForStage(s);
      const selected = i0 >= 0 && i1 >= 0 && idx >= i0 && idx <= i1;
      const title = `${formatPlannerDay(s.date)} · ${
        s.rest
          ? `${nonWalkingLabel(s)} in ${s.start}`
          : `${s.start} to ${s.end}`
      }`;
      const kindClass = s.rest ? (isArrivalDay(s) ? " is-rest is-arrival" : " is-rest") : "";
      return `<span class="planner-cal-day${selected ? " is-selected" : ""}${kindClass}" style="--cal-accent:${region.accent}" title="${escapeHtml(title)}"></span>`;
    })
    .join("");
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
  ctxRef?.go(`./stage.html?id=${encodeURIComponent(String(stage.id))}`);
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
      const hubs = travelHubs ? townTravel(travelHubs, s.rest ? s.start : s.end) : undefined;
      const travelBits: string[] = [];
      if (hubs?.railway?.name) travelBits.push(`Station: ${escapeHtml(hubs.railway.name)}`);
      if (hubs?.airport?.name) {
        const code = hubs.airport.code ? ` (${escapeHtml(hubs.airport.code)})` : "";
        travelBits.push(`Airport: ${escapeHtml(hubs.airport.name)}${code}`);
      }
      const towns = s.rest
        ? escapeHtml(s.start)
        : `${escapeHtml(s.start)} → ${escapeHtml(s.end)}`;
      const meta = s.rest
        ? `<span>${escapeHtml(nonWalkingLabel(s))}</span>`
        : `<span>${s.distance} km</span><span>${s.ascent} m up</span><span>${escapeHtml(s.difficulty)}</span>`;
      const travelHtml = travelBits.length
        ? `<div class="planner-day__travel">${travelBits.join(" · ")}</div>`
        : "";
      const stayHtml = stay
        ? `<div class="planner-day__stay">
            <strong>${escapeHtml(stay.name)}</strong>
            <div class="planner-day__stay-meta">${escapeHtml(categoryLabel(stay.category))}${(() => {
              const cost = sanitizeCardCost(stay.cost_note);
              const sleeps = formatSleepsLabel(stay.beds);
              const bits = [sleeps, cost].filter(Boolean);
              return bits.length ? ` · ${escapeHtml(bits.join(" · "))}` : "";
            })()}</div>
            <a class="planner-day__link" href="./stage.html?id=${encodeURIComponent(String(s.id))}">More stays on this stage ›</a>
          </div>`
        : `<div class="planner-day__stay"><span class="muted">No suggested stay listed yet.</span>
            <a class="planner-day__link" href="./stage.html?id=${encodeURIComponent(String(s.id))}">Open stage explorer ›</a></div>`;
      const dayKind = s.rest ? (isArrivalDay(s) ? " is-rest is-arrival" : " is-rest") : "";
      return `<li class="planner-day${dayKind}">
        <div class="planner-day__head">
          <span class="planner-day__date">${escapeHtml(formatPlannerDay(s.date))}</span>
          <a class="planner-day__link" href="./stage.html?id=${encodeURIComponent(String(s.id))}">View stage ›</a>
        </div>
        <p class="planner-day__towns">${towns}</p>
        <div class="planner-day__meta">${meta}</div>
        ${travelHtml}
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
    const endDate = new Date(`${s.date}T12:00:00Z`);
    endDate.setUTCDate(endDate.getUTCDate() + 1);
    const endDay = endDate.toISOString().slice(0, 10).replaceAll("-", "");
    const summary = s.rest
      ? `${isArrivalDay(s) ? "Arrival" : "Rest"} · ${s.start}`
      : `${s.start} → ${s.end}`;
    const descParts = [
      s.title,
      s.rest ? nonWalkingLabel(s) : `${s.distance} km · ${s.ascent} m up · ${s.difficulty}`,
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
  const selectionToken = selectionGen;
  const startSel = q<HTMLSelectElement>("#start-stage");
  const endSel = q<HTMLSelectElement>("#end-stage");
  const summary = q<HTMLElement>("#planner-summary");
  const climbing = q<HTMLElement>("#planner-climbing");
  const dlBtn = q<HTMLButtonElement>("#download-gpx");
  if (!startSel || !endSel || !summary || !dlBtn) return;

  const leg = computeLeg(stages, startSel.value, endSel.value);
  if (selectionToken !== selectionGen) return;
  updateJoinLine(leg);
  renderCalendarStrip(leg);
  if (!leg) {
    summary.textContent = "Choose a finish on or after your start.";
    if (climbing) climbing.textContent = "";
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
    leg.walking.length > 0 ? Math.round((leg.totalKm / leg.walking.length) * 10) / 10 : 0;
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
        ? `${isArrivalDay(hardest) ? "Arrival" : "Rest"} · ${hardest.start}`
        : `${hardest.id} · ${hardest.start}–${hardest.end}`
      : "—",
  );

  const plain = summarizeSelection({
    startDate: leg.start.date,
    endDate: leg.end.date,
    walkingDays: leg.walking.length,
    restDays: leg.restDays,
    arrivalDays: leg.arrivalDays,
    totalKm: leg.totalKm,
    totalMiles: leg.totalMiles,
    totalAscent: leg.totalAscent,
    totalDescent: leg.totalDescent,
  });
  if (selectionToken !== selectionGen) return;
  summary.textContent = plain.lead;
  if (climbing) climbing.textContent = plain.climbing;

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

  const features = await Promise.all(leg.walking.map((s) => loadStageFeature(s, abort?.signal)));
  if (!sessionAlive(gen) || map !== liveMap || !mapReady) return;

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
  for (const s of leg.stages) {
    if (s.rest) bounds.extend([s.lon, s.lat]);
  }
  if (!bounds.isEmpty()) {
    try {
      if (!liveApp.mapStyleAlive(liveMap)) return;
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
  const plannerShell = q<HTMLElement>("#planner-map-wrap");
  if (plannerShell) {
    plannerMapExpand?.dispose();
    plannerMapExpand = mapApp.enableMapExpand(map, plannerShell);
    plannerMapZoom?.dispose();
    plannerMapZoom = mapApp.enableZoomControls(map, plannerShell);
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
        /* continue */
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

  mapBootFallbackTimer = window.setTimeout(() => {
    mapBootFallbackTimer = null;
    if (!sessionAlive(gen) || map || mapBootPromise) return;
    bootNow();
  }, MAP_BOOT_FALLBACK_MS);
}

function applyShortcut(kind: string): void {
  const startSel = q<HTMLSelectElement>("#start-stage");
  if (!startSel || !stages.length) return;

  if (kind === "reset") {
    setSelection("1", "5", { fitMap: true });
    return;
  }
  if (kind === "whole") {
    setSelection(String(stages[0].id), String(stages[stages.length - 1].id), { fitMap: true });
    return;
  }
  const i0 = stageIndex(startSel.value);
  const startIdx = i0 >= 0 ? i0 : 0;
  if (kind === "day") {
    setSelection(String(stages[startIdx].id), String(stages[startIdx].id), { fitMap: true });
    return;
  }
  if (kind === "week") {
    const endIdx = oneWeekEndIndex(stages.length, startIdx);
    setSelection(String(stages[startIdx].id), String(stages[endIdx].id), { fitMap: true });
  }
}

/**
 * Validate free-from / until on input, change, and blur.
 * Native min/max only grey the picker — keyboard entry is checked in JS.
 * Never compute a plan from an invalid range; never leave from > until.
 */
function applyDatesFromInputs(): void {
  if (syncingControls) return;
  const fromInput = q<HTMLInputElement>("#free-from");
  const untilInput = q<HTMLInputElement>("#free-until");
  if (!fromInput || !untilInput) return;

  const fromRaw = fromInput.value;
  const untilRaw = untilInput.value;

  // Partial / impossible dates (e.g. 31 Feb, half-typed year): treat as empty.
  const fromValidShape = !fromRaw || isValidIsoCalendarDate(fromRaw);
  const untilValidShape = !untilRaw || isValidIsoCalendarDate(untilRaw);
  if (!fromValidShape || !untilValidShape) {
    syncDateInputBounds();
    clearPlanForInvalidDates(DATE_MSG_CHOOSE);
    return;
  }

  let from = fromRaw;
  let until = untilRaw;
  let hint = "";

  // Outside the walk (typed, pasted, or odd browser value): clamp into range.
  if (from && !isIsoWithinWalk(from)) {
    const clamped = clampIsoToWalk(from);
    if (clamped) {
      from = clamped;
      syncingControls = true;
      fromInput.value = from;
      syncingControls = false;
      hint = DATE_MSG_RANGE;
    } else {
      syncDateInputBounds();
      clearPlanForInvalidDates(DATE_MSG_CHOOSE);
      return;
    }
  }
  if (until && !isIsoWithinWalk(until)) {
    const clamped = clampIsoToWalk(until);
    if (clamped) {
      until = clamped;
      syncingControls = true;
      untilInput.value = until;
      syncingControls = false;
      hint = DATE_MSG_RANGE;
    } else {
      syncDateInputBounds();
      clearPlanForInvalidDates(DATE_MSG_CHOOSE);
      return;
    }
  }

  // Cleared field: reset the other field's min/max and don't invent a plan.
  if (!from || !until) {
    syncDateInputBounds();
    clearPlanForInvalidDates(DATE_MSG_CHOOSE);
    return;
  }

  // Reversed range (screenshot case from=26 Jun / until=18 Jun must not stand).
  if (from > until) {
    hint = DATE_MSG_REVERSED;
    until = from;
    syncingControls = true;
    untilInput.value = until;
    syncingControls = false;
  }

  syncDateInputBounds();

  const result = selectionFromDateRange(stages, from, until);
  if (!result.ok) {
    const msg =
      result.reason === "reversed"
        ? DATE_MSG_REVERSED
        : result.reason === "out_of_range"
          ? DATE_MSG_RANGE
          : DATE_MSG_CHOOSE;
    clearPlanForInvalidDates(msg);
    return;
  }
  setSelection(result.startId, result.endId, { fitMap: true });
  // Keep correction messages visible through follow-up input/change/blur.
  if (hint) setDateHint(hint, 6000);
  else clearDateHintIfIdle();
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
    elevChart = null;
    plannerMode = "dates";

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
    setMode("dates");
    void ensureTravelHubs();

    const startSel = q<HTMLSelectElement>("#start-stage");
    const endSel = q<HTMLSelectElement>("#end-stage");
    const dlBtn = q<HTMLButtonElement>("#download-gpx");
    const gpxStatus = q<HTMLElement>("#gpx-status");
    const copyBtn = q<HTMLButtonElement>("#copy-link");
    const calBtn = q<HTMLButtonElement>("#add-calendar");
    const printBtn = q<HTMLButtonElement>("#print-itinerary");
    const fromInput = q<HTMLInputElement>("#free-from");
    const untilInput = q<HTMLInputElement>("#free-until");

    q("#tab-dates")?.addEventListener("click", () => setMode("dates"));
    q("#tab-places")?.addEventListener("click", () => setMode("places"));
    q("#tab-dates")?.addEventListener("keydown", (ev) => {
      const e = ev as KeyboardEvent;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        setMode("places");
        q<HTMLButtonElement>("#tab-places")?.focus();
      }
    });
    q("#tab-places")?.addEventListener("keydown", (ev) => {
      const e = ev as KeyboardEvent;
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        setMode("dates");
        q<HTMLButtonElement>("#tab-dates")?.focus();
      }
    });

    for (const ev of ["input", "change", "blur"] as const) {
      fromInput?.addEventListener(ev, () => applyDatesFromInputs());
      untilInput?.addEventListener(ev, () => applyDatesFromInputs());
    }
    syncDateInputBounds();

    startSel?.addEventListener("change", () => {
      if (!endSel) return;
      const start = startSel.value;
      const prevEnd = endSel.value;
      rebuildEndOptions(start, prevEnd);
      syncDateInputsFromSelection();
      void showSelection({ fitMap: true });
    });
    endSel?.addEventListener("change", () => {
      syncDateInputsFromSelection();
      void showSelection({ fitMap: true });
    });

    q("#shortcut-whole")?.addEventListener("click", () => applyShortcut("whole"));
    q("#shortcut-day")?.addEventListener("click", () => applyShortcut("day"));
    q("#shortcut-week")?.addEventListener("click", () => applyShortcut("week"));
    q("#shortcut-reset")?.addEventListener("click", () => applyShortcut("reset"));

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
    selectionGen += 1;
    abort?.abort();
    abort = null;
    ctxRef = null;
    if (dateHintTimer != null) {
      window.clearTimeout(dateHintTimer);
      dateHintTimer = null;
    }
    dateHintStickyUntil = 0;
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
    try {
      plannerMapZoom?.dispose();
    } catch {
      /* ignore */
    }
    plannerMapZoom = null;
    clearMapExpandedLock();
    mapReady = false;
    mapBootPromise = null;
    map = null;
    mapApp = null;
    rootEl = null;
    destroyAllMaps();
  },
};
