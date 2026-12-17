#!/usr/bin/env node
/**
 * Apply official EAVF stage distances, move Cisa Pass + La Storta pins to
 * pilgrim hostels, and re-split waymarked tracks at those points.
 *
 * Usage: node scripts/apply-official-distances.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STAGES_PATH = join(ROOT, "public/data/stages.json");
const GEO_DIR = join(ROOT, "public/data/geojson");
const GPX_DIR = join(ROOT, "public/data/gpx");
const META_PATH = join(ROOT, "public/data/route-meta.json");
const ACC_PATH = join(ROOT, "public/data/accommodations.json");
const PROVENANCE_PATH = join(ROOT, "public/data/eavf-waypoint-provenance.json");

/** Official EAVF API lengths (km, 1 decimal) from lengthInMeters. */
const EAVF_KM = {
  1: 17.7,
  2: 16.7,
  3: 19.6,
  4: 14.3,
  5: 11.5,
  6: 14.9,
  7: 13.9,
  8: 27.7,
  9: 19.2,
  10: 14.8,
  11: 21.5,
  12: 20.2,
  13: 16.7,
  14: 29.2,
  15: 18.6,
  16: 14.2,
  17: 20.7,
  18: 24.6,
  19: 27.9,
  20: 16.1,
  21: 23.9,
  22: 31.7,
  23: 22.4,
  24: 34.0,
  25: 20.9,
  26: 19.2,
  27: 19.3,
  28: 32.2,
  29: 17.4,
  30: 28.6,
  31: 25.9,
  32: 26.1,
  33: 18.5,
  34: 29.0,
  35: 23.9,
  36: 13.4,
  37: 30.5,
  38: 20.6,
  39: 25.7,
  40: 26.2,
  41: 32.5,
  42: 23.6,
  43: 22.8,
  44: 16.5,
  45: 17.6,
  46: 14.3,
  47: 23.9,
  48: 23.8,
  49: 22.9,
  50: 19.4,
};

/** Stages whose listed km come from mapped track to/from hostel pins. */
const HOSTEL_STAGES = new Set(["26", "27", "49", "50"]);

const R = 6371000;

function haversineM(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const lat1 = toRad(a[0]);
  const lat2 = toRad(b[0]);
  const dLat = lat2 - lat1;
  const dLon = toRad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function round5(n) {
  return Math.round(Number(n) * 1e5) / 1e5;
}

function milesFromKm(km) {
  return round1(km * 0.621371);
}

function escapeXml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function writeGpx(path, name, coordsLatLon, elevs) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Via Francigena 2027" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${escapeXml(name)}</name></metadata>`,
    `<trk><name>${escapeXml(name)}</name><trkseg>`,
  ];
  for (let i = 0; i < coordsLatLon.length; i++) {
    const [lat, lon] = coordsLatLon[i];
    const ele = elevs?.[i] != null ? `<ele>${Number(elevs[i]).toFixed(1)}</ele>` : "";
    lines.push(`<trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}">${ele}</trkpt>`);
  }
  lines.push("</trkseg></trk></gpx>");
  writeFileSync(path, lines.join("\n"), "utf8");
}

function cumdistM(coordsLatLon) {
  const out = [0];
  for (let i = 1; i < coordsLatLon.length; i++) {
    out.push(out[i - 1] + haversineM(coordsLatLon[i - 1], coordsLatLon[i]));
  }
  return out;
}

function nearestIndex(coordsLatLon, point, from = 0, to = coordsLatLon.length - 1) {
  let bestI = from;
  let bestD = Infinity;
  const lo = Math.max(0, from);
  const hi = Math.min(coordsLatLon.length - 1, to);
  for (let i = lo; i <= hi; i++) {
    const d = haversineM(coordsLatLon[i], point);
    if (d < bestD) {
      bestD = d;
      bestI = i;
    }
  }
  return { index: bestI, distM: bestD };
}

function douglasPeucker(coordsLatLon, epsilonM) {
  if (coordsLatLon.length < 3) return coordsLatLon;

  function perpDist(p, a, b) {
    const lat0 = (((a[0] + b[0]) / 2) * Math.PI) / 180;
    const ax = a[1] * 111320 * Math.cos(lat0);
    const ay = a[0] * 110540;
    const bx = b[1] * 111320 * Math.cos(lat0);
    const by = b[0] * 110540;
    const px = p[1] * 111320 * Math.cos(lat0);
    const py = p[0] * 110540;
    const dx = bx - ax;
    const dy = by - ay;
    if (dx === 0 && dy === 0) return Math.hypot(px - ax, py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function simplify(pts) {
    if (pts.length < 3) return pts;
    const a = pts[0];
    const b = pts[pts.length - 1];
    let maxD = -1;
    let maxI = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = perpDist(pts[i], a, b);
      if (d > maxD) {
        maxD = d;
        maxI = i;
      }
    }
    if (maxD > epsilonM) {
      const left = simplify(pts.slice(0, maxI + 1));
      const right = simplify(pts.slice(maxI));
      return left.slice(0, -1).concat(right);
    }
    return [a, b];
  }

  return simplify(coordsLatLon);
}

function stitchFullTrack() {
  /** @type {{lat:number,lon:number,ele:number}[]} */
  const pts = [];
  for (let i = 1; i <= 50; i++) {
    const feat = JSON.parse(readFileSync(join(GEO_DIR, `stage-${i}.geojson`), "utf8"));
    const coords = feat.geometry.coordinates;
    const elevs = feat.properties.elevations || [];
    if (coords.length !== elevs.length) {
      throw new Error(`stage-${i}: coords/elevs length mismatch ${coords.length}/${elevs.length}`);
    }
    const start = i === 1 ? 0 : 1;
    for (let j = start; j < coords.length; j++) {
      pts.push({ lon: coords[j][0], lat: coords[j][1], ele: elevs[j] });
    }
  }
  return pts;
}

function lineFeature(coordsLonLat, elevs, props) {
  const latLon = coordsLonLat.map(([lon, lat]) => [lat, lon]);
  const dists = cumdistM(latLon);
  return {
    type: "Feature",
    properties: {
      ...props,
      distance_m: dists.length ? Math.round(dists[dists.length - 1] * 10) / 10 : 0,
      elevations: elevs.map((e) => Math.round(e * 10) / 10),
      distances_m: dists.map((d) => Math.round(d * 10) / 10),
    },
    geometry: { type: "LineString", coordinates: coordsLonLat },
  };
}

function overviewFeature(feat, stride = 2) {
  const props = Object.fromEntries(
    Object.entries(feat.properties || {}).filter(
      ([k]) => !["elevations", "distances_m", "distance_m"].includes(k),
    ),
  );
  let coords = [...(feat.geometry?.coordinates || [])];
  if (coords.length > 4 && stride > 1) {
    coords = [
      coords[0],
      ...coords.slice(stride, -1).filter((_, i) => i % stride === 0),
      coords[coords.length - 1],
    ];
  }
  return {
    type: "Feature",
    properties: props,
    geometry: { type: "LineString", coordinates: coords },
  };
}

function ascentDescent(elevs) {
  let up = 0;
  let down = 0;
  for (let i = 1; i < elevs.length; i++) {
    const d = elevs[i] - elevs[i - 1];
    if (d > 0) up += d;
    else down -= d;
  }
  return { ascent: Math.round(up), descent: Math.round(down) };
}

function findStay(acc, name) {
  const list = acc.accommodations || acc;
  const hit = list.find((a) => a.name === name);
  if (!hit || !Number.isFinite(hit.lat) || !Number.isFinite(hit.lon)) {
    throw new Error(`Missing accommodation coords for ${name}`);
  }
  return hit;
}

function main() {
  const stages = JSON.parse(readFileSync(STAGES_PATH, "utf8"));
  const acc = JSON.parse(readFileSync(ACC_PATH, "utf8"));
  const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, "utf8"));

  const cisaHostel = findStay(acc, "Ostello della Cisa");
  const laStortaHostel = findStay(acc, "Casa Nostra Signora");

  const officialCisa = {
    lat: provenance.towns["Cisa Pass"].lat,
    lon: provenance.towns["Cisa Pass"].lon,
  };
  const officialLaStorta = {
    lat: provenance.towns["La Storta"].lat,
    lon: provenance.towns["La Storta"].lon,
  };

  const hostelTowns = {
    "Cisa Pass": {
      lat: round5(cisaHostel.lat),
      lon: round5(cisaHostel.lon),
      stay_id: cisaHostel.id,
      stay_name: cisaHostel.name,
      official: officialCisa,
    },
    "La Storta": {
      lat: round5(laStortaHostel.lat),
      lon: round5(laStortaHostel.lon),
      stay_id: laStortaHostel.id,
      stay_name: laStortaHostel.name,
      official: officialLaStorta,
    },
  };

  // 1) Apply EAVF distances (hostel stages overwritten after resplit).
  for (const s of stages) {
    if (s.rest) continue;
    const id = Number(s.id);
    const km = EAVF_KM[id];
    if (km == null) throw new Error(`No EAVF km for stage ${s.id}`);
    s.distance = km;
    s.distanceMiles = milesFromKm(km);
  }

  // 2) Move shared town pins for Cisa Pass + La Storta to hostels.
  for (const s of stages) {
    for (const [town, pin] of Object.entries(hostelTowns)) {
      if (s.start === town) {
        s.lat = pin.lat;
        s.lon = pin.lon;
      }
      if (s.end === town) {
        s.endLat = pin.lat;
        s.endLon = pin.lon;
      }
    }
  }

  // Continuity
  const walking = stages.filter((s) => !s.rest);
  for (let i = 0; i < walking.length - 1; i++) {
    const a = walking[i];
    const b = walking[i + 1];
    if (a.endLat !== b.lat || a.endLon !== b.lon) {
      throw new Error(
        `Continuity break ${a.id}→${b.id}: end=(${a.endLat},${a.endLon}) start=(${b.lat},${b.lon})`,
      );
    }
  }

  // 3) Re-split all stage tracks from stitched waymarked geometry.
  const full = stitchFullTrack();
  const fullLatLon = full.map((p) => [p.lat, p.lon]);
  console.log(`Stitched full track: ${full.length} points`);

  const featuresOverview = [];
  const featuresMarkers = [];
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  meta.stages = {};
  meta.hostel_pins = {
    "Cisa Pass": {
      stay: cisaHostel.name,
      stay_id: cisaHostel.id,
      lat: hostelTowns["Cisa Pass"].lat,
      lon: hostelTowns["Cisa Pass"].lon,
      official_lat: officialCisa.lat,
      official_lon: officialCisa.lon,
    },
    "La Storta": {
      stay: laStortaHostel.name,
      stay_id: laStortaHostel.id,
      lat: hostelTowns["La Storta"].lat,
      lon: hostelTowns["La Storta"].lon,
      official_lat: officialLaStorta.lat,
      official_lon: officialLaStorta.lon,
    },
  };

  let fullRouteCoords = [];
  let fullElevs = [];
  let lastEnd = 0;
  const trackKmById = {};
  const snapById = {};

  for (const s of stages) {
    const sid = String(s.id);
    if (s.rest) {
      featuresMarkers.push({
        type: "Feature",
        properties: {
          id: sid,
          title: s.title,
          rest: true,
          date: s.date,
          difficulty: s.difficulty || "Rest",
        },
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      });
      continue;
    }

    const start = [s.lat, s.lon];
    const end = [s.endLat, s.endLon];
    let i0 = nearestIndex(fullLatLon, start, lastEnd, fullLatLon.length - 1).index;
    i0 = Math.max(i0, lastEnd);
    let { index: i1, distM: endDist } = nearestIndex(fullLatLon, end, i0 + 1, fullLatLon.length - 1);

    if (i1 <= i0) {
      let bestI = i0 + 2;
      let bestD = Infinity;
      for (let j = i0 + 1; j < Math.min(fullLatLon.length, i0 + 12000); j++) {
        const d = haversineM(fullLatLon[j], end);
        if (d < bestD) {
          bestD = d;
          bestI = j;
        }
      }
      i1 = Math.max(bestI, i0 + 2);
      endDist = bestD;
    }

    const seg = full.slice(i0, i1 + 1);
    if (seg.length < 3) {
      throw new Error(`Stage ${sid} segment too short: ${seg.length} pts (idx ${i0}-${i1})`);
    }

    const coordsLonLat = seg.map((p) => [p.lon, p.lat]);
    const elevs = seg.map((p) => p.ele);
    const latLon = seg.map((p) => [p.lat, p.lon]);
    const dists = cumdistM(latLon);
    const trackKm = dists[dists.length - 1] / 1000;
    trackKmById[sid] = trackKm;
    snapById[sid] = {
      start_snap_m: Math.round(haversineM(fullLatLon[i0], start)),
      end_snap_m: Math.round(endDist),
    };

    if (HOSTEL_STAGES.has(sid)) {
      s.distance = round1(trackKm);
      s.distanceMiles = milesFromKm(s.distance);
      const ad = ascentDescent(elevs);
      s.ascent = ad.ascent;
      s.descent = ad.descent;
    }

    const props = {
      id: sid,
      title: s.title,
      date: s.date,
      start: s.start,
      end: s.end,
      difficulty: s.difficulty,
      distance_km: s.distance,
      ascent: s.ascent,
      descent: s.descent,
      fallback: false,
    };
    const feat = lineFeature(coordsLonLat, elevs, props);
    writeFileSync(join(GEO_DIR, `stage-${sid}.geojson`), JSON.stringify(feat), "utf8");
    writeGpx(join(GPX_DIR, `stage-${sid}.gpx`), s.title, latLon, elevs);

    featuresOverview.push(feat);
    featuresMarkers.push({
      type: "Feature",
      properties: {
        id: sid,
        title: s.title,
        rest: false,
        date: s.date,
        difficulty: s.difficulty,
        distance_km: s.distance,
        end: s.end,
      },
      geometry: { type: "Point", coordinates: [s.lon, s.lat] },
    });

    if (sid === "50") {
      featuresMarkers.push({
        type: "Feature",
        properties: {
          id: "rome",
          title: "Rome — St Peter's",
          rest: false,
          date: s.date,
          difficulty: s.difficulty,
        },
        geometry: { type: "Point", coordinates: [s.endLon, s.endLat] },
      });
    }

    if (fullRouteCoords.length) {
      fullRouteCoords = fullRouteCoords.concat(coordsLonLat.slice(1));
      fullElevs = fullElevs.concat(elevs.slice(1));
    } else {
      fullRouteCoords = coordsLonLat.slice();
      fullElevs = elevs.slice();
    }

    meta.stages[sid] = {
      points: seg.length,
      track_km: Math.round(trackKm * 100) / 100,
      fallback: false,
      elev_min: Math.round(Math.min(...elevs) * 10) / 10,
      elev_max: Math.round(Math.max(...elevs) * 10) / 10,
      start_snap_m: snapById[sid].start_snap_m,
      end_snap_m: snapById[sid].end_snap_m,
    };

    console.log(
      `  stage ${sid}: pts=${seg.length} track=${trackKm.toFixed(2)}km listed=${s.distance} idx=${i0}-${i1} snap=${Math.round(endDist)}m`,
    );
    lastEnd = i1;
  }

  // Measure hostel ↔ official along stitched track for notes.
  function alongBetween(a, b) {
    const ia = nearestIndex(fullLatLon, [a.lat, a.lon]).index;
    const ib = nearestIndex(fullLatLon, [b.lat, b.lon]).index;
    const lo = Math.min(ia, ib);
    const hi = Math.max(ia, ib);
    const seg = fullLatLon.slice(lo, hi + 1);
    return cumdistM(seg)[seg.length - 1] / 1000;
  }

  const cisaOffsetKm = round1(
    alongBetween(hostelTowns["Cisa Pass"], { lat: officialCisa.lat, lon: officialCisa.lon }),
  );
  const laStortaOffsetKm = round1(
    alongBetween(hostelTowns["La Storta"], {
      lat: officialLaStorta.lat,
      lon: officialLaStorta.lon,
    }),
  );

  // Direction: hostel is before official along the pilgrimage (southbound).
  const cisaHostelAlong = nearestIndex(fullLatLon, [
    hostelTowns["Cisa Pass"].lat,
    hostelTowns["Cisa Pass"].lon,
  ]).index;
  const cisaOfficialAlong = nearestIndex(fullLatLon, [officialCisa.lat, officialCisa.lon]).index;
  const laHostelAlong = nearestIndex(fullLatLon, [
    hostelTowns["La Storta"].lat,
    hostelTowns["La Storta"].lon,
  ]).index;
  const laOfficialAlong = nearestIndex(fullLatLon, [
    officialLaStorta.lat,
    officialLaStorta.lon,
  ]).index;

  if (!(cisaHostelAlong < cisaOfficialAlong)) {
    throw new Error("Expected Ostello della Cisa before the official Cisa Pass along the route");
  }
  if (!(laHostelAlong < laOfficialAlong)) {
    throw new Error("Expected Casa Nostra Signora before the official La Storta point along the route");
  }

  const stage26 = stages.find((s) => s.id === "26");
  const stage27 = stages.find((s) => s.id === "27");
  const stage49 = stages.find((s) => s.id === "49");
  const stage50 = stages.find((s) => s.id === "50");

  stage26.notes = `The official stage ends at the Cisa Pass, ${cisaOffsetKm} km on.`;
  stage27.notes = `The official stage begins at the Cisa Pass, ${cisaOffsetKm} km on.`;
  stage49.notes = `The official stage ends at La Storta church, ${laStortaOffsetKm} km on.`;
  stage50.notes = `The official stage begins at La Storta church, ${laStortaOffsetKm} km on.`;

  meta.hostel_pins["Cisa Pass"].offset_km_along_route = cisaOffsetKm;
  meta.hostel_pins["Cisa Pass"].hostel_before_official = true;
  meta.hostel_pins["La Storta"].offset_km_along_route = laStortaOffsetKm;
  meta.hostel_pins["La Storta"].hostel_before_official = true;
  meta.hostel_pins["Cisa Pass"].stage_26_km = stage26.distance;
  meta.hostel_pins["Cisa Pass"].stage_27_km = stage27.distance;
  meta.hostel_pins["La Storta"].stage_49_km = stage49.distance;
  meta.hostel_pins["La Storta"].stage_50_km = stage50.distance;

  // Full route simplify
  const fullLatLonAll = fullRouteCoords.map(([lon, lat]) => [lat, lon]);
  const simp = douglasPeucker(fullLatLonAll, 20);
  const elevs2 = simp.map((ll) => {
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < fullLatLonAll.length; i++) {
      const d =
        (fullLatLonAll[i][0] - ll[0]) ** 2 + (fullLatLonAll[i][1] - ll[1]) ** 2;
      if (d < bd) {
        bd = d;
        bi = i;
      }
    }
    return fullElevs[bi];
  });
  const fullFeat = lineFeature(
    simp.map(([lat, lon]) => [lon, lat]),
    elevs2,
    { id: "full", title: "Via Francigena Aigle–Rome 2027" },
  );
  writeFileSync(join(GEO_DIR, "full-route.geojson"), JSON.stringify(fullFeat), "utf8");
  writeGpx(join(GPX_DIR, "full-route.gpx"), "Via Francigena Aigle–Rome 2027", simp, elevs2);

  writeFileSync(
    join(GEO_DIR, "stages-overview.geojson"),
    JSON.stringify({
      type: "FeatureCollection",
      features: featuresOverview.map((f) => overviewFeature(f, 2)),
    }),
    "utf8",
  );
  writeFileSync(
    join(GEO_DIR, "stage-markers.geojson"),
    JSON.stringify({ type: "FeatureCollection", features: featuresMarkers }),
    "utf8",
  );

  meta.full_track_km = Math.round((cumdistM(simp)[simp.length - 1] / 1000) * 10) / 10;
  meta.walking_stages = walking.length;
  meta.listed_total_km = round1(
    stages.filter((s) => !s.rest).reduce((n, s) => n + (Number(s.distance) || 0), 0),
  );
  meta.distance_source =
    "EAVF API lengthInMeters for stages 1–25,28–48; mapped waymarked track for hostel stages 26–27 and 49–50";
  writeFileSync(META_PATH, JSON.stringify(meta, null, 2), "utf8");

  // Provenance: record hostel pin overrides
  provenance.towns["Cisa Pass"] = {
    ...provenance.towns["Cisa Pass"],
    lat: hostelTowns["Cisa Pass"].lat,
    lon: hostelTowns["Cisa Pass"].lon,
    landmark: `${cisaHostel.name} (pilgrim hostel; official Passo della Cisa ${cisaOffsetKm} km on)`,
    pin_override: {
      type: "pilgrim_hostel",
      stay_id: cisaHostel.id,
      stay_name: cisaHostel.name,
      official_lat: officialCisa.lat,
      official_lon: officialCisa.lon,
      offset_km_along_route: cisaOffsetKm,
    },
  };
  provenance.towns["La Storta"] = {
    ...provenance.towns["La Storta"],
    lat: hostelTowns["La Storta"].lat,
    lon: hostelTowns["La Storta"].lon,
    landmark: `${laStortaHostel.name} (pilgrim hostel; official La Storta church ${laStortaOffsetKm} km on)`,
    pin_override: {
      type: "pilgrim_hostel",
      stay_id: laStortaHostel.id,
      stay_name: laStortaHostel.name,
      official_lat: officialLaStorta.lat,
      official_lon: officialLaStorta.lon,
      offset_km_along_route: laStortaOffsetKm,
    },
  };
  provenance.notes = [
    ...(provenance.notes || []),
    "2026-12-16: Cisa Pass and La Storta pins moved to Ostello della Cisa and Casa Nostra Signora; stages 26/27 and 49/50 use mapped track distances.",
    "Listed distances for other stages updated to EAVF API lengthInMeters (Swiss VFS-055…059 decimals).",
  ];
  writeFileSync(PROVENANCE_PATH, JSON.stringify(provenance, null, 2), "utf8");

  writeFileSync(STAGES_PATH, JSON.stringify(stages), "utf8");

  const total = meta.listed_total_km;
  console.log("\nHostel offsets:");
  console.log(`  Cisa Pass: hostel → official ${cisaOffsetKm} km on`);
  console.log(`  La Storta: hostel → official ${laStortaOffsetKm} km on`);
  console.log(`Stage 26 ${stage26.distance} km — ${stage26.notes}`);
  console.log(`Stage 27 ${stage27.distance} km — ${stage27.notes}`);
  console.log(`Stage 49 ${stage49.distance} km — ${stage49.notes}`);
  console.log(`Stage 50 ${stage50.distance} km — ${stage50.notes}`);
  console.log(`Listed route total: ${total} km`);
}

main();
