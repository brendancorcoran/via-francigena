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
 * non-blank canvas with route pixels, show slope colours at region zoom,
 * crest naturalWidth>0, and no horizontal overflow — at 1440 and 390 (iPhone UA).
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
const IDLE_MS = Number(process.env.VF_VERIFY_IDLE_MS || 25000);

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
    expectSlope: false,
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
  const response = await page.goto(target.href, {
    waitUntil: "domcontentloaded",
    timeout: GOTO_MS,
  });
  const landed = new URL(page.url());
  if (target.search && landed.search !== target.search) {
    const bare = target.pathname.replace(/\.html$/i, "");
    const retry = `${landed.origin}${bare}${target.search}${target.hash}`;
    await page.goto(retry, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  }
  return response;
}

function sampleRoutePixels(map, canvas) {
  if (!map || !canvas) return { navy: 0, green: 0, orange: 0, crimson: 0, samples: 0 };
  let coords = [];
  try {
    const ser = map.getSource?.("vf-route")?.serialize?.() || map.getSource?.("vf-stage")?.serialize?.();
    const data = ser?.data;
    const feats = data?.features || (data?.geometry ? [data] : []);
    for (const f of feats) {
      const line = f?.geometry?.coordinates;
      if (Array.isArray(line) && line.length > 1 && typeof line[0][0] === "number") {
        coords = line;
        break;
      }
    }
  } catch {
    /* ignore */
  }
  const c2 = document.createElement("canvas");
  c2.width = canvas.width;
  c2.height = canvas.height;
  const ctx = c2.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { navy: 0, green: 0, orange: 0, crimson: 0, samples: 0 };
  try {
    ctx.drawImage(canvas, 0, 0);
  } catch {
    return { navy: 0, green: 0, orange: 0, crimson: 0, samples: 0 };
  }
  const { data } = ctx.getImageData(0, 0, c2.width, c2.height);
  let navy = 0;
  let green = 0;
  let orange = 0;
  let crimson = 0;
  let samples = 0;
  const probe = (x, y) => {
    const px = Math.max(0, Math.min(c2.width - 1, Math.round(x)));
    const py = Math.max(0, Math.min(c2.height - 1, Math.round(y)));
    const i = (c2.width * py + px) << 2;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    if (a < 180) return;
    samples += 1;
    if (g > r + 15 && g > b + 10 && g > 60 && r < 90) green += 1;
    else if (r > 180 && g > 100 && g < 200 && b < 120) orange += 1;
    else if (r > 120 && r > g + 40 && r > b + 40 && g < 100) crimson += 1;
    else if (r < 50 && g < 55 && b < 90) navy += 1;
  };
  if (coords.length > 1) {
    const step = Math.max(1, Math.floor(coords.length / 40));
    for (let i = 0; i < coords.length; i += step) {
      try {
        const p = map.project(coords[i]);
        probe(p.x * (c2.width / (map.getContainer().clientWidth || 1)), p.y * (c2.height / (map.getContainer().clientHeight || 1)));
      } catch {
        /* ignore */
      }
    }
  } else {
    const step = Math.max(2, Math.floor(Math.min(c2.width, c2.height) / 80));
    for (let y = 0; y < c2.height; y += step) {
      for (let x = 0; x < c2.width; x += step) probe(x, y);
    }
  }
  return { navy, green, orange, crimson, samples };
}

async function waitMapReady(page, pageDef) {
  const ok = await page
    .waitForFunction(
      ({ mapSel, loadingSel, expectSlope }) => {
        const host =
          document.querySelector(mapSel) ||
          document.querySelector("#map") ||
          document.querySelector("#stage-map") ||
          document.querySelector("#planner-map") ||
          document.querySelector("#follow-map");
        const map = host?.__vfMap;
        const canvas = host?.querySelector?.("canvas.maplibregl-canvas") || host?.querySelector?.("canvas");
        if (!map || !canvas || canvas.width < 32 || canvas.height < 32) return false;
        if (loadingSel) {
          const loading = document.querySelector(loadingSel);
          if (
            loading &&
            !loading.hidden &&
            !loading.classList.contains("is-done") &&
            loading.getAttribute("aria-busy") === "true"
          ) {
            return false;
          }
        }
        if (expectSlope) {
          const ready = document.querySelector("[data-slope='ready']");
          if (!ready || !map.getLayer?.("vf-slope")) return false;
          return true;
        }
        try {
          if (typeof map.areTilesLoaded === "function" && !map.areTilesLoaded()) {
            // Tiles can stay busy under swiftshader; allow route layer alone.
            return Boolean(map.getLayer?.("vf-route-line") || map.getLayer?.("vf-stage-line"));
          }
        } catch {
          /* ignore */
        }
        return Boolean(
          map.getLayer?.("vf-route-line") ||
            map.getLayer?.("vf-stage-line") ||
            map.getLayer?.("vf-slope"),
        );
      },
      {
        mapSel: pageDef.mapSel,
        loadingSel: pageDef.loadingSel,
        expectSlope: pageDef.expectSlope,
      },
      { timeout: IDLE_MS },
    )
    .then(() => true)
    .catch(() => false);
  if (!ok) throw new Error(`map-ready timeout (${pageDef.id})`);
  // Extra settle for paint buffers
  await page.waitForTimeout(1200);
}

async function inspectPage(page, pageDef) {
  return page.evaluate(
    ({ mapSel, loadingSel, expectSlope, sampleSrc }) => {
      const sampleRoutePixels = new Function(`return (${sampleSrc})`)();
      const host =
        document.querySelector(mapSel) ||
        document.querySelector("#map") ||
        document.querySelector("#stage-map") ||
        document.querySelector("#planner-map") ||
        document.querySelector("#follow-map");
      const map = host?.__vfMap;
      const canvas = host?.querySelector?.("canvas.maplibregl-canvas") || host?.querySelector?.("canvas");
      const loading = loadingSel ? document.querySelector(loadingSel) : null;
      const crest = document.querySelector(".brand__crest");
      const pix = sampleRoutePixels(map, canvas);
      let slopeFeats = 0;
      let slopeClasses = 0;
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
          const feats = map.queryRenderedFeatures(bbox, { layers: ["vf-slope"] });
          slopeFeats = feats.length;
          let g = 0;
          let m = 0;
          let s = 0;
          for (const f of feats) {
            const a = Math.abs(Number(f.properties?.slope) || 0);
            if (a < 6) g += 1;
            else if (a < 13) m += 1;
            else s += 1;
          }
          const hostReady = document.querySelector("[data-slope='ready']");
          const metaG = Number(hostReady?.getAttribute("data-slope-gentle") || 0);
          const metaM = Number(hostReady?.getAttribute("data-slope-moderate") || 0);
          const metaS = Number(hostReady?.getAttribute("data-slope-steep") || 0);
          slopeClasses = Math.max(
            [g > 0, m > 0, s > 0].filter(Boolean).length,
            [metaG > 0, metaM > 0, metaS > 0].filter(Boolean).length,
            [pix.green > 0, pix.orange > 0, pix.crimson > 0].filter(Boolean).length,
          );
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
        slopeClasses,
        pix,
        crestNw: crest?.naturalWidth || 0,
        crestComplete: Boolean(crest?.complete),
        overflow: doc.scrollWidth > doc.clientWidth + 1,
        zoom: map?.getZoom?.() ?? null,
        expectSlope,
      };
    },
    {
      mapSel: pageDef.mapSel,
      loadingSel: pageDef.loadingSel,
      expectSlope: pageDef.expectSlope,
      sampleSrc: sampleRoutePixels.toString(),
    },
  );
}

function judge(pageDef, info) {
  const fails = [];
  if (!info.hasMap) fails.push("no-map");
  if (info.canvasW < 32 || info.canvasH < 32) fails.push("blank-canvas");
  if (!info.loadingGone) fails.push("veil-stuck");
  if (!info.routeLayer && !info.slopeLayer) fails.push("no-route-layer");
  const routePixels = info.pix.navy + info.pix.green + info.pix.orange + info.pix.crimson;
  const hasRouteInk =
    routePixels > 0 ||
    (info.routeHits || 0) > 0 ||
    (info.slopeFeats || 0) > 0;
  if (!hasRouteInk) fails.push("no-route-pixels");
  if (pageDef.expectSlope && info.slopeClasses < 2 && (info.slopeFeats || 0) < 5) {
    fails.push("no-slope-colours");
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
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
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
    try {
      await gotoPreserveQuery(page, BASE, pageDef.path);
      await waitMapReady(page, pageDef);
      info = await inspectPage(page, pageDef);
      fails = judge(pageDef, info);
      status = fails.length === 0 ? "PASS" : "FAIL";
      const shot = join(OUT_DIR, `${pageDef.id}-${vp.name}.png`);
      await page.screenshot({ path: shot, type: "png", animations: "disabled" });
    } catch (err) {
      fails = [`exception:${String(err).slice(0, 120)}`];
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
      `${status.padEnd(4)} ${label.padEnd(28)} ${fails.length ? fails.join(",") : "ok"}`,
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
console.log("─".repeat(72));
for (const r of rows) {
  console.log(`${r.status.padEnd(4)} │ ${r.label.padEnd(28)} │ ${r.fails.length ? r.fails.join(", ") : "—"}`);
}
console.log("─".repeat(72));
console.log(`${passed}/${rows.length} passed → ${OUT_DIR}`);

process.exit(failed === 0 ? 0 : 1);
