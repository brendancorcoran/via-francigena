import "./styles/base.css";
import "./styles/home.css";
import "./styles/map.css";
import "./styles/accommodations.css";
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
import { getStageImages, heroImages } from "./lib/stage-images";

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

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

async function initGallery(): Promise<void> {
  const track = document.querySelector<HTMLElement>("#hero-gallery");
  if (!track) return;
  const bundle = await getStageImages();
  const heroes = heroImages(bundle);
  track.innerHTML = heroes
    .map(
      (img) => `
      <a class="photo-scroller__card" href="./stage.html?id=${img.stage_number}">
        <img src="${escapeHtml(img.thumb_url)}" alt="${escapeHtml(img.landmark_name)}" width="280" height="168" loading="eager" decoding="async" fetchpriority="high" />
        <span class="cap">Stage ${img.stage_number} · ${escapeHtml(img.landmark_name)}${img.town ? `, ${escapeHtml(img.town)}` : ""}</span>
      </a>`,
    )
    .join("");

  const scrollBy = (dir: number) => {
    track.scrollBy({ left: dir * Math.min(track.clientWidth * 0.8, 320), behavior: "smooth" });
  };
  document.querySelector("#gallery-prev")?.addEventListener("click", () => scrollBy(-1));
  document.querySelector("#gallery-next")?.addEventListener("click", () => scrollBy(1));
}

async function boot(): Promise<void> {
  await initGallery();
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
