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

Chart.register(LineController, LineElement, PointElement, LinearScale, Filler, Tooltip);

export interface ElevationPoint {
  distanceKm: number;
  elevation: number;
  /** Segment grade percent toward next point (0 at end). */
  gradePct: number;
}

export function buildElevationPoints(
  distancesM: number[] = [],
  elevations: number[] = [],
): ElevationPoint[] {
  const n = Math.min(distancesM.length, elevations.length);
  if (n === 0) return [];
  const maxPts = 140;
  const step = Math.max(1, Math.floor(n / maxPts));
  const idxs: number[] = [];
  for (let i = 0; i < n; i += step) idxs.push(i);
  if (idxs[idxs.length - 1] !== n - 1) idxs.push(n - 1);

  const pts: ElevationPoint[] = idxs.map((i, k) => {
    const next = idxs[Math.min(k + 1, idxs.length - 1)];
    const run = Math.max(1, distancesM[next] - distancesM[i]);
    const rise = elevations[next] - elevations[i];
    const gradePct = k === idxs.length - 1 ? 0 : (rise / run) * 100;
    return {
      distanceKm: distancesM[i] / 1000,
      elevation: elevations[i],
      gradePct: Math.round(gradePct * 10) / 10,
    };
  });
  return pts;
}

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

  return new Chart(canvas, config);
}
