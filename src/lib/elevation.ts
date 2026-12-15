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
  /** Compact RHS dock: omit axis titles and pad ticks so labels never clip. */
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

  // Drop Chart.js touch events when scrubbing — they call preventDefault and
  // block page scroll. Touch/pen scrub is wired below with direction gating.
  const chartEvents = onScrub
    ? (["mousemove", "mouseout", "click"] as const)
    : (["mousemove", "mouseout", "click", "touchstart", "touchmove", "touchend"] as const);

  const config: ChartConfiguration<"line"> = {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Elevation (m)",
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
        ? { padding: { top: 6, right: 6, bottom: 2, left: 2 } }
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
          title: compact
            ? { display: false }
            : { display: true, text: "Distance (km)", color: "#3d2a22" },
          ticks: {
            color: "#5c4638",
            maxTicksLimit: compact ? 6 : 8,
            font: { size: compact ? 10 : 12 },
            padding: compact ? 4 : 3,
            callback: (value) => {
              const n = Number(value);
              if (!Number.isFinite(n)) return value;
              // Compact dock: keep the unit on the last tick only so it never
              // collides with neighbouring distance labels.
              if (compact) {
                const max = points[points.length - 1]?.distanceKm ?? 0;
                return Math.abs(n - max) < 0.05 ? `${Math.round(n)} km` : String(Math.round(n));
              }
              return value;
            },
          },
          grid: { color: "rgba(61, 42, 34, 0.08)" },
        },
        y: {
          title: compact
            ? { display: false }
            : { display: true, text: "Elevation (m)", color: "#3d2a22" },
          ticks: {
            color: "#5c4638",
            font: { size: compact ? 10 : 12 },
            padding: compact ? 4 : 3,
            maxTicksLimit: compact ? 4 : 8,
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
