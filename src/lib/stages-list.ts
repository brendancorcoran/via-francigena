/**
 * Stages index list — shared by /stages.html and /stage.html (no id).
 * Data from stages.json + REGIONS (same as journey / stage pages).
 */
import {
  REGIONS,
  formatRegionDateRange,
  stagesInRegion,
} from "./regions";
import { formatShortDate } from "./stages";
import { isArrivalDay, nonWalkingLabel, nonWalkingPlace } from "./stage-kind";
import { WALK_END_ISO, WALK_START_ISO } from "./site-config";
import type { Stage } from "./types";

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Visitor's local calendar date as YYYY-MM-DD. */
export function localIsoDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** True when local date falls on the pilgrimage calendar (inclusive). */
export function isWalkCalendarDay(iso: string): boolean {
  return iso >= WALK_START_ISO && iso <= WALK_END_ISO;
}

export function stageForLocalDate(stages: Stage[], iso: string): Stage | undefined {
  return stages.find((s) => s.date === iso);
}

function stageRowLabel(s: Stage): string {
  if (s.rest) return `${nonWalkingLabel(s)} · ${nonWalkingPlace(s)}`;
  return `Stage ${s.id}`;
}

function stageHref(s: Stage): string {
  return `/stage.html?id=${encodeURIComponent(String(s.id))}`;
}

function stageOptionLabel(s: Stage): string {
  const date = formatShortDate(s.date);
  if (s.rest) return `${stageRowLabel(s)} · ${date}`;
  return `Stage ${s.id} · ${date} · ${s.start} – ${s.end}`;
}

/** Choose-a-stage <select> options (walking stages + arrival + rest days). */
export function stagesChooserOptionsHTML(stages: Stage[]): string {
  return stages
    .map(
      (s) =>
        `<option value="${escapeHtml(String(s.id))}">${escapeHtml(stageOptionLabel(s))}</option>`,
    )
    .join("\n");
}

function stageRowHTML(s: Stage, opts?: { today?: boolean }): string {
  const href = stageHref(s);
  const date = formatShortDate(s.date);
  const today = opts?.today
    ? `<span class="stages-list__today">Today</span>`
    : "";
  if (s.rest) {
    const kind = isArrivalDay(s) ? "arrival" : "rest";
    const label = nonWalkingLabel(s);
    return `<a class="stages-list__row stages-list__row--rest stages-list__row--${kind}${opts?.today ? " is-today" : ""}" href="${href}">
  <span class="stages-list__num">${escapeHtml(stageRowLabel(s))}${today}</span>
  <span class="stages-list__date">${escapeHtml(date)}</span>
  <span class="stages-list__places">${escapeHtml(s.start)}</span>
  <span class="stages-list__km">${escapeHtml(label)}</span>
</a>`;
  }
  const km = Number.isFinite(s.distance) ? `${s.distance} km` : "";
  return `<a class="stages-list__row${opts?.today ? " is-today" : ""}" href="${href}">
  <span class="stages-list__num">Stage ${escapeHtml(String(s.id))}${today}</span>
  <span class="stages-list__date">${escapeHtml(date)}</span>
  <span class="stages-list__places">${escapeHtml(s.start)} – ${escapeHtml(s.end)}</span>
  <span class="stages-list__km">${escapeHtml(km)}</span>
</a>`;
}

/** Full grouped list markup (optional Today card when local date is on the walk). */
export function stagesListHTML(stages: Stage[], now = new Date()): string {
  const todayIso = localIsoDate(now);
  const showToday = isWalkCalendarDay(todayIso);
  const todayStage = showToday ? stageForLocalDate(stages, todayIso) : undefined;

  const todayBlock = todayStage
    ? `<section class="stages-list__today-block" aria-label="Today’s stage">
  <h2 class="stages-list__today-heading">Today</h2>
  ${stageRowHTML(todayStage, { today: true })}
</section>`
    : "";

  const regions = REGIONS.map((region) => {
    const regionStages = stagesInRegion(stages, region.id);
    if (!regionStages.length) return "";
    const range = formatRegionDateRange(regionStages);
    const rows = regionStages.map((s) => stageRowHTML(s)).join("\n");
    return `<section class="stages-list__region" id="stages-region-${escapeHtml(region.id)}" style="--region-accent:${escapeHtml(region.accent)}" data-region-id="${escapeHtml(region.id)}">
  <header class="stages-list__region-head">
    <span class="stages-list__region-bar" aria-hidden="true"></span>
    <div class="stages-list__region-copy">
      <h2 class="stages-list__region-name">${escapeHtml(region.name)}</h2>
      ${range ? `<p class="stages-list__region-dates">${escapeHtml(range)}</p>` : ""}
    </div>
  </header>
  <div class="stages-list__rows">
    ${rows}
  </div>
</section>`;
  }).join("\n");

  return `${todayBlock}
<div class="stages-list__regions">
  ${regions}
</div>`;
}

/** Wire the Choose a stage dropdown (jumps to /stage.html?id=…). */
export function wireStagesChooser(
  select: HTMLSelectElement | null,
  go?: (href: string) => void,
): () => void {
  if (!select) return () => {};
  const onChange = () => {
    const id = select.value;
    if (!id) return;
    const href = `/stage.html?id=${encodeURIComponent(id)}`;
    if (go) go(href);
    else window.location.assign(href);
  };
  select.addEventListener("change", onChange);
  return () => select.removeEventListener("change", onChange);
}
