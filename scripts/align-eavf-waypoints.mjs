#!/usr/bin/env node
/**
 * Align stage start/end coordinates to official EAVF (viefrancigene.org) waypoints,
 * then re-split OSM-derived stage tracks at the nearest vertices while preserving
 * existing SRTM elevations.
 *
 * Primary sources (do not invent coordinates):
 * - EAVF map API: https://www.viefrancigene.org/api/website/map/tracks?trackType=1&language=it
 * - Per-stage GPX from Azure blob URLs in track details
 * - SwitzerlandMobility Route 70 stages 6–10 (Swiss cross-check)
 *
 * Usage: node scripts/align-eavf-waypoints.mjs
 */
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STAGES_PATH = join(ROOT, "public/data/stages.json");
const GEO_DIR = join(ROOT, "public/data/geojson");
const GPX_DIR = join(ROOT, "public/data/gpx");
const META_PATH = join(ROOT, "public/data/route-meta.json");
const PROVENANCE_PATH = join(ROOT, "public/data/eavf-waypoint-provenance.json");
const SOURCE_WAYPOINTS = "/tmp/eavf-waypoints/waypoints.json";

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

function round5(n) {
  return Math.round(Number(n) * 1e5) / 1e5;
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

/** Map our itinerary town names → EAVF waypoint list names. */
const TOWN_TO_EAVF = {
  Aigle: "Aigle",
  "St-Maurice": "Saint-Maurice",
  "St Maurice": "Saint-Maurice",
  Martigny: "Martigny",
  Orsières: "Orsières",
  "Bourg-Saint-Pierre": "Bourg-Saint-Pierre",
  "Col du Grand-Saint-Bernard": "Colle del Gran San Bernardo / Col du Grand-Saint-Bernard",
  Echevennoz: "Echevennoz",
  Aosta: "Aosta",
  Châtillon: "Châtillon",
  Verrès: "Verrès",
  "Pont-Saint-Martin": "Pont-Saint-Martin",
  Ivrea: "Ivrea",
  Viverone: "Viverone",
  Santhià: "Santhià",
  Vercelli: "Vercelli",
  Robbio: "Robbio",
  Mortara: "Mortara",
  Garlasco: "Garlasco",
  Pavia: "Pavia",
  "Santa Cristina e Bissone": "Santa Cristina",
  "Orio Litta": "Orio Litta",
  Piacenza: "Piacenza",
  "Fiorenzuola d'Arda": "Fiorenzuola",
  Fidenza: "Fidenza",
  "Fornovo di Taro": "Fornovo",
  Cassio: "Cassio",
  "Cisa Pass": "Passo della Cisa",
  Pontremoli: "Pontremoli",
  Aulla: "Aulla",
  Sarzana: "Sarzana",
  Massa: "Massa",
  Camaiore: "Camaiore",
  Lucca: "Lucca",
  Altopascio: "Altopascio",
  "San Miniato": "San Miniato",
  "Gambassi Terme": "Gambassi Terme",
  "San Gimignano": "San Gimignano",
  Monteriggioni: "Monteriggioni",
  Siena: "Siena",
  "Ponte d'Arbia": "Ponte d'Arbia",
  "San Quirico d'Orcia": "San Quirico d'Orcia",
  Radicofani: "Radicofani",
  Acquapendente: "Acquapendente",
  Bolsena: "Bolsena",
  Montefiascone: "Montefiascone",
  Viterbo: "Viterbo",
  Vetralla: "Vetralla",
  Sutri: "Sutri",
  "Campagnano di Roma": "Campagnano di Roma",
  "La Storta": "La Storta",
  Rome: "Roma",
};

function loadEavfIndex(raw) {
  const byName = new Map();
  for (const wp of raw) {
    byName.set(wp.name, wp);
  }
  // Prefer the hospice / Swiss-side Col point as the single shared GSB waypoint.
  // Drop the near-duplicate Italian-side start (≈5 m away).
  return byName;
}

function lookupTown(byName, town) {
  const key = TOWN_TO_EAVF[town];
  if (!key) throw new Error(`No EAVF mapping for town: ${town}`);
  const wp = byName.get(key);
  if (!wp) throw new Error(`Missing EAVF waypoint for key: ${key} (town ${town})`);
  return {
    lat: round5(wp.lat),
    lon: round5(wp.lon),
    name: wp.name,
    landmark: wp.landmark_note || wp.name,
    source_url: wp.source_url,
    source_type: wp.source_type,
    switzerlandmobility: wp.switzerlandmobility || null,
  };
}

function stitchFullTrack() {
  /** @type {{lat:number,lon:number,ele:number}[]} */
  const pts = [];
  for (let i = 1; i <= 50; i++) {
    const feat = JSON.parse(readFileSync(join(GEO_DIR, `stage-${i}.geojson`), "utf8"));
    const coords = feat.geometry.coordinates; // [lon,lat]
    const elevs = feat.properties.elevations || [];
    if (coords.length !== elevs.length) {
      throw new Error(`stage-${i}: coords/elevs length mismatch ${coords.length}/${elevs.length}`);
    }
    const start = i === 1 ? 0 : 1; // skip duplicate junction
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
    coords = [coords[0], ...coords.slice(stride, -1).filter((_, i) => i % stride === 0), coords[coords.length - 1]];
  }
  return {
    type: "Feature",
    properties: props,
    geometry: { type: "LineString", coordinates: coords },
  };
}

function main() {
  if (!existsSync(SOURCE_WAYPOINTS)) {
    console.error(`Missing ${SOURCE_WAYPOINTS}`);
    process.exit(1);
  }

  const eavfRaw = JSON.parse(readFileSync(SOURCE_WAYPOINTS, "utf8"));
  const byName = loadEavfIndex(eavfRaw);
  const stages = JSON.parse(readFileSync(STAGES_PATH, "utf8"));
  const oldStages = structuredClone(stages);

  /** @type {Record<string, any>} */
  const townCoords = {};
  const provenanceTowns = {};

  // Collect unique towns from walking stages in order
  for (const s of stages) {
    if (s.rest) continue;
    for (const town of [s.start, s.end]) {
      if (townCoords[town]) continue;
      const wp = lookupTown(byName, town);
      townCoords[town] = { lat: wp.lat, lon: wp.lon };
      provenanceTowns[town] = {
        lat: wp.lat,
        lon: wp.lon,
        eavf_name: wp.name,
        landmark: wp.landmark,
        source_url: wp.source_url,
        source_type: wp.source_type,
        switzerlandmobility: wp.switzerlandmobility,
      };
    }
  }

  const moves = [];
  for (const s of stages) {
    const start = townCoords[s.start];
    const end = townCoords[s.end];
    if (!start || !end) throw new Error(`Missing coords for stage ${s.id}`);

    const old = {
      lat: s.lat,
      lon: s.lon,
      endLat: s.endLat,
      endLon: s.endLon,
    };

    s.lat = start.lat;
    s.lon = start.lon;
    s.endLat = end.lat;
    s.endLon = end.lon;

    const startShift = haversineM([old.lat, old.lon], [s.lat, s.lon]);
    const endShift = haversineM([old.endLat, old.endLon], [s.endLat, s.endLon]);
    if (startShift > 100 || endShift > 100) {
      moves.push({
        id: s.id,
        title: s.title,
        start_shift_m: Math.round(startShift),
        end_shift_m: Math.round(endShift),
        old_start: [old.lat, old.lon],
        new_start: [s.lat, s.lon],
        old_end: [old.endLat, old.endLon],
        new_end: [s.endLat, s.endLon],
        start_landmark: provenanceTowns[s.start]?.landmark,
        end_landmark: provenanceTowns[s.end]?.landmark,
        start_source: provenanceTowns[s.start]?.source_url,
        end_source: provenanceTowns[s.end]?.source_url,
      });
    }
  }

  // Continuity check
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
  for (const s of stages) {
    if (!s.rest) continue;
    const c = townCoords[s.start];
    if (!c) throw new Error(`Rest day ${s.id} town ${s.start} missing`);
    s.lat = c.lat;
    s.lon = c.lon;
    s.endLat = c.lat;
    s.endLon = c.lon;
  }

  // Non-1:1 notes (itinerary towns that are aliases / custom labels vs EAVF names)
  const nonOneToOne = [
    {
      our_town: "Santa Cristina e Bissone",
      eavf_name: "Santa Cristina",
      note: "Same EAVF stage endpoint; our itinerary uses the full comune name.",
    },
    {
      our_town: "Fiorenzuola d'Arda",
      eavf_name: "Fiorenzuola",
      note: "EAVF short name maps 1:1 to Fiorenzuola d'Arda stage end.",
    },
    {
      our_town: "Fornovo di Taro",
      eavf_name: "Fornovo",
      note: "EAVF short name; landmark Fornovo Duomo.",
    },
    {
      our_town: "Cisa Pass",
      eavf_name: "Passo della Cisa",
      note: "English label in our itinerary; official EAVF Passo della Cisa.",
    },
    {
      our_town: "Rome",
      eavf_name: "Roma",
      note: "End landmark Piazza San Pietro (St Peter's Square).",
    },
    {
      our_town: "St-Maurice",
      eavf_name: "Saint-Maurice",
      note: "Swiss stage end from EAVF VFS-055 / SwitzerlandMobility route 70 stage 6.",
    },
  ];

  writeFileSync(STAGES_PATH, JSON.stringify(stages), "utf8");

  // Backup provenance into repo
  mkdirSync(dirname(PROVENANCE_PATH), { recursive: true });
  const provenance = {
    generated_at: new Date().toISOString(),
    sources: {
      eavf_tracks_api:
        "https://www.viefrancigene.org/api/website/map/tracks?trackType=1&language=it",
      eavf_track_details: "https://www.viefrancigene.org/api/website/map/tracks/{trackId}",
      eavf_poi_api: "https://www.viefrancigene.org/api/website/map/poi?language=it",
      switzerlandmobility_route70: "https://schweizmobil.ch/en/hiking-in-switzerland/route-70",
      switzerlandmobility_geobuf:
        "https://schweizmobil.ch/api/4/route_or_segment/hike/70/{6..10}.geobuf",
    },
    notes: [
      "Coordinates taken from official EAVF GPX first/last trackpoints (and matching GeoJSON), not invented.",
      "Swiss Aigle→Col stages use EAVF VFS-055…059, cross-checked with SwitzerlandMobility Route 70 stages 6–10.",
      "Italian stages use EAVF VFI-060…104 (tappa 01–45).",
      "Col du Grand-Saint-Bernard uses the shared hospice/pass point (~5 m from Italian-side stage-1 start).",
      "Stage tracks remain OSM-derived geometry; only split points move to nearest OSM vertices.",
    ],
    non_one_to_one: nonOneToOne,
    towns: provenanceTowns,
    moves_gt_100m: moves,
  };
  writeFileSync(PROVENANCE_PATH, JSON.stringify(provenance, null, 2), "utf8");
  // Keep a copy of raw waypoints next to provenance for audit
  copyFileSync(SOURCE_WAYPOINTS, join(ROOT, "public/data/eavf-waypoints-raw.json"));

  // Re-split tracks from stitched high-res OSM geometry + elevations
  const full = stitchFullTrack();
  const fullLatLon = full.map((p) => [p.lat, p.lon]);
  console.log(`Stitched full track: ${full.length} points`);

  const featuresOverview = [];
  const featuresMarkers = [];
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  meta.stages = {};
  meta.waypoint_source = "EAVF official GPX/API + SwitzerlandMobility Route 70 cross-check";
  meta.eavf_provenance = "public/data/eavf-waypoint-provenance.json";

  let fullRouteCoords = [];
  let fullElevs = [];
  let lastEnd = 0;
  const weakSnaps = [];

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
      // Forward search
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

    if (endDist > 2500) weakSnaps.push({ id: sid, endDistM: Math.round(endDist) });

    const seg = full.slice(i0, i1 + 1);
    if (seg.length < 3) {
      throw new Error(`Stage ${sid} segment too short: ${seg.length} pts (idx ${i0}-${i1})`);
    }

    const coordsLonLat = seg.map((p) => [p.lon, p.lat]);
    const elevs = seg.map((p) => p.ele);
    const latLon = seg.map((p) => [p.lat, p.lon]);
    const trackKm = cumdistM(latLon)[latLon.length - 1] / 1000;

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
      start_snap_m: Math.round(haversineM(fullLatLon[i0], start)),
      end_snap_m: Math.round(endDist),
    };

    console.log(
      `  stage ${sid}: pts=${seg.length} track=${trackKm.toFixed(1)}km idx=${i0}-${i1} snap=${Math.round(endDist)}m`,
    );
    lastEnd = i1;
  }

  // Full route: mild simplify (~20 m) with elev nearest-neighbour remap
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
  writeGpx(
    join(GPX_DIR, "full-route.gpx"),
    "Via Francigena Aigle–Rome 2027",
    simp,
    elevs2,
  );

  const overviewFc = {
    type: "FeatureCollection",
    features: featuresOverview.map((f) => overviewFeature(f, 2)),
  };
  writeFileSync(join(GEO_DIR, "stages-overview.geojson"), JSON.stringify(overviewFc), "utf8");
  writeFileSync(
    join(GEO_DIR, "stage-markers.geojson"),
    JSON.stringify({ type: "FeatureCollection", features: featuresMarkers }),
    "utf8",
  );

  meta.weak_snaps = weakSnaps;
  meta.fallbacks = [];
  meta.walking_stages = walking.length;
  meta.full_track_km =
    Math.round((cumdistM(simp)[simp.length - 1] / 1000) * 10) / 10;
  const s5 = meta.stages["5"] || {};
  meta.stage5_check = {
    track_km: s5.track_km,
    elev_min: s5.elev_min,
    elev_max: s5.elev_max,
    follows_pass: Boolean(s5.elev_max && s5.elev_max > 2000),
    fallback: s5.fallback,
  };
  writeFileSync(META_PATH, JSON.stringify(meta, null, 2), "utf8");

  // Duplicate / divergence scan on stage lines
  let dupStages = [];
  for (const feat of featuresOverview) {
    const coords = feat.geometry.coordinates;
    const seen = new Set();
    let dups = 0;
    for (const c of coords) {
      const key = `${c[0].toFixed(6)},${c[1].toFixed(6)}`;
      if (seen.has(key)) dups += 1;
      seen.add(key);
    }
    if (dups > 0) dupStages.push(`${feat.properties.id}:${dups}`);
  }

  console.log("\nStage 5 check:", JSON.stringify(meta.stage5_check, null, 2));
  console.log(`Moves >100m: ${moves.length}`);
  console.log(`Weak snaps: ${weakSnaps.length}`);
  console.log(`Duplicate vertex stages: ${dupStages.length ? dupStages.join(", ") : "none"}`);
  console.log(`Old→new stages written; provenance → ${PROVENANCE_PATH}`);

  // Summary shift table for PR
  writeFileSync(
    join(ROOT, "public/data/eavf-moves-gt-100m.json"),
    JSON.stringify({ count: moves.length, moves, non_one_to_one: nonOneToOne }, null, 2),
    "utf8",
  );

  // Sanity vs old expected distances: warn if track < 45% of listed distance
  for (const s of walking) {
    const m = meta.stages[String(s.id)];
    const expected = Number(s.distance) || 0;
    if (expected > 5 && m.track_km < expected * 0.45) {
      console.warn(`WARNING short track stage ${s.id}: ${m.track_km}km vs expected ${expected}km`);
    }
  }

  void oldStages;
}

main();
