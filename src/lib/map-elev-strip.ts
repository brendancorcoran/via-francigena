/**
 * Map elevation strip: prebuilt profile with direct pointer scrub (no hold delay,
 * no slider). Chart SVG may stretch with preserveAspectRatio=none; tick labels +
 * axis titles are HTML overlays so glyphs stay undistorted.
 */
import {
  buildElevXTickValues,
  type ElevProfileBand,
  type ElevProfileView,
} from "./elev-profile";
import { wireElevTouchScrub } from "./elev-touch-scrub";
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
  /** Resolve place name for a sample's stageId (region/whole scrub readout). */
  placeForStage?: (stageId: string) => string | undefined;
};

function escapeHtml(s: string): string {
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

/** Percent of viewBox → CSS % for HTML overlays aligned to the stretched SVG. */
function pct(n: number, total: number): string {
  return `${((n / Math.max(total, 0.01)) * 100).toFixed(3)}%`;
}

/**
 * Render a compact elev strip into `host`.
 * - Touch/pen: direct horizontal drag (pan-y frees vertical scroll).
 * - Mouse: hover + drag scrub continuously; click/tap still places.
 * Continuous updates are rAF-throttled.
 */
export function renderMapElevStrip(
  host: HTMLElement,
  view: ElevProfileView,
  onScrub?: (detail: ElevStripTapDetail) => void,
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

  // Left gutter must fit the widest y tick ("2,513") at 360px strip width.
  // Y title sits horizontally in the top pad, starting at the plot edge so it
  // never shares the tick column (rotated titles clipped "2,513" → "513").
  // Bottom pad keeps mid x-tick labels (e.g. "10") clear of "Distance (km)".
  const padL = showTitles ? 70 : 30;
  const padR = 14;
  const padTop = showTitles ? 18 : 10;
  const padBot = showTitles ? 36 : 22;
  const w = 640;
  const h = 96;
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
      return `<rect class="map-elev-strip__band" x="${x1.toFixed(1)}" y="${padTop}" width="${width.toFixed(1)}" height="${plotH.toFixed(1)}" fill="${escapeHtml(b.accent)}" opacity="0.28" />`;
    })
    .join("");

  const xTicks = buildElevXTickValues(totalKm);
  const xTickMarks = xTicks
    .map((km) => {
      const x = xAt(km);
      return `<line class="map-elev-strip__xtick" x1="${x.toFixed(1)}" y1="${(padTop + plotH).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(padTop + plotH + 4).toFixed(1)}" />`;
    })
    .join("");

  const xLabelEls = xTicks
    .map((km, i) => {
      const x = xAt(km);
      const edge = i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "mid";
      // Sit just under the tick marks — well above the Distance title band.
      return `<span class="map-elev-strip__xlabel map-elev-strip__xlabel--${edge}" style="left:${pct(x, w)};top:${pct(padTop + plotH + 8, h)}">${escapeHtml(formatKmTick(km))}</span>`;
    })
    .join("");

  const yTicks = [yMax, yMin];
  const yLabelEls = yTicks
    .map((elev, i) => {
      const y = yAt(elev);
      const edge = i === 0 ? "max" : "min";
      // Right-align just left of the plot so thousands separators stay visible.
      return `<span class="map-elev-strip__ylabel map-elev-strip__ylabel--${edge}" style="left:${pct(padL - 3, w)};top:${pct(y, h)}">${escapeHtml(formatElevMetres(elev))}</span>`;
    })
    .join("");

  // Y title: small horizontal label above the plot (right of the tick column).
  // X title: bottom band — clear of tick labels (see padBot).
  const axisTitleEls = showTitles
    ? `<span class="map-elev-strip__axis-title map-elev-strip__axis-title--y" style="left:${pct(padL + 2, w)};top:${pct(3, h)}">Height (m)</span>
       <span class="map-elev-strip__axis-title map-elev-strip__axis-title--x" style="left:${pct(padL + plotW / 2, w)};top:${pct(h - 3, h)}">Distance (km)</span>`
    : "";

  host.innerHTML = `
    <div class="map-elev-strip__head">
      <span class="map-elev-strip__title">${escapeHtml(title)}</span>
    </div>
    <div class="map-elev-strip__chart">
      <svg class="map-elev-strip__svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeHtml(ariaLabel)}" preserveAspectRatio="none"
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
        ${xTickMarks}
        <circle class="map-elev-strip__cursor" r="4" cx="-20" cy="-20" hidden />
      </svg>
      <div class="map-elev-strip__labels" aria-hidden="true">
        ${axisTitleEls}
        ${yLabelEls}
        ${xLabelEls}
      </div>
      <span class="map-elev-strip__live" aria-live="polite"></span>
    </div>`;

  const chart = host.querySelector<HTMLElement>(".map-elev-strip__chart")!;
  const svg = host.querySelector<SVGSVGElement>("svg.map-elev-strip__svg")!;
  const cursor = host.querySelector<SVGCircleElement>(".map-elev-strip__cursor")!;
  const live = host.querySelector<HTMLElement>(".map-elev-strip__live");

  const sampleAt = (clientX: number): ElevStripTapDetail => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return null;
    const t = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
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
      const placeName =
        view.place ||
        (detail.stageId && opts.placeForStage ? opts.placeForStage(detail.stageId) : "") ||
        "";
      const place = placeName ? `${placeName} · ` : "";
      live.textContent = `${place}${Math.round(detail.elevation)} m · ${detail.distanceKm.toFixed(1)} km`;
    }
  };

  let raf = 0;
  let pendingX: number | null = null;
  let lastDetail: ElevStripTapDetail = null;

  const flush = (): void => {
    raf = 0;
    if (pendingX == null) return;
    const x = pendingX;
    pendingX = null;
    const detail = sampleAt(x);
    lastDetail = detail;
    paint(detail);
    onScrub?.(detail);
  };

  const scrubAtClientX = (clientX: number): void => {
    pendingX = clientX;
    if (!raf) raf = requestAnimationFrame(flush);
  };

  // —— Mouse: hover + drag (no click required for hover) ——
  let mouseDown = false;

  const onMouseMove = (e: PointerEvent): void => {
    if (e.pointerType !== "mouse") return;
    if (e.buttons === 1 || mouseDown || e.buttons === 0) {
      // Hover (buttons===0) and drag both scrub.
      scrubAtClientX(e.clientX);
    }
  };

  const onMouseDown = (e: PointerEvent): void => {
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    mouseDown = true;
    try {
      chart.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    scrubAtClientX(e.clientX);
  };

  const onMouseUp = (e: PointerEvent): void => {
    if (e.pointerType !== "mouse") return;
    mouseDown = false;
    // Final place (tap / click end) — flush immediately so marker lands.
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    pendingX = null;
    const detail = sampleAt(e.clientX);
    lastDetail = detail;
    paint(detail);
    onScrub?.(detail);
  };

  const onMouseLeave = (e: PointerEvent): void => {
    if (e.pointerType !== "mouse") return;
    if (!mouseDown) {
      // Leave hover — keep last placed marker; clear only the strip cursor if desired.
      // Keep cursor/live at last scrub so tap-to-place context remains.
    }
  };

  chart.addEventListener("pointermove", onMouseMove);
  chart.addEventListener("pointerdown", onMouseDown);
  chart.addEventListener("pointerup", onMouseUp);
  chart.addEventListener("pointerleave", onMouseLeave);

  // —— Touch/pen: capture on down + touch-action:none so Android Chrome does
  // not pointercancel a slide (tap already worked; pan-y claimed the drag). ——
  const unwireTouch = wireElevTouchScrub(
    chart,
    { scrubAtClientX },
    { captureOnDown: true },
  );

  chart.style.touchAction = "none";
  svg.style.touchAction = "none";
  chart.style.cursor = "crosshair";

  return {
    destroy: () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      pendingX = null;
      chart.removeEventListener("pointermove", onMouseMove);
      chart.removeEventListener("pointerdown", onMouseDown);
      chart.removeEventListener("pointerup", onMouseUp);
      chart.removeEventListener("pointerleave", onMouseLeave);
      unwireTouch();
      void lastDetail;
      host.innerHTML = "";
    },
  };
}
