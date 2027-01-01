import "../styles/base.css";
import "../styles/follow.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatLongDate, formatShortDate, getStages } from "../lib/stages";
import { nonWalkingLabel } from "../lib/stage-kind";
import { WALK_END_ISO, WALK_START_ISO } from "../lib/site-config";
import { dataUrl } from "../lib/paths";
import { destroyAllMaps } from "../runtime/map-registry";
import type { ViewModule, ViewContext } from "../spa/types";
import type { Stage } from "../lib/types";
import { followTemplate } from "./templates/follow";

let mapDestroy: (() => void) | null = null;
let abort: AbortController | null = null;

/** UTC calendar YYYY-MM-DD for "today" (or override via ?date= for QA). */
function calendarTodayISO(params: URLSearchParams): string {
  const override = params.get("date");
  if (override && /^\d{4}-\d{2}-\d{2}$/.test(override)) return override;
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function daysUntil(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T12:00:00Z`);
  const b = Date.parse(`${toIso}T12:00:00Z`);
  return Math.ceil((b - a) / 86_400_000);
}

function stageForDate(stages: Stage[], iso: string): Stage | undefined {
  return stages.find((s) => s.date === iso);
}

export const followView: ViewModule = {
  id: "follow",
  title: "Follow the walk | Via Francigena 2027",
  bodyClass: "follow-page-body",
  template: followTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    const signal = abort.signal;
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const crumb = root.querySelector("#follow-breadcrumb");
    if (crumb && !crumb.querySelector(".breadcrumbs")) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Follow the walk" },
      ]);
    }

    const today = calendarTodayISO(ctx.params);
    const banner = root.querySelector<HTMLElement>("#follow-banner");
    const detail = root.querySelector<HTMLElement>("#follow-detail");
    const stages = await getStages();
    if (signal.aborted) return;

    let focusStage: Stage | undefined;
    if (today < WALK_START_ISO) {
      const n = daysUntil(today, WALK_START_ISO);
      if (banner) banner.textContent = `Starts 29 May 2027`;
      if (detail) {
        detail.textContent =
          n === 1
            ? `1 day until the walk begins in Aigle (${formatLongDate(WALK_START_ISO)}).`
            : `${n} days until the walk begins in Aigle (${formatLongDate(WALK_START_ISO)}).`;
      }
      focusStage = stages[0];
    } else if (today > WALK_END_ISO) {
      if (banner) banner.textContent = `Rome · 27 July 2027`;
      if (detail) {
        detail.textContent = `The stage calendar ended on ${formatLongDate(WALK_END_ISO)}.`;
      }
      focusStage = stages[stages.length - 1];
    } else {
      focusStage = stageForDate(stages, today) || stages.find((s) => s.date >= today);
      if (banner && focusStage) {
        const label = focusStage.rest
          ? focusStage.title
          : `Stage ${focusStage.id}: ${focusStage.start} → ${focusStage.end}`;
        banner.textContent = `${formatShortDate(today)} · ${label}`;
      }
      if (detail && focusStage) {
        detail.innerHTML = focusStage.rest
          ? `${nonWalkingLabel(focusStage)} in <strong>${focusStage.end}</strong>. <a href="./stage.html?id=${encodeURIComponent(String(focusStage.id))}">Stage page →</a>`
          : `${focusStage.distance} km. <a href="./stage.html?id=${encodeURIComponent(String(focusStage.id))}">Stage page →</a>`;
      }
    }

    const mapEl = root.querySelector<HTMLElement>("#follow-map");
    const loading = root.querySelector<HTMLElement>("#follow-map-loading");
    if (!mapEl) return;
    if (loading) {
      loading.hidden = false;
      loading.textContent = "Loading map…";
    }

    try {
      // Kick the overview GeoJSON fetch before map-app / style load so Chrome
      // `--virtual-time-budget` (timers advance without waiting on network) still
      // has FeatureCollection bytes ready when addRouteLayers runs.
      const overviewUrl = dataUrl("data/geojson/stages-overview.geojson");
      const overviewFetch = fetch(overviewUrl, { signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`overview ${res.status}`);
          return (await res.json()) as GeoJSON.FeatureCollection;
        })
        .catch(() => null);

      const mapApp = await import("../lib/map-app");
      if (signal.aborted) return;
      // Two-phase boot (desktop VT / swiftshader):
      // 1) Overview zoom so GeoJSON can ingest without competing with high-z tiles.
      // 2) jumpTo the focus camera, then wait for paint again + kick setData so the
      //    route line reappears (marker-only after jumpTo was the #48 live failure).
      // DEM stays gated at zoom ≥ 8, so pre-walk z7.2 never arms terrarium mid-wait.
      let focusCenter: [number, number] | null = null;
      let focusZoom = 5.5;
      let markerTitle = "";
      if (focusStage && today >= WALK_START_ISO && today <= WALK_END_ISO) {
        focusCenter = [focusStage.lon, focusStage.lat];
        focusZoom = 9.2;
        markerTitle = "Where Fr Nicholas is today";
      } else if (focusStage && today < WALK_START_ISO) {
        focusCenter = [focusStage.lon, focusStage.lat];
        focusZoom = 7.2;
        markerTitle = "Walk starts here (Aigle)";
      } else if (focusStage) {
        focusCenter = [focusStage.lon, focusStage.lat];
        focusZoom = 7.2;
        markerTitle = "End of the stage calendar";
      }

      const map = mapApp.createMap(mapEl, "editorial", {
        center: [10.2, 44.2],
        zoom: 5.5,
      });
      mapDestroy = () => {
        map.remove();
        mapDestroy = null;
      };
      try {
        mapApp.resizeMapSoon(map);
      } catch {
        try {
          map.resize();
        } catch {
          /* continue */
        }
      }
      await mapApp.whenStyleReady(map);
      if (signal.aborted) {
        mapDestroy?.();
        return;
      }
      try {
        mapApp.resizeMapSoon(map);
      } catch {
        try {
          map.resize();
        } catch {
          /* continue */
        }
      }
      const overviewData = (await overviewFetch) || overviewUrl;
      const overview = await mapApp.addRouteLayers(map, overviewData);
      if (signal.aborted) {
        mapDestroy?.();
        return;
      }

      // Never jumpTo / place the DOM marker until the route source has painted.
      // Under Chrome `--virtual-time-budget` a premature jump left marker-only on
      // a faint NE2 plate (desktop 1440) while mobile sometimes still finished.
      let painted = await mapApp.waitForRoutePaint(map, 16000);
      if (signal.aborted) {
        mapDestroy?.();
        return;
      }
      if (!painted) {
        console.warn("Follow map: route GeoJSON did not paint at overview");
        if (loading) {
          loading.hidden = false;
          loading.textContent = "Map could not be loaded.";
        }
        return;
      }

      if (focusStage && markerTitle && focusCenter) {
        const el = document.createElement("div");
        el.className = "follow-today-marker";
        el.title = markerTitle;
        el.setAttribute("aria-hidden", "true");
        new mapApp.Marker({ element: el, anchor: "center" })
          .setLngLat([focusStage.lon, focusStage.lat])
          .addTo(map);
        map.jumpTo({ center: focusCenter, zoom: focusZoom });
        painted = (await mapApp.waitForRoutePaint(map, 16000)) || painted;
      } else if (overview) {
        mapApp.fitToCollection(map, overview, 48, false);
        painted = (await mapApp.waitForRoutePaint(map, 16000)) || painted;
      }

      // Soft-start hillshade only after the settled camera still has route ink.
      mapApp.scheduleTerrariumHillshade(map);
      if (signal.aborted) {
        mapDestroy?.();
        return;
      }
      if (!painted) {
        console.warn("Follow map: route GeoJSON lost after camera move");
      }
      try {
        mapApp.resizeMapSoon(map);
      } catch {
        /* mid-teardown */
      }
      try {
        map.triggerRepaint?.();
      } catch {
        /* ignore */
      }
      if (loading) loading.hidden = painted;
      // Mirror waitForRoutePaint's dataset onto the Follow host for QA screenshots.
      mapEl.dataset.routePaint = painted ? "ready" : "failed";
      if (painted) {
        mapEl.dataset.mapIdle = "1";
      }
    } catch (err) {
      console.error("Follow map failed", err);
      mapEl.dataset.routePaint = "failed";
      if (loading) {
        loading.hidden = false;
        loading.textContent = "Map could not be loaded.";
      }
    }
  },
  unmount() {
    abort?.abort();
    abort = null;
    mapDestroy?.();
    mapDestroy = null;
    destroyAllMaps();
  },
};
