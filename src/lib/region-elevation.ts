import type { Stage } from "./types";
import type { RegionChapter } from "./regions";
import { buildElevationPoints, type ElevationPoint } from "./elevation-points";
import { wireElevTouchScrub } from "./elev-touch-scrub";

export type RegionElevSample = ElevationPoint & {
  /** Stage id owning this sample. */
  stageId: string;
  /** Distance along that stage (km) for map scrubbing. */
  stageDistanceKm: number;
};

export type RegionElevBoundary = {
  distanceKm: number;
  stageId: string;
  label: string;
};

export type RegionElevBand = {
  startKm: number;
  endKm: number;
  accent: string;
  label: string;
};

export type RegionElevProfile = {
  points: RegionElevSample[];
  boundaries: RegionElevBoundary[];
  bands: RegionElevBand[];
  totalKm: number;
  minElev: number;
  maxElev: number;
};

export type BuildElevProfileOpts = {
  /**
   * `stage` (default): tick + number at each walking stage start.
   * `region`: tick at each region start (for the full Aigle→Rome profile).
   */
  boundaryMode?: "stage" | "region";
  regions?: readonly RegionChapter[];
  /**
   * Optional fixed vertical domain (metres). When set, the profile keeps its
   * own min/max for labels/scrub but consumers can render against this scale
   * (shared across stages, matching /journey.html).
   */
  scaleMin?: number;
  scaleMax?: number;
};

/** Shared vertical elev domain across walking stages (metres, padded). */
export type SharedElevScale = { min: number; max: number };

const elevMetresFmt = new Intl.NumberFormat("en-GB");

/** Format metres for axis labels (e.g. 2586 → "2,586"). */
export function formatElevMetres(metres: number): string {
  return elevMetresFmt.format(Math.round(metres));
}

/**
 * Local vertical domain for a region or stage profile.
 * Pads the data range and enforces a minimum span so flat terrain stays readable.
 */
export function computeLocalElevScale(
  minElev: number,
  maxElev: number,
  opts: { minSpan?: number; padRatio?: number } = {},
): SharedElevScale {
  const minSpan = opts.minSpan ?? 300;
  const padRatio = opts.padRatio ?? 0.04;
  if (!Number.isFinite(minElev) || !Number.isFinite(maxElev)) {
    return { min: 0, max: minSpan };
  }
  let lo = Math.min(minElev, maxElev);
  let hi = Math.max(minElev, maxElev);
  if (hi <= lo) {
    hi = lo + 1;
  }
  const pad = Math.max(20, (hi - lo) * padRatio);
  lo -= pad;
  hi += pad;
  if (hi - lo < minSpan) {
    const mid = (lo + hi) / 2;
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }
  if (lo < 0) {
    hi -= lo;
    lo = 0;
  }
  return {
    min: Math.floor(lo),
    max: Math.ceil(hi),
  };
}

/**
 * Compute a fixed elev scale from stage GeoJSON features (all walking stages).
 * One domain so Alpine vs flat stages compare visually on the All-route strip.
 *
 * Floor is the route's lowest point rounded down — not forced to 0 via padding.
 */
export function computeSharedElevScale(
  featuresById: Map<string, GeoJSON.Feature | null | undefined>,
  stageIds: Iterable<string>,
): SharedElevScale | null {
  let minElev = Infinity;
  let maxElev = -Infinity;
  for (const id of stageIds) {
    const elevs = featuresById.get(id)?.properties?.elevations;
    if (!Array.isArray(elevs)) continue;
    for (const raw of elevs) {
      const e = Number(raw);
      if (!Number.isFinite(e)) continue;
      minElev = Math.min(minElev, e);
      maxElev = Math.max(maxElev, e);
    }
  }
  if (!Number.isFinite(minElev) || !Number.isFinite(maxElev) || maxElev <= minElev) {
    return null;
  }
  const pad = Math.max(40, (maxElev - minElev) * 0.04);
  return {
    // Honest common floor: lowest sample rounded down (clamp only true negatives).
    min: Math.max(0, Math.floor(minElev)),
    max: Math.ceil(maxElev + pad),
  };
}

function regionIdForStage(stage: Stage, regions: readonly RegionChapter[]): string | null {
  const id = String(stage.id);
  for (const r of regions) {
    if (r.stageIds.includes(id)) return r.id;
  }
  return null;
}

/** Build a concatenated elevation profile for walking stages (rest days skipped). */
export function buildRegionElevationProfile(
  stages: Stage[],
  featuresById: Map<string, GeoJSON.Feature | null | undefined>,
  opts: BuildElevProfileOpts = {},
): RegionElevProfile | null {
  const boundaryMode = opts.boundaryMode ?? "stage";
  const regions = opts.regions ?? [];
  const walking = stages.filter((s) => !s.rest);
  const points: RegionElevSample[] = [];
  const boundaries: RegionElevBoundary[] = [];
  const bands: RegionElevBand[] = [];
  let offsetKm = 0;
  let minElev = Infinity;
  let maxElev = -Infinity;
  let bandStartKm = 0;
  let bandRegion: RegionChapter | null = null;

  const flushBand = (endKm: number): void => {
    if (!bandRegion || endKm <= bandStartKm) return;
    bands.push({
      startKm: bandStartKm,
      endKm,
      accent: bandRegion.accent,
      label: bandRegion.short,
    });
  };

  for (const stage of walking) {
    const id = String(stage.id);
    const feature = featuresById.get(id);
    const props = feature?.properties || {};
    const dists = (props.distances_m as number[]) || [];
    const elevs = (props.elevations as number[]) || [];
    const stagePts = buildElevationPoints(dists, elevs);
    if (!stagePts.length) continue;

    const rid = regions.length ? regionIdForStage(stage, regions) : null;
    const region = rid ? regions.find((r) => r.id === rid) ?? null : null;

    if (boundaryMode === "region" && region) {
      if (!bandRegion || bandRegion.id !== region.id) {
        flushBand(offsetKm);
        bandRegion = region;
        bandStartKm = offsetKm;
        boundaries.push({
          distanceKm: offsetKm,
          stageId: id,
          label: region.short,
        });
      }
    } else {
      boundaries.push({
        distanceKm: offsetKm,
        stageId: id,
        label: id,
      });
    }

    for (const p of stagePts) {
      const elevation = p.elevation;
      minElev = Math.min(minElev, elevation);
      maxElev = Math.max(maxElev, elevation);
      points.push({
        distanceKm: offsetKm + p.distanceKm,
        elevation,
        gradePct: p.gradePct,
        stageId: id,
        stageDistanceKm: p.distanceKm,
      });
    }

    const last = stagePts[stagePts.length - 1];
    offsetKm += last?.distanceKm ?? (Number(stage.distance) || 0);
  }

  flushBand(offsetKm);

  if (points.length < 2 || !Number.isFinite(minElev)) return null;
  return {
    points,
    boundaries,
    bands: boundaryMode === "region" ? bands : [],
    totalKm: offsetKm,
    minElev,
    maxElev,
  };
}

export type RegionElevScrub = {
  distanceKm: number;
  elevation: number;
  stageId: string;
  stageDistanceKm: number;
} | null;

export type RenderElevStripOpts = {
  title?: string;
  ariaLabel?: string;
  /** Fixed vertical domain (m) used for plotting. */
  scaleMin?: number;
  scaleMax?: number;
  /**
   * Axis label values (m). Prefer the profile's real min/max for region/stage
   * local scales; defaults to the plot domain.
   */
  labelMin?: number;
  labelMax?: number;
};

/**
 * Compact SVG elevation strip with stage/region boundary ticks.
 * Returns destroy() to remove listeners.
 */
export function renderRegionElevationStrip(
  host: HTMLElement,
  profile: RegionElevProfile,
  onScrub?: (detail: RegionElevScrub) => void,
  opts: RenderElevStripOpts = {},
): { destroy: () => void } {
  const { points, boundaries, bands, totalKm, minElev, maxElev } = profile;
  const title = opts.title ?? "Elevation";
  const ariaLabel = opts.ariaLabel ?? "Elevation profile";
  const yMin = Number.isFinite(opts.scaleMin) ? (opts.scaleMin as number) : minElev;
  const yMax = Number.isFinite(opts.scaleMax)
    ? (opts.scaleMax as number)
    : Math.max(minElev + 40, maxElev);
  // Labels sit in HTML (unstretched); SVG keeps a slim left gutter for ticks.
  const padL = 6;
  const padR = 8;
  const padY = 10;
  const w = 320;
  const h = 64;
  const plotW = w - padL - padR;
  const plotH = h - padY * 2 - 8;
  const elevSpan = Math.max(40, yMax - yMin);
  const xAt = (km: number) => padL + (km / Math.max(totalKm, 0.01)) * plotW;
  const yAt = (elev: number) => padY + plotH - ((elev - yMin) / elevSpan) * plotH;
  const labelMax = Number.isFinite(opts.labelMax) ? (opts.labelMax as number) : yMax;
  const labelMin = Number.isFinite(opts.labelMin) ? (opts.labelMin as number) : yMin;
  const axisMaxText = `${formatElevMetres(labelMax)} m`;
  const axisMinText = `${formatElevMetres(labelMin)} m`;
  const scaleMinAttr = Math.round(yMin);
  const scaleMaxAttr = Math.round(yMax);

  const pathD = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.distanceKm).toFixed(1)} ${yAt(p.elevation).toFixed(1)}`)
    .join(" ");
  const areaD = `${pathD} L${xAt(points[points.length - 1].distanceKm).toFixed(1)} ${(padY + plotH).toFixed(1)} L${xAt(points[0].distanceKm).toFixed(1)} ${(padY + plotH).toFixed(1)} Z`;

  const bandRects = bands
    .map((b) => {
      const x1 = xAt(b.startKm);
      const x2 = xAt(b.endKm);
      const width = Math.max(0.5, x2 - x1);
      return `<rect class="region-elev__band" x="${x1.toFixed(1)}" y="${padY}" width="${width.toFixed(1)}" height="${plotH.toFixed(1)}" fill="${escapeXml(b.accent)}" opacity="0.22" />`;
    })
    .join("");

  const ticks = boundaries
    .map((b) => {
      const x = xAt(b.distanceKm);
      return `<line class="region-elev__tick" x1="${x.toFixed(1)}" y1="${padY}" x2="${x.toFixed(1)}" y2="${(padY + plotH).toFixed(1)}" />`;
    })
    .join("");

  // Region (or stage) labels: never overlap. Prefer short forms; hide when the
  // band is too narrow; stagger y when neighbours still collide.
  const labelItems: ElevLabelItem[] =
    bands.length > 0
      ? bands.map((b) => ({
          label: b.label,
          startX: xAt(b.startKm),
          endX: xAt(b.endKm),
        }))
      : boundaries.map((b, i, arr) => {
          const startX = xAt(b.distanceKm);
          const endX =
            i + 1 < arr.length ? xAt(arr[i + 1].distanceKm) : padL + plotW;
          return { label: b.label, startX, endX };
        });
  const placedLabels = layoutElevStripLabels(labelItems, h - 1, h - 7);
  const labelTexts = placedLabels
    .map(
      (p) =>
        `<text class="region-elev__label" x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" text-anchor="middle">${escapeXml(p.text)}</text>`,
    )
    .join("");

  host.innerHTML = `
    <div class="region-elev__head">
      <span class="region-elev__title">${escapeXml(title)}</span>
      <span class="region-elev__live" aria-live="polite"></span>
    </div>
    <div class="region-elev__plot">
      <span class="region-elev__axis region-elev__axis--max">${escapeXml(axisMaxText)}</span>
      <span class="region-elev__axis region-elev__axis--min">${escapeXml(axisMinText)}</span>
      <svg class="region-elev__svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeXml(ariaLabel)}" preserveAspectRatio="none" data-elev-scale-min="${scaleMinAttr}" data-elev-scale-max="${scaleMaxAttr}" data-elev-label-min="${Math.round(labelMin)}" data-elev-label-max="${Math.round(labelMax)}">
        ${bandRects}
        <path class="region-elev__area" d="${areaD}" />
        <path class="region-elev__line" d="${pathD}" fill="none" />
        ${ticks}
        ${labelTexts}
        <circle class="region-elev__cursor" r="3.5" cx="-20" cy="-20" hidden />
      </svg>
    </div>
    <p class="elev-touch-hint">Slide sideways along the profile to follow it on the map.</p>`;

  const svg = host.querySelector<SVGSVGElement>("svg.region-elev__svg")!;
  const cursor = host.querySelector<SVGCircleElement>(".region-elev__cursor")!;
  const live = host.querySelector<HTMLElement>(".region-elev__live");

  const sampleAt = (clientX: number): RegionElevScrub => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return null;
    const t = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const km = t * totalKm;
    let best = points[0];
    let bestDist = Math.abs(best.distanceKm - km);
    for (let i = 1; i < points.length; i += 1) {
      const d = Math.abs(points[i].distanceKm - km);
      if (d < bestDist) {
        best = points[i];
        bestDist = d;
      }
    }
    return {
      distanceKm: best.distanceKm,
      elevation: best.elevation,
      stageId: best.stageId,
      stageDistanceKm: best.stageDistanceKm,
    };
  };

  const paint = (detail: RegionElevScrub): void => {
    if (!detail) {
      cursor.setAttribute("hidden", "");
      cursor.setAttribute("cx", "-20");
      if (live) live.textContent = "";
      onScrub?.(null);
      return;
    }
    cursor.removeAttribute("hidden");
    cursor.setAttribute("cx", xAt(detail.distanceKm).toFixed(1));
    cursor.setAttribute("cy", yAt(detail.elevation).toFixed(1));
    if (live) {
      live.textContent = `${detail.distanceKm.toFixed(1)} km · ${Math.round(detail.elevation)} m · stage ${detail.stageId}`;
    }
    onScrub?.(detail);
  };

  // Mouse: hover + press scrub (unchanged). Touch/pen: direction-gated via wireElevTouchScrub.
  const isMouse = (pe: PointerEvent) => pe.pointerType === "mouse" || pe.pointerType === "";

  const onMousePointer = (e: Event): void => {
    const pe = e as PointerEvent;
    if (!isMouse(pe)) return;
    paint(sampleAt(pe.clientX));
  };
  const onMouseLeave = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pe.pointerType && !isMouse(pe)) return;
    paint(null);
  };

  svg.addEventListener("pointerdown", onMousePointer);
  svg.addEventListener("pointermove", onMousePointer);
  svg.addEventListener("pointerleave", onMouseLeave);

  const unwireTouch = wireElevTouchScrub(svg, {
    scrubAtClientX: (clientX) => paint(sampleAt(clientX)),
    clear: () => paint(null),
  });

  return {
    destroy: () => {
      unwireTouch();
      svg.removeEventListener("pointerdown", onMousePointer);
      svg.removeEventListener("pointermove", onMousePointer);
      svg.removeEventListener("pointerleave", onMouseLeave);
      host.innerHTML = "";
    },
  };
}

function escapeXml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** Compact region names for narrow elev bands (All-route strip on phones). */
const ELEV_LABEL_SHORT: Record<string, string> = {
  CH: "CH",
  Aosta: "AO",
  Piedmont: "Pie",
  Lombardy: "Lom",
  Emilia: "Emi",
  Liguria: "Lig",
  Tuscany: "Tus",
  Lazio: "Laz",
};

type ElevLabelItem = { label: string; startX: number; endX: number };

export type PlacedElevLabel = { text: string; x: number; y: number };

/** Approx glyph width in viewBox units for region-elev__label (font-size 7.5). */
function estimateElevLabelWidth(text: string, fontSize = 7.5): number {
  return Math.max(0, text.length) * fontSize * 0.58;
}

function shortenElevLabel(label: string): string {
  if (ELEV_LABEL_SHORT[label]) return ELEV_LABEL_SHORT[label];
  if (label.length <= 3) return label;
  return label.slice(0, 3);
}

/**
 * Place elev-strip labels centered in their bands without overlap.
 * Tries full label → short abbrev → hide; staggers y when neighbours still collide.
 */
export function layoutElevStripLabels(
  items: ElevLabelItem[],
  yBase: number,
  yStagger: number,
  gap = 1.5,
): PlacedElevLabel[] {
  type Candidate = {
    text: string;
    x: number;
    halfW: number;
    bandW: number;
    y: number;
  };

  const candidates: Array<Candidate | null> = items.map((item) => {
    const bandW = Math.max(0, item.endX - item.startX);
    const x = (item.startX + item.endX) / 2;
    const full = item.label.trim();
    if (!full || bandW < 4) return null;

    let text = full;
    let halfW = estimateElevLabelWidth(text) / 2;
    if (halfW * 2 + gap > bandW) {
      text = shortenElevLabel(full);
      halfW = estimateElevLabelWidth(text) / 2;
    }
    if (halfW * 2 + gap > bandW) return null;

    return { text, x, halfW, bandW, y: yBase };
  });

  // Resolve leftover collisions left→right: stagger, else drop the narrower band.
  for (let i = 0; i < candidates.length; i += 1) {
    const cur = candidates[i];
    if (!cur) continue;
    for (let j = 0; j < i; j += 1) {
      const prev = candidates[j];
      if (!prev) continue;
      const sep = Math.abs(cur.x - prev.x);
      const need = cur.halfW + prev.halfW + gap;
      if (sep >= need) continue;
      if (prev.y === cur.y) {
        cur.y = yStagger;
        if (sep >= need * 0.72) continue; // stagger often enough on phones
      }
      // Still colliding after stagger — keep the wider band.
      if (cur.bandW < prev.bandW) {
        candidates[i] = null;
        break;
      }
      candidates[j] = null;
    }
  }

  return candidates
    .filter((c): c is Candidate => Boolean(c))
    .map((c) => ({ text: c.text, x: c.x, y: c.y }));
}
