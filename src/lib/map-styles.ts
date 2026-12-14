import type { StyleSpecification } from "maplibre-gl";
import parchmentStyle from "./basemaps/vf-parchment.json";

/**
 * Southwark-harmonised muted editorial basemap.
 * OpenFreeMap Positron vector tiles (no API key), restyled to a warm parchment
 * wash with town/river labels, Natural Earth shaded relief (overzoomed past
 * source z6), and 2D terrarium hillshade from z6+ so region zooms (e.g. Aosta
 * ~z10) keep land relief after NE2 alone would look like empty parchment.
 */
export function editorialStyle(): StyleSpecification {
  // Clone so MapLibre mutations never poison the module singleton.
  return structuredClone(parchmentStyle) as StyleSpecification;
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
