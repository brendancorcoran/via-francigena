import { Map as MapLibreMap, type StyleSpecification } from "maplibre-gl";

const TERRARIUM =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

/** Crisp outdoor basemap for Alpine 3D — Esri World Topo (no API key). */
export function alpineStyle(): StyleSpecification {
  return {
    version: 8,
    name: "VF Alpine",
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    sources: {
      topo: {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        attribution: "Tiles © Esri — Esri, TomTom, Garmin, FAO, NOAA, USGS",
        maxzoom: 18,
      },
    },
    layers: [
      {
        id: "esri-topo",
        type: "raster",
        source: "topo",
        paint: {
          "raster-saturation": -0.12,
          "raster-contrast": 0.08,
          "raster-opacity": 1,
        },
      },
    ],
  };
}

export function enableTerrain(map: MapLibreMap, exaggeration = 1.4): boolean {
  try {
    if (!map.getSource("terrarium")) {
      map.addSource("terrarium", {
        type: "raster-dem",
        tiles: [TERRARIUM],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 15,
        attribution: "AWS Terrain Tiles (Terrarium)",
      });
    }
    if (!map.getLayer("hillshade")) {
      const before = map.getLayer("vf-slope")
        ? "vf-slope"
        : map.getLayer("vf-route-halo")
          ? "vf-route-halo"
          : map.getLayer("vf-stage-halo")
            ? "vf-stage-halo"
            : undefined;
      map.addLayer(
        {
          id: "hillshade",
          type: "hillshade",
          source: "terrarium",
          paint: {
            "hillshade-exaggeration": 0.5,
            "hillshade-shadow-color": "#1b263b",
            "hillshade-highlight-color": "#f8f9fa",
            "hillshade-accent-color": "#415a77",
          },
        },
        before,
      );
    }
    map.setTerrain({ source: "terrarium", exaggeration });
    return true;
  } catch (err) {
    console.warn("Terrain unavailable (offline or unsupported):", err);
    return false;
  }
}

export function disableTerrain(map: MapLibreMap): void {
  try {
    map.setTerrain(null);
    if (map.getLayer("hillshade")) map.removeLayer("hillshade");
  } catch {
    /* ignore */
  }
}

export async function setTerrainMode(map: MapLibreMap, enabled: boolean): Promise<void> {
  if (enabled) {
    const ok = enableTerrain(map);
    if (ok) {
      map.easeTo({ pitch: 60, bearing: map.getBearing() || -25, duration: 900 });
    }
  } else {
    disableTerrain(map);
    map.easeTo({ pitch: 0, bearing: 0, duration: 700 });
  }
}
