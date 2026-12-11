import {
  Chart,
  LineController,
  LineElement,
  PointElement,
  LinearScale,
  Filler,
  Tooltip,
  CategoryScale,
  type ChartConfiguration,
} from "chart.js";

Chart.register(LineController, LineElement, PointElement, LinearScale, Filler, Tooltip, CategoryScale);

export interface ElevationPoint {
  distanceKm: number;
  elevation: number;
}

export function buildElevationPoints(
  distancesM: number[] = [],
  elevations: number[] = [],
): ElevationPoint[] {
  const n = Math.min(distancesM.length, elevations.length);
  if (n === 0) return [];
  // Downsample for chart performance
  const maxPts = 120;
  const step = Math.max(1, Math.floor(n / maxPts));
  const pts: ElevationPoint[] = [];
  for (let i = 0; i < n; i += step) {
    pts.push({ distanceKm: distancesM[i] / 1000, elevation: elevations[i] });
  }
  if ((n - 1) % step !== 0) {
    pts.push({ distanceKm: distancesM[n - 1] / 1000, elevation: elevations[n - 1] });
  }
  return pts;
}

export type ScrubHandler = (distanceKm: number | null, elevation: number | null) => void;

export function renderElevationChart(
  canvas: HTMLCanvasElement,
  points: ElevationPoint[],
  onScrub?: ScrubHandler,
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
          borderColor: "#6b2030",
          backgroundColor: "rgba(107, 32, 48, 0.18)",
          fill: true,
          tension: 0.25,
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHoverBackgroundColor: "#c9a227",
          borderWidth: 2,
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
              const x = Number(items[0]?.label ?? 0);
              return `${x.toFixed(1)} km`;
            },
            label: (item) => ` ${Math.round(Number(item.raw))} m`,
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
          onScrub(null, null);
          return;
        }
        const idx = elements[0].index;
        const p = points[idx];
        onScrub(p.distanceKm, p.elevation);
      },
    },
  };

  return new Chart(canvas, config);
}
