import {
  Map as MapLibreMap,
  Marker,
  LngLatBounds,
  Popup,
  setWorkerUrl,
  type GeoJSONSource,
  type LngLatBoundsLike,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  editorialStyle,
  topoStyle,
  ROUTE_COLOR,
  ROUTE_HALO,
} from "./map-styles";
import type { Stage } from "./types";

// Bundle MapLibre's worker so Vite/relative-base deploys resolve it correctly
setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-csp-worker.js", import.meta.url).href);

export type BasemapId = "editorial" | "topo";

export function createMap(
  container: HTMLElement,
  basemap: BasemapId = "editorial",
): MapLibreMap {
  return new MapLibreMap({
    container,
    style: basemap === "topo" ? topoStyle() : editorialStyle(),
    center: [10.2, 44.2],
    zoom: 5.5,
    attributionControl: { compact: true },
    cooperativeGestures: true,
  });
}

export function setBasemap(map: MapLibreMap, basemap: BasemapId): void {
  const center = map.getCenter();
  const zoom = map.getZoom();
  const bearing = map.getBearing();
  const pitch = map.getPitch();
  map.setStyle(basemap === "topo" ? topoStyle() : editorialStyle());
  map.once("style.load", () => {
    map.jumpTo({ center, zoom, bearing, pitch });
  });
}

export async function addRouteLayers(
  map: MapLibreMap,
  geojsonUrl = "./data/geojson/stages-overview.geojson",
): Promise<GeoJSON.FeatureCollection> {
  const res = await fetch(geojsonUrl);
  const data = (await res.json()) as GeoJSON.FeatureCollection;

  if (map.getSource("vf-route")) {
    (map.getSource("vf-route") as GeoJSONSource).setData(data);
  } else {
    map.addSource("vf-route", { type: "geojson", data });
    map.addLayer({
      id: "vf-route-halo",
      type: "line",
      source: "vf-route",
      paint: {
        "line-color": ROUTE_HALO,
        "line-width": 7,
        "line-opacity": 0.55,
      },
      layout: { "line-join": "round", "line-cap": "round" },
    });
    map.addLayer({
      id: "vf-route-line",
      type: "line",
      source: "vf-route",
      paint: {
        "line-color": ROUTE_COLOR,
        "line-width": 3.5,
        "line-opacity": 0.95,
      },
      layout: { "line-join": "round", "line-cap": "round" },
    });
  }
  return data;
}

export async function addSingleStageTrack(
  map: MapLibreMap,
  stageId: string,
): Promise<GeoJSON.Feature | null> {
  const url = `./data/geojson/stage-${stageId}.geojson`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const feature = (await res.json()) as GeoJSON.Feature;

  const fc: GeoJSON.FeatureCollection = {
    type: "FeatureCollection",
    features: [feature],
  };

  if (map.getSource("vf-stage")) {
    (map.getSource("vf-stage") as GeoJSONSource).setData(fc);
  } else {
    map.addSource("vf-stage", { type: "geojson", data: fc });
    map.addLayer({
      id: "vf-stage-halo",
      type: "line",
      source: "vf-stage",
      paint: { "line-color": ROUTE_HALO, "line-width": 8, "line-opacity": 0.55 },
      layout: { "line-join": "round", "line-cap": "round" },
    });
    map.addLayer({
      id: "vf-stage-line",
      type: "line",
      source: "vf-stage",
      paint: { "line-color": ROUTE_COLOR, "line-width": 4 },
      layout: { "line-join": "round", "line-cap": "round" },
    });
  }
  return feature;
}

export function fitToFeature(map: MapLibreMap, feature: GeoJSON.Feature, pad = 48): void {
  const bounds = new LngLatBounds();
  const geom = feature.geometry;
  if (geom.type === "LineString") {
    for (const c of geom.coordinates) bounds.extend(c as [number, number]);
  } else if (geom.type === "Point") {
    bounds.extend(geom.coordinates as [number, number]);
  }
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds as LngLatBoundsLike, { padding: pad, maxZoom: 13, duration: 600 });
  }
}

export function fitToCollection(map: MapLibreMap, fc: GeoJSON.FeatureCollection, pad = 40): void {
  const bounds = new LngLatBounds();
  for (const f of fc.features) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === "LineString") {
      for (const c of g.coordinates) bounds.extend(c as [number, number]);
    } else if (g.type === "Point") {
      bounds.extend(g.coordinates as [number, number]);
    }
  }
  if (!bounds.isEmpty()) {
    map.fitBounds(bounds as LngLatBoundsLike, { padding: pad, duration: 700 });
  }
}

export function createStageMarker(
  stage: Stage,
  onClick?: (stage: Stage) => void,
): Marker {
  const el = document.createElement("button");
  el.type = "button";
  el.className = `vf-marker${stage.rest ? " is-rest" : ""}`;
  el.setAttribute("aria-label", `${stage.title}, ${stage.date}`);
  el.innerHTML = `<span class="vf-marker__pin">${stage.rest ? "R" : stage.id}</span>`;
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick?.(stage);
  });

  return new Marker({ element: el, anchor: "center" }).setLngLat([
    stage.lon,
    stage.lat,
  ]);
}

export function highlightStageLine(map: MapLibreMap, stageId: string | null): void {
  if (!map.getLayer("vf-route-line")) return;
  if (!stageId) {
    map.setPaintProperty("vf-route-line", "line-opacity", 0.95);
    map.setPaintProperty("vf-route-line", "line-width", 3.5);
    if (map.getLayer("vf-route-halo")) {
      map.setPaintProperty("vf-route-halo", "line-opacity", 0.55);
    }
    return;
  }
  map.setPaintProperty("vf-route-line", "line-opacity", [
    "case",
    ["==", ["get", "id"], stageId],
    1,
    0.25,
  ]);
  map.setPaintProperty("vf-route-line", "line-width", [
    "case",
    ["==", ["get", "id"], stageId],
    5.5,
    2.5,
  ]);
}

export function pointAlongTrack(
  feature: GeoJSON.Feature,
  distanceKm: number,
): [number, number] | null {
  const props = feature.properties || {};
  const distances = (props.distances_m as number[]) || [];
  const geom = feature.geometry;
  if (geom.type !== "LineString" || !distances.length) return null;
  const target = distanceKm * 1000;
  let i = 0;
  while (i < distances.length - 1 && distances[i] < target) i += 1;
  const coords = geom.coordinates;
  const idx = Math.min(i, coords.length - 1);
  const c = coords[idx];
  return [c[0], c[1]];
}

export function enableLocate(map: MapLibreMap, button: HTMLButtonElement): void {
  button.addEventListener("click", () => {
    if (!navigator.geolocation) {
      button.textContent = "!";
      button.title = "Geolocation not available";
      return;
    }
    button.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { longitude, latitude } = pos.coords;
        map.flyTo({ center: [longitude, latitude], zoom: 12 });
        new Marker({ color: "#1a2433" })
          .setLngLat([longitude, latitude])
          .setPopup(new Popup().setText("Your location"))
          .addTo(map);
        button.disabled = false;
      },
      () => {
        button.disabled = false;
        button.title = "Could not get location";
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });
}
