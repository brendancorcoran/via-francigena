#!/usr/bin/env node
/**
 * Real-time live verification (NO --virtual-time-budget).
 *
 * Usage:
 *   VF_BASE_URL=https://threescoreyearsandten.org npm run verify:live
 *   node scripts/verify-live.mjs https://threescoreyearsandten.org
 *   VF_CHROME_PATH=/usr/bin/google-chrome VF_OUT_DIR=/tmp/vf-live npm run verify:live
 *
 * Asserts route/stage/planner/follow maps drop their loading veil, paint a
 * non-blank canvas with route pixels, show slope colours at region zoom
 * (≥2 of gentle/moderate/steep via pixel sample on the route line), crest
 * naturalWidth>0, and no horizontal overflow — at 1440 and 390 (iPhone UA).
 * Screenshots are taken in the same tick the slope assertion passes.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const BASE = (process.argv[2] || process.env.VF_BASE_URL || "https://threescoreyearsandten.org").replace(
  /\/$/,
  "",
);
const OUT_DIR = process.env.VF_OUT_DIR || "/opt/cursor/artifacts/verify-live";
const CHROME =
  process.env.VF_CHROME_PATH ||
  process.env.CHROME_PATH ||
  "/usr/bin/google-chrome";
const GOTO_MS = Number(process.env.VF_VERIFY_GOTO_MS || 45000);
const IDLE_MS = Number(process.env.VF_VERIFY_IDLE_MS || 35000);

mkdirSync(OUT_DIR, { recursive: true });

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 1000, deviceScaleFactor: 1 },
  {
    name: "mobile",
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    userAgent: IPHONE_UA,
    isMobile: true,
    hasTouch: true,
  },
];

const PAGES = [
  {
    id: "route-all",
    path: "/route.html",
    mapSel: "#map",
    loadingSel: "#map-loading",
    expectSlope: false,
    expectCrest: true,
  },
  {
    id: "route-aosta",
    path: "/route.html?region=aosta",
    mapSel: "#map",
    loadingSel: "#map-loading",
    expectSlope: true,
    expectCrest: true,
  },
  {
    id: "route-switzerland",
    path: "/route.html?region=switzerland",
    mapSel: "#map",
    loadingSel: "#map-loading",
    expectSlope: true,
    expectCrest: true,
  },
  {
    id: "route-aosta-7",
    path: "/route.html?region=aosta&id=7",
    mapSel: "#map",
    loadingSel: "#map-loading",
    expectSlope: true,
    expectCrest: true,
  },
  {
    id: "stage-6",
    path: "/stage.html?id=6",
    mapSel: "#stage-map",
    loadingSel: "#stage-map-loading",
    expectSlope: true,
    expectCrest: true,
  },
  {
    id: "planner-6-12",
    path: "/planner.html?from=6&to=12",
    mapSel: "#planner-map",
    loadingSel: null,
    expectSlope: true,
    expectCrest: true,
  },
  {
    id: "follow",
    path: "/follow.html",
    mapSel: "#follow-map, #map",
    loadingSel: "#follow-map-loading",
    expectSlope: false,
    expectCrest: true,
  },
];

/**
 * vite preview 301s `/route.html?x=1` → `/route` (drops search). Prefer the
 * extensionless form when the server redirects that way; keep `.html` on Pages.
 */
async function gotoPreserveQuery(page, base, path) {
  const target = new URL(path, base.endsWith("/") ? base : `${base}/`);
  await page.goto(target.href, {
    waitUntil: "domcontentloaded",
    timeout: GOTO_MS,
  });
  const landed = new URL(page.url());
  if (target.search && landed.search !== target.search) {
    const bare = target.pathname.replace(/\.html$/i, "");
    const retry = `${landed.origin}${bare}${target.search}${target.hash}`;
    await page.goto(retry, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  }
}

/**
 * Sample canvas pixels along vf-slope (preferred) or vf-route/vf-stage geometry.
 * Classifies gentle / moderate / steep / navy using slope paint hues.
 * Injected into the page via Function().
 *
 * Mobile/retina: stage markers sit on the line, so a single midpoint + 3×3 often
 * reads navy only. Sample several vertices per segment and a wider ring so
 * gentle/moderate/steep ink beside markers still counts.
 */
function sampleSlopeLinePixels(map, canvas) {
  const empty = { navy: 0, green: 0, orange: 0, crimson: 0, samples: 0, classes: 0 };
  if (!map || !canvas) return empty;
  const wrap = map.getContainer?.();
  const cssW = wrap?.clientWidth || 0;
  const cssH = wrap?.clientHeight || 0;
  if (cssW < 8 || cssH < 8) return empty;

  const scaleX = canvas.width / cssW;
  const scaleY = canvas.height / cssH;

  /** Push LineString or MultiLineString coords into `out`. */
  const pushLineSamples = (line, out, maxPts) => {
    if (!Array.isArray(line) || !line.length) return;
    if (typeof line[0]?.[0] === "number") {
      const n = Math.min(maxPts, Math.max(1, line.length));
      for (let k = 0; k < n; k++) {
        const t = n === 1 ? 0.5 : k / (n - 1);
        const idx = Math.min(line.length - 1, Math.floor(t * (line.length - 1)));
        if (line[idx]) out.push(line[idx]);
      }
      return;
    }
    if (Array.isArray(line[0])) {
      for (const part of line) pushLineSamples(part, out, maxPts);
    }
  };

  /** @type {number[][]} */
  let coords = [];
  try {
    const slopeFeats = map.getSource?.("vf-slope")?.serialize?.()?.data?.features || [];
    for (const f of slopeFeats) {
      pushLineSamples(f?.geometry?.coordinates, coords, 3);
    }
  } catch {
    /* ignore */
  }
  if (!coords.length) {
    try {
      const ser =
        map.getSource?.("vf-route")?.serialize?.() || map.getSource?.("vf-stage")?.serialize?.();
      const data = ser?.data;
      const feats = data?.features || (data?.geometry ? [data] : []);
      for (const f of feats) {
        pushLineSamples(f?.geometry?.coordinates, coords, 24);
      }
    } catch {
      /* ignore */
    }
  }

  const c2 = document.createElement("canvas");
  c2.width = canvas.width;
  c2.height = canvas.height;
  const ctx = c2.getContext("2d", { willReadFrequently: true });
  if (!ctx) return empty;
  try {
    ctx.drawImage(canvas, 0, 0);
  } catch {
    return empty;
  }
  const { data } = ctx.getImageData(0, 0, c2.width, c2.height);

  let navy = 0;
  let green = 0;
  let orange = 0;
  let crimson = 0;
  let samples = 0;

  const classify = (r, g, b) => {
    // Gentle #1b4332 / #2d6a4f family (dark green)
    if (g > r + 10 && g > b + 6 && g > 40 && r < 110 && b < 110) return "green";
    // Moderate #f4a261 / #e76f51 family (orange) — allow AA blends
    if (r > 140 && g > 70 && g < 220 && b < 160 && r > b + 20 && r >= g) return "orange";
    // Steep #9b2226 family (crimson)
    if (r > 95 && r > g + 25 && r > b + 25 && g < 130 && b < 130) return "crimson";
    // Navy overview #062038 (and anti-aliased ~16,40,61)
    if (r < 60 && g < 70 && b < 110 && b >= r && g + b > r + 20) return "navy";
    return null;
  };

  // Cross + corners out to ±4 CSS px — clears marker discs on mobile DPR=2.
  const OFFSETS = [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [2, 0],
    [-2, 0],
    [0, 2],
    [0, -2],
    [3, 0],
    [-3, 0],
    [0, 3],
    [0, -3],
    [4, 0],
    [-4, 0],
    [0, 4],
    [0, -4],
    [2, 2],
    [-2, -2],
    [2, -2],
    [-2, 2],
    [3, 3],
    [-3, -3],
  ];

  const probeCss = (cssX, cssY) => {
    for (const [dx, dy] of OFFSETS) {
      const px = Math.max(0, Math.min(c2.width - 1, Math.round((cssX + dx) * scaleX)));
      const py = Math.max(0, Math.min(c2.height - 1, Math.round((cssY + dy) * scaleY)));
      const i = (c2.width * py + px) << 2;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      if (a < 160) continue;
      samples += 1;
      const kind = classify(r, g, b);
      if (kind === "green") green += 1;
      else if (kind === "orange") orange += 1;
      else if (kind === "crimson") crimson += 1;
      else if (kind === "navy") navy += 1;
    }
  };

  let onscreen = 0;
  if (coords.length) {
    for (const c of coords) {
      try {
        const p = map.project(c);
        if (p.x < 1 || p.y < 1 || p.x > cssW - 1 || p.y > cssH - 1) continue;
        onscreen += 1;
        probeCss(p.x, p.y);
      } catch {
        /* ignore */
      }
    }
  }
  // Fallback grid when geometry projects off-screen (fit still flying) or empty.
  if (!onscreen) {
    const step = Math.max(2, Math.floor(Math.min(cssW, cssH) / 50));
    for (let y = 0; y < cssH; y += step) {
      for (let x = 0; x < cssW; x += step) probeCss(x, y);
    }
  }

  const classes = [green > 0, orange > 0, crimson > 0].filter(Boolean).length;
  return { navy, green, orange, crimson, samples, classes };
}

/** Single in-page inspect used for both readiness polling and final assertion. */
function inspectArgs(pageDef) {
  return {
    mapSel: pageDef.mapSel,
    loadingSel: pageDef.loadingSel,
    expectSlope: pageDef.expectSlope,
    sampleSrc: sampleSlopeLinePixels.toString(),
  };
}

function inspectInPage({ mapSel, loadingSel, expectSlope, sampleSrc }) {
  const sampleSlopeLinePixels = new Function(`return (${sampleSrc})`)();
  const host =
    document.querySelector(mapSel) ||
    document.querySelector("#map") ||
    document.querySelector("#stage-map") ||
    document.querySelector("#planner-map") ||
    document.querySelector("#follow-map");
  const map = host?.__vfMap;
  const canvas =
    host?.querySelector?.("canvas.maplibregl-canvas") || host?.querySelector?.("canvas");
  const loading = loadingSel ? document.querySelector(loadingSel) : null;
  const crest = document.querySelector(".brand__crest");
  const pix = sampleSlopeLinePixels(map, canvas);
  let slopeFeats = 0;
  let routeHits = 0;
  try {
    const wrap = map?.getContainer?.();
    const W = wrap?.clientWidth || 0;
    const H = wrap?.clientHeight || 0;
    const bbox =
      W > 8 && H > 8
        ? [
            [2, 2],
            [Math.max(3, W - 2), Math.max(3, H - 2)],
          ]
        : null;
    if (bbox && map?.getLayer?.("vf-route-line")) {
      routeHits = map.queryRenderedFeatures(bbox, {
        layers: ["vf-route-line", "vf-route-halo"].filter((id) => map.getLayer(id)),
      }).length;
    }
    if (bbox && map?.getLayer?.("vf-stage-line")) {
      routeHits += map.queryRenderedFeatures(bbox, {
        layers: ["vf-stage-line", "vf-stage-halo"].filter((id) => map.getLayer(id)),
      }).length;
    }
    if (bbox && map?.getLayer?.("vf-slope")) {
      slopeFeats = map.queryRenderedFeatures(bbox, { layers: ["vf-slope"] }).length;
    }
  } catch {
    /* ignore */
  }
  const doc = document.documentElement;
  return {
    hasMap: Boolean(map),
    canvasW: canvas?.width || 0,
    canvasH: canvas?.height || 0,
    loadingGone:
      !loading ||
      loading.hidden ||
      loading.classList.contains("is-done") ||
      loading.getAttribute("aria-busy") !== "true",
    routeLayer: Boolean(map?.getLayer?.("vf-route-line") || map?.getLayer?.("vf-stage-line")),
    slopeLayer: Boolean(map?.getLayer?.("vf-slope")),
    routeHits,
    slopeFeats,
    pix,
    pixelClasses: pix.classes,
    crestNw: crest?.naturalWidth || 0,
    crestComplete: Boolean(crest?.complete),
    overflow: doc.scrollWidth > doc.clientWidth + 1,
    zoom: map?.getZoom?.() ?? null,
    legendHidden: (() => {
      const leg =
        document.querySelector("#slope-legend") ||
        document.querySelector("#stage-slope-legend") ||
        document.querySelector("#planner-slope-legend");
      return !leg || leg.hidden || leg.hasAttribute("hidden");
    })(),
    expectSlope,
  };
}

/**
 * Poll until judge() would PASS, then screenshot in the same tick as the
 * passing inspect (no separate wait→inspect gap that can race slope paint).
 */
async function waitAssertAndShot(page, pageDef, shotPath) {
  const deadline = Date.now() + IDLE_MS;
  let lastInfo = null;
  let lastFails = ["map-ready"];
  while (Date.now() < deadline) {
    lastInfo = await page.evaluate(inspectInPage, inspectArgs(pageDef));
    lastFails = judge(pageDef, lastInfo);
    if (lastFails.length === 0) {
      // Same moment the assertion passes — capture proof immediately.
      await page.screenshot({ path: shotPath, type: "png", animations: "disabled" });
      return lastInfo;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  try {
    await page.screenshot({ path: shotPath, type: "png", animations: "disabled" });
  } catch {
    /* ignore */
  }
  if (lastInfo) return lastInfo;
  throw new Error(`map-ready timeout (${pageDef.id}): ${lastFails.join(",")}`);
}

function judge(pageDef, info) {
  const fails = [];
  if (!info.hasMap) fails.push("no-map");
  if (info.canvasW < 32 || info.canvasH < 32) fails.push("blank-canvas");
  if (!info.loadingGone) fails.push("veil-stuck");
  if (!info.routeLayer && !info.slopeLayer) fails.push("no-route-layer");
  const routePixels =
    info.pix.navy + info.pix.green + info.pix.orange + info.pix.crimson;
  const hasRouteInk =
    routePixels > 0 || (info.routeHits || 0) > 0 || (info.slopeFeats || 0) > 0;
  if (!hasRouteInk) fails.push("no-route-pixels");
  if (pageDef.expectSlope) {
    if (!info.slopeLayer) fails.push("no-slope-layer");
    if ((info.pixelClasses || 0) < 2) {
      fails.push(
        `slope-pixels<2(g=${info.pix.green},o=${info.pix.orange},c=${info.pix.crimson})`,
      );
    }
    if (info.legendHidden) fails.push("legend-hidden");
  }
  if (pageDef.expectCrest && !(info.crestNw > 0 && info.crestComplete)) fails.push("crest");
  if (info.overflow) fails.push("h-overflow");
  return fails;
}

const rows = [];
let browser;
try {
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
    ],
  });
} catch (err) {
  console.error(`Failed to launch Chrome at ${CHROME}:`, err);
  process.exit(2);
}

console.log(`verify-live base=${BASE} chrome=${CHROME} out=${OUT_DIR}`);

for (const vp of VIEWPORTS) {
  for (const pageDef of PAGES) {
    const label = `${pageDef.id}@${vp.name}`;
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: vp.deviceScaleFactor,
      userAgent: vp.userAgent,
      isMobile: vp.isMobile || false,
      hasTouch: vp.hasTouch || false,
    });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on("pageerror", (e) => consoleErrors.push(String(e)));
    let status = "FAIL";
    let fails = ["goto"];
    let info = null;
    const shot = join(OUT_DIR, `${pageDef.id}-${vp.name}.png`);
    try {
      await gotoPreserveQuery(page, BASE, pageDef.path);
      info = await waitAssertAndShot(page, pageDef, shot);
      fails = judge(pageDef, info);
      status = fails.length === 0 ? "PASS" : "FAIL";
    } catch (err) {
      fails = [`exception:${String(err).slice(0, 160)}`];
      status = "FAIL";
      try {
        await page.screenshot({
          path: join(OUT_DIR, `${pageDef.id}-${vp.name}-error.png`),
          type: "png",
        });
      } catch {
        /* ignore */
      }
    }
    rows.push({
      label,
      status,
      fails,
      info,
      consoleErrors: consoleErrors.slice(0, 5),
    });
    console.log(
      `${status.padEnd(4)} ${label.padEnd(32)} ${fails.length ? fails.join(",") : "ok"}`,
    );
    await context.close();
  }
}

await browser.close();

const passed = rows.filter((r) => r.status === "PASS").length;
const failed = rows.length - passed;
const summary = { base: BASE, chrome: CHROME, passed, failed, total: rows.length, rows };
writeFileSync(join(OUT_DIR, "summary.json"), JSON.stringify(summary, null, 2));

console.log("\nPASS/FAIL table");
console.log("─".repeat(76));
for (const r of rows) {
  console.log(
    `${r.status.padEnd(4)} │ ${r.label.padEnd(32)} │ ${r.fails.length ? r.fails.join(", ") : "—"}`,
  );
}
console.log("─".repeat(76));
console.log(`${passed}/${rows.length} passed → ${OUT_DIR}`);

process.exit(failed === 0 ? 0 : 1);
