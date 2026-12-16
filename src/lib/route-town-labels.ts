/**
 * Stage-end town labels on the Route map — zoom-driven, MapLibre collision.
 * Keep this module free of a static map-app import so MapLibre stays lazy.
 */
import type { Map as MapLibreMap, GeoJSONSource } from "maplibre-gl";
import type { Stage } from "./types";

export const TOWN_LABELS_SOURCE = "vf-town-labels";
export const TOWN_LABELS_LAYER = "vf-town-labels";

/** Shown from roughly region zoom up; hidden at whole-route overview.
 *  Large regions (e.g. Tuscany) fit near ~7.05 — keep the floor just under that. */
export const TOWN_LABELS_MIN_ZOOM = 6.9;

const PLACE_LABEL_LAYERS = [
  "label_other",
  "label_village",
  "label_town",
  "label_city",
  "place_other",
  "place_village",
  "place_town",
  "place_city",
];

function mapStyleAlive(map: MapLibreMap | null | undefined): boolean {
  try {
    return Boolean(map && map.getStyle?.());
  } catch {
    return false;
  }
}

function mapHasLayer(map: MapLibreMap, id: string): boolean {
  try {
    if (!mapStyleAlive(map)) return false;
    return Boolean(map.getLayer(id));
  } catch {
    return false;
  }
}

function firstLabelLayerId(map: MapLibreMap): string | undefined {
  for (const id of PLACE_LABEL_LAYERS) {
    if (mapHasLayer(map, id)) return id;
  }
  try {
    return map
      .getStyle?.()
      ?.layers?.find(
        (l) =>
          l.type === "symbol" &&
          typeof l.id === "string" &&
          !l.id.startsWith("vf-"),
      )?.id;
  } catch {
    return undefined;
  }
}

/** Soften basemap place labels so stage town names read first. */
export function lightenBasemapPlaceLabels(map: MapLibreMap): void {
  if (!mapStyleAlive(map)) return;
  for (const id of PLACE_LABEL_LAYERS) {
    if (!mapHasLayer(map, id)) continue;
    try {
      map.setPaintProperty(id, "text-opacity", 0.55);
      map.setPaintProperty(id, "text-halo-opacity", 0.45);
    } catch {
      /* layer paint keys vary by style */
    }
  }
}

/**
 * GeoJSON points at each walking stage end, labelled with `stage.end`.
 */
export function ensureTownLabelsLayer(map: MapLibreMap, stages: Stage[]): void {
  if (!mapStyleAlive(map)) return;
  const features = stages
    .filter((s) => !s.rest && Number.isFinite(s.endLon) && Number.isFinite(s.endLat) && s.end)
    .map((s) => ({
      type: "Feature" as const,
      properties: {
        id: String(s.id),
        name: s.end,
      },
      geometry: {
        type: "Point" as const,
        coordinates: [s.endLon, s.endLat],
      },
    }));

  const fc: GeoJSON.FeatureCollection = { type: "FeatureCollection", features };

  try {
    const existing = map.getSource(TOWN_LABELS_SOURCE) as GeoJSONSource | undefined;
    if (existing) {
      existing.setData(fc);
    } else {
      map.addSource(TOWN_LABELS_SOURCE, { type: "geojson", data: fc });
    }
  } catch {
    return;
  }

  if (mapHasLayer(map, TOWN_LABELS_LAYER)) return;

  const beforeId = firstLabelLayerId(map);
  try {
    map.addLayer(
      {
        id: TOWN_LABELS_LAYER,
        type: "symbol",
        source: TOWN_LABELS_SOURCE,
        minzoom: TOWN_LABELS_MIN_ZOOM,
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 12.5,
          "text-offset": [0, 1.15],
          "text-anchor": "top",
          "text-max-width": 10,
          "text-allow-overlap": false,
          "text-ignore-placement": false,
          "symbol-sort-key": ["to-number", ["get", "id"]],
        },
        paint: {
          "text-color": "#062038",
          "text-halo-color": "#f4efe4",
          "text-halo-width": 1.6,
          "text-halo-blur": 0.2,
        },
      },
      beforeId,
    );
  } catch (err) {
    console.warn("Town labels layer failed", err);
  }
}

export function removeTownLabelsLayer(map: MapLibreMap | null): void {
  if (!map || !mapStyleAlive(map)) return;
  try {
    if (mapHasLayer(map, TOWN_LABELS_LAYER)) map.removeLayer(TOWN_LABELS_LAYER);
  } catch {
    /* ignore */
  }
  try {
    if (map.getSource(TOWN_LABELS_SOURCE)) map.removeSource(TOWN_LABELS_SOURCE);
  } catch {
    /* ignore */
  }
}
