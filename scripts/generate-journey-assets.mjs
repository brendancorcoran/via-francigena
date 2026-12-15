#!/usr/bin/env node
/**
 * Build static assets for /journey.html:
 * - slope-coloured region + overview SVG maps (view-only)
 * - static elevation SVGs per stage and region
 * - optimised town / region / hero photos (JPEG + WebP) with credits
 * - HTML fragment for the guidebook body
 *
 * Safe to re-run; downloads only missing destination photos.
 */
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public/images/journey");
const dataOut = join(root, "public/data");
const UA = "ViaFrancigenaJourney/1.0 (https://threescoreyearsandten.org/; build script)";

const REGIONS = [
  {
    id: "switzerland",
    name: "Switzerland",
    short: "Switzerland",
    accent: "#97b4d3",
    stageIds: ["A", "1", "2", "3", "4", "5"],
  },
  {
    id: "aosta",
    name: "Aosta Valley",
    short: "Aosta Valley",
    accent: "#b49b65",
    stageIds: ["6", "7", "B", "8", "9", "10"],
  },
  {
    id: "piedmont",
    name: "Piedmont",
    short: "Piedmont",
    accent: "#54999d",
    stageIds: ["11", "12", "C", "13", "14", "15"],
  },
  {
    id: "lombardy",
    name: "Lombardy",
    short: "Lombardy",
    accent: "#a86753",
    stageIds: ["16", "17", "18", "D", "19", "20"],
  },
  {
    id: "emilia",
    name: "Emilia-Romagna",
    short: "Emilia-Romagna",
    accent: "#37718a",
    stageIds: ["21", "22", "23", "E", "24", "25", "26"],
  },
  {
    id: "liguria",
    name: "Liguria",
    short: "Liguria",
    accent: "#824249",
    stageIds: ["27", "F", "28", "29", "30"],
  },
  {
    id: "tuscany",
    name: "Tuscany",
    short: "Tuscany",
    accent: "#305228",
    stageIds: ["31", "32", "G", "33", "34", "35", "36", "37", "38", "H", "39", "40", "41", "I"],
  },
  {
    id: "lazio",
    name: "Lazio / Rome",
    short: "Lazio",
    accent: "#55253f",
    stageIds: ["42", "43", "44", "45", "46", "47", "J", "48", "49", "50"],
  },
];

/** Extra Commons downloads when stage-images-bundle town ≠ destination. */
const EXTRA_TOWN_PHOTOS = {
  "St-Maurice": {
    file: "Saint-Maurice_VS.jpg",
    commons_url: "https://commons.wikimedia.org/wiki/File:Saint-Maurice_VS.jpg",
    thumb_url:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/3/3b/Saint-Maurice_VS.jpg/1280px-Saint-Maurice_VS.jpg",
    author: "Christian David",
    license: "CC BY-SA 4.0",
    license_url: "https://creativecommons.org/licenses/by-sa/4.0",
  },
  "Pont-Saint-Martin": {
    file: "Pont_romain-Pont_st_Martin.jpg",
    commons_url: "https://commons.wikimedia.org/wiki/File:Pont_romain-Pont_st_Martin.jpg",
    thumb_url:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/4/42/Pont_romain-Pont_st_Martin.jpg/1280px-Pont_romain-Pont_st_Martin.jpg",
    author: "dacolje",
    license: "CC BY-SA 2.5",
    license_url: "https://creativecommons.org/licenses/by-sa/2.5",
  },
  Sarzana: {
    file: "Sarzana_Panorama.jpg",
    commons_url: "https://commons.wikimedia.org/wiki/File:Sarzana_-_Panorama.JPG",
    thumb_url:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/5/55/Sarzana_-_Panorama.JPG/1280px-Sarzana_-_Panorama.JPG",
    author: "William Domenichini",
    license: "CC BY-SA 3.0",
    license_url: "https://creativecommons.org/licenses/by-sa/3.0",
  },
};

const REGION_PHOTO_SOURCES = {
  switzerland: { stage: 5 },
  aosta: { stage: 7 },
  piedmont: { stage: 11 },
  lombardy: { stage: 18 },
  emilia: { local: "public/images/regions/emilia-romagna.jpg", town: "Emilia-Romagna" },
  liguria: { local: "public/images/regions/liguria.jpg", town: "Liguria" },
  tuscany: { stage: 36 },
  lazio: { stage: 50 },
};

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeXml(s) {
  return escapeHtml(s).replaceAll("'", "&apos;");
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

function slopeColor(absSlope) {
  const stops = [
    [0, [27, 67, 50]],
    [3, [45, 106, 79]],
    [6, [244, 162, 97]],
    [9, [231, 111, 81]],
    [13, [155, 34, 38]],
  ];
  const v = Math.max(0, Math.min(13, absSlope));
  let i = 0;
  while (i < stops.length - 1 && v > stops[i + 1][0]) i += 1;
  if (i >= stops.length - 1) {
    const [r, g, b] = stops[stops.length - 1][1];
    return `rgb(${r},${g},${b})`;
  }
  const [t0, c0] = stops[i];
  const [t1, c1] = stops[i + 1];
  const t = (v - t0) / Math.max(0.001, t1 - t0);
  const mix = (a, b) => Math.round(a + (b - a) * t);
  return `rgb(${mix(c0[0], c1[0])},${mix(c0[1], c1[1])},${mix(c0[2], c1[2])})`;
}

function townKeyMatch(town, end) {
  const a = town.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const b = end.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  if (b.startsWith("col") && a.includes("bernard")) return true;
  if (b === "cisa pass" && a.includes("cisa")) return true;
  if (b === "echevennoz" && a.includes("etroubles")) return true;
  if (b === "rome" && (a.includes("rome") || a.includes("vatican"))) return true;
  if (b === "st-maurice" && a.includes("saint-maurice")) return true;
  if (b === "ponte d'arbia" && a.includes("ponte")) return true;
  return false;
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

function approxWalkHours(distanceKm, ascentM) {
  const hours = distanceKm / 4 + ascentM / 600;
  const rounded = Math.max(1, Math.round(hours * 2) / 2);
  if (Number.isInteger(rounded)) return `${rounded} hours`;
  return `${rounded} hours`;
}

function projectFactory(points, width, height, pad = 28) {
  let minLon = Infinity,
    maxLon = -Infinity,
    minLat = Infinity,
    maxLat = -Infinity;
  for (const [lon, lat] of points) {
    minLon = Math.min(minLon, lon);
    maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  }
  const midLat = ((minLat + maxLat) / 2) * (Math.PI / 180);
  const cos = Math.cos(midLat) || 1;
  const lonPad = (maxLon - minLon) * 0.08 || 0.05;
  const latPad = (maxLat - minLat) * 0.08 || 0.05;
  minLon -= lonPad;
  maxLon += lonPad;
  minLat -= latPad;
  maxLat += latPad;
  const plotW = width - pad * 2;
  const plotH = height - pad * 2;
  const lonSpan = (maxLon - minLon) * cos;
  const latSpan = maxLat - minLat;
  const scale = Math.min(plotW / Math.max(lonSpan, 1e-6), plotH / Math.max(latSpan, 1e-6));
  const cx = (minLon + maxLon) / 2;
  const cy = (minLat + maxLat) / 2;
  return (lon, lat) => {
    const x = pad + plotW / 2 + (lon - cx) * cos * scale;
    const y = pad + plotH / 2 - (lat - cy) * scale;
    return [x, y];
  };
}

function loadStageFeature(id) {
  const path = join(root, `public/data/geojson/stage-${id}.geojson`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function buildSlopePolylines(feature, project, stride = 1) {
  const coords = feature.geometry?.coordinates || [];
  const elevs = feature.properties?.elevations || [];
  const n = Math.min(coords.length, elevs.length);
  const parts = [];
  for (let i = 0; i < n - 1; i += stride) {
    const j = Math.min(n - 1, i + stride);
    const a = coords[i];
    const b = coords[j];
    const e0 = elevs[i];
    const e1 = elevs[j];
    if (!a || !b || !Number.isFinite(e0) || !Number.isFinite(e1)) continue;
    const dist = haversineM(a, b);
    if (dist < 2) continue;
    const slope = ((e1 - e0) / dist) * 100;
    const [x1, y1] = project(a[0], a[1]);
    const [x2, y2] = project(b[0], b[1]);
    parts.push(
      `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${slopeColor(Math.abs(slope))}" stroke-width="3.2" stroke-linecap="round" />`,
    );
  }
  return parts.join("\n");
}

function elevSvgFromFeature(feature, opts = {}) {
  const w = opts.width || 640;
  const h = opts.height || 160;
  const padX = 36;
  const padY = 22;
  const elevs = feature.properties?.elevations || [];
  const dists = feature.properties?.distances_m || [];
  const n = Math.min(elevs.length, dists.length);
  if (n < 2) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Elevation unavailable"></svg>`;
  }
  const maxPts = opts.maxPts || 120;
  const step = Math.max(1, Math.floor(n / maxPts));
  const idxs = [];
  for (let i = 0; i < n; i += step) idxs.push(i);
  if (idxs[idxs.length - 1] !== n - 1) idxs.push(n - 1);
  const points = idxs.map((i) => ({
    km: dists[i] / 1000,
    elev: elevs[i],
  }));
  const totalKm = points[points.length - 1].km || 0.01;
  let minE = Infinity,
    maxE = -Infinity;
  for (const p of points) {
    minE = Math.min(minE, p.elev);
    maxE = Math.max(maxE, p.elev);
  }
  const span = Math.max(40, maxE - minE);
  const plotW = w - padX * 2;
  const plotH = h - padY * 2 - 10;
  const xAt = (km) => padX + (km / totalKm) * plotW;
  const yAt = (e) => padY + plotH - ((e - minE) / span) * plotH;
  const path = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.km).toFixed(1)} ${yAt(p.elev).toFixed(1)}`)
    .join(" ");
  const area = `${path} L${xAt(totalKm).toFixed(1)} ${(padY + plotH).toFixed(1)} L${xAt(0).toFixed(1)} ${(padY + plotH).toFixed(1)} Z`;
  const accent = opts.accent || "#062038";
  const label = opts.label || "Elevation profile";
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(label)}">
  <rect width="${w}" height="${h}" fill="#faf6ee"/>
  <path d="${area}" fill="${accent}" fill-opacity="0.18"/>
  <path d="${path}" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
  <text x="${padX}" y="${h - 6}" font-family="Nunito,Segoe UI,sans-serif" font-size="11" fill="#4f575e">${Math.round(minE)} m</text>
  <text x="${w - padX}" y="${h - 6}" text-anchor="end" font-family="Nunito,Segoe UI,sans-serif" font-size="11" fill="#4f575e">${totalKm.toFixed(1)} km · ${Math.round(maxE)} m</text>
</svg>
`;
}

function regionElevSvg(stageFeatures, accent, label) {
  const w = 720;
  const h = 140;
  const padX = 28;
  const padY = 18;
  const series = [];
  let kmOffset = 0;
  for (const feat of stageFeatures) {
    if (!feat) continue;
    const elevs = feat.properties?.elevations || [];
    const dists = feat.properties?.distances_m || [];
    const n = Math.min(elevs.length, dists.length);
    if (n < 2) continue;
    const step = Math.max(1, Math.floor(n / 40));
    for (let i = 0; i < n; i += step) {
      series.push({ km: kmOffset + dists[i] / 1000, elev: elevs[i] });
    }
    const last = n - 1;
    series.push({ km: kmOffset + dists[last] / 1000, elev: elevs[last] });
    kmOffset += (dists[last] || 0) / 1000;
  }
  if (series.length < 2) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"></svg>\n`;
  }
  const totalKm = series[series.length - 1].km || 0.01;
  let minE = Infinity,
    maxE = -Infinity;
  for (const p of series) {
    minE = Math.min(minE, p.elev);
    maxE = Math.max(maxE, p.elev);
  }
  const span = Math.max(40, maxE - minE);
  const plotW = w - padX * 2;
  const plotH = h - padY * 2 - 8;
  const xAt = (km) => padX + (km / totalKm) * plotW;
  const yAt = (e) => padY + plotH - ((e - minE) / span) * plotH;
  const path = series
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.km).toFixed(1)} ${yAt(p.elev).toFixed(1)}`)
    .join(" ");
  const area = `${path} L${xAt(totalKm).toFixed(1)} ${(padY + plotH).toFixed(1)} L${xAt(0).toFixed(1)} ${(padY + plotH).toFixed(1)} Z`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(label)}">
  <rect width="${w}" height="${h}" fill="#faf6ee"/>
  <path d="${area}" fill="${accent}" fill-opacity="0.25"/>
  <path d="${path}" fill="none" stroke="#062038" stroke-width="2.2" stroke-linejoin="round"/>
  <text x="${padX}" y="${h - 4}" font-family="Nunito,Segoe UI,sans-serif" font-size="11" fill="#4f575e">${Math.round(minE)}–${Math.round(maxE)} m · ${totalKm.toFixed(0)} km</text>
</svg>
`;
}

function overviewMapSvg(regionStageMap) {
  const w = 520;
  const h = 680;
  const allPts = [];
  for (const feats of regionStageMap.values()) {
    for (const f of feats) {
      for (const c of f.geometry?.coordinates || []) allPts.push(c);
    }
  }
  const project = projectFactory(allPts, w, h, 36);
  const layers = [];
  for (const region of REGIONS) {
    const feats = regionStageMap.get(region.id) || [];
    for (const f of feats) {
      const coords = f.geometry?.coordinates || [];
      if (coords.length < 2) continue;
      const d = coords
        .filter((_, i) => i % 4 === 0 || i === coords.length - 1)
        .map((c, i) => {
          const [x, y] = project(c[0], c[1]);
          return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
        })
        .join(" ");
      layers.push(
        `<path d="${d}" fill="none" stroke="${region.accent}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" opacity="0.95"/>`,
      );
    }
  }
  // Labels for ends
  const aigle = project(6.97005, 46.31791);
  const rome = project(12.45741, 41.90236);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Overview map of the Via Francigena from Aigle to Rome, coloured by region">
  <rect width="${w}" height="${h}" fill="#f4efe4"/>
  ${layers.join("\n  ")}
  <circle cx="${aigle[0].toFixed(1)}" cy="${aigle[1].toFixed(1)}" r="5" fill="#062038"/>
  <text x="${(aigle[0] + 10).toFixed(1)}" y="${(aigle[1] + 4).toFixed(1)}" font-family="Lora,Georgia,serif" font-size="14" fill="#062038">Aigle</text>
  <circle cx="${rome[0].toFixed(1)}" cy="${rome[1].toFixed(1)}" r="5" fill="#062038"/>
  <text x="${(rome[0] - 10).toFixed(1)}" y="${(rome[1] + 4).toFixed(1)}" text-anchor="end" font-family="Lora,Georgia,serif" font-size="14" fill="#062038">Rome</text>
</svg>
`;
}

function regionMapSvg(region, features) {
  const w = 720;
  const h = 420;
  const pts = [];
  for (const f of features) {
    for (const c of f.geometry?.coordinates || []) pts.push(c);
  }
  if (!pts.length) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"></svg>\n`;
  }
  const project = projectFactory(pts, w, h, 40);
  const lines = features.map((f) => buildSlopePolylines(f, project, 2)).join("\n");
  const markers = features
    .map((f) => {
      const id = String(f.properties?.id || "");
      const coords = f.geometry?.coordinates || [];
      if (!coords.length) return "";
      const mid = coords[Math.floor(coords.length / 2)];
      const [x, y] = project(mid[0], mid[1]);
      return `<g>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="11" fill="#faf6ee" stroke="#062038" stroke-width="1.5"/>
      <text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle" font-family="Nunito,Segoe UI,sans-serif" font-size="11" font-weight="700" fill="#062038">${escapeXml(id)}</text>
    </g>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(region.name)} stages map, numbered and coloured by slope">
  <rect width="${w}" height="${h}" fill="#f4efe4"/>
  <rect x="12" y="12" width="168" height="18" fill="${region.accent}" opacity="0.85"/>
  <text x="20" y="25" font-family="Nunito,Segoe UI,sans-serif" font-size="12" font-weight="700" fill="#062038">${escapeXml(region.short)} · slope colours</text>
  ${lines}
  ${markers}
</svg>
`;
}

async function download(url, dest) {
  if (existsSync(dest)) return;
  ensureDir(dirname(dest));
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`download ${url} → ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

function encodeVariants(srcPath, destBase, widths) {
  const out = [];
  for (const width of widths) {
    const jpg = `${destBase}-w${width}.jpg`;
    const webp = `${destBase}-w${width}.webp`;
    // Keep every journey derivative under the 300KB dist/images QA budget.
    const encodeJpg = (q) =>
      spawnSync("ffmpeg", ["-y", "-i", srcPath, "-vf", `scale=${width}:-2`, "-q:v", String(q), jpg], {
        encoding: "utf8",
      });
    const encodeWebp = (q) =>
      spawnSync(
        "ffmpeg",
        ["-y", "-i", srcPath, "-vf", `scale=${width}:-2`, "-c:v", "libwebp", "-quality", String(q), webp],
        { encoding: "utf8" },
      );
    if (!existsSync(jpg) || statSync(jpg).size > 300 * 1024) {
      for (const q of [6, 8, 10, 12]) {
        const r = encodeJpg(q);
        if (r.status !== 0) throw new Error(`ffmpeg jpg failed: ${r.stderr?.slice(0, 200)}`);
        if (statSync(jpg).size <= 300 * 1024) break;
      }
    }
    if (!existsSync(webp) || statSync(webp).size > 300 * 1024) {
      for (const q of [72, 64, 55, 45]) {
        const r = encodeWebp(q);
        if (r.status !== 0) throw new Error(`ffmpeg webp failed: ${r.stderr?.slice(0, 200)}`);
        if (statSync(webp).size <= 300 * 1024) break;
      }
    }
    // measure height via ffprobe / PIL
    const probe = spawnSync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", jpg],
      { encoding: "utf8" },
    );
    const [w, h] = (probe.stdout || "").trim().split(",").map(Number);
    out.push({ width: w || width, height: h || Math.round(width * 0.66), jpg, webp });
  }
  return out;
}

function publicUrl(absPath) {
  const norm = absPath.replaceAll("\\", "/");
  const idx = norm.lastIndexOf("/public/");
  if (idx >= 0) return norm.slice(idx + "/public".length);
  if (norm.includes("/images/journey/")) {
    return "/images/journey/" + norm.split("/images/journey/")[1];
  }
  return norm;
}

function pictureHtml(variants, alt, credit, className, eager = false) {
  if (!variants?.length) return "";
  const largest = variants[variants.length - 1];
  const srcsetWebp = variants.map((v) => `${publicUrl(v.webp)} ${v.width}w`).join(", ");
  const srcsetJpg = variants.map((v) => `${publicUrl(v.jpg)} ${v.width}w`).join(", ");
  const sizes = "(min-width: 900px) 720px, 100vw";
  const loading = eager ? "eager" : "lazy";
  const fetchpriority = eager ? ' fetchpriority="high"' : "";
  const creditHtml = credit
    ? `<figcaption class="journey-credit">${credit}</figcaption>`
    : "";
  return `<figure class="${className}">
  <picture>
    <source type="image/webp" srcset="${srcsetWebp}" sizes="${sizes}" />
    <img src="${publicUrl(largest.jpg)}" srcset="${srcsetJpg}" sizes="${sizes}" width="${largest.width}" height="${largest.height}" alt="${escapeHtml(alt)}" loading="${loading}" decoding="async"${fetchpriority} />
  </picture>
  ${creditHtml}
</figure>`;
}

function creditLine(c) {
  if (!c) return "";
  const lic = c.license_url
    ? `<a href="${escapeHtml(c.license_url)}" rel="noopener noreferrer">${escapeHtml(c.license)}</a>`
    : escapeHtml(c.license || "");
  const commons = c.commons_url
    ? `<a href="${escapeHtml(c.commons_url)}" rel="noopener noreferrer">Wikimedia Commons</a>`
    : "";
  return `Photo: ${escapeHtml(c.author || "Unknown")} · ${lic}${commons ? ` · ${commons}` : ""}`;
}

function loadStays(stageId) {
  const path = join(root, `public/data/accommodations/stage-${stageId}.json`);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data.accommodations || [];
  } catch {
    return [];
  }
}

function stayListHtml(stays) {
  if (!stays.length) {
    return `<p class="journey-stays__empty">No accommodation listed for this stage yet.</p>`;
  }
  const items = stays
    .slice(0, 8)
    .map((s) => {
      const bits = [escapeHtml(s.name)];
      if (s.category) bits.push(`<span class="journey-stay__cat">${escapeHtml(String(s.category).replaceAll("_", " "))}</span>`);
      const meta = [];
      if (s.cost_note) meta.push(escapeHtml(s.cost_note));
      if (s.beds) meta.push(`${escapeHtml(s.beds)} beds`);
      if (s.address) meta.push(escapeHtml(s.address));
      return `<li class="journey-stay">
      <div class="journey-stay__name">${bits.join(" ")}</div>
      ${meta.length ? `<div class="journey-stay__meta">${meta.join(" · ")}</div>` : ""}
    </li>`;
    })
    .join("\n");
  return `<ul class="journey-stays">${items}</ul>`;
}

async function main() {
  ensureDir(join(outDir, "maps"));
  ensureDir(join(outDir, "elev"));
  ensureDir(join(outDir, "towns"));
  ensureDir(join(outDir, "regions"));
  ensureDir(join(outDir, "hero"));
  const rawDir = join(root, "scripts/.cache/journey-raw");
  ensureDir(rawDir);

  const stages = JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
  const imagesBundle = JSON.parse(
    readFileSync(join(root, "public/data/stage-images-bundle.json"), "utf8"),
  );
  const copy = JSON.parse(readFileSync(join(root, "src/data/journey-copy.json"), "utf8"));
  const imageByStage = new Map(imagesBundle.stages.map((s) => [s.stage_number, s]));

  const walking = stages.filter((s) => !s.rest);
  const restDays = stages.filter((s) => s.rest);
  const totalKm = Math.round(walking.reduce((n, s) => n + (s.distance || 0), 0) * 10) / 10;
  // Site copy uses 686 miles (floor of summed stage miles ≈ 686.6).
  const totalMiles = Math.floor(walking.reduce((n, s) => n + (s.distanceMiles || 0), 0));
  const firstDate = stages[0]?.date;
  const lastDate = stages[stages.length - 1]?.date;

  const credits = [];
  const townPhotoIndex = {}; // end town -> variants + credit
  const regionPhotoIndex = {};
  let townsWithPhoto = 0;
  let townsOmitted = 0;

  // --- maps & elevation ---
  const regionStageMap = new Map();
  for (const region of REGIONS) {
    const feats = [];
    for (const id of region.stageIds) {
      if (/^[A-J]$/i.test(id)) continue;
      const feat = loadStageFeature(id);
      if (feat) {
        feats.push(feat);
        const elevPath = join(outDir, "elev", `stage-${id}.svg`);
        writeFileSync(
          elevPath,
          elevSvgFromFeature(feat, {
            accent: region.accent,
            label: `Stage ${id} elevation`,
          }),
        );
      }
    }
    regionStageMap.set(region.id, feats);
    writeFileSync(join(outDir, "maps", `region-${region.id}.svg`), regionMapSvg(region, feats));
    writeFileSync(
      join(outDir, "elev", `region-${region.id}.svg`),
      regionElevSvg(feats, region.accent, `${region.name} elevation`),
    );
  }
  writeFileSync(join(outDir, "maps", "overview.svg"), overviewMapSvg(regionStageMap));

  // --- hero photo (Great St Bernard) ---
  const heroSrc = join(root, "public/images/stages/stage-05.jpg");
  const heroImg = imageByStage.get(5);
  const heroVariants = encodeVariants(heroSrc, join(outDir, "hero", "opening"), [720, 1280, 1600]);
  const heroCredit = {
    role: "opening",
    author: heroImg?.author,
    license: heroImg?.license,
    license_url: heroImg?.license_url,
    commons_url: heroImg?.commons_url,
    landmark_name: heroImg?.landmark_name,
    town: heroImg?.town,
  };
  credits.push(heroCredit);

  // --- region photos ---
  const regionPhotos = new Map(
    (imagesBundle.region_photos || []).map((r) => [r.region_id, r]),
  );
  for (const region of REGIONS) {
    const srcSpec = REGION_PHOTO_SOURCES[region.id];
    let srcPath;
    let meta = { author: "", license: "", license_url: "", commons_url: "", town: region.name };
    const curated = regionPhotos.get(region.id);
    if (srcSpec.local) {
      srcPath = join(root, srcSpec.local);
      if (curated) {
        meta = {
          author: curated.author,
          license: curated.license,
          license_url: curated.license_url,
          commons_url: curated.commons_url,
          town: curated.town,
          landmark_name: curated.landmark_name,
        };
      }
    } else {
      const img = imageByStage.get(srcSpec.stage);
      srcPath = join(root, "public/images/stages", `stage-${String(srcSpec.stage).padStart(2, "0")}.jpg`);
      meta = {
        author: img?.author,
        license: img?.license,
        license_url: img?.license_url,
        commons_url: img?.commons_url,
        town: img?.town,
        landmark_name: img?.landmark_name,
      };
    }
    const variants = encodeVariants(srcPath, join(outDir, "regions", region.id), [720, 1280]);
    regionPhotoIndex[region.id] = { variants, credit: meta };
    credits.push({ role: `region:${region.id}`, ...meta });
  }

  // --- town photos per walking stage destination ---
  async function ensureTownPhoto(endTown, stageNum) {
    if (townPhotoIndex[endTown]) return townPhotoIndex[endTown];

    // Prefer matching bundle image for this stage or any stage with same town
    let img =
      imageByStage.get(stageNum) && townKeyMatch(imageByStage.get(stageNum).town, endTown)
        ? imageByStage.get(stageNum)
        : [...imageByStage.values()].find((s) => townKeyMatch(s.town, endTown));

    let srcPath;
    let meta;

    if (img) {
      srcPath = join(root, "public/images/stages", `stage-${String(img.stage_number).padStart(2, "0")}.jpg`);
      meta = {
        author: img.author,
        license: img.license,
        license_url: img.license_url,
        commons_url: img.commons_url,
        town: img.town,
        landmark_name: img.landmark_name,
      };
    } else if (EXTRA_TOWN_PHOTOS[endTown]) {
      const extra = EXTRA_TOWN_PHOTOS[endTown];
      const raw = join(rawDir, extra.file);
      await download(extra.thumb_url, raw);
      srcPath = raw;
      meta = {
        author: extra.author,
        license: extra.license,
        license_url: extra.license_url,
        commons_url: extra.commons_url,
        town: endTown,
      };
    } else {
      townPhotoIndex[endTown] = null;
      return null;
    }

    const slug = endTown
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const variants = encodeVariants(srcPath, join(outDir, "towns", slug), [640, 960]);
    const entry = { variants, credit: meta };
    townPhotoIndex[endTown] = entry;
    credits.push({ role: `town:${endTown}`, ...meta });
    return entry;
  }

  for (const s of walking) {
    const end = s.end;
    const entry = await ensureTownPhoto(end, Number(s.id));
    if (entry) townsWithPhoto += 1;
    else townsOmitted += 1;
  }

  // --- HTML fragment ---
  const stats = [
    { value: totalKm.toLocaleString("en-GB"), label: "km" },
    { value: String(REGIONS.length), label: "regions" },
    { value: String(walking.length), label: "stages" },
    { value: String(stages.length), label: "days" },
  ];

  const regionLinks = REGIONS.map(
    (r) =>
      `<li><a href="#region-${r.id}" style="--region-accent:${r.accent}">${escapeHtml(r.short)}</a></li>`,
  ).join("\n");

  let body = "";
  body += `<section class="journey-open" aria-labelledby="journey-title">
  <div class="journey-open__inner wrap">
    <h1 id="journey-title">${escapeHtml(copy.opening.title)}</h1>
    ${pictureHtml(heroVariants, heroImg?.landmark_name || "Great St Bernard Pass", creditLine(heroCredit), "journey-hero-photo", true)}
    <p class="journey-lede">${escapeHtml(copy.opening.lede)}</p>
    <ul class="journey-stats" aria-label="Route figures">
      ${stats.map((s) => `<li><strong>${escapeHtml(s.value)}</strong><span>${escapeHtml(s.label)}</span></li>`).join("\n")}
    </ul>
    <figure class="journey-overview-map">
      <img src="/images/journey/maps/overview.svg" width="520" height="680" alt="Overview map of the Via Francigena coloured by region" loading="eager" decoding="async" />
      <figcaption class="journey-credit">Route geometry © OpenStreetMap contributors (ODbL). Region colours as used on the Route page.</figcaption>
    </figure>
    <nav class="journey-region-index" aria-label="Regions">
      <h2 class="journey-region-index__title">Regions</h2>
      <ol>${regionLinks}</ol>
    </nav>
  </div>
</section>`;

  for (const region of REGIONS) {
    const regionStages = stages.filter((s) => region.stageIds.includes(String(s.id)));
    const regionWalking = regionStages.filter((s) => !s.rest);
    const km =
      Math.round(regionWalking.reduce((n, s) => n + (s.distance || 0), 0) * 10) / 10;
    const from = regionWalking[0]?.start || regionStages[0]?.start || "";
    const to = regionWalking[regionWalking.length - 1]?.end || "";
    const blurb = copy.regions[region.id]?.sentences || [];
    const regionPhoto = regionPhotoIndex[region.id];

    const lightRegion = region.id === "switzerland" || region.id === "aosta";
    body += `
<section class="journey-region${lightRegion ? " journey-region--light" : ""}" id="region-${region.id}" style="--region-accent:${region.accent}">
  <header class="journey-region__banner">
    <h2>${escapeHtml(region.name)}</h2>
  </header>
  <div class="wrap journey-region__body">
    ${pictureHtml(regionPhoto?.variants, `${region.name}`, creditLine(regionPhoto?.credit), "journey-region-photo")}
    <div class="journey-region__copy">
      ${blurb.map((s) => `<p>${escapeHtml(s)}</p>`).join("\n")}
      <p class="journey-region__summary"><strong>${regionWalking.length} stages · ${km} km</strong> · from ${escapeHtml(from)} to ${escapeHtml(to)}</p>
    </div>
    <figure class="journey-region-map">
      <img src="/images/journey/maps/region-${region.id}.svg" width="720" height="420" alt="${escapeHtml(region.name)} stages map" loading="lazy" decoding="async" />
      <figcaption class="journey-credit">View-only map · stages numbered · coloured by slope</figcaption>
    </figure>
    <figure class="journey-region-elev">
      <img src="/images/journey/elev/region-${region.id}.svg" width="720" height="140" alt="${escapeHtml(region.name)} elevation strip" loading="lazy" decoding="async" />
    </figure>
    <div class="journey-stage-stack">`;

    for (const s of regionStages) {
      if (s.rest) {
        body += `
      <aside class="journey-rest" aria-label="Rest day">
        <p><strong>Rest day</strong> · ${escapeHtml(s.start)} · ${escapeHtml(formatDate(s.date))}</p>
      </aside>`;
        continue;
      }

      const photo = townPhotoIndex[s.end];
      const townBlurb = copy.towns[s.end] || "";
      const stays = loadStays(String(s.id));
      const hours = approxWalkHours(s.distance || 0, s.ascent || 0);
      const photoBlock = photo
        ? pictureHtml(
            photo.variants,
            `${s.end}${photo.credit?.landmark_name ? ` — ${photo.credit.landmark_name}` : ""}`,
            creditLine(photo.credit),
            "journey-stage-photo",
          )
        : "";

      body += `
      <article class="journey-stage" id="stage-${escapeHtml(String(s.id))}">
        <header class="journey-stage__head">
          <h3>Stage ${escapeHtml(String(s.id))} · ${escapeHtml(s.start)} to ${escapeHtml(s.end)}</h3>
          <p class="journey-stage__date">${escapeHtml(formatDate(s.date))}</p>
        </header>
        ${photoBlock}
        ${townBlurb ? `<p class="journey-stage__town">${escapeHtml(townBlurb)}</p>` : ""}
        <dl class="journey-stage__facts">
          <div><dt>Distance</dt><dd>${escapeHtml(String(s.distance))} km</dd></div>
          <div><dt>Climbing</dt><dd>${escapeHtml(String(Math.round(s.ascent)))} m</dd></div>
          <div><dt>Descent</dt><dd>${escapeHtml(String(Math.round(s.descent)))} m</dd></div>
          <div><dt>Walking time</dt><dd>about ${escapeHtml(hours)}</dd></div>
        </dl>
        <figure class="journey-stage-elev">
          <img src="/images/journey/elev/stage-${escapeHtml(String(s.id))}.svg" width="640" height="160" alt="Stage ${escapeHtml(String(s.id))} elevation profile" loading="lazy" decoding="async" />
        </figure>
        <div class="journey-stage__stay">
          <h4>Where to stay</h4>
          ${stayListHtml(stays)}
        </div>
      </article>`;
    }

    body += `
    </div>
  </div>
</section>`;
  }

  body += `
<section class="journey-close wrap" aria-labelledby="journey-close-title">
  <h2 id="journey-close-title">Arriving in Rome</h2>
  <p>${escapeHtml(copy.closing.paragraph)} <a href="/planner.html">Pilgrimage Planner</a> · <a href="/join.html">Join</a>.</p>
  <p class="journey-close__meta muted">${totalKm} km · ${totalMiles} miles · ${walking.length} walking stages · ${restDays.length} rest days · ${formatDate(firstDate)} – ${formatDate(lastDate)}</p>
</section>`;

  writeFileSync(join(dataOut, "journey-content.fragment.html"), body);
  writeFileSync(
    join(dataOut, "journey-credits.json"),
    JSON.stringify(
      {
        generated: new Date().toISOString().slice(0, 10),
        stats: {
          totalKm,
          totalMiles,
          walkingStages: walking.length,
          restDays: restDays.length,
          days: stages.length,
          regions: REGIONS.length,
          townsWithPhoto,
          townsOmitted,
        },
        credits,
      },
      null,
      2,
    ),
  );

  console.log(
    `journey assets: ${townsWithPhoto} town photos, ${townsOmitted} omitted, ${totalKm} km / ${totalMiles} mi`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
