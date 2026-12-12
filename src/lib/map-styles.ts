import type { StyleSpecification } from "maplibre-gl";

/**
 * Southwark-harmonised muted editorial basemap.
 * Esri World Light Gray (no API key) with MapLibre raster paint to quiet labels
 * so navy/gold route markers read clearly.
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
        attribution: "Tiles © Esri — Esri, TomTom, Garmin, FAO, NOAA, USGS",
        maxzoom: 16,
      },
      // Country / sea / region / town labels over the quiet grey base.
      esriGrayRef: {
        type: "raster",
        tiles: [
          "https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        attribution: "Labels © Esri",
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
        id: "esri-gray-ref",
        type: "raster",
        source: "esriGrayRef",
        paint: {
          "raster-opacity": 0.92,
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
        attribution: "© OpenStreetMap © OpenTopoMap (CC-BY-SA)",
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

export const ROUTE_COLOR = "#062038";
export const ROUTE_HALO = "#c7ad73";
export const MARKER_FILL = "#062038";
export const MARKER_STROKE = "#c7ad73";
export const HIGHLIGHT = "#7b6432";
