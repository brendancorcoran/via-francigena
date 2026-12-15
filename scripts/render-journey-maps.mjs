#!/usr/bin/env node
/**
 * Pre-render static journey maps (overview + 8 regions) with the same
 * OpenFreeMap parchment basemap the Route page uses.
 *
 * Output: public/images/journey/maps/{overview,region-*}.{jpg,webp} + manifest.json
 * Requires Playwright Chromium and network access to tiles.openfreemap.org.
 *
 * Run: node scripts/render-journey-maps.mjs
 */
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  statSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public/images/journey/maps");
const stylePath = join(root, "src/lib/basemaps/vf-parchment.json");

const REGIONS = [
  { id: "switzerland", name: "Switzerland", accent: "#97b4d3", stageIds: ["1", "2", "3", "4", "5"] },
  { id: "aosta", name: "Aosta Valley", accent: "#b49b65", stageIds: ["6", "7", "8", "9", "10"] },
  { id: "piedmont", name: "Piedmont", accent: "#54999d", stageIds: ["11", "12", "13", "14", "15"] },
  { id: "lombardy", name: "Lombardy", accent: "#a86753", stageIds: ["16", "17", "18", "19", "20"] },
  { id: "emilia", name: "Emilia-Romagna", accent: "#37718a", stageIds: ["21", "22", "23", "24", "25", "26"] },
  { id: "liguria", name: "Liguria", accent: "#824249", stageIds: ["27", "28", "29", "30"] },
  {
    id: "tuscany",
    name: "Tuscany",
    accent: "#305228",
    stageIds: ["31", "32", "33", "34", "35", "36", "37", "38", "39", "40", "41"],
  },
  { id: "lazio", name: "Lazio", accent: "#55253f", stageIds: ["42", "43", "44", "45", "46", "47", "48", "49", "50"] },
];

const OVERVIEW_TOWNS = [
  { name: "Aigle", lon: 6.97005, lat: 46.31791 },
  { name: "Aosta", lon: 7.31749, lat: 45.738 },
  { name: "Pavia", lon: 9.15433, lat: 45.18332 },
  { name: "Lucca", lon: 10.50224, lat: 43.84282 },
  { name: "Siena", lon: 11.33201, lat: 43.31841 },
  { name: "Rome", lon: 12.45741, lat: 41.90236 },
];

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function haversineM(a, b) {
  const r = 6371000;
  const toR = Math.PI / 180;
  const lat1 = a[1] * toR;
  const lat2 = b[1] * toR;
  const dLat = (b[1] - a[1]) * toR;
  const dLon = (b[0] - a[0]) * toR;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

function slopeSegments(coords, elevs, sampleEvery = 2) {
  const features = [];
  const n = Math.min(coords.length, elevs.length);
  for (let i = 0; i < n - 1; i += sampleEvery) {
    const j = Math.min(n - 1, i + sampleEvery);
    const a = coords[i];
    const b = coords[j];
    const e0 = elevs[i];
    const e1 = elevs[j];
    if (!a || !b || !Number.isFinite(e0) || !Number.isFinite(e1)) continue;
    const dist = haversineM(a, b);
    if (dist < 2) continue;
    const slope = ((e1 - e0) / dist) * 100;
    features.push({
      type: "Feature",
      properties: { slope: Math.round(Math.abs(slope) * 10) / 10 },
      geometry: { type: "LineString", coordinates: [a, b] },
    });
  }
  return { type: "FeatureCollection", features };
}

function loadStage(id) {
  const path = join(root, `public/data/geojson/stage-${id}.geojson`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function boundsOf(features) {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const f of features) {
    for (const c of f.geometry?.coordinates || []) {
      minX = Math.min(minX, c[0]);
      maxX = Math.max(maxX, c[0]);
      minY = Math.min(minY, c[1]);
      maxY = Math.max(maxY, c[1]);
    }
  }
  return [
    [minX, minY],
    [maxX, maxY],
  ];
}

function townLabelsForRegion(stages, stageIds) {
  const set = new Set(stageIds);
  const towns = [];
  const seen = new Set();
  for (const s of stages) {
    if (!set.has(String(s.id)) || s.rest) continue;
    for (const [name, lon, lat] of [
      [s.start, s.lon, s.lat],
      [s.end, s.endLon, s.endLat],
    ]) {
      const key = String(name).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      towns.push({ name, lon, lat });
    }
  }
  // Prefer destination towns + first start; keep denser lists trimmed
  if (towns.length > 10) {
    const first = towns[0];
    const rest = towns.slice(1).filter((_, i) => i % 2 === 0);
    return [first, ...rest].slice(0, 10);
  }
  return towns;
}

function buildPayload() {
  const stages = JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
  const style = JSON.parse(readFileSync(stylePath, "utf8"));
  const maps = [];

  // Overview — region-coloured thick lines (not slope)
  const overviewFeats = [];
  const overviewLabels = OVERVIEW_TOWNS;
  for (const region of REGIONS) {
    for (const id of region.stageIds) {
      const feat = loadStage(id);
      if (!feat) continue;
      const coords = feat.geometry?.coordinates || [];
      if (coords.length < 2) continue;
      overviewFeats.push({
        type: "Feature",
        properties: { accent: region.accent, id },
        geometry: {
          type: "LineString",
          coordinates: coords.filter((_, i) => i % 3 === 0 || i === coords.length - 1),
        },
      });
    }
  }
  maps.push({
    id: "overview",
    title: "Via Francigena overview",
    width: 800,
    height: 1000,
    mode: "region",
    padding: 36,
    lineWidth: 5.5,
    features: overviewFeats,
    markers: [],
    labels: overviewLabels,
    bounds: boundsOf(overviewFeats),
  });

  for (const region of REGIONS) {
    const slopeFeats = [];
    const markers = [];
    const stageFeats = [];
    for (const id of region.stageIds) {
      const feat = loadStage(id);
      if (!feat) continue;
      stageFeats.push(feat);
      const coords = feat.geometry?.coordinates || [];
      const elevs = feat.properties?.elevations || [];
      const segs = slopeSegments(coords, elevs, 2);
      slopeFeats.push(...segs.features);
      if (coords.length) {
        const mid = coords[Math.floor(coords.length / 2)];
        markers.push({ id, lon: mid[0], lat: mid[1] });
      }
    }
    const tall =
      region.id === "switzerland" ||
      region.id === "aosta" ||
      region.id === "piedmont" ||
      region.id === "lazio";
    maps.push({
      id: `region-${region.id}`,
      title: `${region.name} stages`,
      width: tall ? 720 : 880,
      height: tall ? 900 : 560,
      mode: "slope",
      padding: 40,
      lineWidth: 7.5,
      features: slopeFeats,
      markers,
      labels: townLabelsForRegion(stages, region.stageIds),
      bounds: boundsOf(stageFeats),
      accent: region.accent,
    });
  }

  return { style, maps };
}

function mime(path) {
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".json": "application/json",
      ".png": "image/png",
      ".svg": "image/svg+xml",
      ".woff2": "font/woff2",
      ".map": "application/json",
    }[extname(path)] || "application/octet-stream"
  );
}

function startServer() {
  const maplibreDist = join(root, "node_modules/maplibre-gl/dist");
  const payload = buildPayload();
  const payloadPath = join(root, "scripts/.cache/journey-map-payload.json");
  ensureDir(dirname(payloadPath));
  writeFileSync(payloadPath, JSON.stringify(payload));

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/payload.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(readFileSync(payloadPath));
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(RENDER_HTML);
      return;
    }
    if (url.pathname.startsWith("/maplibre/")) {
      const file = join(maplibreDist, url.pathname.slice("/maplibre/".length));
      if (!existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": mime(file) });
      res.end(readFileSync(file));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port, maps: payload.maps });
    });
  });
}

const RENDER_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="/maplibre/maplibre-gl.css" />
  <style>
    html, body { margin: 0; background: #f3ecdf; }
    #frame { position: relative; overflow: hidden; background: #f3ecdf; }
    #map { position: absolute; inset: 0; }
    .mk {
      width: 32px; height: 32px; border-radius: 50%;
      background: #faf6ee; border: 2.5px solid #062038;
      color: #062038; font: 700 14px/27px Nunito, system-ui, sans-serif;
      text-align: center; box-shadow: 0 1px 4px rgba(0,0,0,.3);
    }
  </style>
</head>
<body>
  <div id="frame"><div id="map"></div></div>
  <script src="/maplibre/maplibre-gl.js"></script>
  <script>
    window.__vfMaps = {};
    window.__vfError = null;
    async function renderOne(spec) {
      const frame = document.getElementById('frame');
      const host = document.getElementById('map');
      host.innerHTML = '';
      frame.style.width = spec.width + 'px';
      frame.style.height = spec.height + 'px';
      const map = new maplibregl.Map({
        container: host,
        style: window.__vfStyle,
        interactive: false,
        attributionControl: false,
        preserveDrawingBuffer: true,
        fadeDuration: 0,
        pitchWithRotate: false,
      });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('style timeout ' + spec.id)), 45000);
        map.once('load', () => { clearTimeout(t); resolve(); });
        map.once('error', (e) => { clearTimeout(t); reject(e.error || e); });
      });
      const fc = { type: 'FeatureCollection', features: spec.features };
      map.addSource('route', { type: 'geojson', data: fc });
      if (spec.mode === 'slope') {
        map.addLayer({
          id: 'route-halo',
          type: 'line',
          source: 'route',
          paint: {
            'line-color': '#faf6ee',
            'line-width': spec.lineWidth + 3,
            'line-opacity': 0.9,
          },
          layout: { 'line-cap': 'round', 'line-join': 'round' },
        });
        map.addLayer({
          id: 'route-line',
          type: 'line',
          source: 'route',
          paint: {
            'line-color': [
              'interpolate', ['linear'], ['get', 'slope'],
              0, '#1b4332',
              3, '#2d6a4f',
              6, '#f4a261',
              9, '#e76f51',
              13, '#9b2226',
            ],
            'line-width': spec.lineWidth,
            'line-opacity': 1,
          },
          layout: { 'line-cap': 'round', 'line-join': 'round' },
        });
      } else {
        map.addLayer({
          id: 'route-halo',
          type: 'line',
          source: 'route',
          paint: {
            'line-color': '#faf6ee',
            'line-width': spec.lineWidth + 3,
            'line-opacity': 0.95,
          },
          layout: { 'line-cap': 'round', 'line-join': 'round' },
        });
        map.addLayer({
          id: 'route-line',
          type: 'line',
          source: 'route',
          paint: {
            'line-color': ['get', 'accent'],
            'line-width': spec.lineWidth,
            'line-opacity': 1,
          },
          layout: { 'line-cap': 'round', 'line-join': 'round' },
        });
      }
      const markers = [];
      for (const m of spec.markers || []) {
        const el = document.createElement('div');
        el.className = 'mk';
        el.textContent = m.id;
        markers.push(new maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat([m.lon, m.lat])
          .addTo(map));
      }
      if (spec.labels?.length) {
        map.addSource('towns', {
          type: 'geojson',
          data: {
            type: 'FeatureCollection',
            features: spec.labels.map((t) => ({
              type: 'Feature',
              properties: { name: t.name },
              geometry: { type: 'Point', coordinates: [t.lon, t.lat] },
            })),
          },
        });
        map.addLayer({
          id: 'town-labels',
          type: 'symbol',
          source: 'towns',
          layout: {
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Bold'],
            'text-size': spec.id === 'overview' ? 14 : 13,
            'text-offset': [0, 1.1],
            'text-anchor': 'top',
            'text-max-width': 8,
            'text-optional': true,
          },
          paint: {
            'text-color': '#062038',
            'text-halo-color': 'rgba(250, 246, 238, 0.95)',
            'text-halo-width': 1.6,
          },
        });
      }
      const b = spec.bounds;
      map.fitBounds(b, { padding: spec.padding, animate: false, maxZoom: 12.5 });
      map.resize();
      await new Promise((resolve) => {
        const done = () => {
          if (map.areTilesLoaded()) {
            map.off('idle', done);
            resolve();
          }
        };
        map.on('idle', done);
        setTimeout(resolve, 20000);
      });
      // Extra settle for late labels / tiles
      await new Promise((r) => setTimeout(r, 600));
      // Keep HTML markers on screen — parent screenshots #frame (canvas alone omits them)
      window.__vfActiveMap = map;
      window.__vfActiveMarkers = markers;
      return true;
    }
    window.renderMap = async (spec) => {
      try {
        if (window.__vfActiveMap) {
          for (const mk of window.__vfActiveMarkers || []) mk.remove();
          window.__vfActiveMap.remove();
          window.__vfActiveMap = null;
          window.__vfActiveMarkers = null;
        }
        await renderOne(spec);
        return true;
      } catch (e) {
        window.__vfError = String(e && e.message ? e.message : e);
        return false;
      }
    };
    (async () => {
      const payload = await fetch('/payload.json').then((r) => r.json());
      window.__vfStyle = payload.style;
      window.__vfReady = true;
    })();
  </script>
</body>
</html>`;

function encodeWebp(pngPath, webpPath) {
  const r = spawnSync(
    "ffmpeg",
    ["-y", "-i", pngPath, "-c:v", "libwebp", "-quality", "82", webpPath],
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    console.warn("webp encode failed", webpPath, r.stderr?.slice(0, 160));
  }
}

/** Keep raster under the sitewide 300KB dist/images budget (JPEG fallback). */
function encodeJpgUnderBudget(pngPath, jpgPath, maxBytes = 300 * 1024) {
  for (const q of [5, 6, 8, 10, 12]) {
    const r = spawnSync(
      "ffmpeg",
      ["-y", "-i", pngPath, "-q:v", String(q), jpgPath],
      { encoding: "utf8" },
    );
    if (r.status !== 0) {
      console.warn("jpg encode failed", jpgPath, r.stderr?.slice(0, 160));
      return false;
    }
    if (statSync(jpgPath).size <= maxBytes) return true;
  }
  return existsSync(jpgPath);
}

function writeManifest(entries) {
  const path = join(outDir, "manifest.json");
  writeFileSync(path, JSON.stringify({ generated: new Date().toISOString().slice(0, 10), maps: entries }, null, 2));
}

async function main() {
  ensureDir(outDir);
  const { server, port, maps } = await startServer();
  console.log(`journey map render server on :${port}`);

  const browser = await chromium.launch({
    headless: true,
    args: ["--use-gl=angle", "--use-angle=swiftshader", "--ignore-gpu-blocklist"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(60000);
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__vfReady === true, null, { timeout: 30000 });

  const manifest = [];
  for (const spec of maps) {
    process.stdout.write(`rendering ${spec.id} (${spec.width}×${spec.height})… `);
    await page.setViewportSize({ width: spec.width, height: spec.height });
    const ok = await page.evaluate(async (s) => window.renderMap(s), spec);
    if (!ok) {
      const err = await page.evaluate(() => window.__vfError);
      throw new Error(`render failed for ${spec.id}: ${err}`);
    }
    const rawPng = join(outDir, `${spec.id}.raw.png`);
    // Screenshot the framed map so HTML stage-number markers are included
    await page.locator("#frame").screenshot({ path: rawPng, type: "png" });
    const jpgPath = join(outDir, `${spec.id}.jpg`);
    const webpPath = join(outDir, `${spec.id}.webp`);
    encodeJpgUnderBudget(rawPng, jpgPath);
    encodeWebp(rawPng, webpPath);
    // Drop raw PNG — JPEG/WebP stay under the 300KB image budget
    try {
      unlinkSync(rawPng);
    } catch {
      /* ignore */
    }
    const bytes = existsSync(jpgPath) ? statSync(jpgPath).size : 0;
    console.log(`jpg ${(bytes / 1024).toFixed(0)} KB`);
    manifest.push({
      id: spec.id,
      jpg: `images/journey/maps/${spec.id}.jpg`,
      webp: `images/journey/maps/${spec.id}.webp`,
      width: spec.width,
      height: spec.height,
    });
  }
  // Cleanup last map
  await page.evaluate(() => {
    if (window.__vfActiveMap) {
      for (const mk of window.__vfActiveMarkers || []) mk.remove();
      window.__vfActiveMap.remove();
    }
  });

  writeManifest(manifest);
  await browser.close();
  server.close();
  console.log(`wrote ${manifest.length} maps → ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
