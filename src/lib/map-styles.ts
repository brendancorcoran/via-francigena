import type { StyleSpecification } from "maplibre-gl";

/**
 * Sanctorum-inspired muted warm editorial basemap.
 * Esri World Light Gray (no API key) with MapLibre raster paint to quiet labels
 * so burgundy/gold route markers read clearly.
 */
export function editorialStyle(): StyleSpecification {
  return {
    version: 8,
    name: "VF Editorial",
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    sources: {
      esriGray: {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        attribution:
          'Tiles © <a href="https://www.esri.com/">Esri</a> — source: Esri, TomTom, Garmin, FAO, NOAA, USGS',
        maxzoom: 16,
      },
      esriRef: {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        attribution: "",
        maxzoom: 16,
      },
    },
    layers: [
      {
        id: "esri-gray",
        type: "raster",
        source: "esriGray",
        paint: {
          "raster-saturation": -0.35,
          "raster-contrast": -0.08,
          "raster-brightness-min": 0.28,
          "raster-brightness-max": 1,
          "raster-opacity": 1,
        },
      },
      {
        id: "esri-ref",
        type: "raster",
        source: "esriRef",
        paint: {
          "raster-saturation": -0.55,
          "raster-opacity": 0.55,
        },
      },
    ],
  };
}

/** Outdoor / topographic hiking basemap (OpenTopoMap). */
export function topoStyle(): StyleSpecification {
  return {
    version: 8,
    name: "VF Topo",
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    sources: {
      openTopo: {
        type: "raster",
        tiles: [
          "https://a.tile.opentopomap.org/{z}/{x}/{y}.png",
          "https://b.tile.opentopomap.org/{z}/{x}/{y}.png",
          "https://c.tile.opentopomap.org/{z}/{x}/{y}.png",
        ],
        tileSize: 256,
        attribution:
          '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
        maxzoom: 17,
      },
    },
    layers: [
      {
        id: "opentopo",
        type: "raster",
        source: "openTopo",
        paint: {
          "raster-opacity": 1,
        },
      },
    ],
  };
}

export const ROUTE_COLOR = "#6b2030";
export const ROUTE_HALO = "#c9a227";
export const MARKER_FILL = "#6b2030";
export const MARKER_STROKE = "#c9a227";
export const HIGHLIGHT = "#8a2f3b";
