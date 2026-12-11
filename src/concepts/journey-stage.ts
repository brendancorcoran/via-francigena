import "../styles/base.css";
import "../styles/stage.css";
import "../styles/map.css";
import "../styles/journey.css";
import "../styles/switcher.css";
import { Marker } from "maplibre-gl";
import { footerHTML, headerHTML, initChrome } from "../lib/chrome";
import {
  appleMapsUrl,
  formatLongDate,
  getStages,
  googleMapsUrl,
  isAccommodationTbd,
  parseContactLinks,
  stageById,
  walkingNeighbors,
} from "../lib/stages";
import { regionForStage } from "../lib/regions";
import {
  addSingleStageTrack,
  createMap,
  fitToFeature,
  pointAlongTrack,
} from "../lib/map-app";
import { buildElevationPoints, renderElevationChart } from "../lib/elevation";
import { dataUrl } from "../lib/paths";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML(
  `<a data-page="planner" href="./planner.html">Leg planner</a>`,
);
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("stage");

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function boot(): Promise<void> {
  const id = new URLSearchParams(location.search).get("id") || "1";
  const stages = await getStages();
  const stage = stageById(stages, id);
  const loading = document.querySelector("#stage-loading")!;
  const content = document.querySelector<HTMLElement>("#stage-content")!;
  if (!stage) {
    loading.textContent = "Stage not found.";
    return;
  }
  const region = regionForStage(stage);
  document.title = `${stage.title} · Journey · Via Francigena`;
  document.querySelector("#stage-date")!.textContent = formatLongDate(stage.date);
  document.querySelector("#stage-title")!.textContent = stage.title;
  document.querySelector("#stage-subtitle")!.textContent = `${stage.start} → ${stage.end}`;
  document.querySelector("#stage-region")!.innerHTML =
    `Chapter: <a href="./route.html?region=${region.id}">${escapeHtml(region.name)}</a>`;

  document.querySelector("#stage-facts")!.innerHTML = stage.rest
    ? `<span class="fact"><strong>Rest</strong></span>`
    : `<span class="fact"><strong>${stage.distance.toFixed(1)} km</strong> / ${stage.distanceMiles.toFixed(1)} mi</span>
       <span class="fact"><strong>${escapeHtml(stage.difficulty)}</strong></span>
       <span class="fact">↑ ${Math.round(stage.ascent)} m</span>
       <span class="fact">↓ ${Math.round(stage.descent)} m</span>`;

  document.querySelector("#stage-actions")!.innerHTML = `
    ${stage.rest ? "" : `<a class="btn btn-primary" href="${dataUrl(`data/gpx/stage-${stage.id}.gpx`)}" download>Download GPX</a>`}
    <a class="btn btn-secondary" href="${googleMapsUrl(stage.endLat, stage.endLon)}" target="_blank" rel="noopener noreferrer">Maps</a>
    <a class="btn btn-ghost" href="./planner.html">Add to leg planner</a>`;

  document.querySelector("#stage-notes")!.innerHTML =
    `${stage.transport ? `<p><strong>Travel:</strong> ${escapeHtml(stage.transport)}</p>` : ""}
     ${stage.notes ? `<p>${escapeHtml(stage.notes)}</p>` : "<p class='muted'>No notes.</p>"}`;

  const stay = document.querySelector("#stage-stay")!;
  if (isAccommodationTbd(stage)) {
    stay.innerHTML = `<div class="tbd-note"><p><strong>Accommodation TBD.</strong></p></div>`;
  } else {
    stay.innerHTML = `<ul class="accommodation-list">${stage.accommodation
      .map((a) => {
        const links = parseContactLinks(a.contact || "")
          .map((l) => `<a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`)
          .join("");
        return `<li><h3>${escapeHtml(a.address)}</h3>${a.cost ? `<p>${escapeHtml(a.cost)}</p>` : ""}${links ? `<div class="contact-links">${links}</div>` : ""}</li>`;
      })
      .join("")}</ul>`;
  }

  const { prev, next } = walkingNeighbors(stages, stage.id);
  document.querySelector("#stage-pager")!.innerHTML = `
    ${prev ? `<a class="btn btn-secondary" href="./stage.html?id=${prev.id}">← ${escapeHtml(prev.title)}</a>` : "<span></span>"}
    <a class="btn btn-ghost" href="./route.html?region=${region.id}">Chapter map</a>
    ${next ? `<a class="btn btn-secondary" href="./stage.html?id=${next.id}">${escapeHtml(next.title)} →</a>` : "<span></span>"}`;

  loading.setAttribute("hidden", "");
  content.hidden = false;

  const map = createMap(document.querySelector("#stage-map")!, "editorial");
  map.on("load", async () => {
    new Marker({ color: "#b23a48" }).setLngLat([stage.lon, stage.lat]).addTo(map);
    if (!stage.rest) {
      new Marker({ color: "#c9a227" }).setLngLat([stage.endLon, stage.endLat]).addTo(map);
      const feature = await addSingleStageTrack(map, String(stage.id), {
        line: "#b23a48",
        halo: "#c9a227",
      });
      if (feature) {
        fitToFeature(map, feature, 56, true);
        const points = buildElevationPoints(
          (feature.properties?.distances_m as number[]) || [],
          (feature.properties?.elevations as number[]) || [],
        );
        let scrub: Marker | null = null;
        const live = document.querySelector("#stage-elev-live");
        renderElevationChart(
          document.querySelector("#stage-elev-chart")!,
          points,
          (detail) => {
            if (live) {
              live.innerHTML = detail
                ? `<span><strong>${detail.distanceKm.toFixed(1)}</strong> km</span>
                   <span><strong>${Math.round(detail.elevation)}</strong> m</span>
                   <span><strong>${detail.gradePct >= 0 ? "+" : ""}${detail.gradePct}</strong>%</span>`
                : "";
            }
            if (!detail) {
              scrub?.remove();
              scrub = null;
              return;
            }
            const ll = pointAlongTrack(feature, detail.distanceKm);
            if (!ll) return;
            if (!scrub) {
              const el = document.createElement("div");
              el.className = "scrub-dot";
              scrub = new Marker({ element: el }).setLngLat(ll).addTo(map);
            } else scrub.setLngLat(ll);
          },
          "#b23a48",
          "rgba(178, 58, 72, 0.18)",
        );
      }
    }
  });
}

boot().catch(console.error);
