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

export function renderElevationChart(
  canvas: HTMLCanvasElement,
  points: ElevationPoint[],
  onScrub?: ScrubHandler,
  accent = "#6b2030",
  fill = "rgba(107, 32, 48, 0.18)",
): Chart | null {
  if (!points.length) return null;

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
          borderWidth: 2.5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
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
          title: { display: true, text: "Distance (km)", color: "#3d2a22" },
          ticks: { color: "#5c4638", maxTicksLimit: 8 },
          grid: { color: "rgba(61, 42, 34, 0.08)" },
        },
        y: {
          title: { display: true, text: "Elevation (m)", color: "#3d2a22" },
          ticks: { color: "#5c4638" },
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
