import {
  Chart,
  LineController,
  LineElement,
  PointElement,
  LinearScale,
  Filler,
  Tooltip,
  type ChartConfiguration,
} from "chart.js";
import { buildElevationPoints, type ElevationPoint } from "./elevation-points";
import { wireElevTouchScrub } from "./elev-touch-scrub";

Chart.register(LineController, LineElement, PointElement, LinearScale, Filler, Tooltip);

export type { ElevationPoint };
export { buildElevationPoints };

export type ScrubDetail = {
  distanceKm: number;
  elevation: number;
  gradePct: number;
} | null;

export type ScrubHandler = (detail: ScrubDetail) => void;

export type ElevationChartOptions = {
  accent?: string;
  fill?: string;
  /** Compact dock/itinerary: smaller type; still shows unit axis titles. */
  compact?: boolean;
};

function nearestElevPoint(points: ElevationPoint[], km: number): ElevationPoint {
  let best = points[0];
  let bestDist = Math.abs(best.distanceKm - km);
  for (let i = 1; i < points.length; i += 1) {
    const d = Math.abs(points[i].distanceKm - km);
    if (d < bestDist) {
      best = points[i];
      bestDist = d;
    }
  }
  return best;
}

/** Plain tick numbers with thousands separators (en-GB). */
function formatAxisNumber(n: number): string {
  const rounded = Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 10) / 10;
  return rounded.toLocaleString("en-GB");
}

/**
 * Hide x-axis tick labels that sit so close to the profile end that they
 * collide with the last sensible tick (e.g. 1,000 next to a 1,105 end).
 */
function xTickLabel(n: number, maxKm: number): string {
  if (!Number.isFinite(n)) return "";
  if (maxKm > 0 && n < maxKm - 1e-6) {
    const nearEndGap = Math.max(25, maxKm * 0.05);
    if (maxKm - n < nearEndGap) return "";
  }
  return formatAxisNumber(n);
}

export function renderElevationChart(
  canvas: HTMLCanvasElement,
  points: ElevationPoint[],
  onScrub?: ScrubHandler,
  accentOrOpts: string | ElevationChartOptions = "#062038",
  fillArg = "rgba(6, 32, 56, 0.18)",
): Chart | null {
  if (!points.length) return null;
  // SPA navigations can unmount the canvas mid-import — Chart.js otherwise
  // console.errors "can't acquire context from the given item".
  if (!canvas.isConnected || typeof canvas.getContext !== "function") return null;
  try {
    if (!canvas.getContext("2d")) return null;
  } catch {
    return null;
  }

  const opts: ElevationChartOptions =
    typeof accentOrOpts === "string"
      ? { accent: accentOrOpts, fill: fillArg, compact: false }
      : accentOrOpts;
  const accent = opts.accent ?? "#062038";
  const fill = opts.fill ?? "rgba(6, 32, 56, 0.18)";
  const compact = Boolean(opts.compact);

  const labels = points.map((p) => p.distanceKm);
  const data = points.map((p) => p.elevation);
  const maxKm = points[points.length - 1]?.distanceKm ?? 0;

  // Drop Chart.js touch events when scrubbing — they call preventDefault and
  // block page scroll. Touch/pen scrub is wired below with direction gating.
  const chartEvents = onScrub
    ? (["mousemove", "mouseout", "click"] as const)
    : (["mousemove", "mouseout", "click", "touchstart", "touchmove", "touchend"] as const);

  const titleFont = { size: compact ? 10 : 12, weight: "bold" as const };
  const tickFont = { size: compact ? 10 : 12 };

  const config: ChartConfiguration<"line"> = {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Height (m)",
          data,
          borderColor: accent,
          backgroundColor: fill,
          fill: true,
          tension: 0.25,
          pointRadius: 0,
          pointHoverRadius: 6,
          pointHoverBackgroundColor: accent,
          borderWidth: compact ? 2 : 2.5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      events: [...chartEvents],
      layout: compact
        ? { padding: { top: 4, right: 4, bottom: 2, left: 2 } }
        : { padding: { top: 4, right: 4, bottom: 0, left: 0 } },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) => {
              const idx = items[0]?.dataIndex ?? 0;
              const p = points[idx];
              return `${p.distanceKm.toFixed(1)} km`;
            },
            label: (item) => {
              const p = points[item.dataIndex];
              return ` ${Math.round(p.elevation)} m · ${p.gradePct >= 0 ? "+" : ""}${p.gradePct}%`;
            },
          },
        },
      },
      scales: {
        x: {
          type: "linear",
          // Fit the axis to the profile so there is no empty run past the end.
          min: 0,
          max: maxKm > 0 ? maxKm : undefined,
          grace: 0,
          title: {
            display: true,
            text: "Distance (km)",
            color: "#3d2a22",
            font: titleFont,
            padding: compact ? { top: 0, bottom: 0 } : undefined,
          },
          ticks: {
            color: "#5c4638",
            maxTicksLimit: compact ? 6 : 8,
            font: tickFont,
            padding: compact ? 2 : 3,
            callback: (value) => xTickLabel(Number(value), maxKm),
          },
          grid: { color: "rgba(61, 42, 34, 0.08)" },
        },
        y: {
          // Leave Chart.js auto domain (all-route keeps its scale; local charts
          // are unchanged here — SVG strips enforce the 300 m minimum separately).
          grace: 0,
          title: {
            display: true,
            text: "Height (m)",
            color: "#3d2a22",
            font: titleFont,
            padding: compact ? { top: 0, bottom: 0 } : undefined,
          },
          ticks: {
            color: "#5c4638",
            font: tickFont,
            padding: compact ? 2 : 3,
            maxTicksLimit: compact ? 4 : 8,
            callback: (value) => {
              const n = Number(value);
              if (!Number.isFinite(n)) return "";
              return formatAxisNumber(n);
            },
          },
          grid: { color: "rgba(61, 42, 34, 0.08)" },
        },
      },
      onHover: (_evt, elements) => {
        if (!onScrub) return;
        // Mouse-only path (touch events removed from chartEvents above).
        if (!elements.length) {
          onScrub(null);
          return;
        }
        const p = points[elements[0].index];
        onScrub({
          distanceKm: p.distanceKm,
          elevation: p.elevation,
          gradePct: p.gradePct,
        });
      },
    },
  };

  const chart = new Chart(canvas, config);

  // Axis metadata for a11y/QA (Chart.js is module-scoped, not on window).
  canvas.setAttribute("data-elev-x-min", "0");
  canvas.setAttribute("data-elev-x-max", maxKm > 0 ? String(maxKm) : "");
  canvas.setAttribute("data-elev-x-title", "Distance (km)");
  canvas.setAttribute("data-elev-y-title", "Height (m)");

  let unwireTouch: (() => void) | null = null;
  if (onScrub) {
    canvas.classList.add("elev-chart--touch-pan-y");
    const scrubAtClientX = (clientX: number): void => {
      const xScale = chart.scales.x;
      if (!xScale) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return;
      const px = clientX - rect.left;
      const kmRaw = xScale.getValueForPixel(px);
      const km = typeof kmRaw === "number" && Number.isFinite(kmRaw) ? kmRaw : null;
      if (km === null) return;
      const p = nearestElevPoint(points, km);
      onScrub({
        distanceKm: p.distanceKm,
        elevation: p.elevation,
        gradePct: p.gradePct,
      });
    };
    unwireTouch = wireElevTouchScrub(canvas, {
      scrubAtClientX,
      clear: () => onScrub(null),
    });

    // Ensure destroy also drops our listeners (Chart.destroy alone does not).
    const origDestroy = chart.destroy.bind(chart);
    chart.destroy = () => {
      unwireTouch?.();
      unwireTouch = null;
      origDestroy();
    };
  }

  return chart;
}
