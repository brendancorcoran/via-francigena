/**
 * Map elevation strip: prebuilt profile, tap-to-mark (no scrub / no slider).
 */
import {
  buildElevXTickValues,
  type ElevProfileBand,
  type ElevProfileView,
} from "./elev-profile";
import { computeLocalElevScale, formatElevMetres } from "./region-elevation";

export type ElevStripTapDetail = {
  distanceKm: number;
  elevation: number;
  stageId?: string;
  /** Whole-route km (view offset applied). */
  wholeKm: number;
} | null;

export type RenderMapElevStripOpts = {
  title?: string;
  ariaLabel?: string;
  /** Height (m) / Distance (km) axis titles. */
  showAxisTitles?: boolean;
};

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const kmTickFmt = new Intl.NumberFormat("en-GB");

function formatKmTick(n: number): string {
  if (!Number.isFinite(n)) return "";
  if (Math.abs(n - Math.round(n)) < 0.05) return kmTickFmt.format(Math.round(n));
  return kmTickFmt.format(Math.round(n * 10) / 10);
}

/**
 * Render a compact SVG elev strip into `host`.
 * Interaction is a single tap/click — not press-and-hold scrubbing.
 */
export function renderMapElevStrip(
  host: HTMLElement,
  view: ElevProfileView,
  onTap?: (detail: ElevStripTapDetail) => void,
  opts: RenderMapElevStripOpts = {},
): { destroy: () => void } {
  const { samples, totalKm, minElev, maxElev, bands, offsetKm } = view;
  if (samples.length < 2 || !(totalKm > 0)) {
    host.innerHTML = "";
    return { destroy: () => undefined };
  }

  const scale = computeLocalElevScale(minElev, maxElev);
  const yMin = scale.min;
  const yMax = scale.max;
  const title = opts.title ?? "Elevation";
  const ariaLabel = opts.ariaLabel ?? "Elevation profile";
  const showTitles = opts.showAxisTitles !== false;

  const padL = 28;
  const padR = 10;
  const padTop = 10;
  const padBot = 18;
  const w = 640;
  const h = 88;
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBot;
  const elevSpan = Math.max(40, yMax - yMin);
  const xAt = (km: number) => padL + (km / Math.max(totalKm, 0.01)) * plotW;
  const yAt = (elev: number) => padTop + plotH - ((elev - yMin) / elevSpan) * plotH;

  const pathD = samples
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.distanceKm).toFixed(1)} ${yAt(p.elevation).toFixed(1)}`)
    .join(" ");
  const last = samples[samples.length - 1];
  const areaD = `${pathD} L${xAt(last.distanceKm).toFixed(1)} ${(padTop + plotH).toFixed(1)} L${xAt(samples[0].distanceKm).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  const bandRects = (bands ?? [])
    .map((b: ElevProfileBand) => {
      const x1 = xAt(b.startKm);
      const x2 = xAt(b.endKm);
      const width = Math.max(0.5, x2 - x1);
      return `<rect class="map-elev-strip__band" x="${x1.toFixed(1)}" y="${padTop}" width="${width.toFixed(1)}" height="${plotH.toFixed(1)}" fill="${escapeXml(b.accent)}" opacity="0.28" />`;
    })
    .join("");

  const xTicks = buildElevXTickValues(totalKm);
  const xTickEls = xTicks
    .map((km) => {
      const x = xAt(km);
      return `<line class="map-elev-strip__xtick" x1="${x.toFixed(1)}" y1="${(padTop + plotH).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(padTop + plotH + 4).toFixed(1)}" />
        <text class="map-elev-strip__xlabel" x="${x.toFixed(1)}" y="${(h - 3).toFixed(1)}" text-anchor="middle">${escapeXml(formatKmTick(km))}</text>`;
    })
    .join("");

  const yTicks = [yMax, yMin];
  const yTickEls = yTicks
    .map((elev, i) => {
      const y = yAt(elev);
      const anchor = i === 0 ? "start" : "start";
      return `<text class="map-elev-strip__ylabel" x="${(padL - 4).toFixed(1)}" y="${(y + 3).toFixed(1)}" text-anchor="end">${escapeXml(formatElevMetres(elev))}</text>`;
    })
    .join("");

  const axisTitles = showTitles
    ? `<text class="map-elev-strip__axis-title map-elev-strip__axis-title--y" x="10" y="${(padTop + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 10 ${(padTop + plotH / 2).toFixed(1)})">Height (m)</text>
       <text class="map-elev-strip__axis-title map-elev-strip__axis-title--x" x="${(padL + plotW / 2).toFixed(1)}" y="${(h - 1).toFixed(1)}" text-anchor="middle">Distance (km)</text>`
    : "";

  host.innerHTML = `
    <div class="map-elev-strip__head">
      <span class="map-elev-strip__title">${escapeXml(title)}</span>
      <span class="map-elev-strip__live" aria-live="polite"></span>
    </div>
    <svg class="map-elev-strip__svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeXml(ariaLabel)}" preserveAspectRatio="none"
      data-elev-x-min="0"
      data-elev-x-max="${totalKm}"
      data-elev-x-ticks="${xTicks.map((v) => formatKmTick(v)).join("|")}"
      data-elev-x-title="Distance (km)"
      data-elev-y-title="Height (m)"
      data-elev-scale-min="${Math.round(yMin)}"
      data-elev-scale-max="${Math.round(yMax)}"
    >
      ${bandRects}
      <path class="map-elev-strip__area" d="${areaD}" />
      <path class="map-elev-strip__line" d="${pathD}" fill="none" />
      ${yTickEls}
      ${xTickEls}
      ${axisTitles}
      <circle class="map-elev-strip__cursor" r="4" cx="-20" cy="-20" hidden />
    </svg>`;

  const svg = host.querySelector<SVGSVGElement>("svg.map-elev-strip__svg")!;
  const cursor = host.querySelector<SVGCircleElement>(".map-elev-strip__cursor")!;
  const live = host.querySelector<HTMLElement>(".map-elev-strip__live");

  const sampleAt = (clientX: number): ElevStripTapDetail => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return null;
    const t = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    // Account for left pad in viewBox vs stretched SVG: use plot fraction.
    const plotLeftFrac = padL / w;
    const plotRightFrac = (padL + plotW) / w;
    const plotT = Math.min(1, Math.max(0, (t - plotLeftFrac) / (plotRightFrac - plotLeftFrac)));
    const km = plotT * totalKm;
    let best = samples[0];
    let bestDist = Math.abs(best.distanceKm - km);
    for (let i = 1; i < samples.length; i += 1) {
      const d = Math.abs(samples[i].distanceKm - km);
      if (d < bestDist) {
        best = samples[i];
        bestDist = d;
      }
    }
    return {
      distanceKm: best.distanceKm,
      elevation: best.elevation,
      stageId: best.stageId,
      wholeKm: offsetKm + best.distanceKm,
    };
  };

  const paint = (detail: ElevStripTapDetail): void => {
    if (!detail) {
      cursor.setAttribute("hidden", "");
      cursor.setAttribute("cx", "-20");
      if (live) live.textContent = "";
      return;
    }
    cursor.removeAttribute("hidden");
    cursor.setAttribute("cx", xAt(detail.distanceKm).toFixed(1));
    cursor.setAttribute("cy", yAt(detail.elevation).toFixed(1));
    if (live) {
      live.textContent = `${detail.distanceKm.toFixed(1)} km · ${Math.round(detail.elevation)} m`;
    }
  };

  const onPointerUp = (e: PointerEvent): void => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const detail = sampleAt(e.clientX);
    paint(detail);
    onTap?.(detail);
  };

  svg.addEventListener("pointerup", onPointerUp);
  svg.style.touchAction = "manipulation";
  svg.style.cursor = "crosshair";

  return {
    destroy: () => {
      svg.removeEventListener("pointerup", onPointerUp);
      host.innerHTML = "";
    },
  };
}
