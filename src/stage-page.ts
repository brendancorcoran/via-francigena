import "./styles/base.css";
import "./styles/stage.css";
import "./styles/map.css";
import { Marker } from "maplibre-gl";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { dataUrl } from "./lib/paths";
import {
  appleMapsUrl,
  cleanNotes,
  cleanTravelNote,
  formatLongDate,
  getStages,
  googleMapsUrl,
  isAccommodationTbd,
  parseContactLinks,
  stageById,
  walkingNeighbors,
} from "./lib/stages";
import {
  addSingleStageTrack,
  addSlopeRoute,
  createMap,
  enableLocate,
  fitToFeature,
  pointAlongTrack,
} from "./lib/map-app";
import { setTerrainMode } from "./lib/terrain";
import { buildElevationPoints, renderElevationChart } from "./lib/elevation";
import type { Stage } from "./lib/types";
import type { Chart } from "chart.js";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("stage");

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderFacts(stage: Stage): void {
  const el = document.querySelector("#stage-facts")!;
  if (stage.rest) {
    el.innerHTML = `
      <span class="fact"><strong>Rest day</strong></span>
      <span class="fact">${escapeHtml(stage.start)}</span>
    `;
    return;
  }
  el.innerHTML = `
    <span class="fact"><strong>${stage.distance.toFixed(1)} km</strong> / ${stage.distanceMiles.toFixed(1)} miles</span>
    <span class="fact"><strong>${escapeHtml(stage.difficulty)}</strong></span>
    <span class="fact">↑ <strong>${Math.round(stage.ascent)} m</strong> ascent</span>
    <span class="fact">↓ <strong>${Math.round(stage.descent)} m</strong> descent</span>
  `;
}

function renderActions(stage: Stage): void {
  const el = document.querySelector("#stage-actions")!;
  const destLat = stage.rest ? stage.lat : stage.endLat;
  const destLon = stage.rest ? stage.lon : stage.endLon;
  const label = stage.rest ? stage.start : stage.end;
  const gpx = stage.rest ? "" : dataUrl(`data/gpx/stage-${stage.id}.gpx`);
  el.innerHTML = `
    ${
      stage.rest
        ? ""
        : `<a class="btn btn-primary" href="${gpx}" download>Download GPX</a>`
    }
    <a class="btn btn-secondary" href="${googleMapsUrl(destLat, destLon)}" target="_blank" rel="noopener noreferrer">Google Maps</a>
    <a class="btn btn-ghost" href="${appleMapsUrl(destLat, destLon, label)}" target="_blank" rel="noopener noreferrer">Apple Maps</a>
    <button type="button" class="btn btn-ghost" onclick="window.print()">Print</button>
  `;
}

function renderNotes(stage: Stage): void {
  const el = document.querySelector("#stage-notes")!;
  const bits: string[] = [];
  const travel = cleanTravelNote(stage.transport);
  const notes = cleanNotes(stage.notes);
  if (travel) {
    bits.push(`<p><strong>Travel:</strong> ${escapeHtml(travel)}</p>`);
  }
  if (notes) {
    bits.push(`<p><strong>Notes:</strong> ${escapeHtml(notes)}</p>`);
  }
  if (!bits.length) {
    bits.push(`<p class="muted">No additional travel notes for this day.</p>`);
  }
  bits.push(
    `<p class="muted">From <strong>${escapeHtml(stage.start)}</strong> to <strong>${escapeHtml(stage.end)}</strong>.</p>`,
  );
  el.innerHTML = bits.join("");
}

function renderStay(stage: Stage): void {
  const el = document.querySelector("#stage-stay")!;
  if (isAccommodationTbd(stage)) {
    el.innerHTML = `
      <div class="tbd-note">
        <p><strong>Accommodation to be confirmed.</strong></p>
        <p class="muted" style="margin:0">
          Stages later in the itinerary still need lodging details. Check the
          <a href="./join.html">WhatsApp group</a> or email
          <a href="mailto:OLWViaFrancigena@proton.me">OLWViaFrancigena@proton.me</a>
          closer to the date — and remember you are responsible for booking your own stay.
        </p>
      </div>`;
    return;
  }
  const items = stage.accommodation
    .map((a) => {
      const links = parseContactLinks(a.contact || "");
      const linkHtml = links
        .map(
          (l) =>
            `<a href="${escapeHtml(l.href)}" ${l.kind === "url" ? 'target="_blank" rel="noopener noreferrer"' : ""}>${escapeHtml(l.label)}</a>`,
        )
        .join("");
      return `<li>
        <h3>${escapeHtml(a.address)}</h3>
        ${a.cost ? `<p><strong>Cost:</strong> ${escapeHtml(a.cost)}</p>` : ""}
        ${a.notes ? `<p class="muted">${escapeHtml(a.notes)}</p>` : ""}
        ${a.contact && !links.length ? `<p class="muted">${escapeHtml(a.contact)}</p>` : ""}
        ${linkHtml ? `<div class="contact-links">${linkHtml}</div>` : ""}
      </li>`;
    })
    .join("");
  el.innerHTML = `<ul class="accommodation-list">${items}</ul>`;
}

function renderPager(stages: Stage[], stage: Stage): void {
  const { prev, next } = walkingNeighbors(stages, stage.id);
  const el = document.querySelector("#stage-pager")!;
  el.innerHTML = `
    ${
      prev
        ? `<a class="btn btn-secondary" href="./stage.html?id=${encodeURIComponent(prev.id)}">← ${escapeHtml(prev.title)}</a>`
        : `<span></span>`
    }
    <a class="btn btn-ghost" href="./route.html?id=${encodeURIComponent(stage.id)}">View on map</a>
    ${
      next
        ? `<a class="btn btn-secondary" href="./stage.html?id=${encodeURIComponent(next.id)}">${escapeHtml(next.title)} →</a>`
        : `<span></span>`
    }
  `;
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const id = params.get("id") || "1";
  const stages = await getStages();
  const stage = stageById(stages, id);
  const loading = document.querySelector("#stage-loading")!;
  const content = document.querySelector<HTMLElement>("#stage-content")!;

  if (!stage) {
    loading.textContent = "Stage not found.";
    return;
  }

  document.title = `${stage.title} | Via Francigena 2027`;
  const meta = document.querySelector('meta[name="description"]');
  if (meta) {
    meta.setAttribute(
      "content",
      `${stage.title} on ${formatLongDate(stage.date)} — Via Francigena pilgrimage details, map, and GPX.`,
    );
  }

  document.querySelector("#stage-date")!.textContent = formatLongDate(stage.date);
  document.querySelector("#stage-title")!.textContent = stage.title;
  document.querySelector("#stage-subtitle")!.textContent = stage.rest
    ? `Rest day in ${stage.start}`
    : `${stage.start} → ${stage.end}`;

  renderFacts(stage);
  renderActions(stage);
  renderNotes(stage);
  renderStay(stage);
  renderPager(stages, stage);

  loading.setAttribute("hidden", "");
  content.hidden = false;

  const map = createMap(document.querySelector("#stage-map")!, "editorial");
  const locateBtn = document.createElement("button");
  locateBtn.type = "button";
  locateBtn.className = "btn btn-ghost";
  locateBtn.style.cssText =
    "position:absolute;top:0.5rem;left:0.5rem;z-index:2;min-width:44px;min-height:44px";
  locateBtn.setAttribute("aria-label", "Show my location");
  locateBtn.textContent = "⌖";
  document.querySelector("#stage-map-wrap")!.appendChild(locateBtn);
  enableLocate(map, locateBtn);

  let feature: GeoJSON.Feature | null = null;
  let scrub: Marker | null = null;
  let elevChart: Chart | null = null;
  let terrain3d = false;

  const btn2d = document.querySelector<HTMLButtonElement>("#terrain-2d");
  const btn3d = document.querySelector<HTMLButtonElement>("#terrain-3d");

  async function applyTerrain(enabled: boolean): Promise<void> {
    terrain3d = enabled;
    btn2d?.setAttribute("aria-pressed", enabled ? "false" : "true");
    btn3d?.setAttribute("aria-pressed", enabled ? "true" : "false");
    await setTerrainMode(map, enabled);
    if (feature) {
      if (enabled) await addSlopeRoute(map, feature);
      else if (map.getLayer("vf-slope")) {
        map.removeLayer("vf-slope");
        if (map.getSource("vf-slope")) map.removeSource("vf-slope");
      }
      fitToFeature(map, feature, 56, true);
    }
  }

  btn2d?.addEventListener("click", () => void applyTerrain(false));
  btn3d?.addEventListener("click", () => void applyTerrain(true));

  map.on("load", async () => {
    map.resize();
    new Marker({ color: "#062038" }).setLngLat([stage.lon, stage.lat]).addTo(map);
    if (!stage.rest) {
      new Marker({ color: "#c7ad73" }).setLngLat([stage.endLon, stage.endLat]).addTo(map);
      feature = await addSingleStageTrack(map, String(stage.id));
      if (feature) {
        fitToFeature(map, feature, 56);
        const points = buildElevationPoints(
          (feature.properties?.distances_m as number[]) || [],
          (feature.properties?.elevations as number[]) || [],
        );
        const live = document.querySelector("#stage-elev-live");
        elevChart = renderElevationChart(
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
            const ll = pointAlongTrack(feature!, detail.distanceKm);
            if (!ll) return;
            if (!scrub) {
              const el = document.createElement("div");
              el.className = "scrub-dot";
              scrub = new Marker({ element: el }).setLngLat(ll).addTo(map);
            } else scrub.setLngLat(ll);
          },
        );
        // Stage 5 Alpine default for dramatic Great St Bernard view
        if (String(stage.id) === "5") void applyTerrain(true);
      } else {
        map.flyTo({ center: [stage.lon, stage.lat], zoom: 11 });
      }
    } else {
      map.flyTo({ center: [stage.lon, stage.lat], zoom: 12 });
      document.querySelector(".elev-panel")?.setAttribute("hidden", "");
      document.querySelector(".stage-map-tools")?.setAttribute("hidden", "");
    }
  });

  void elevChart;
  void terrain3d;
}

boot().catch((err) => {
  console.error(err);
  const loading = document.querySelector("#stage-loading");
  if (loading) loading.textContent = "Could not load this stage.";
});
