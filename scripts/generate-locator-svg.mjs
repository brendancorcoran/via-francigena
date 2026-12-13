#!/usr/bin/env node
/**
 * Build a static "where in the world" Western Europe locator SVG.
 * Output: public/images/via-locator.svg
 *
 * - Faint historic Via Francigena (Canterbury → Rome) as a dotted line
 * - Bold gold Aigle → Rome stretch (this pilgrimage)
 * - Public-domain Natural Earth 110m country outlines (simplified)
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "public/images/via-locator.svg");

const WIDTH = 720;
const HEIGHT = 780;
const PAD = { top: 28, right: 36, bottom: 36, left: 36 };

const outlines = JSON.parse(
  readFileSync(join(root, "public/data/geojson/western-europe-outline.geojson"), "utf8"),
);
const overview = JSON.parse(
  readFileSync(join(root, "public/data/geojson/stages-overview.geojson"), "utf8"),
);

/** Historic VF major waypoints (lon, lat). */
const historic = [
  { name: "Canterbury", lon: 1.0815, lat: 51.279 },
  { name: "Calais", lon: 1.8587, lat: 50.9513 },
  { name: "Arras", lon: 2.7772, lat: 50.291 },
  { name: "Reims", lon: 4.0317, lat: 49.2583 },
  { name: "Besançon", lon: 6.0244, lat: 47.2378 },
  { name: "Lausanne", lon: 6.6323, lat: 46.5197 },
  { name: "Aigle", lon: 6.97005, lat: 46.31791 },
  { name: "Great St Bernard", lon: 7.17063, lat: 45.86896 },
  { name: "Aosta", lon: 7.3206, lat: 45.737 },
  { name: "Vercelli", lon: 8.42311, lat: 45.32556 },
  { name: "Pavia", lon: 9.1582, lat: 45.1847 },
  { name: "Fidenza", lon: 10.0616, lat: 44.8639 },
  { name: "Lucca", lon: 10.50224, lat: 43.84282 },
  { name: "Siena", lon: 11.33201, lat: 43.31841 },
  { name: "Viterbo", lon: 12.1067, lat: 42.4174 },
  { name: "Rome", lon: 12.45741, lat: 41.90236 },
];

const labels = [
  { name: "Canterbury", lon: 1.0815, lat: 51.279, anchor: "left", dx: -10, dy: -2 },
  { name: "Aigle", lon: 6.97005, lat: 46.31791, anchor: "right", dx: 12, dy: -8 },
  { name: "Rome", lon: 12.45741, lat: 41.90236, anchor: "left", dx: -12, dy: 10 },
];

/** Prefer largest polygon (mainland / Great Britain). */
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

const FOCUS = new Set(["United Kingdom", "France", "Switzerland", "Italy"]);

const land = outlines.features
  .map((f) => {
    const ring = mainlandRing(f.geometry);
    if (!ring) return null;
    return { name: f.properties.name, focus: FOCUS.has(f.properties.name), ring };
  })
  .filter(Boolean);

/** Walking stretch from overview GeoJSON. */
const walkPts = [];
for (const f of overview.features) {
  for (const c of f.geometry.coordinates) walkPts.push([c[0], c[1]]);
}
const STRIDE = 5;
const walkDecimated = walkPts.filter((_, i) => i % STRIDE === 0 || i === walkPts.length - 1);

// Frame: England → Rome corridor (Western Europe).
let minLon = -5.8;
let maxLon = 14.2;
let minLat = 40.9;
let maxLat = 54.8;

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
  return [ox + (lon - minLon) * cosMid * scale, oy + (maxLat - lat) * scale];
}

function pathFromLonLats(pts, close = false) {
  if (!pts?.length) return "";
  const projected = pts.map(([lon, lat]) => project(lon, lat));
  let d = `M${projected[0][0].toFixed(1)} ${projected[0][1].toFixed(1)}`;
  for (let i = 1; i < projected.length; i++) {
    d += `L${projected[i][0].toFixed(1)} ${projected[i][1].toFixed(1)}`;
  }
  if (close) d += "Z";
  return d;
}

function escapeXml(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const neighbourPaths = land
  .filter((l) => !l.focus)
  .map((l) => pathFromLonLats(l.ring, true))
  .filter(Boolean);
const focusPaths = land
  .filter((l) => l.focus)
  .map((l) => pathFromLonLats(l.ring, true))
  .filter(Boolean);

const historicPath = pathFromLonLats(
  historic.map((p) => [p.lon, p.lat]),
  false,
);
const walkPath = pathFromLonLats(walkDecimated, false);

const FONT = 22;
const labelEls = labels
  .map((m) => {
    const [x, y] = project(m.lon, m.lat);
    const r = m.name === "Aigle" ? 5.5 : 5;
    const anchor = m.anchor === "left" ? "end" : "start";
    return `
    <g class="loc-marker loc-marker--${escapeXml(m.name.toLowerCase().replace(/\s+/g, "-"))}">
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r + 2}" fill="#08131d" opacity="0.45"/>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="#c7ad73" stroke="#08131d" stroke-width="1.5"/>
      <text x="${(x + m.dx).toFixed(1)}" y="${(y + m.dy).toFixed(1)}" text-anchor="${anchor}" dominant-baseline="middle"
        fill="#062038" font-family="Georgia, 'Times New Roman', serif" font-size="${FONT}" font-weight="600"
        stroke="#faf6ee" stroke-width="5" paint-order="stroke fill" stroke-linejoin="round">${escapeXml(m.name)}</text>
    </g>`;
  })
  .join("");

const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="locator-title locator-desc">
  <title id="locator-title">Where the Via Francigena sits in Western Europe</title>
  <desc id="locator-desc">Map of Western Europe showing the historic pilgrim road from Canterbury to Rome as a faint dotted line, and Fr Nicholas's walk from Aigle to Rome in bold gold.</desc>
  <defs>
    <linearGradient id="focusLand" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#e8dfd0"/>
      <stop offset="100%" stop-color="#d9d0be"/>
    </linearGradient>
    <clipPath id="locFrame"><rect width="${WIDTH}" height="${HEIGHT}"/></clipPath>
  </defs>
  <g clip-path="url(#locFrame)">
    <rect width="${WIDTH}" height="${HEIGHT}" fill="#f4ebe0"/>
    <g fill="#e2d8c6" fill-opacity="0.85" stroke="#c9c0ae" stroke-width="0.8" stroke-linejoin="round">
      ${neighbourPaths.map((d) => `<path d="${d}"/>`).join("\n      ")}
    </g>
    <g fill="url(#focusLand)" fill-opacity="0.98" stroke="#b7a888" stroke-width="1.1" stroke-linejoin="round">
      ${focusPaths.map((d) => `<path d="${d}"/>`).join("\n      ")}
    </g>
    <path d="${historicPath}" fill="none" stroke="#7b6432" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"
      stroke-dasharray="1.5 5.5" opacity="0.55"/>
    <path d="${walkPath}" fill="none" stroke="#08131d" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" opacity="0.35"/>
    <path d="${walkPath}" fill="none" stroke="#c7ad73" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
    ${labelEls}
  </g>
</svg>
`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, svg);
console.log(`Wrote ${outPath} (${Buffer.byteLength(svg)} bytes)`);
