#!/usr/bin/env node
/**
 * Build static assets for /journey.html:
 * - region + overview maps (pre-rendered PNG/WebP from render-journey-maps.mjs)
 * - static elevation SVGs per stage and region (distances from stages.json)
 * - optimised town / region / hero photos (JPEG + WebP) with credits
 * - HTML fragment for the guidebook body
 *
 * Safe to re-run; downloads only missing destination photos.
 * Maps: run `node scripts/render-journey-maps.mjs` first when basemap PNGs are missing.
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
import { imageSize } from "image-size";
import { computeRouteTotals } from "./lib/route-totals.mjs";
import { isArrivalDay, isRestDay, nonWalkingLabel } from "./lib/stage-kind.mjs";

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

/**
 * Plain UK date span for region UI (“29 May – 2 June”, “27 June – 3 July”).
 * Includes rest days that fall in the region. No year.
 */
function formatRegionDateRange(regionStages) {
  const dates = regionStages
    .map((s) => s.date)
    .filter(Boolean)
    .sort();
  if (!dates.length) return "";
  const start = new Date(`${dates[0]}T12:00:00Z`);
  const end = new Date(`${dates[dates.length - 1]}T12:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
  const day = (d) => d.getUTCDate();
  const mon = (d) => d.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
  if (start.getUTCFullYear() === end.getUTCFullYear() && start.getUTCMonth() === end.getUTCMonth()) {
    if (day(start) === day(end)) return `${day(start)} ${mon(start)}`;
    return `${day(start)} – ${day(end)} ${mon(start)}`;
  }
  return `${day(start)} ${mon(start)} – ${day(end)} ${mon(end)}`;
}

/** Route-list style sticky meta: “11 stages · 274 km · 5 July – 16 July” */
function regionStickyMeta(regionStages) {
  const walking = regionStages.filter((s) => !s.rest && !/^[A-J]$/i.test(String(s.id)));
  const km = walking.reduce((sum, s) => sum + (Number.isFinite(s.distance) ? s.distance : 0), 0);
  const stageWord = walking.length === 1 ? "stage" : "stages";
  const range = formatRegionDateRange(regionStages);
  const base = `${walking.length} ${stageWord} · ${Math.round(km)} km`;
  return range ? `${base} · ${range}` : base;
}

function loadStageFeature(id) {
  const path = join(root, `public/data/geojson/stage-${id}.geojson`);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Build elevation SVG using sheet distances from stages.json (not raw track km).
 * Navy stroke always (readable on cream). Font sizes sized so ≥12px at 360px width.
 * data-* attributes support automated QA of range and distance.
 */
function formatKm(km) {
  const r = Math.round(km * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function formatElevM(m) {
  return `${Math.round(m).toLocaleString("en-GB")} m`;
}

/** Approx glyph width for region-elev__label / axis (font-size 7.5), matching route strip. */
function estimateStripLabelWidth(text, fontSize = 7.5) {
  return Math.max(0, String(text).length) * fontSize * 0.58;
}

/**
 * Place stage/region labels under the elev strip without overlap (same idea as
 * layoutElevStripLabels in region-elevation.ts).
 */
function layoutStripLabels(items, yBase, yStagger, gap = 1.5) {
  const candidates = items.map((item) => {
    const bandW = Math.max(0, item.endX - item.startX);
    const x = (item.startX + item.endX) / 2;
    const full = String(item.label || "").trim();
    if (!full || bandW < 4) return null;
    let text = full;
    let halfW = estimateStripLabelWidth(text) / 2;
    if (halfW * 2 + gap > bandW) {
      text = full.length <= 3 ? full : full.slice(0, 3);
      halfW = estimateStripLabelWidth(text) / 2;
    }
    if (halfW * 2 + gap > bandW) return null;
    return { text, x, halfW, bandW, y: yBase };
  });
  for (let i = 0; i < candidates.length; i += 1) {
    const cur = candidates[i];
    if (!cur) continue;
    for (let j = 0; j < i; j += 1) {
      const prev = candidates[j];
      if (!prev) continue;
      const sep = Math.abs(cur.x - prev.x);
      const need = cur.halfW + prev.halfW + gap;
      if (sep >= need) continue;
      if (prev.y === cur.y) {
        cur.y = yStagger;
        if (sep >= need * 0.72) continue;
      }
      if (cur.bandW < prev.bandW) {
        candidates[i] = null;
        break;
      }
      candidates[j] = null;
    }
  }
  return candidates.filter(Boolean).map((c) => ({ text: c.text, x: c.x, y: c.y }));
}

/** Per-profile y domain: own min/max + pad, with a floor span so flat stages stay gentle. */
function paddedElevDomain(minE, maxE, minRange = 300) {
  const raw = Math.max(1, maxE - minE);
  const pad = Math.max(16, raw * 0.1);
  let yMin = minE - pad;
  let yMax = maxE + pad;
  if (yMax - yMin < minRange) {
    const mid = (minE + maxE) / 2;
    yMin = mid - minRange / 2;
    yMax = mid + minRange / 2;
  }
  if (minE >= 0) yMin = Math.max(0, yMin);
  return { yMin, yMax };
}

/** Absolute grade % → gentle / moderate / steep stroke (matches journey slope legend). */
function slopeStrokeColor(elev0, elev1, distM) {
  if (!(distM > 0) || !Number.isFinite(elev0) || !Number.isFinite(elev1)) return "#062038";
  const pct = (Math.abs(elev1 - elev0) / distM) * 100;
  if (pct < 6) return "#1b4332";
  if (pct < 13) return "#f4a261";
  return "#9b2226";
}

/**
 * Stage elev strip — per-stage vertical scale (own min/max, ≥300 m span),
 * slope-coloured segments, HTML axis/km labels. CSS paints ~70–80px plot in a ~96px card.
 */
function elevSvgFromFeature(feature, opts = {}) {
  const w = opts.width || 320;
  // Tall viewBox so the plot fills most of the ~96px card (CSS height ~78px).
  const h = opts.height || 88;
  // Axis labels live in an HTML column beside the SVG — keep a modest SVG pad.
  const padL = 10;
  const padR = 8;
  const padTop = 6;
  const padBot = 10;
  const elevs = feature.properties?.elevations || [];
  const dists = feature.properties?.distances_m || [];
  const n = Math.min(elevs.length, dists.length);
  if (n < 2) {
    return `<svg xmlns="http://www.w3.org/2000/svg" class="region-elev__svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Elevation unavailable" preserveAspectRatio="none" data-elev-min="0" data-elev-max="0" data-elev-km="0" data-elev-range="0"></svg>`;
  }
  const trackKm = Math.max(0.01, (dists[n - 1] || 0) / 1000);
  const sheetKm = Number.isFinite(opts.sheetKm) && opts.sheetKm > 0 ? opts.sheetKm : trackKm;
  const scale = sheetKm / trackKm;
  const maxPts = opts.maxPts || 160;
  const step = Math.max(1, Math.floor(n / maxPts));
  const idxs = [];
  for (let i = 0; i < n; i += step) idxs.push(i);
  if (idxs[idxs.length - 1] !== n - 1) idxs.push(n - 1);
  const points = idxs.map((i) => ({
    km: (dists[i] / 1000) * scale,
    elev: elevs[i],
    distM: dists[i],
  }));
  const totalKm = sheetKm;
  let minE = Infinity,
    maxE = -Infinity;
  for (const p of points) {
    minE = Math.min(minE, p.elev);
    maxE = Math.max(maxE, p.elev);
  }
  const { yMin, yMax } = paddedElevDomain(minE, maxE, 300);
  const elevSpan = Math.max(40, yMax - yMin);
  const labelMin = Math.round(minE);
  const labelMax = Math.round(maxE);
  const kmLabel = formatKm(totalKm);
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBot;
  const xAt = (km) => padL + (km / Math.max(totalKm, 0.01)) * plotW;
  const yAt = (e) => padTop + plotH - ((e - yMin) / elevSpan) * plotH;
  const path = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.km).toFixed(1)} ${yAt(p.elev).toFixed(1)}`)
    .join(" ");
  const baseline = padTop + plotH;
  const area = `${path} L${xAt(totalKm).toFixed(1)} ${baseline.toFixed(1)} L${xAt(0).toFixed(1)} ${baseline.toFixed(1)} Z`;
  // Slope-coloured segments (gentle / moderate / steep).
  const slopeSegs = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const distM = Math.max(1, (b.distM ?? b.km * 1000) - (a.distM ?? a.km * 1000));
    const stroke = slopeStrokeColor(a.elev, b.elev, distM);
    slopeSegs.push(
      `<path class="region-elev__seg" d="M${xAt(a.km).toFixed(1)} ${yAt(a.elev).toFixed(1)} L${xAt(b.km).toFixed(1)} ${yAt(b.elev).toFixed(1)}" fill="none" stroke="${stroke}" />`,
    );
  }
  const label = opts.label || "Elevation profile";
  // data-elev-scale-* hold the *labelled* min/max (actual stage extremes).
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" class="region-elev__svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(label)}" preserveAspectRatio="none" data-elev-min="${labelMin}" data-elev-max="${labelMax}" data-elev-km="${kmLabel}" data-elev-range="${labelMax - labelMin}" data-elev-scale-min="${labelMin}" data-elev-scale-max="${labelMax}" data-elev-km-start="0" data-elev-km-end="${kmLabel}">
  <path class="region-elev__area" d="${area}" />
  ${slopeSegs.join("")}
</svg>
`;
}

/**
 * Region elev strip — per-region vertical scale (own min/max, ≥300 m span),
 * stage bands/ticks/numbers, HTML axis labels. Plot fills the compact card.
 */
function regionElevSvg(stageFeatures, sheetKmById, accent, label) {
  const w = 320;
  const h = 72;
  // Axis labels live in an HTML column beside the SVG — keep a modest SVG pad.
  const padL = 10;
  const padR = 8;
  const padTop = 6;
  const padBot = 12;
  const series = [];
  const bands = [];
  const boundaries = [];
  let kmOffset = 0;
  for (const feat of stageFeatures) {
    if (!feat) continue;
    const id = String(feat.properties?.id || "");
    const elevs = feat.properties?.elevations || [];
    const dists = feat.properties?.distances_m || [];
    const n = Math.min(elevs.length, dists.length);
    if (n < 2) continue;
    const trackKm = Math.max(0.01, (dists[n - 1] || 0) / 1000);
    const sheetKm =
      Number.isFinite(sheetKmById[id]) && sheetKmById[id] > 0 ? sheetKmById[id] : trackKm;
    const scale = sheetKm / trackKm;
    const startKm = kmOffset;
    boundaries.push({ distanceKm: startKm, label: id });
    const step = Math.max(1, Math.floor(n / 40));
    for (let i = 0; i < n; i += step) {
      series.push({
        km: kmOffset + (dists[i] / 1000) * scale,
        elev: elevs[i],
        distM: dists[i],
        stageId: id,
      });
    }
    const last = n - 1;
    series.push({
      km: kmOffset + sheetKm,
      elev: elevs[last],
      distM: dists[last],
      stageId: id,
    });
    kmOffset += sheetKm;
    bands.push({ startKm, endKm: kmOffset, accent, label: id });
  }
  if (series.length < 2) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" class="region-elev__svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none" data-elev-min="0" data-elev-max="0" data-elev-km="0" data-elev-range="0"></svg>\n`;
  }
  const totalKm = kmOffset || series[series.length - 1].km || 0.01;
  let minE = Infinity,
    maxE = -Infinity;
  for (const p of series) {
    minE = Math.min(minE, p.elev);
    maxE = Math.max(maxE, p.elev);
  }
  const { yMin, yMax } = paddedElevDomain(minE, maxE, 300);
  const elevSpan = Math.max(40, yMax - yMin);
  const labelMin = Math.round(minE);
  const labelMax = Math.round(maxE);
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBot;
  const xAt = (km) => padL + (km / Math.max(totalKm, 0.01)) * plotW;
  const yAt = (e) => padTop + plotH - ((e - yMin) / elevSpan) * plotH;
  const path = series
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(p.km).toFixed(1)} ${yAt(p.elev).toFixed(1)}`)
    .join(" ");
  const baseline = padTop + plotH;
  const area = `${path} L${xAt(totalKm).toFixed(1)} ${baseline.toFixed(1)} L${xAt(0).toFixed(1)} ${baseline.toFixed(1)} Z`;
  const bandRects = bands
    .map((b) => {
      const x1 = xAt(b.startKm);
      const x2 = xAt(b.endKm);
      const width = Math.max(0.5, x2 - x1);
      return `<rect class="region-elev__band" x="${x1.toFixed(1)}" y="${padTop}" width="${width.toFixed(1)}" height="${plotH.toFixed(1)}" fill="${escapeXml(b.accent)}" opacity="0.22" />`;
    })
    .join("");
  const ticks = boundaries
    .map((b) => {
      const x = xAt(b.distanceKm);
      return `<line class="region-elev__tick" x1="${x.toFixed(1)}" y1="${padTop}" x2="${x.toFixed(1)}" y2="${baseline.toFixed(1)}" />`;
    })
    .join("");
  const slopeSegs = [];
  for (let i = 1; i < series.length; i += 1) {
    const a = series[i - 1];
    const b = series[i];
    const distM = Math.max(
      1,
      ((b.km - a.km) / Math.max(totalKm, 0.01)) * totalKm * 1000,
    );
    const stroke = slopeStrokeColor(a.elev, b.elev, distM);
    slopeSegs.push(
      `<path class="region-elev__seg" d="M${xAt(a.km).toFixed(1)} ${yAt(a.elev).toFixed(1)} L${xAt(b.km).toFixed(1)} ${yAt(b.elev).toFixed(1)}" fill="none" stroke="${stroke}" />`,
    );
  }
  const labelItems = bands.map((b) => ({
    label: b.label,
    startX: xAt(b.startKm),
    endX: xAt(b.endKm),
  }));
  const placed = layoutStripLabels(labelItems, h - 1, h - 7);
  const underLabels = placed.map((p) => ({
    text: p.text,
    pct: (p.x / w) * 100,
  }));
  const kmText = formatKm(totalKm);
  const labelsAttr = escapeXml(JSON.stringify(underLabels));
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" class="region-elev__svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escapeXml(label)}" preserveAspectRatio="none" data-elev-min="${labelMin}" data-elev-max="${labelMax}" data-elev-km="${kmText}" data-elev-range="${labelMax - labelMin}" data-elev-scale-min="${labelMin}" data-elev-scale-max="${labelMax}" data-elev-km-start="0" data-elev-km-end="${kmText}" data-elev-under-labels="${labelsAttr}">
  ${bandRects}
  <path class="region-elev__area" d="${area}" />
  ${slopeSegs.join("")}
  ${ticks}
</svg>
`;
}

function elevFigureHtml(svg, className, alt, opts = {}) {
  // Inline SVG so Android Chrome always paints the profile (img+svg was blank for some owners).
  const inline = svg
    .replace(/^<\?xml[^>]*>\s*/i, "")
    .replace(/\saria-label="[^"]*"/g, "")
    .replace(/role="img"/, `role="img" aria-label="${escapeXml(alt)}"`);
  const title = opts.title
    ? `<div class="region-elev__head"><span class="region-elev__title">${escapeHtml(opts.title)}</span></div>`
    : "";

  // Parse scale + under-labels from the SVG so HTML overlays stay crisp at any width.
  const scaleMinMatch = inline.match(/data-elev-scale-min="([^"]+)"/);
  const scaleMaxMatch = inline.match(/data-elev-scale-max="([^"]+)"/);
  const underMatch = inline.match(/data-elev-under-labels="([^"]*)"/);
  const axisMin = scaleMinMatch ? Number(scaleMinMatch[1]) : NaN;
  const axisMax = scaleMaxMatch ? Number(scaleMaxMatch[1]) : NaN;
  let underLabels = [];
  if (underMatch?.[1]) {
    try {
      underLabels = JSON.parse(underMatch[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
    } catch {
      underLabels = [];
    }
  }
  const hasAxis = Number.isFinite(axisMin) && Number.isFinite(axisMax);
  const kmEndMatch = inline.match(/data-elev-km-end="([^"]*)"/);
  const kmEnd = kmEndMatch ? kmEndMatch[1] : "";
  const underHtml = underLabels
    .map(
      (l) =>
        `<span class="region-elev__label-html" style="left:${Number(l.pct).toFixed(2)}%">${escapeHtml(String(l.text))}</span>`,
    )
    .join("");
  const kmHtml =
    kmEnd !== ""
      ? `<span class="region-elev__km-html region-elev__km-html--start">0 km</span>
      <span class="region-elev__km-html region-elev__km-html--end">${escapeHtml(kmEnd)} km</span>`
      : "";
  const plot = hasAxis
    ? `<div class="region-elev__plot">
      <div class="region-elev__axis" aria-hidden="true">
        <span class="region-elev__axis-html region-elev__axis-html--max journey-elev-label journey-elev-label--y">${escapeHtml(formatElevM(axisMax))}</span>
        <span class="region-elev__axis-html region-elev__axis-html--min journey-elev-label journey-elev-label--y">${escapeHtml(formatElevM(axisMin))}</span>
      </div>
      <div class="region-elev__canvas">
        ${inline}
        ${kmHtml}
        ${underHtml}
      </div>
    </div>`
    : inline;

  return `<figure class="${className}"><div class="region-elev is-expanded">${title}${plot}</div></figure>`;
}

function slopeLegendHtml() {
  return `<div class="journey-slope-legend" aria-label="Slope key">
  <span><i style="background:#1b4332"></i>gentle</span>
  <span><i style="background:#f4a261"></i>moderate</span>
  <span><i style="background:#9b2226"></i>steep</span>
</div>`;
}

function mapFigureHtml(opts) {
  const { srcJpg, srcWebp, width, height, alt, className, eager, href } = opts;
  const loading = eager ? "eager" : "lazy";
  const fetchpriority = eager ? ' fetchpriority="high"' : "";
  const mapHref = href || "/route.html";
  const picture = `<picture>
    <source type="image/webp" srcset="${srcWebp}" />
    <img src="${srcJpg}" width="${width}" height="${height}" alt="${escapeHtml(alt)}" loading="${loading}" decoding="async"${fetchpriority} />
  </picture>`;
  return `<figure class="${className}">
  <a class="journey-map-link" href="${escapeHtml(mapHref)}">${picture}</a>
  <p class="journey-map-open"><a href="${escapeHtml(mapHref)}">Open on the map ›</a></p>
  <figcaption class="journey-credit">Basemap OpenFreeMap / OpenMapTiles · © OpenStreetMap contributors</figcaption>
</figure>`;
}

function loadMapManifest() {
  const path = join(outDir, "maps", "manifest.json");
  if (!existsSync(path)) {
    throw new Error(
      "Missing journey map PNGs. Run: node scripts/render-journey-maps.mjs",
    );
  }
  const data = JSON.parse(readFileSync(path, "utf8"));
  const byId = new Map((data.maps || []).map((m) => [m.id, m]));
  return byId;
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
    // Pure-Node dimension read — do not depend on ffprobe/apt in CI Pages builds.
    // Fail hard if measurement fails; silent 0.66×width fallbacks cause CLS.
    let measured;
    try {
      measured = imageSize(readFileSync(jpg));
    } catch (err) {
      throw new Error(
        `image-size failed for ${jpg}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const w = Number(measured?.width);
    const h = Number(measured?.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      throw new Error(`image-size returned invalid dimensions for ${jpg}: ${JSON.stringify(measured)}`);
    }
    out.push({ width: w, height: h, jpg, webp });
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

/**
 * Stage-style overlay caption. Never invent a subject — use landmark_name from
 * stage/region photo data when present; otherwise the place (town) alone.
 */
function photoOverlay(meta, placeFallback = "") {
  const place = String(meta?.town || placeFallback || "").trim();
  const landmark = String(meta?.landmark_name || "").trim();
  const title = landmark || place;
  if (!title) return "";
  const under =
    landmark && place && landmark.toLowerCase() !== place.toLowerCase()
      ? `<span>${escapeHtml(place)}</span>`
      : "";
  return `<div class="stage-photo__meta"><strong>${escapeHtml(title)}</strong>${under}</div>`;
}

function creditSubject(meta, placeFallback = "") {
  const place = String(meta?.town || placeFallback || "").trim();
  const landmark = String(meta?.landmark_name || "").trim();
  return landmark || place || "Photograph";
}

function pictureHtml(variants, alt, className, eager = false, overlayHtml = "") {
  if (!variants?.length) return "";
  const largest = variants[variants.length - 1];
  const srcsetWebp = variants.map((v) => `${publicUrl(v.webp)} ${v.width}w`).join(", ");
  const srcsetJpg = variants.map((v) => `${publicUrl(v.jpg)} ${v.width}w`).join(", ");
  const sizes = "(min-width: 900px) 720px, 100vw";
  const loading = eager ? "eager" : "lazy";
  const fetchpriority = eager ? ' fetchpriority="high"' : "";
  // Media frame uses stage-photo for the gradient caption overlay (Stage page styles).
  return `<figure class="${className}">
  <div class="stage-photo journey-photo-frame">
    <picture>
      <source type="image/webp" srcset="${srcsetWebp}" sizes="${sizes}" />
      <img src="${publicUrl(largest.jpg)}" srcset="${srcsetJpg}" sizes="${sizes}" width="${largest.width}" height="${largest.height}" alt="${escapeHtml(alt)}" loading="${loading}" decoding="async"${fetchpriority} />
    </picture>
    ${overlayHtml}
  </div>
</figure>`;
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

function isPilgrimStay(stay) {
  const cat = String(stay?.category || "")
    .toLowerCase()
    .replaceAll("-", "_");
  return cat === "pilgrim_hostel" || cat === "pilgrim";
}

/** Mirror of src/lib/accommodations.ts staySortPrice — sheet cost_note only. */
function staySortPrice(costNote) {
  const raw = String(costNote || "").trim();
  if (!raw || !/\d/.test(raw)) return null;
  const text = raw.replace(/[–—]/g, "-").replace(/(\d),(\d{2})(?!\d)/g, "$1.$2");
  const skipAround =
    /tourist tax|city tax|tassa|supplement|extra bed|breakfast extra|linen|towel|\bpet\b|cleaning/i;
  const currencyTagged =
    /(?:CHF|EUR|€|euros?)\s*~?\s*(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?|\b(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?\s*(?:CHF|EUR|€|euros?|PPPN)\b/gi;
  let match;
  while ((match = currencyTagged.exec(text)) !== null) {
    const low = Number(match[1] || match[2]);
    if (!Number.isFinite(low) || low <= 0) continue;
    if (low >= 1900 && low <= 2100) continue;
    const around = text.slice(Math.max(0, match.index - 48), match.index);
    if (skipAround.test(around)) continue;
    return low;
  }
  const loose = /(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*\d+(?:\.\d+)?)?/g;
  while ((match = loose.exec(text)) !== null) {
    const low = Number(match[1]);
    if (!Number.isFinite(low) || low < 5 || low > 800) continue;
    if (low >= 1900 && low <= 2100) continue;
    const around = text.slice(Math.max(0, match.index - 48), match.index);
    if (skipAround.test(around)) continue;
    if (/\b(?:person|people|pax|persone)s?\b/i.test(around) && low <= 8) continue;
    return low;
  }
  return null;
}

/** Cheapest stay among those closest to the trail/end (distance then price). */
function pickFallbackStay(stays) {
  const others = stays.filter((s) => !isPilgrimStay(s));
  if (!others.length) return null;
  others.sort((a, b) => {
    const da = Number.isFinite(a.distance_from_trail_m) ? a.distance_from_trail_m : 9e9;
    const db = Number.isFinite(b.distance_from_trail_m) ? b.distance_from_trail_m : 9e9;
    if (da !== db) return da - db;
    const pa = staySortPrice(a.cost_note) ?? 9e9;
    const pb = staySortPrice(b.cost_note) ?? 9e9;
    return pa - pb;
  });
  const closest = others[0];
  const closestDist = Number.isFinite(closest.distance_from_trail_m)
    ? closest.distance_from_trail_m
    : 9e9;
  const near = others.filter((s) => {
    const d = Number.isFinite(s.distance_from_trail_m) ? s.distance_from_trail_m : 9e9;
    return d <= closestDist + 50;
  });
  near.sort((a, b) => (staySortPrice(a.cost_note) ?? 9e9) - (staySortPrice(b.cost_note) ?? 9e9));
  return near[0] || closest;
}

function stripBedCountPhrases(raw) {
  let t = String(raw ?? "");
  if (!t) return "";
  const bedTypeAdj = String.raw`single|double|twin|bunk|sofa|queen|king|extra|folding|camp`;
  const patterns = [
    /(?:n[°o.]?\s*|no\.?\s*of\s*|number\s+of\s+)beds?(?:\s+available)?\s*[:=]?\s*(?:maximum\s+|max\.?\s+|up\s+to\s+)?\d+(?:\s*[+/]\s*\d+)*(?:\s*places?)?/gi,
    /\bbeds?\s*[:=]\s*\d+(?:\s*[+/]\s*\d+)*/gi,
    /(?:no\.?\s*of\s*)?places?\s*available\s*:?\s*\d+(?:\s*[/–—-]\s*\d+)?/gi,
    /\b(?:n[°o.]?\s*|numero\s+di\s+)?posti\s+letto(?:\s+disponibili)?\s*[:=]?\s*\d+/gi,
    /\d+\s+posti\s+letto\b/gi,
    /\bnombre\s+de\s+lits?\s*[:=]?\s*\d+/gi,
    /\blits?\s+disponibles?\s*[:=]?\s*\d+/gi,
    /\bdortoirs?\s+de\s+\d+\s+lits?\b/gi,
    /\bcapacity\s*[:=]?\s*\d+\b/gi,
    /\bmax(?:imum)?\s+\d+\s+(?:people|persons|personnes|persone)\b/gi,
    /\bpeut\s+accueillir\s+jusqu['']?\s*à\s+\d+\s+personnes\b/gi,
    /\bsleeps?\s+(?:up\s+to\s+)?\d+\b/gi,
    /\bsleeps?\s*[:=]\s*\d+\b/gi,
    /\(\s*\d+\s+beds?\s*\)/gi,
    /\(\s*sleeps?\s+\d+\s*\)/gi,
    /\d+\s+dormitory\s+beds?\b/gi,
    /\d+\s+beds?\s+only\b/gi,
    /\d+\s+beds?\s+in\s+(?:one\s+)?dorm(?:itory)?s?\b/gi,
    /\d+\s+bed\s+dormitor(?:y|ies)\b/gi,
    /\d+\s*places?\s*total\b/gi,
    /(?:for\s+a\s+)?total of\s+\d+\s+sleeping\s+places?\b/gi,
    /\d+\s*sleeping\s+places?\b/gi,
    new RegExp(
      String.raw`(?<![\w-])\d+(?:\s*[–—-]\s*\d+)?\s+(?!(?:${bedTypeAdj})\s)beds?\b(?!\s*rooms?\b)`,
      "gi",
    ),
    /(?<![\w-])\d+\s+lits?\b(?!\s+(?:simple|double|jumeau|jumeaux|superposés?))/gi,
  ];
  t = t.replace(/\bmunicipal\s+hostel,?\s*\d+\s*beds?\b/gi, "Municipal Hostel");
  for (const re of patterns) t = t.replace(re, "");
  t = t.replace(/\(\s*[;,]?\s*\)/g, "");
  t = t.replace(/\beach\s+with\s*[;:,]*\s*and\b/gi, "");
  t = t.replace(/\bwith\s*;+/gi, "");
  t = t.replace(/\bwith\s*:\s*(?=and\b|[;,.)]|$)/gi, "");
  t = t.replace(/\bwith\s+and\b/gi, "");
  t = t.replace(/\bwith\s*$/i, "");
  t = t.replace(/^[;,:.\s\-–—]+/, "").replace(/[;,:.\s\-–—]+$/, "");
  return t.replace(/\s{2,}/g, " ").trim();
}

function formatSleepsLabel(raw) {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (/^\d+$/.test(s) && Number(s) > 0) return `Sleeps ${s}`;
  if (/^\d+(?:\s*[+/]\s*\d+)+$/.test(s)) {
    const sum = s.split(/\s*[+/]\s*/).map(Number).reduce((a, b) => a + b, 0);
    if (sum > 0) return `Sleeps ${sum}`;
  }
  return "";
}

function stayItemHtml(s) {
  const meta = [];
  const cost = stripBedCountPhrases(s.cost_note);
  if (cost) meta.push(escapeHtml(cost));
  const sleeps = formatSleepsLabel(s.beds);
  if (sleeps) meta.push(escapeHtml(sleeps));
  if (Number.isFinite(s.distance_from_trail_m)) {
    meta.push(`${Math.round(s.distance_from_trail_m)} m from the trail`);
  }
  if (s.address) meta.push(escapeHtml(s.address));
  return `<li class="journey-stay">
      <div class="journey-stay__name">${escapeHtml(s.name)}</div>
      ${meta.length ? `<div class="journey-stay__meta">${meta.join(" · ")}</div>` : ""}
    </li>`;
}

function stayListHtml(stays, stageId) {
  const pilgrim = stays.filter(isPilgrimStay);
  if (pilgrim.length) {
    return `<ul class="journey-stays">${pilgrim.slice(0, 8).map(stayItemHtml).join("\n")}</ul>`;
  }
  const fallback = pickFallbackStay(stays);
  if (!fallback) {
    return `<p class="journey-stays__empty">No pilgrim hostel listed.</p>`;
  }
  return `<p class="journey-stays__fallback-label">No pilgrim hostel listed. A low-cost option nearby:</p>
<ul class="journey-stays journey-stays--fallback">${stayItemHtml(fallback)}</ul>`;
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
  const restDays = stages.filter(isRestDay);
  const arrivalDays = stages.filter(isArrivalDay);
  const totals = computeRouteTotals(stages);
  const totalKm = totals.totalKm;
  const totalMiles = totals.totalMiles;
  // Prefer ledeTemplate so brochure copy always tracks stages.json totals.
  if (copy.opening?.ledeTemplate) {
    copy.opening.lede = String(copy.opening.ledeTemplate)
      .replaceAll("{{ROUTE_KM}}", totals.kmExact)
      .replaceAll("{{ROUTE_MILES}}", totals.miles)
      .replaceAll("{{ROUTE_KM_ROUNDED}}", totals.kmRounded)
      .replaceAll("{{WALKING}}", String(totals.walkingStages))
      .replaceAll("{{SCHEDULE_CLAUSE}}", totals.scheduleClause);
  } else if (copy.opening?.lede) {
    copy.opening.lede = String(copy.opening.lede)
      .replaceAll("{{ROUTE_KM}}", totals.kmExact)
      .replaceAll("{{ROUTE_MILES}}", totals.miles)
      .replaceAll("{{ROUTE_KM_ROUNDED}}", totals.kmRounded)
      .replaceAll("{{WALKING}}", String(totals.walkingStages))
      .replaceAll("{{SCHEDULE_CLAUSE}}", totals.scheduleClause)
      .replace(
        /The route is [0-9][0-9,]*(?:\.[0-9]+)? km \([0-9][0-9,]* miles\)/,
        `The route is ${totals.kmExact} km (${totals.miles} miles)`,
      );
  }
  const firstDate = stages[0]?.date;
  const lastDate = stages[stages.length - 1]?.date;

  const credits = [];
  const townPhotoIndex = {}; // end town -> variants + credit
  const regionPhotoIndex = {};
  let townsWithPhoto = 0;
  let townsOmitted = 0;

  // --- maps & elevation ---
  // Elevation strips use sheet distances from stages.json (not raw GPX track km).
  const sheetKmById = Object.fromEntries(
    stages.map((s) => [String(s.id), Number(s.distance) || 0]),
  );
  const dayIndexById = Object.fromEntries(stages.map((s, i) => [String(s.id), i + 1]));
  const totalDays = stages.length;
  const mapManifest = loadMapManifest();

  // Per-stage / per-region elev scales (own min/max + ≥300 m span). Route page
  // keeps its shared Aigle→Rome scale separately.
  const featsByRegion = new Map();
  for (const region of REGIONS) {
    const feats = [];
    for (const id of region.stageIds) {
      if (/^[A-J]$/i.test(id)) continue;
      const feat = loadStageFeature(id);
      if (!feat) continue;
      if (!feat.properties) feat.properties = {};
      feat.properties.id = String(feat.properties.id || id);
      feats.push(feat);
    }
    featsByRegion.set(region.id, feats);
  }

  for (const region of REGIONS) {
    const feats = featsByRegion.get(region.id) || [];
    for (const feat of feats) {
      const id = String(feat.properties.id);
      writeFileSync(
        join(outDir, "elev", `stage-${id}.svg`),
        elevSvgFromFeature(feat, {
          accent: region.accent,
          label: `Stage ${id} elevation`,
          sheetKm: sheetKmById[id],
        }),
      );
    }
    const regionMapId = `region-${region.id}`;
    if (!mapManifest.has(regionMapId)) {
      throw new Error(`Missing pre-rendered map ${regionMapId}.jpg — run render-journey-maps.mjs`);
    }
    writeFileSync(
      join(outDir, "elev", `region-${region.id}.svg`),
      regionElevSvg(feats, sheetKmById, region.accent, `${region.name} elevation`),
    );
  }
  // Keep stage/region elev SVGs for QA; HTML inlines them for reliable mobile paint.
  if (!mapManifest.has("overview")) {
    throw new Error("Missing pre-rendered overview.jpg — run render-journey-maps.mjs");
  }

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

  const regionMeta = REGIONS.map((r) => {
    const regionStages = stages.filter((s) => r.stageIds.includes(String(s.id)));
    const walkingOnly = regionStages.filter((s) => !s.rest && !/^[A-J]$/i.test(String(s.id)));
    const km = Math.round(walkingOnly.reduce((n, s) => n + (s.distance || 0), 0) * 10) / 10;
    const dateRange = formatRegionDateRange(regionStages);
    return { ...r, stageCount: walkingOnly.length, km, dateRange, regionStages };
  });

  const regionLinks = regionMeta
    .map((r) => {
      const metaBits = [`${r.stageCount} stages · ${r.km} km`];
      if (r.dateRange) metaBits.push(r.dateRange);
      return `<li>
      <a class="journey-region-index__link" href="#region-${r.id}" style="--region-accent:${r.accent}">
        <span class="journey-region-index__node" aria-hidden="true"></span>
        <span class="journey-region-index__txt">
          <span class="journey-region-index__name">${escapeHtml(r.short)}</span>
          <span class="journey-region-index__meta">${escapeHtml(metaBits.join(" · "))}</span>
        </span>
        <svg class="journey-region-index__arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
      </a>
    </li>`;
    })
    .join("\n");

  // Dropdown always includes date range (owner-required): “Switzerland · 29 May – 2 June”
  const regionSelectOptions = regionMeta
    .map((r) => {
      const label = r.dateRange ? `${r.name} · ${r.dateRange}` : r.name;
      return `<option value="#region-${r.id}">${escapeHtml(label)}</option>`;
    })
    .join("\n");

  let body = "";
  body += `<section class="page-splash page-splash--compact page-splash--journey" aria-labelledby="journey-title">
  <div class="hero-watermark" aria-hidden="true">
    <img src="/assets/branding/watermark-crest-white.svg" alt="" width="220" height="212" loading="lazy" decoding="async" />
  </div>
  <div class="page-splash__inner">
    <div class="route-band-crumb" id="route-band-crumb"><nav class="breadcrumbs" aria-label="Breadcrumb"><ol class="breadcrumbs__list"><li class="breadcrumbs__item"><a href="/">Home</a></li><li class="breadcrumbs__sep" aria-hidden="true">›</li><li class="breadcrumbs__item"><span aria-current="page">The Route</span></li></ol></nav></div>
    <nav class="route-section-tabs" aria-label="Route sections">
      <div class="route-section-tabs__row">
        <ul class="route-section-tabs__list">
          <li class="route-section-tabs__item"><a class="route-section-tabs__link" href="/journey.html" aria-current="page">Overview</a></li>
          <li class="route-section-tabs__item"><a class="route-section-tabs__link" href="/route.html">Map</a></li>
          <li class="route-section-tabs__item"><a class="route-section-tabs__link" href="/stages.html">Stages</a></li>
          <li class="route-section-tabs__item"><a class="route-section-tabs__link" href="/waymarks.html">Waymarks</a></li>
        </ul>
      </div>
    </nav>
    <h1 id="journey-title">${escapeHtml(copy.opening.title)}</h1>
    <p class="splash-sub">Aigle to Rome</p>
  </div>
</section>
<nav class="journey-stickynav" id="journey-stickynav" aria-label="Journey navigation">
  <div class="journey-stickynav__inner wrap">
    <label class="journey-stickynav__jump" for="journey-region-select">
      <span class="sr-only">Go to region</span>
      <select id="journey-region-select" aria-label="Go to region">
        <option value="">Choose a region…</option>
        ${regionSelectOptions}
      </select>
    </label>
    <div class="journey-stickynav__region" id="journey-stickynav-here" aria-live="polite">
      <span class="journey-stickynav__accent" aria-hidden="true"></span>
      <div class="journey-stickynav__copy">
        <span class="journey-stickynav__name">Overview</span>
        <span class="journey-stickynav__stage" hidden></span>
      </div>
      <span class="journey-stickynav__meta"></span>
    </div>
    <a class="journey-stickynav__top" href="#journey-title" aria-label="Back to top"><span aria-hidden="true">↑</span> Top</a>
  </div>
</nav>
<section class="journey-open" aria-label="Journey overview">
  <div class="journey-open__inner wrap">
    ${pictureHtml(
      heroVariants,
      heroImg?.landmark_name || "Great St Bernard Pass",
      "journey-hero-photo",
      true,
      photoOverlay(heroCredit, heroImg?.town || "Great St Bernard Pass"),
    )}
    <p class="journey-lede">${escapeHtml(copy.opening.lede)}</p>
    <ul class="journey-stats" aria-label="Route figures">
      ${stats.map((s) => `<li><strong>${escapeHtml(s.value)}</strong><span>${escapeHtml(s.label)}</span></li>`).join("\n")}
    </ul>
    ${(() => {
      const m = mapManifest.get("overview");
      return mapFigureHtml({
        srcJpg: `/images/journey/maps/${m.id}.jpg`,
        srcWebp: `/images/journey/maps/${m.id}.webp`,
        width: m.width,
        height: m.height,
        alt: "Overview map of the Via Francigena coloured by region",
        className: "journey-overview-map",
        eager: true,
        href: "/route.html",
      });
    })()}
    <nav class="journey-region-index" aria-label="Regions">
      <h2 class="journey-region-index__title">Regions</h2>
      <ol>${regionLinks}</ol>
    </nav>
  </div>
</section>`;

  for (let ri = 0; ri < REGIONS.length; ri += 1) {
    const region = REGIONS[ri];
    const nextRegion = REGIONS[ri + 1] || null;
    const regionStages = stages.filter((s) => region.stageIds.includes(String(s.id)));
    const regionWalking = regionStages.filter((s) => !s.rest && !/^[A-J]$/i.test(String(s.id)));
    const km =
      Math.round(regionWalking.reduce((n, s) => n + (s.distance || 0), 0) * 10) / 10;
    const from = regionWalking[0]?.start || regionStages[0]?.start || "";
    const to = regionWalking[regionWalking.length - 1]?.end || "";
    const blurb = copy.regions[region.id]?.sentences || [];
    const regionPhoto = regionPhotoIndex[region.id];
    const regionElev = readFileSync(join(outDir, "elev", `region-${region.id}.svg`), "utf8");

    const lightRegion = region.id === "switzerland" || region.id === "aosta";
    const stickyMeta = regionStickyMeta(regionStages);
    const regionDates = formatRegionDateRange(regionStages);
    body += `
<section class="journey-region${lightRegion ? " journey-region--light" : ""}" id="region-${region.id}" data-region-id="${region.id}" data-region-name="${escapeHtml(region.name)}" data-region-meta="${escapeHtml(stickyMeta)}" data-region-dates="${escapeHtml(regionDates)}" style="--region-accent:${region.accent}">
  <div class="wrap journey-region__body">
    <div class="journey-region__chapter">
      <header class="journey-region__banner">
        <h2>${escapeHtml(region.name)}</h2>
        ${regionDates ? `<p class="journey-region__dates">${escapeHtml(regionDates)}</p>` : ""}
      </header>
      ${pictureHtml(
        regionPhoto?.variants,
        regionPhoto?.credit?.landmark_name || region.name,
        "journey-region-photo",
        false,
        photoOverlay(regionPhoto?.credit, region.name),
      )}
      <div class="journey-region__copy">
        ${blurb.map((s) => `<p>${escapeHtml(s)}</p>`).join("\n")}
        <p class="journey-region__summary"><strong>${regionWalking.length} stages · ${km} km</strong> · from ${escapeHtml(from)} to ${escapeHtml(to)}</p>
      </div>
      ${(() => {
        const m = mapManifest.get(`region-${region.id}`);
        return (
          mapFigureHtml({
            srcJpg: `/images/journey/maps/${m.id}.jpg`,
            srcWebp: `/images/journey/maps/${m.id}.webp`,
            width: m.width,
            height: m.height,
            alt: `${region.name} stages map`,
            className: "journey-region-map",
            eager: false,
            href: `/route.html?region=${encodeURIComponent(region.id)}`,
          }) +
          "\n      " +
          slopeLegendHtml()
        );
      })()}
      ${elevFigureHtml(regionElev, "journey-region-elev", `${region.name} elevation strip`, {
        title: `Elevation · ${region.name}`,
      })}
    </div>
    <div class="journey-stage-stack">`;

    for (const s of regionStages) {
      const dayN = dayIndexById[String(s.id)] || "";
      const dayLabel = dayN ? `Day ${dayN} of ${totalDays}` : "";
      if (s.rest) {
        const kind = nonWalkingLabel(s);
        const kindClass = isArrivalDay(s) ? "journey-rest journey-arrival" : "journey-rest";
        body += `
      <aside class="${kindClass}" id="day-${escapeHtml(String(s.id))}" aria-label="${escapeHtml(kind)}" data-region-name="${escapeHtml(region.name)}" data-stage-label="${escapeHtml(kind)} · ${escapeHtml(s.start)}">
        <p class="journey-day">${escapeHtml(dayLabel)}</p>
        <p><strong>${escapeHtml(kind)}</strong> · ${escapeHtml(s.start)} · ${escapeHtml(formatDate(s.date))}</p>
      </aside>`;
        continue;
      }

      const photo = townPhotoIndex[s.end];
      const townBlurb = copy.towns[s.end] || "";
      const stays = loadStays(String(s.id));
      const stageElev = readFileSync(join(outDir, "elev", `stage-${s.id}.svg`), "utf8");
      const stageLabel = `Stage ${s.id} · ${s.start} to ${s.end}`;
      const photoBlock = photo
        ? pictureHtml(
            photo.variants,
            photo.credit?.landmark_name || s.end,
            "journey-stage-photo",
            false,
            photoOverlay(photo.credit, s.end),
          )
        : "";

      body += `
      <article class="journey-stage" id="stage-${escapeHtml(String(s.id))}" data-region-name="${escapeHtml(region.name)}" data-stage-label="${escapeHtml(stageLabel)}">
        <header class="journey-stage__head">
          <p class="journey-day">${escapeHtml(dayLabel)}</p>
          <h3>Stage ${escapeHtml(String(s.id))} · ${escapeHtml(s.start)} to ${escapeHtml(s.end)}</h3>
          <p class="journey-stage__date">${escapeHtml(formatDate(s.date))}</p>
        </header>
        ${photoBlock}
        ${townBlurb ? `<p class="journey-stage__town">${escapeHtml(townBlurb)}</p>` : ""}
        <dl class="journey-stage__facts">
          <div><dt>Distance</dt><dd>${escapeHtml(String(s.distance))} km</dd></div>
          <div><dt>Climbing</dt><dd>${escapeHtml(String(Math.round(s.ascent)))} m</dd></div>
          <div><dt>Descent</dt><dd>${escapeHtml(String(Math.round(s.descent)))} m</dd></div>
        </dl>
        ${elevFigureHtml(stageElev, "journey-stage-elev", `Stage ${s.id} elevation profile`)}
        <div class="journey-stage__stay">
          <h4>Where to stay</h4>
          ${stayListHtml(stays, s.id)}
        </div>
        <p class="journey-stage__cta">
          <a class="journey-stage__link" href="/stage.html?id=${escapeHtml(String(s.id))}">Stage details and all places to stay</a>
        </p>
      </article>`;
    }

    const nextHtml = nextRegion
      ? `<p class="journey-region__next"><a href="#region-${nextRegion.id}">Next: ${escapeHtml(nextRegion.name)} ›</a></p>`
      : `<p class="journey-region__next"><a href="#journey-close-title">Arriving in Rome ›</a></p>`;

    body += `
    </div>
    ${nextHtml}
  </div>
</section>`;
  }

  body += `
<section class="journey-close wrap" aria-labelledby="journey-close-title">
  <h2 id="journey-close-title">Arriving in Rome</h2>
  <p>${escapeHtml(copy.closing.paragraph)} <a href="/planner.html">Pilgrimage Planner</a> · <a href="/join.html">Join</a>.</p>
  <p class="journey-close__meta muted">${totalKm} km · ${totalMiles} miles · ${walking.length} walking stages · ${
    arrivalDays.length === 1 ? "an arrival day" : `${arrivalDays.length} arrival days`
  } · ${restDays.length} rest days · ${formatDate(firstDate)} – ${formatDate(lastDate)}</p>
  <p class="journey-photo-credits-link"><a href="/credits.html">Photo credits</a></p>
</section>`;

  writeFileSync(join(dataOut, "journey-content.fragment.html"), body);

  // --- Photo credits page (noindex companion) ---
  const creditEntries = [];
  const pushCredit = (entry) => {
    if (!entry?.commons_url && !entry?.author) return;
    creditEntries.push(entry);
  };

  const heroThumb = heroVariants[0] ? publicUrl(heroVariants[0].jpg) : "";
  pushCredit({
    group: "opening",
    groupLabel: "Opening",
    kind: "hero",
    subject: creditSubject(heroCredit, "Great St Bernard Pass"),
    place: heroCredit.town || "Great St Bernard Pass",
    author: heroCredit.author,
    license: heroCredit.license,
    license_url: heroCredit.license_url,
    commons_url: heroCredit.commons_url,
    thumb: heroThumb,
  });

  for (const region of REGIONS) {
    const rp = regionPhotoIndex[region.id];
    if (rp?.credit) {
      pushCredit({
        group: region.id,
        groupLabel: region.name,
        kind: "region",
        subject: creditSubject(rp.credit, region.name),
        place: rp.credit.town || region.name,
        author: rp.credit.author,
        license: rp.credit.license,
        license_url: rp.credit.license_url,
        commons_url: rp.credit.commons_url,
        thumb: rp.variants?.[0] ? publicUrl(rp.variants[0].jpg) : "",
      });
    }
    const regionStages = stages.filter((s) => region.stageIds.includes(String(s.id)));
    for (const s of regionStages) {
      if (s.rest || /^[A-J]$/i.test(String(s.id))) continue;
      const photo = townPhotoIndex[s.end];
      if (!photo?.credit) continue;
      pushCredit({
        group: region.id,
        groupLabel: region.name,
        kind: "stage",
        stageId: s.id,
        subject: creditSubject(photo.credit, s.end),
        place: photo.credit.town || s.end,
        author: photo.credit.author,
        license: photo.credit.license,
        license_url: photo.credit.license_url,
        commons_url: photo.credit.commons_url,
        thumb: photo.variants?.[0] ? publicUrl(photo.variants[0].jpg) : "",
      });
    }
  }

  // Also list every stage-page photo from the shared bundle (dedupe by commons_url).
  const seenCommons = new Set(creditEntries.map((c) => c.commons_url).filter(Boolean));
  for (const img of imagesBundle.stages || []) {
    if (!img.commons_url || seenCommons.has(img.commons_url)) continue;
    seenCommons.add(img.commons_url);
    const region = REGIONS.find((r) => r.stageIds.includes(String(img.stage_number)));
    pushCredit({
      group: region?.id || "stages",
      groupLabel: region?.name || "Stage photos",
      kind: "stage-page",
      stageId: img.stage_number,
      subject: creditSubject(img, img.town),
      place: img.town || "",
      author: img.author,
      license: img.license,
      license_url: img.license_url,
      commons_url: img.commons_url,
      thumb: img.local_url
        ? `/${String(img.local_url).replace(/^\.\//, "")}`
        : img.thumb_url?.startsWith("http")
          ? img.thumb_url
          : img.thumb_url
            ? `/${String(img.thumb_url).replace(/^\.\//, "")}`
            : "",
    });
  }

  const groupOrder = ["opening", ...REGIONS.map((r) => r.id), "stages"];
  const byGroup = new Map();
  for (const e of creditEntries) {
    if (!byGroup.has(e.group)) byGroup.set(e.group, []);
    byGroup.get(e.group).push(e);
  }

  let creditsBody = `<section class="page-splash page-splash--compact page-splash--journey" aria-labelledby="photo-credits-title">
  <div class="page-splash__inner">
    <p class="eyebrow">The Route</p>
    <h1 id="photo-credits-title">Photo credits</h1>
    <p class="splash-sub">Photographs are from Wikimedia Commons.</p>
  </div>
</section>
<section class="photo-credits wrap">
  <p class="photo-credits__lede">Photographs are from Wikimedia Commons. Map tiles remain attributed on each map (OpenFreeMap / OpenMapTiles · © OpenStreetMap contributors).</p>
  <p class="photo-credits__back"><a href="/journey.html">← Back to The Route</a></p>`;

  for (const gid of groupOrder) {
    const list = byGroup.get(gid);
    if (!list?.length) continue;
    const label = list[0].groupLabel || gid;
    creditsBody += `
  <section class="photo-credits__group" aria-labelledby="credits-${escapeHtml(gid)}">
    <h2 id="credits-${escapeHtml(gid)}">${escapeHtml(label)}</h2>
    <ul class="photo-credits__list">`;
    for (const e of list) {
      const lic = e.license_url
        ? `<a href="${escapeHtml(e.license_url)}" rel="noopener noreferrer">${escapeHtml(e.license || "Licence")}</a>`
        : escapeHtml(e.license || "");
      const commons = e.commons_url
        ? `<a href="${escapeHtml(e.commons_url)}" rel="noopener noreferrer">Wikimedia Commons</a>`
        : "";
      const stageBit =
        e.stageId != null ? `<span class="photo-credits__stage">Stage ${escapeHtml(String(e.stageId))}</span>` : "";
      const thumb = e.thumb
        ? `<img src="${escapeHtml(e.thumb)}" alt="" width="120" height="80" loading="lazy" decoding="async" />`
        : "";
      creditsBody += `
      <li class="photo-credits__item">
        <div class="photo-credits__thumb">${thumb}</div>
        <div class="photo-credits__info">
          <p class="photo-credits__subject">${escapeHtml(e.subject)}</p>
          ${e.place ? `<p class="photo-credits__place">${escapeHtml(e.place)}</p>` : ""}
          ${stageBit}
          <p class="photo-credits__meta">Photo: ${escapeHtml(e.author || "Unknown")}${lic ? ` · ${lic}` : ""}${commons ? ` · ${commons}` : ""}</p>
        </div>
      </li>`;
    }
    creditsBody += `
    </ul>
  </section>`;
  }
  creditsBody += `
</section>`;

  writeFileSync(join(dataOut, "photo-credits.fragment.html"), creditsBody);
  writeFileSync(
    join(dataOut, "journey-credits.json"),
    JSON.stringify(
      {
        generated: new Date().toISOString().slice(0, 10),
        stats: {
          totalKm,
          totalMiles,
          walkingStages: walking.length,
          arrivalDays: arrivalDays.length,
          restDays: restDays.length,
          days: stages.length,
          regions: REGIONS.length,
          townsWithPhoto,
          townsOmitted,
          creditEntries: creditEntries.length,
        },
        credits: creditEntries,
      },
      null,
      2,
    ),
  );

  console.log(
    `journey assets: ${townsWithPhoto} town photos, ${townsOmitted} omitted, ${totalKm} km / ${totalMiles} mi, ${creditEntries.length} credit rows`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
