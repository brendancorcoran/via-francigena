import type { Stage } from "./types";
import type { RegionChapter } from "./regions";
import { buildElevationPoints, type ElevationPoint } from "./elevation-points";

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
};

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
  const padX = 8;
  const padY = 10;
  const w = 320;
  const h = 56;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;
  const elevSpan = Math.max(40, maxElev - minElev);
  const xAt = (km: number) => padX + (km / Math.max(totalKm, 0.01)) * plotW;
  const yAt = (elev: number) => padY + plotH - ((elev - minElev) / elevSpan) * plotH;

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
      return `<line class="region-elev__tick" x1="${x.toFixed(1)}" y1="${padY}" x2="${x.toFixed(1)}" y2="${(padY + plotH).toFixed(1)}" />
        <text class="region-elev__label" x="${x.toFixed(1)}" y="${(h - 1).toFixed(1)}" text-anchor="middle">${escapeXml(b.label)}</text>`;
    })
    .join("");

  host.innerHTML = `
    <div class="region-elev__head">
      <span class="region-elev__title">${escapeXml(title)}</span>
      <span class="region-elev__live" aria-live="polite"></span>
    </div>
    <svg class="region-elev__svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeXml(ariaLabel)}" preserveAspectRatio="none">
      ${bandRects}
      <path class="region-elev__area" d="${areaD}" />
      <path class="region-elev__line" d="${pathD}" fill="none" />
      ${ticks}
      <circle class="region-elev__cursor" r="3.5" cx="-20" cy="-20" hidden />
    </svg>`;

  const svg = host.querySelector("svg.region-elev__svg")!;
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

  const onPointer = (e: Event): void => {
    const pe = e as PointerEvent;
    paint(sampleAt(pe.clientX));
  };
  const onLeave = (): void => {
    paint(null);
  };

  svg.addEventListener("pointerdown", onPointer);
  svg.addEventListener("pointermove", onPointer);
  svg.addEventListener("pointerleave", onLeave);
  svg.addEventListener("pointercancel", onLeave);

  return {
    destroy: () => {
      svg.removeEventListener("pointerdown", onPointer);
      svg.removeEventListener("pointermove", onPointer);
      svg.removeEventListener("pointerleave", onLeave);
      svg.removeEventListener("pointercancel", onLeave);
      host.innerHTML = "";
    },
  };
}

function escapeXml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
