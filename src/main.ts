import "./styles/base.css";
import "./styles/home.css";
import "./styles/map.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { computeStats, getStages } from "./lib/stages";
import { REGIONS } from "./lib/regions";
import { resolveMilestones } from "./lib/milestones";
import {
  addRouteLayers,
  createMap,
  createMilestoneMarker,
  fitToCollection,
} from "./lib/map-app";
import { dataUrl } from "./lib/paths";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("home");

document.querySelector("#region-grid")!.innerHTML = REGIONS.map(
  (r) =>
    `<a class="region-card" href="./route.html?region=${encodeURIComponent(r.id)}">
      <strong>${r.name}</strong>
      <span>${r.blurb}</span>
    </a>`,
).join("");

async function boot(): Promise<void> {
  const stages = await getStages();
  const stats = computeStats(stages);
  const km = document.querySelector("#stat-km");
  const miles = document.querySelector("#stat-miles");
  const rest = document.querySelector("#stat-rest");
  const span = document.querySelector("#stat-span");
  const dates = document.querySelector("#hero-dates");
  const letterDistance = document.querySelector("#letter-distance");
  if (km) km.textContent = stats.totalKm.toLocaleString("en-GB");
  if (miles) miles.textContent = String(stats.totalMiles);
  if (rest) rest.textContent = String(stats.restDays);
  if (span) span.textContent = String(stats.totalEntries);
  if (dates) dates.textContent = `${stats.startLabel} – ${stats.endLabel}`;
  if (letterDistance) {
    letterDistance.textContent = `${stats.totalKm.toLocaleString("en-GB")} kilometres (${stats.totalMiles} miles)`;
  }

  const map = createMap(document.querySelector("#home-map")!, "editorial", {
    center: [10.2, 44.2],
    zoom: 5.3,
  });
  map.on("load", async () => {
    map.resize();
    const fc = await addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"));
    fitToCollection(map, fc, 28, true);
    resolveMilestones(stages).forEach((m) => {
      createMilestoneMarker(m.label, m.lat, m.lon, () => {
        location.href = `./route.html?id=${encodeURIComponent(m.stageId)}`;
      }).addTo(map);
    });
  });
}

boot().catch(console.error);
