#!/usr/bin/env node
/**
 * Build a static hero route SVG from stages-overview.geojson + CHE/ITA outlines.
 * Output: public/images/hero-route.svg
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "public/images/hero-route.svg");

const WIDTH = 640;
const HEIGHT = 720;
const PAD = { top: 40, right: 36, bottom: 44, left: 56 };

const overview = JSON.parse(
  readFileSync(join(root, "public/data/geojson/stages-overview.geojson"), "utf8"),
);
const outlines = JSON.parse(
  readFileSync(join(root, "public/data/geojson/che-ita-outline.geojson"), "utf8"),
);

/** @type {[number, number][]} */
const routePts = [];
for (const f of overview.features) {
  const coords = f.geometry?.coordinates;
  if (!coords?.length) continue;
  for (const c of coords) routePts.push([c[0], c[1]]);
}

const STRIDE = 4;
const decimated = routePts.filter((_, i) => i % STRIDE === 0 || i === routePts.length - 1);

const markers = [
  { id: "aigle", label: "Aigle", lon: 6.97005, lat: 46.31791, anchor: "left" },
  { id: "gsb", label: "Great St Bernard", lon: 7.17063, lat: 45.86896, anchor: "left" },
  { id: "lucca", label: "Lucca", lon: 10.50224, lat: 43.84282, anchor: "right" },
  { id: "siena", label: "Siena", lon: 11.33201, lat: 43.31841, anchor: "right" },
  { id: "rome", label: "Rome", lon: 12.45741, lat: 41.90236, anchor: "right" },
];

/** Keep mainland only — drop Sicily/Sardinia so the route fills the frame. */
function mainlandRing(geom) {
  if (geom.type === "Polygon") return geom.coordinates[0];
  if (geom.type !== "MultiPolygon") return null;
  let best = null;
  let bestLen = 0;
  for (const poly of geom.coordinates) {
    const ring = poly[0];
    if (ring?.length > bestLen) {
      bestLen = ring.length;
      best = ring;
    }
  }
  return best;
}

const landRings = outlines.features.map((f) => mainlandRing(f.geometry)).filter(Boolean);

/** @type {[number, number][]} */
const allLonLat = [
  ...decimated,
  ...markers.map((m) => /** @type {[number, number]} */ ([m.lon, m.lat])),
  ...landRings.flatMap((ring) => ring.map((c) => /** @type {[number, number]} */ ([c[0], c[1]]))),
];

let minLon = Infinity;
let maxLon = -Infinity;
let minLat = Infinity;
let maxLat = -Infinity;
for (const [lon, lat] of allLonLat) {
  if (lon < minLon) minLon = lon;
  if (lon > maxLon) maxLon = lon;
  if (lat < minLat) minLat = lat;
  if (lat > maxLat) maxLat = lat;
}

const lonPad = (maxLon - minLon) * 0.05;
const latPad = (maxLat - minLat) * 0.035;
minLon -= lonPad;
maxLon += lonPad;
minLat -= latPad;
maxLat += latPad;

const midLatRad = ((minLat + maxLat) / 2) * (Math.PI / 180);
const cosMid = Math.cos(midLatRad);
const lonSpan = (maxLon - minLon) * cosMid;
const latSpan = maxLat - minLat;
const plotW = WIDTH - PAD.left - PAD.right;
const plotH = HEIGHT - PAD.top - PAD.bottom;
const scale = Math.min(plotW / lonSpan, plotH / latSpan);
const usedW = lonSpan * scale;
const usedH = latSpan * scale;
const ox = PAD.left + (plotW - usedW) / 2;
const oy = PAD.top + (plotH - usedH) / 2;

function project(lon, lat) {
  const x = ox + (lon - minLon) * cosMid * scale;
  const y = oy + (maxLat - lat) * scale;
  return [x, y];
}

function pathFromLonLats(pts, close = true) {
  if (!pts?.length) return "";
  const projected = pts.map(([lon, lat]) => project(lon, lat));
  let d = `M${projected[0][0].toFixed(1)} ${projected[0][1].toFixed(1)}`;
  for (let i = 1; i < projected.length; i++) {
    d += `L${projected[i][0].toFixed(1)} ${projected[i][1].toFixed(1)}`;
  }
  if (close) d += "Z";
  return d;
}

const landPaths = landRings.map((ring) => pathFromLonLats(ring, true)).filter(Boolean);
const routePath = pathFromLonLats(decimated, false);

function escapeXml(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const labelEls = markers
  .map((m) => {
    const [x, y] = project(m.lon, m.lat);
    const isEndpoint = m.id === "aigle" || m.id === "rome";
    const r = isEndpoint ? 5.5 : 3.8;
    const dx = m.anchor === "left" ? -(r + 8) : r + 8;
    const anchor = m.anchor === "left" ? "end" : "start";
    const labelY =
      m.id === "gsb" ? y - 6 : m.id === "lucca" ? y - 2 : m.id === "siena" ? y + 10 : y + 1;
    return `
    <g class="marker marker--${escapeXml(m.id)}">
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="#c7ad73" stroke="#08131d" stroke-width="1.5"/>
      <text x="${(x + dx).toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="${anchor}" dominant-baseline="middle"
        fill="#faf6ee" font-family="Georgia, 'Times New Roman', serif" font-size="${isEndpoint ? 15 : 12.5}"
        font-weight="${isEndpoint ? 600 : 400}">${escapeXml(m.label)}</text>
    </g>`;
  })
  .join("");

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="hero-route-title hero-route-desc">
  <title id="hero-route-title">Via Francigena route from Aigle to Rome</title>
  <desc id="hero-route-desc">Static map outline of Switzerland and Italy with the pilgrimage route line from Aigle through the Great St Bernard Pass, Lucca and Siena to Rome.</desc>
  <defs>
    <linearGradient id="landGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2a4d66"/>
      <stop offset="100%" stop-color="#1a3a52"/>
    </linearGradient>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="transparent"/>
  <g fill="url(#landGrad)" fill-opacity="0.95" stroke="#3d6480" stroke-width="1.1" stroke-linejoin="round">
    ${landPaths.map((d) => `<path d="${d}"/>`).join("\n    ")}
  </g>
  <path d="${routePath}" fill="none" stroke="#08131d" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.5"/>
  <path d="${routePath}" fill="none" stroke="#d4bc82" stroke-width="3.1" stroke-linecap="round" stroke-linejoin="round"/>
  ${labelEls}
</svg>
`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, svg);
console.log(`Wrote ${outPath} (${Buffer.byteLength(svg)} bytes, ${decimated.length} route pts)`);
