import "../styles/base.css";
import "../styles/stage.css";
import "../styles/map.css";
import "../styles/alpine.css";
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
import {
  addSingleStageTrack,
  addSlopeRoute,
  createMap,
  enableLocate,
  fitToFeature,
  pointAlongTrack,
} from "../lib/map-app";
import { setTerrainMode } from "../lib/terrain";
import { buildElevationPoints, renderElevationChart } from "../lib/elevation";
import { dataUrl } from "../lib/paths";
import type { Stage } from "../lib/types";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("stage");

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function boot(): Promise<void> {
  const id = new URLSearchParams(location.search).get("id") || "5";
  const stages = await getStages();
  const stage = stageById(stages, id);
  const loading = document.querySelector("#stage-loading")!;
  const content = document.querySelector<HTMLElement>("#stage-content")!;
  if (!stage) {
    loading.textContent = "Stage not found.";
    return;
  }

  document.title = `${stage.title} · Alpine 3D · Via Francigena 2027`;
  document.querySelector("#stage-date")!.textContent = formatLongDate(stage.date);
  document.querySelector("#stage-title")!.textContent = stage.title;
  document.querySelector("#stage-subtitle")!.textContent = stage.rest
    ? `Rest day in ${stage.start}`
    : `${stage.start} → ${stage.end}`;

  const facts = document.querySelector("#stage-facts")!;
  facts.innerHTML = stage.rest
    ? `<span class="fact"><strong>Rest day</strong></span>`
    : `<span class="fact"><strong>${stage.distance.toFixed(1)} km</strong> / ${stage.distanceMiles.toFixed(1)} mi</span>
       <span class="fact"><strong>${escapeHtml(stage.difficulty)}</strong></span>
       <span class="fact">↑ <strong>${Math.round(stage.ascent)} m</strong></span>
       <span class="fact">↓ <strong>${Math.round(stage.descent)} m</strong></span>`;

  const destLat = stage.rest ? stage.lat : stage.endLat;
  const destLon = stage.rest ? stage.lon : stage.endLon;
  document.querySelector("#stage-actions")!.innerHTML = `
    ${stage.rest ? "" : `<a class="btn btn-primary" href="${dataUrl(`data/gpx/stage-${stage.id}.gpx`)}" download>Download GPX</a>`}
    <a class="btn btn-secondary" href="${googleMapsUrl(destLat, destLon)}" target="_blank" rel="noopener noreferrer">Google Maps</a>
    <a class="btn btn-ghost" href="${appleMapsUrl(destLat, destLon, stage.end)}" target="_blank" rel="noopener noreferrer">Apple Maps</a>`;

  const notes = document.querySelector("#stage-notes")!;
  notes.innerHTML = `${stage.transport ? `<p><strong>Travel:</strong> ${escapeHtml(stage.transport)}</p>` : ""}
    ${stage.notes ? `<p>${escapeHtml(stage.notes)}</p>` : "<p class='muted'>No extra notes.</p>"}`;

  const stay = document.querySelector("#stage-stay")!;
  if (isAccommodationTbd(stage)) {
    stay.innerHTML = `<div class="tbd-note"><p><strong>Accommodation TBD.</strong> Arrange your own stay — see <a href="./join.html">How to join</a>.</p></div>`;
  } else {
    stay.innerHTML = `<ul class="accommodation-list">${stage.accommodation
      .map((a) => {
        const links = parseContactLinks(a.contact || "")
          .map(
            (l) =>
              `<a href="${escapeHtml(l.href)}" ${l.kind === "url" ? 'target="_blank" rel="noopener noreferrer"' : ""}>${escapeHtml(l.label)}</a>`,
          )
          .join("");
        return `<li><h3>${escapeHtml(a.address)}</h3>
          ${a.cost ? `<p><strong>Cost:</strong> ${escapeHtml(a.cost)}</p>` : ""}
          ${a.notes ? `<p class="muted">${escapeHtml(a.notes)}</p>` : ""}
          ${links ? `<div class="contact-links">${links}</div>` : ""}</li>`;
      })
      .join("")}</ul>`;
  }

  const { prev, next } = walkingNeighbors(stages, stage.id);
  document.querySelector("#stage-pager")!.innerHTML = `
    ${prev ? `<a class="btn btn-secondary" href="./stage.html?id=${prev.id}">← ${escapeHtml(prev.title)}</a>` : "<span></span>"}
    <a class="btn btn-ghost" href="./route.html?id=${stage.id}">View on map</a>
    ${next ? `<a class="btn btn-secondary" href="./stage.html?id=${next.id}">${escapeHtml(next.title)} →</a>` : "<span></span>"}`;

  loading.setAttribute("hidden", "");
  content.hidden = false;

  const map = createMap(document.querySelector("#stage-map")!, "alpine", {
    pitch: 60,
    bearing: -25,
    center: [stage.lon, stage.lat],
    zoom: 11,
  });
  const locateBtn = document.createElement("button");
  locateBtn.type = "button";
  locateBtn.className = "btn btn-ghost";
  locateBtn.style.cssText = "position:absolute;top:0.5rem;left:0.5rem;z-index:2;min-width:44px";
  locateBtn.setAttribute("aria-label", "Show my location");
  locateBtn.textContent = "⌖";
  document.querySelector("#stage-map-wrap")!.appendChild(locateBtn);
  enableLocate(map, locateBtn);

  const btn2d = document.querySelector<HTMLButtonElement>("#terrain-2d")!;
  const btn3d = document.querySelector<HTMLButtonElement>("#terrain-3d")!;
  let terrainOn = true;
  const setT = async (on: boolean) => {
    terrainOn = on;
    btn2d.setAttribute("aria-pressed", on ? "false" : "true");
    btn3d.setAttribute("aria-pressed", on ? "true" : "false");
    await setTerrainMode(map, on);
  };
  btn2d.addEventListener("click", () => void setT(false));
  btn3d.addEventListener("click", () => void setT(true));

  map.on("load", async () => {
    new Marker({ color: "#1b4332" }).setLngLat([stage.lon, stage.lat]).addTo(map);
    if (!stage.rest) {
      new Marker({ color: "#e76f51" }).setLngLat([stage.endLon, stage.endLat]).addTo(map);
      const feature = await addSingleStageTrack(map, String(stage.id), {
        line: "#e76f51",
        halo: "#1b4332",
      });
      if (feature) {
        await addSlopeRoute(map, feature);
        fitToFeature(map, feature, 56, true);
        await setT(true);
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
                   <span><strong>${detail.gradePct >= 0 ? "+" : ""}${detail.gradePct}</strong>% grade</span>`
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
          "#e76f51",
          "rgba(231, 111, 81, 0.2)",
        );
      }
    } else {
      map.flyTo({ center: [stage.lon, stage.lat], zoom: 12 });
      document.querySelector(".elev-panel")?.setAttribute("hidden", "");
    }
  });
}

boot().catch((err) => {
  console.error(err);
  const loading = document.querySelector("#stage-loading");
  if (loading) loading.textContent = "Could not load this stage.";
});
