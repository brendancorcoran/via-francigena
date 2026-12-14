#!/usr/bin/env node
/**
 * Build a static hero route SVG cropped to the Aigle→Rome track extent.
 * Output: public/images/hero-route.svg
 *
 * Labels are sized so they stay ~11px+ when the graphic is shown ~160–180px wide
 * (mobile, beside the CTA column).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outPath = join(root, "public/images/hero-route.svg");

const WIDTH = 520;
const HEIGHT = 680;
const PAD = { top: 40, right: 56, bottom: 52, left: 44 };

const overview = JSON.parse(
  readFileSync(join(root, "public/data/geojson/stages-overview.geojson"), "utf8"),
);
const outlines = JSON.parse(
  readFileSync(join(root, "public/data/geojson/che-ita-fra-outline.geojson"), "utf8"),
);

/** @type {[number, number][]} */
const routePts = [];
for (const f of overview.features) {
  const coords = f.geometry?.coordinates;
  if (!coords?.length) continue;
  for (const c of coords) routePts.push([c[0], c[1]]);
}

const STRIDE = 3;
const decimated = routePts.filter((_, i) => i % STRIDE === 0 || i === routePts.length - 1);

/** @type {{id:string,lines:string[],lon:number,lat:number,anchor:"left"|"right",dx:number,dy:number}[]} */
const markers = [
  // Both labels sit right of the track; Aigle high, GSB lower — clear vertical gap.
  { id: "aigle", lines: ["Aigle"], lon: 6.97005, lat: 46.31791, anchor: "right", dx: 14, dy: -18 },
  {
    id: "gsb",
    // One line to the right of the pin, above the SE bend — fully inside the viewBox.
    lines: ["Gt St Bernard"],
    lon: 7.17063,
    lat: 45.86896,
    anchor: "right",
    dx: 16,
    dy: -22,
  },
  { id: "siena", lines: ["Siena"], lon: 11.33201, lat: 43.31841, anchor: "left", dx: -14, dy: -6 },
  { id: "rome", lines: ["Rome"], lon: 12.45741, lat: 41.90236, anchor: "left", dx: -14, dy: -2 },
];


/** Keep mainland ring only (drop Sicily/Sardinia/Corsica islands). */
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

const landByName = new Map();
for (const f of outlines.features) {
  const name = f.properties?.name || f.properties?.NAME || "";
  const ring = mainlandRing(f.geometry);
  if (ring) landByName.set(name, ring);
}

// Crop tightly to the route corridor (Lake Geneva / Alps → just south of Rome).
let minLon = Infinity;
let maxLon = -Infinity;
let minLat = Infinity;
let maxLat = -Infinity;
for (const [lon, lat] of decimated) {
  if (lon < minLon) minLon = lon;
  if (lon > maxLon) maxLon = lon;
  if (lat < minLat) minLat = lat;
  if (lat > maxLat) maxLat = lat;
}
for (const m of markers) {
  minLon = Math.min(minLon, m.lon);
  maxLon = Math.max(maxLon, m.lon);
  minLat = Math.min(minLat, m.lat);
  maxLat = Math.max(maxLat, m.lat);
}

const lonPad = (maxLon - minLon) * 0.1;
const latPad = (maxLat - minLat) * 0.055;
minLon -= lonPad;
maxLon += lonPad * 0.45;
minLat -= latPad * 0.65;
maxLat += latPad * 1.05;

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

function landPath(name) {
  const ring = landByName.get(name);
  return ring ? pathFromLonLats(ring, true) : "";
}

const francePath = landPath("France");
const swissPath = landPath("Switzerland");
const italyPath = landPath("Italy");
const routePath = pathFromLonLats(decimated, false);

function escapeXml(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function buildLabelEls(font, stroke, lineGap) {
  return markers
    .map((m) => {
      const [x, y] = project(m.lon, m.lat);
      const isEndpoint = m.id === "aigle" || m.id === "rome";
      const r = isEndpoint ? 6.5 : 5.2;
      const anchor = m.anchor === "left" ? "end" : "start";
      const tx = x + m.dx;
      const startY = y + m.dy - ((m.lines.length - 1) * lineGap) / 2;
      const texts = m.lines
        .map((line, i) => {
          const ly = startY + i * lineGap;
          return `<text class="hero-route-label" x="${tx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" dominant-baseline="middle"
        fill="#faf6ee" font-family="Nunito, 'Segoe UI', system-ui, sans-serif" font-size="${font}"
        font-weight="500" letter-spacing="0.08em"
        stroke="#08131d" stroke-width="${stroke}" paint-order="stroke fill" stroke-linejoin="round">${escapeXml(line)}</text>`;
        })
        .join("\n      ");
      return `
    <g class="marker marker--${escapeXml(m.id)}">
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r + 2}" fill="#08131d" opacity="0.45"/>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="#e0c789" stroke="#08131d" stroke-width="1.5"/>
      ${texts}
    </g>`;
    })
    .join("");
}

function buildSvg(labelEls) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}" role="img" aria-labelledby="hero-route-title hero-route-desc">
  <title id="hero-route-title">Via Francigena route from Aigle to Rome</title>
  <desc id="hero-route-desc">Cropped map of the pilgrimage from Aigle through the Great St Bernard Pass and Siena to Rome, with Switzerland and nearby France for context.</desc>
  <defs>
    <linearGradient id="landGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#3a617c"/>
      <stop offset="100%" stop-color="#21465c"/>
    </linearGradient>
    <clipPath id="frame">
      <rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}"/>
    </clipPath>
  </defs>
  <g clip-path="url(#frame)">
    <rect width="${WIDTH}" height="${HEIGHT}" fill="transparent"/>
    ${
      francePath
        ? `<path d="${francePath}" fill="#243d50" fill-opacity="0.5" stroke="#3a5a70" stroke-width="1" stroke-linejoin="round"/>`
        : ""
    }
    ${
      swissPath
        ? `<path d="${swissPath}" fill="url(#landGrad)" fill-opacity="0.9" stroke="#5a7f98" stroke-width="1.25" stroke-linejoin="round"/>`
        : ""
    }
    ${
      italyPath
        ? `<path d="${italyPath}" fill="url(#landGrad)" fill-opacity="0.96" stroke="#5a7f98" stroke-width="1.25" stroke-linejoin="round"/>`
        : ""
    }
    <path d="${routePath}" fill="none" stroke="#08131d" stroke-width="16" stroke-linecap="round" stroke-linejoin="round" opacity="0.8"/>
    <path d="${routePath}" fill="none" stroke="#e8d094" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
    ${labelEls}
  </g>
</svg>
`;
}

mkdirSync(dirname(outPath), { recursive: true });

// Mobile/narrow (~140–180px): larger type so labels stay ~10–11px on-screen.
const mobileSvg = buildSvg(buildLabelEls(36, 3.2, 40));
// Desktop (~200px): ~12px labels with a light halo (font≈31 at 520 viewBox).
const desktopSvg = buildSvg(buildLabelEls(31, 2.6, 34));
const desktopPath = join(dirname(outPath), "hero-route-desktop.svg");

writeFileSync(outPath, mobileSvg);
writeFileSync(desktopPath, desktopSvg);
console.log(
  `Wrote ${outPath} + ${desktopPath} (${decimated.length} route pts, bbox ${minLon.toFixed(2)}..${maxLon.toFixed(2)}, ${minLat.toFixed(2)}..${maxLat.toFixed(2)})`,
);
