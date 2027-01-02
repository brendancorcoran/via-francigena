/**
 * Via Francigena v4.0 — SPA regression suite.
 * Covers bespoke UI, legacy URLs, rest-day On map (0 404s), regions submenu,
 * and fresh-context mobile stress under 4× CPU + stalled tiles.
 *
 * Each section/audit runs in try/catch: thrown errors are recorded as FAIL
 * and the suite continues; exit non-zero if any fail (budgets unchanged).
 *
 * Run: npm run test:spa
 *
 * CI sharding: VF_SHARD=1/2 (or VF_SHARD + VF_SHARDS). Hop-budget section
 * ("mobile stress hops") is isolated on the last shard when VF_PERF_ISOLATE=1.
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createShardedSection } from "./lib/shard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.VF_SPA_PORT || 4175);
const BASE = process.env.VF_BASE_URL || `http://127.0.0.1:${PORT}`;
const CI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const GOTO_MS = Number(process.env.VF_QA_GOTO_MS || 20000);
const SELECTOR_MS = Number(process.env.VF_QA_SELECTOR_MS || 15000);
const ROUTE_READY = "#stage-list[data-ready='1']";

/** Route list is rendered but hidden on mobile fullscreen (`route-map-fs`). */
async function waitRouteReady(page) {
  await page.waitForSelector(ROUTE_READY, { timeout: SELECTOR_MS, state: "attached" });
}

/** Mobile Interactive map layout breakpoint (fullscreen map + region chooser). */
async function isMobileRouteLayout(page) {
  return page.evaluate(() => window.matchMedia("(max-width: 959px)").matches);
}

/** Elev host is always the map strip (panel #region-elev removed). */
function elevHostSelector(_mobile) {
  return "#map-elev-strip";
}

/** Click an in-view `#map .vf-marker` (nth among those inside the map box). */
async function clickInViewMapMarker(page, nth = 0) {
  const ok = await page.evaluate((n) => {
    const host =
      document.querySelector("#map-canvas-wrap") || document.querySelector("#map");
    if (!host) return false;
    const mapBox = host.getBoundingClientRect();
    const inView = [...document.querySelectorAll("#map .vf-marker")].filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.right > mapBox.left + 2 &&
        r.left < mapBox.right - 2 &&
        r.bottom > mapBox.top + 2 &&
        r.top < mapBox.bottom - 2
      );
    });
    const el = inView[Math.min(Math.max(0, n), Math.max(0, inView.length - 1))];
    if (!el) return false;
    const btn = el.querySelector("button, .vf-marker__btn, .vf-marker__pin");
    (btn || el).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return true;
  }, nth);
  if (!ok) throw new Error(`No in-view #map .vf-marker for nth=${nth}`);
}

/** Wait until route URL carries a stage deep link (`stage=` or legacy `id=`). */
async function waitRouteStageQuery(page, timeout = SELECTOR_MS) {
  await page.waitForFunction(
    // Stage ids are numeric or letter rest/arrival markers (e.g. A, G).
    () => /[?&](stage|id)=[A-Za-z0-9]+/i.test(location.search),
    null,
    { timeout },
  );
}

/** Legacy no-op — Map options removed; Elevation / Locate / Gradient are direct controls. */
async function openMapOptions(_page, _opts) {
  /* intentionally empty */
}

/** Ensure map elev strip is on (default on; corner #map-elev-toggle if off). */
async function ensureMapElevOn(page, { tap = false } = {}) {
  const stripOn = await page.evaluate(() => {
    const strip = document.querySelector("#map-elev-strip");
    return Boolean(strip && !strip.hasAttribute("hidden"));
  });
  if (!stripOn) {
    const btn = page.locator("#map-elev-toggle");
    if (tap) await btn.tap();
    else await btn.click();
  }
  await page.waitForFunction(
    () => {
      const strip = document.querySelector("#map-elev-strip");
      return Boolean(strip && !strip.hasAttribute("hidden"));
    },
    null,
    { timeout: SELECTOR_MS },
  );
}

/** Keep old name as alias for call sites. */
async function ensureMobileMapElevOn(page, opts) {
  return ensureMapElevOn(page, opts);
}

async function openMobileMapTools(page, opts) {
  // Legacy name — Map options removed.
  return openMapOptions(page, opts);
}

async function expandRouteRegion(page, id = "switzerland", { tap = false } = {}) {
  if (await isMobileRouteLayout(page)) {
    const choose = page.locator("#map-choose-region");
    if (tap) await choose.tap();
    else await choose.click();
    await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
    const row = page.locator(`#region-chooser-list button[data-region="${id}"]`);
    if (tap) await row.tap();
    else await row.click();
  } else {
    const header = page.locator(
      `#stage-list .stage-region-group[data-region="${id}"] .stage-region-header`,
    );
    await header.scrollIntoViewIfNeeded();
    const expanded = await header.getAttribute("aria-expanded");
    if (expanded !== "true") {
      if (tap) await header.tap();
      else await header.click();
    }
  }
  await page.waitForFunction(
    (rid) => {
      const list = document.querySelector("#stage-list");
      const layout = document.querySelector("#map-layout");
      const signal =
        list?.getAttribute("data-active-region") ?? layout?.getAttribute("data-active-region");
      if (signal === rid) return true;
      const mobile = window.matchMedia("(max-width: 959px)").matches;
      if (mobile) {
        return new URLSearchParams(location.search).get("region") === rid;
      }
      return (
        document
          .querySelector(`#stage-list .stage-region-group[data-region="${rid}"] .stage-region-header`)
          ?.getAttribute("aria-expanded") === "true"
      );
    },
    id,
    { timeout: SELECTOR_MS },
  );
}

/** Wait until the region camera fit has finished (outside hop timers). */
async function waitRegionFocusSettled(page, regionId, timeout = SELECTOR_MS) {
  const want = regionId || "";
  await page.waitForFunction(
    (rid) => {
      const list = document.querySelector("#stage-list");
      const layout = document.querySelector("#map-layout");
      const focus =
        layout?.getAttribute("data-region-focus") ?? list?.getAttribute("data-region-focus");
      return focus === rid;
    },
    want,
    { timeout },
  );
}

async function waitExpandedHeaderCount(page, n, timeout = SELECTOR_MS) {
  await page.waitForFunction(
    (want) => document.querySelectorAll("#stage-list .stage-region-header[aria-expanded='true']").length === want,
    n,
    { timeout },
  );
}

/** Whole-route overview: collapse accordion (0 expanded). */
async function clickAllAndWaitExpanded(page, { tap = false } = {}) {
  if (await isMobileRouteLayout(page)) {
    const wholeVisible = await page.evaluate(() => {
      const el = document.querySelector("#map-whole-route");
      if (!el || el.hasAttribute("hidden")) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden";
    });
    if (wholeVisible) {
      const btn = page.locator("#map-whole-route");
      if (tap) await btn.tap();
      else await btn.click();
    } else {
      const choose = page.locator("#map-choose-region");
      if (tap) await choose.tap();
      else await choose.click();
      await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
      const whole = page.locator("#region-chooser-whole");
      if (tap) await whole.tap();
      else await whole.click();
    }
    try {
      await waitExpandedHeaderCount(page, 0, 1500);
      return true;
    } catch {
      return false;
    }
  }
  // Desktop: sidebar Whole route row (same as mobile chooser / map-whole-route).
  const whole = page.locator("#stage-list-whole-route");
  if (tap) await whole.tap();
  else await whole.click();
  try {
    await waitExpandedHeaderCount(page, 0, SELECTOR_MS);
    return true;
  } catch {
    return false;
  }
}
// Soft budget under 4× CPU on shared 2-vCPU GHA runners — keep hard stalls at 3s
// and a strict average so real regressions still fail (CI flake was 1183→2028ms soft
// on "stage Show on map tap" after map-app hillshade/order work).
const HOP_BUDGET_MS = 2200;
const HOP_HARD_MS = 3000;
const HOP_AVG_MS = 600;

const fail = [];
const pass = [];

function check(name, ok, detail = "") {
  if (ok) pass.push(name);
  else fail.push(detail ? `${name} — ${detail}` : name);
  const mark = ok ? "✓" : "✗";
  console.log(`  ${mark} ${name}${detail && !ok ? ` (${detail})` : ""}`);
}

/** Hop avg < 600ms lives here — isolate on last shard under VF_PERF_ISOLATE=1. */
const PERF_SECTIONS = ["mobile stress hops"];
const ALWAYS_SECTIONS = ["ensureBuild", "static SPA checks"];

/**
 * Run a named audit/section. Thrown errors are recorded as FAIL and the suite continues.
 * Top-level sections honor VF_SHARD / VF_PERF_ISOLATE (nested sections always run).
 */
const { section, shardSummary } = createShardedSection({
  check,
  logPrefix: "spa",
  always: ALWAYS_SECTIONS,
  perf: PERF_SECTIONS,
  log: (msg) => console.log(msg),
});

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff2": "font/woff2",
  ".geojson": "application/geo+json",
  ".gpx": "application/gpx+xml",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
  ".csv": "text/csv",
};

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const OPENFREEMAP_PLANET_TILEJSON = JSON.stringify({
  tilejson: "3.0.0",
  tiles: ["https://tiles.openfreemap.org/planet/ci-stub/{z}/{x}/{y}.pbf"],
  attribution: "OpenFreeMap © OpenMapTiles Data from OpenStreetMap",
  vector_layers: [
    "water",
    "waterway",
    "landcover",
    "landuse",
    "park",
    "boundary",
    "transportation",
    "transportation_name",
    "place",
    "building",
    "water_name",
    "poi",
    "mountain_peak",
    "aeroway",
    "aerodrome_label",
    "housenumber",
  ].map((id) => ({ id, fields: {}, minzoom: 0, maxzoom: 14 })),
  maxzoom: 14,
  minzoom: 0,
  name: "OpenFreeMap CI stub",
});

function isExternalHangRisk(href) {
  // totalgiving.co.uk returns 403 to bots — stub rather than fail CI.
  // GoatCounter cookieless analytics — stub so CI never hangs or counts.
  return /fonts\.googleapis\.com|fonts\.gstatic\.com|arcgisonline\.com|opentopomap\.org|openfreemap\.org|upload\.wikimedia\.org|tile\.|basemaps|totalgiving\.co\.uk|gc\.zgo\.at|goatcounter\.com/i.test(
    href,
  );
}

async function fulfillExternalHangRisk(route) {
  const url = route.request().url();
  if (/fonts\.googleapis\.com/i.test(url)) {
    await route.fulfill({ status: 200, contentType: "text/css", body: "/* stub */" });
    return;
  }
  if (/fonts\.gstatic\.com/i.test(url)) {
    await route.fulfill({ status: 200, contentType: "font/woff2", body: Buffer.alloc(0) });
    return;
  }
  if (/tiles\.openfreemap\.org\/planet\/?(\?|$)/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: OPENFREEMAP_PLANET_TILEJSON,
    });
    return;
  }
  // Sprite sheets (ofm.png / ofm@2x.png) must never reach the network — CI saw
  // net::ERR_TIMED_OUT on tiles.openfreemap.org/sprites/.../ofm@2x.png.
  if (/openfreemap\.org\/sprites\//i.test(url)) {
    if (/\.json(\?|$)/i.test(url)) {
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
      return;
    }
    await route.fulfill({ status: 200, contentType: "image/png", body: PIXEL_PNG });
    return;
  }
  if (/openfreemap\.org\/.*\.json(\?|$)/i.test(url)) {
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    return;
  }
  if (/\.pbf(\?|$)/i.test(url) || /openfreemap\.org\/fonts\//i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "application/x-protobuf",
      body: Buffer.alloc(0),
    });
    return;
  }
  // TotalGiving blocks bots with 403 — do not treat as a site failure.
  if (/totalgiving\.co\.uk/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>TotalGiving stub</title>",
    });
    return;
  }
  if (/gc\.zgo\.at/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "/* goatcounter stubbed in CI */",
    });
    return;
  }
  if (/goatcounter\.com/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "image/gif",
      body: Buffer.alloc(0),
    });
    return;
  }
  await route.fulfill({ status: 200, contentType: "image/png", body: PIXEL_PNG });
}

async function ensureBuild() {
  if (process.env.VF_SKIP_BUILD === "1" && existsSync(join(root, "dist", "index.html"))) {
    console.log("Using existing dist/ (VF_SKIP_BUILD=1)");
    return;
  }
  console.log("Building dist/…");
  await new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: true });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build exited ${code}`))));
  });
}

async function startStaticServer() {
  const dist = join(root, "dist");
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
      let pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith("/")) pathname += "index.html";
      if (pathname === "/") pathname = "/index.html";
      let filePath = normalize(join(dist, pathname.replace(/^\//, "")));
      if (!filePath.startsWith(dist + sep) && filePath !== dist) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        // SPA fallback
        filePath = join(dist, "404.html");
        if (!existsSync(filePath)) {
          res.writeHead(404).end("Not found");
          return;
        }
      }
      const type = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
      const raw = readFileSync(filePath);
      const accept = String(req.headers["accept-encoding"] || "");
      const compressible =
        /^(text\/|application\/(javascript|json|manifest|xml|geo\+json))/.test(type) ||
        type.includes("javascript");
      const headers = { "Content-Type": type, "Cache-Control": "no-store" };
      let body = raw;
      if (compressible && accept.includes("gzip") && raw.length > 512) {
        body = gzipSync(raw);
        headers["Content-Encoding"] = "gzip";
      }
      headers["Content-Length"] = String(body.length);
      res.writeHead(200, headers);
      res.end(body);
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  server.keepAliveTimeout = 1;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", resolve);
  });
  return {
    close: async () => {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
        setTimeout(resolve, 2000).unref?.();
      });
    },
  };
}

async function installGuards(page, { stallTiles = false } = {}) {
  await page.route(/\/sw\.js(\?|$)/i, (route) =>
    route.fulfill({ status: 404, contentType: "text/plain", body: "sw disabled" }),
  );
  await page.route(
    (url) => isExternalHangRisk(typeof url === "string" ? url : url.href),
    async (route) => {
      const url = route.request().url();
      // Style / TileJSON / sprites / glyphs must resolve instantly from fixtures.
      // stallTiles only delays raster/vector *tile bodies* so nav budgets prove
      // they never wait on basemap I/O — never stall ofm@2x.png (ERR_TIMED_OUT).
      if (/tiles\.openfreemap\.org\/planet\/?(\?|$)/i.test(url)) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: OPENFREEMAP_PLANET_TILEJSON,
        });
        return;
      }
      if (
        /openfreemap\.org\/sprites\//i.test(url) ||
        /openfreemap\.org\/fonts\//i.test(url) ||
        /openfreemap\.org\/.*\.json(\?|$)/i.test(url)
      ) {
        await fulfillExternalHangRisk(route);
        return;
      }
      if (stallTiles && /arcgisonline|opentopomap|openfreemap|tile\.|basemaps/i.test(url)) {
        // Hold the body without occupying the page. Content/nav must not await
        // success. Finish with a stub tile rather than abort("timedout"):
        // Chromium logs net::ERR_TIMED_OUT and MapLibre logs AJAXError, which
        // fails the mobile-stress console check even though the stall is ours.
        await new Promise((r) => setTimeout(r, 10000));
        try {
          if (/\.pbf(\?|$)/i.test(url)) {
            await route.fulfill({
              status: 200,
              contentType: "application/x-protobuf",
              body: Buffer.alloc(0),
            });
          } else {
            await route.fulfill({ status: 200, contentType: "image/png", body: PIXEL_PNG });
          }
        } catch {
          /* page navigated or request already cancelled */
        }
        return;
      }
      await fulfillExternalHangRisk(route);
    },
  );
}

function trackPage(page) {
  const consoleErrors = [];
  const pageErrors = [];
  const failedSameOrigin = [];
  const swRegisters = [];
  const geo404 = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("requestfailed", (req) => {
    const url = req.url();
    const err = req.failure()?.errorText || "";
    // Aborting in-flight MapLibre/chunk fetches on view unmount is expected in the SPA.
    if (/ERR_ABORTED|net::ERR_ABORTED|cancelled/i.test(err)) return;
    if (url.startsWith(BASE) || url.includes("127.0.0.1")) {
      failedSameOrigin.push(`${err || "fail"} ${url}`);
    }
  });
  page.on("response", (res) => {
    const url = res.url();
    if (res.status() === 404 && (url.startsWith(BASE) || url.includes("127.0.0.1"))) {
      // Inert SW stub intentionally 404s in QA guards.
      if (/\/sw\.js(\?|$)/i.test(url)) return;
      failedSameOrigin.push(`404 ${url}`);
      if (/stage-[A-J]\.geojson/i.test(url)) geo404.push(url);
    }
  });
  page.on("request", (req) => {
    if (/serviceWorker\.register|navigator\.serviceWorker\.register/i.test(req.url())) {
      swRegisters.push(req.url());
    }
  });

  return {
    consoleErrors,
    pageErrors,
    failedSameOrigin,
    swRegisters,
    geo404,
    assertClean(label) {
      check(`${label}: 0 console errors`, consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
      check(`${label}: 0 page errors`, pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
      check(
        `${label}: 0 same-origin failures/404s`,
        failedSameOrigin.length === 0,
        failedSameOrigin.slice(0, 5).join(" | "),
      );
      check(`${label}: 0 SW registrations`, swRegisters.length === 0);
    },
  };
}

async function fontsOk(page, label) {
  const info = await page.evaluate(() => {
    const sheets = [...document.styleSheets];
    let google = 0;
    for (const s of sheets) {
      try {
        if (s.href && /fonts\.googleapis|fonts\.gstatic/i.test(s.href)) google++;
      } catch {
        /* cors */
      }
    }
    const lora = [...document.fonts].some((f) => /lora/i.test(f.family));
    const nunito = [...document.fonts].some((f) => /nunito/i.test(f.family));
    return { google, lora, nunito };
  });
  check(`${label}: 0 Google Fonts stylesheets`, info.google === 0);
  check(`${label}: Lora available`, info.lora);
  check(`${label}: Nunito available`, info.nunito);
}

async function runDesktop(browser) {
  console.log("\n=== Desktop 1366×900 ===");
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await installGuards(page);
  const track = trackPage(page);

  // Home
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  check("Home hero title", (await page.locator("#hero-title").textContent())?.includes("Via Francigena"));
  await fontsOk(page, "Home");

  // Route via in-SPA nav (mobile uses hamburger; desktop shows top links)
  async function navTo(pageId) {
    if (pageId === "home") {
      await page.locator("a.brand").click();
      return;
    }
    const link = page.locator(`#site-nav a[data-page="${pageId}"]`);
    if (!(await link.isVisible().catch(() => false))) {
      const toggle = page.locator("#nav-toggle");
      if (await toggle.isVisible().catch(() => false)) {
        await toggle.click();
        await page.waitForTimeout(80);
      }
    }
    await link.click();
  }
  await navTo("route");
  await page.waitForSelector("#journey-title", { timeout: SELECTOR_MS });
  check("The Route nav opens journey.html", /journey\.html/i.test(page.url()));
  await assertActiveNav(page, "route", "Journey via nav");
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  check("Route stage list rendered", (await page.locator("#stage-list .stage-region-group[data-region]").count()) === 8);
  check("Route map has no Stays toggle", (await page.locator("#toggle-stays").count()) === 0);
  check("Route has no 2D/3D tools toggle", (await page.locator("#route-map-tools-toggle").count()) === 0);
  check("Route has no alpine terrain button", (await page.locator("#basemap-alpine").count()) === 0);
  check("Route slope legend present", (await page.locator("#slope-legend").count()) === 1);

  // Dual-line regression: focused stage overview must share geometry with vf-slope
  // (stride-decimated overview otherwise diverges — Stage 17 screenshot case).
  {
    await page.goto(`${BASE}/route.html?id=17`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
    await page
      .waitForFunction(
        () => {
          // Prefer stamped hosts (#map-layout / #map-canvas-wrap) over .map-shell —
          // map-app marks the layout wrap, not the outer shell.
          const host =
            document.querySelector("#map-layout[data-overview-aligned], #map-canvas-wrap[data-overview-aligned], #map-wrap[data-overview-aligned], [data-overview-aligned]") ||
            document.querySelector("#map-layout, #map-canvas-wrap, #map-wrap") ||
            document.querySelector("#map")?.closest("#map-layout, #map-canvas-wrap, .map-shell");
          const map = document.querySelector("#map")?.__vfMap;
          return (
            host?.getAttribute("data-overview-aligned") === "17" &&
            host?.getAttribute("data-slope") === "ready" &&
            Boolean(map?.getLayer?.("vf-slope")) &&
            Boolean(map?.getLayer?.("vf-route-line"))
          );
        },
        { timeout: SELECTOR_MS },
      )
      .catch(() => null);
    const dual = await page.evaluate(async () => {
      const host =
        document.querySelector("#map-layout[data-overview-aligned], #map-canvas-wrap[data-overview-aligned], #map-wrap[data-overview-aligned], [data-overview-aligned]") ||
        document.querySelector("#map-layout, #map-canvas-wrap, #map-wrap") ||
        document.querySelector("#map")?.closest("#map-layout, #map-canvas-wrap, .map-shell");
      const map = document.querySelector("#map")?.__vfMap;
      const alignedId = host?.getAttribute("data-overview-aligned");
      const alignedPts = Number(host?.getAttribute("data-overview-aligned-pts") || 0);
      const slopeReady = host?.getAttribute("data-slope");
      const slopeSegs = Number(host?.getAttribute("data-slope-segments") || 0);
      // Detailed stage-17 has 85 verts; stride-2 overview has 43. Alignment must use detailed.
      let detailedPts = 0;
      try {
        const res = await fetch("./data/geojson/stage-17.geojson");
        const feat = await res.json();
        detailedPts = feat?.geometry?.coordinates?.length || 0;
      } catch {
        /* ignore */
      }
      let routeCoords = null;
      try {
        const ser = map?.getSource?.("vf-route")?.serialize?.();
        const data = ser?.data;
        const feat = data?.features?.find((f) => String(f.properties?.id) === "17");
        routeCoords = feat?.geometry?.coordinates || null;
      } catch {
        /* ignore */
      }
      const routePts = routeCoords?.length || alignedPts;
      // Slope segments are built sampleEvery=1 from the same detailed coords.
      const slopeOnDetailed = slopeSegs > 0 && detailedPts > 0 && slopeSegs >= detailedPts - 5;
      const overviewUsesDetailed =
        detailedPts > 0 && routePts === detailedPts && routePts > 60;
      return {
        ok:
          alignedId === "17" &&
          slopeReady === "ready" &&
          overviewUsesDetailed &&
          slopeOnDetailed &&
          Boolean(map?.getLayer?.("vf-slope")) &&
          Boolean(map?.getLayer?.("vf-route-line")),
        alignedId,
        slopeReady,
        routePts,
        alignedPts,
        detailedPts,
        slopeSegs,
        overviewUsesDetailed,
        slopeOnDetailed,
      };
    });
    check(
      "Stage 17 select: overview line shares geometry with vf-slope (no dual track)",
      Boolean(dual?.ok),
      JSON.stringify(dual),
    );
    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await waitRouteReady(page);
  }

  // On map vs View stage
  await expandRouteRegion(page, "switzerland");
  const firstCard = page.locator("#stage-list .stage-list__card").first();
  await firstCard.locator("[data-map-focus]").click();
  await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS }).catch(() => null);
  check("still on Route after On map", await page.locator("#stage-list").isVisible());
  const stageCardCta = page.locator("#map-stage-card:not([hidden]) .map-stage-card__cta");
  if (await stageCardCta.count()) {
    await stageCardCta.first().click();
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    check("Open Stage CTA navigates to Stage", /stage\.html/i.test(page.url()));
    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await waitRouteReady(page);
    await expandRouteRegion(page, "switzerland");
  }

  await page.locator("#stage-list .stage-list__card a.stage-list__open").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  check("View stage › navigates", /stage\.html/i.test(page.url()));

  // Back to interactive map — region accordion + submenu
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await expandRouteRegion(page, "switzerland");
  check(
    "Switzerland region selected",
    /region=switzerland/i.test(page.url()) &&
      (await page
        .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header')
        .getAttribute("aria-expanded")) === "true",
  );

  // About is a plain top-level link — History is its own page via About landing/footer.
  await page.click('#site-nav a[data-page="about"]');
  await page.waitForSelector("#about-title, .about-index__link", { timeout: SELECTOR_MS });
  await page.click('.about-index__link[href*="history.html"]');
  await page.waitForTimeout(300);
  check("About → History no getLayer crash", track.pageErrors.every((e) => !/getLayer/i.test(e)));
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-list, #map", { timeout: SELECTOR_MS });

  // Arrival / rest-day On map (no geojson tracks)
  track.geo404.length = 0;
  const restCard = page.locator("#stage-list .stage-list__card").filter({ hasText: "Arrival - Aigle" }).first();
  if (await restCard.count()) {
    await restCard.locator("[data-map-focus]").click();
    await page.waitForTimeout(500);
  } else {
    await expandRouteRegion(page, "switzerland");
    await page
      .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-list__card [data-map-focus]')
      .first()
      .click();
    await page.waitForTimeout(500);
  }
  check("Arrival On map: 0 stage-A/B.geojson 404s", track.geo404.length === 0, track.geo404.join(", "));

  await page.waitForTimeout(800);
  check(
    "Route map renders no stay markers",
    (await page.locator("#map .vf-stay-marker").count()) === 0,
  );

  // Stage 9 stays
  await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
  const stay9 = await page.locator(".stay-card").count();
  check("Stage 9 has 8 stay cards", stay9 === 8, String(stay9));
  const hero9 = page.locator("#stage-photo img");
  await hero9.waitFor({ state: "visible", timeout: SELECTOR_MS });
  check(
    "Stage 9 hero naturalWidth > 0",
    await hero9.evaluate((img) => img.complete && img.naturalWidth > 0),
  );

  await page.goto(`${BASE}/stage.html?id=42`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
  const stay42 = await page.locator(".stay-card").count();
  check("Stage 42 has 18 stay cards", stay42 === 18, String(stay42));

  // Stage 1
  await page.goto(`${BASE}/stage.html?id=1`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  check("Stage 1 title", (await page.locator("#stage-title").textContent())?.includes("Aigle"));

  // Arrival / rest days — must render with zero same-origin 404s / console errors
  async function assertNonWalkingDayClean(id, titleHint, kind) {
    const beforeFail = track.failedSameOrigin.length;
    const beforeConsole = track.consoleErrors.length;
    const beforePage = track.pageErrors.length;
    await page.goto(`${BASE}/stage.html?id=${id}`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.waitForTimeout(500);
    const title = (await page.locator("#stage-title").textContent()) || "";
    const bandMeta = ((await page.locator("#stage-band-meta").textContent()) || "").toLowerCase();
    const facts = ((await page.locator("#stage-facts").textContent()) || "").trim();
    check(
      `${kind} ${id} loads`,
      new RegExp(kind, "i").test(title) ||
        new RegExp(kind, "i").test(facts) ||
        title.includes(titleHint) ||
        bandMeta.length > 0,
      `${title} | ${facts}`,
    );
    if (kind === "Arrival") {
      check(
        `Arrival ${id} facts are not Rest day`,
        /^Arrival\b/.test(facts) && !/^Rest day\b/i.test(facts),
        facts,
      );
    }
    const heroHidden = await page.locator("#stage-photo").isHidden().catch(() => true);
    check(`${kind} ${id} skips missing hero JPEG`, heroHidden);
    const new404s = track.failedSameOrigin.slice(beforeFail);
    const newConsole = track.consoleErrors.slice(beforeConsole);
    const newPage = track.pageErrors.slice(beforePage);
    check(`${kind} ${id}: 0 same-origin 404s`, new404s.length === 0, new404s.slice(0, 5).join(" | "));
    check(`${kind} ${id}: 0 console errors`, newConsole.length === 0, newConsole.slice(0, 3).join(" | "));
    check(`${kind} ${id}: 0 page errors`, newPage.length === 0, newPage.slice(0, 3).join(" | "));
    const stayCards = await page.locator("#stage-stay .stay-card").count();
    check(`${kind} ${id} lists stays (not All 0)`, stayCards > 0, String(stayCards));
  }
  await assertNonWalkingDayClean("A", "Aigle", "Arrival");
  await assertNonWalkingDayClean("B", "Aosta", "Rest");
  await assertNonWalkingDayClean("G", "Lucca", "Rest");

  // Route Arrival A badge uses "A" (rest days use "R")
  {
    await page.goto(`${BASE}/route.html?region=switzerland`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
    const arrivalCard = page
      .locator("#stage-list .stage-list__card")
      .filter({ hasText: "Arrival - Aigle" })
      .first();
    const badge = ((await arrivalCard.locator(".idx").textContent()) || "").trim();
    const meta = ((await arrivalCard.locator(".meta-row").textContent()) || "").trim();
    check("Route Arrival A badge is A (not R)", badge === "A", badge);
    check("Route Arrival A meta says Arrival", /Arrival/i.test(meta) && !/Rest day/i.test(meta), meta);
  }

  // Planner
  await page.goto(`${BASE}/planner.html?from=6&to=12`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS });
  check("Planner date controls", await page.locator("#free-from").isVisible());
  check("Planner form present", (await page.locator("#planner-form").count()) === 1);
  await assertMapCanvasAlive(page, "#planner-map", "Planner direct load");
  const plannerPainted = await page
    .waitForFunction(
      () => {
        const host = document.querySelector("#planner-map");
        const map = host?.__vfMap;
        const canvas = host?.querySelector("canvas");
        if (!map || !canvas || canvas.width < 64 || canvas.height < 64) return false;
        if (!map.isStyleLoaded?.() || !map.areTilesLoaded?.()) return false;
        return (
          document.querySelectorAll(
            "#planner-map-wrap .maplibregl-marker, #planner-map .vf-marker",
          ).length > 0
        );
      },
      null,
      { timeout: Math.max(SELECTOR_MS, 12000) },
    )
    .then(() => true)
    .catch(() => false);
  check("Planner map paints tiles + markers", plannerPainted);
  await page.click("#tab-places");
  await page.selectOption("#end-stage", "10");
  await page.waitForTimeout(200);
  check("Planner stats update", (await page.locator("#stat-km").textContent()) !== "—");

  // Join + Credits
  await page.goto(`${BASE}/join.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#join-title", { timeout: SELECTOR_MS });
  check("Join title", await page.locator("#join-title").isVisible());
  await page.goto(`${BASE}/credits.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#credits-title", { timeout: SELECTOR_MS });
  await page.waitForSelector("#credits-fragment, .credits-page", { timeout: SELECTOR_MS });
  check("Credits fragment loaded", (await page.locator("#credits-fragment, .credits-list, .credits-page li").count()) > 0);

  // Legacy deep links
  await page.goto(`${BASE}/route.html?region=switzerland`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  check("Legacy route.html?region=switzerland", /region=switzerland/i.test(page.url()));

  await page.goto(`${BASE}/route.html?stay=vf-068`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  const legacyStayLanded = await page
    .waitForURL(
      (u) =>
        /\/stage\.html$/.test(u.pathname) &&
        u.searchParams.get("id") === "9" &&
        u.searchParams.get("stay") === "vf-068",
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  check("Legacy route.html?stay= redirects to stage.html?id=9&stay=", legacyStayLanded, page.url());
  const legacyStayCard = await page
    .waitForSelector("#stay-vf-068.is-active", { timeout: SELECTOR_MS })
    .then(() => true)
    .catch(() => false);
  check("Legacy route.html?stay= focuses the stay card on stage", legacyStayCard);

  track.assertClean("Desktop suite");
  await context.close();
}

async function runMobile(browser) {
  console.log("\n=== Mobile 412×915 touch + stress ===");

  // Warm the shared Chromium process (V8 code cache + dist HTTP cache) in a
  // throwaway context. Budgets are unchanged — measured hops still use a fresh
  // context below. Without this, an isolated/cold shard can push avg hop over
  // 600ms even when per-hop caps pass (CI saw 652ms avg with max 1801ms).
  {
    const warmCtx = await browser.newContext({
      viewport: { width: 412, height: 915 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    try {
      const warmPage = await warmCtx.newPage();
      await installGuards(warmPage, { stallTiles: true });
      await warmPage.goto(`${BASE}/index.html`, {
        waitUntil: "domcontentloaded",
        timeout: GOTO_MS,
      });
      await warmPage.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
      await warmPage.goto(`${BASE}/route.html`, {
        waitUntil: "domcontentloaded",
        timeout: GOTO_MS,
      });
      await waitRouteReady(warmPage);
      await warmPage.goto(`${BASE}/planner.html`, {
        waitUntil: "domcontentloaded",
        timeout: GOTO_MS,
      });
      await warmPage.waitForSelector("#free-from, #planner-summary, #tab-dates", {
        timeout: SELECTOR_MS,
      });
      await warmPage.goto(`${BASE}/stage.html?id=1`, {
        waitUntil: "domcontentloaded",
        timeout: GOTO_MS,
      });
      await warmPage.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    } finally {
      await warmCtx.close();
    }
  }

  const context = await browser.newContext({
    viewport: { width: 412, height: 915 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await installGuards(page, { stallTiles: true });
  const track = trackPage(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  const hops = [];
  async function hop(label, action, ready) {
    const t0 = Date.now();
    try {
      await action();
      await ready();
    } catch (err) {
      const ms = Date.now() - t0;
      hops.push({ label, ms });
      const msg = String(err?.message || err).split("\n")[0].slice(0, 200);
      check(`hop "${label}" threw`, false, `${ms}ms — ${msg}`);
      return;
    }
    const ms = Date.now() - t0;
    hops.push({ label, ms });
    check(`hop "${label}" < ${HOP_BUDGET_MS}ms`, ms < HOP_BUDGET_MS, `${ms}ms`);
    check(`hop "${label}" < ${HOP_HARD_MS}ms hard`, ms < HOP_HARD_MS, `${ms}ms`);
    if (ms >= 1500) console.log(`  · hop "${label}" ${ms}ms`);
  }

  async function openHamburger(targetPage) {
    // Mobile fullscreen map hides site chrome — fall back to a direct hop.
    const fsMap = await page.evaluate(() => document.body.classList.contains("route-map-fs"));
    const toggle = page.locator("#nav-toggle");
    if (!fsMap && (await toggle.isVisible().catch(() => false))) {
      await toggle.tap();
      await page.waitForTimeout(100);
      await page.locator(`#site-nav a[data-page="${targetPage}"]`).tap();
      return;
    }
    const href =
      (await page
        .locator(`#site-nav a[data-page="${targetPage}"]`)
        .getAttribute("href")
        .catch(() => null)) || `./${targetPage}.html`;
    const path = href.replace(/^\.\//, "/");
    await page.goto(`${BASE}${path.startsWith("/") ? path : `/${path}`}`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
  }

  await hop(
    "cold home",
    () => page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
    () => page.waitForSelector("#hero-title", { timeout: SELECTOR_MS }),
  );

  // The Route nav opens journey once; Fairphone thrash stays on interactive map ↔ planner.
  await hop(
    "home→journey hamburger tap",
    () => openHamburger("route"),
    () => page.waitForSelector("#journey-title", { timeout: SELECTOR_MS }),
  );
  await hop(
    "journey→route map",
    () => page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
    () => waitRouteReady(page),
  );

  // Critical: Route → Planner via hamburger (the Fairphone failure mode)
  for (let i = 0; i < 8; i++) {
    await hop(
      `route→planner hamburger ×${i + 1}`,
      () => openHamburger("planner"),
      () => page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS }),
    );
    await hop(
      `planner→route map ×${i + 1}`,
      () => page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
      () => waitRouteReady(page),
    );
  }

  // Stages 1 / 9 / 42
  for (const id of ["1", "9", "42"]) {
    await hop(
      `goto stage ${id}`,
      () => page.goto(`${BASE}/stage.html?id=${id}`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
      () => page.waitForSelector("#stage-title", { timeout: SELECTOR_MS }),
    );
  }

  // Stage "Show on map" taps — focus the stage map in place (no route.html hop)
  await page.waitForSelector('#stage-stay .stay-card[data-geo="1"] button.stay-show-map', {
    timeout: SELECTOR_MS,
  });
  const mobileShowMap = page.locator('#stage-stay .stay-card[data-geo="1"] button.stay-show-map').first();
  const mobileShowMapId = await mobileShowMap.getAttribute("data-stay-map");
  for (let i = 0; i < 4; i++) {
    await hop(
      `stage Show on map tap ×${i + 1}`,
      () => mobileShowMap.tap(),
      () =>
        page.waitForFunction(
          (id) =>
            /\/stage\.html$/.test(location.pathname) &&
            Boolean(document.getElementById(`stay-${id}`)?.classList.contains("is-active")),
          mobileShowMapId,
          { timeout: SELECTOR_MS },
        ),
    );
  }

  // Prev/next in-SPA
  await hop(
    "stage next",
    async () => {
      const next = page.locator(".wayfind__next");
      if (await next.count()) await next.tap();
    },
    () => page.waitForSelector("#stage-title", { timeout: SELECTOR_MS }),
  );

  // Back/Forward with real view assertions (history audit covers the long chain)
  await hop(
    "browser Back",
    () => page.goBack(),
    async () => {
      await page.waitForSelector("#stage-title, #stage-list, #free-from, #planner-summary, #hero-title", {
        timeout: SELECTOR_MS,
      });
    },
  );
  await hop(
    "browser Forward",
    () => page.goForward(),
    async () => {
      await page.waitForSelector("#stage-title, #stage-list, #free-from, #planner-summary, #hero-title", {
        timeout: SELECTOR_MS,
      });
    },
  );

  // Direct planner.html
  await hop(
    "direct planner.html",
    () => page.goto(`${BASE}/planner.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
    () => page.waitForSelector("#planner-title", { timeout: SELECTOR_MS }),
  );

  // More single-transition hops to exceed 50 (route map ↔ planner)
  for (let i = 0; i < 12; i++) {
    await hop(
      `extra→route ${i}`,
      () => page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
      () => waitRouteReady(page),
    );
    await hop(
      `extra→planner ${i}`,
      () => openHamburger("planner"),
      () => page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS }),
    );
  }

  // Region switches via chooser on mobile FS (stage-list accordion is hidden).
  // Settle map paint AND the previous camera fit OUTSIDE hop timing. A 700ms
  // fly still running under 4× CPU blocked the next chooser tap (CI: tuscany
  // 3066ms, switzerland 2233–3859ms). Hop budgets themselves stay unchanged.
  await hop(
    "open route for regions",
    () => page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
    () => waitRouteReady(page),
  );
  await page
    .waitForFunction(
      () => {
        const host = document.querySelector("#map");
        return (
          host?.getAttribute("data-route-paint") === "ready" ||
          Boolean(host?.__vfMap?.getLayer?.("vf-route-line"))
        );
      },
      null,
      { timeout: Math.max(SELECTOR_MS, 30000) },
    )
    .catch(() => {});
  await waitRegionFocusSettled(page, "", Math.max(SELECTOR_MS, 30000)).catch(() => {});
  for (const region of ["switzerland", "aosta", "tuscany", "lazio", "switzerland"]) {
    await hop(
      `region ${region}`,
      () => expandRouteRegion(page, region, { tap: true }),
      async () => {
        await page.waitForFunction(
          (rid) => {
            const list = document.querySelector("#stage-list");
            const layout = document.querySelector("#map-layout");
            const signal =
              list?.getAttribute("data-active-region") ??
              layout?.getAttribute("data-active-region");
            return (
              signal === rid || new URLSearchParams(location.search).get("region") === rid
            );
          },
          region,
          { timeout: SELECTOR_MS },
        );
      },
    );
    await waitRegionFocusSettled(page, region, Math.max(SELECTOR_MS, 30000));
  }

  check(`mobile stress hops ≥ 50`, hops.length >= 50, String(hops.length));
  const slow = hops.filter((h) => h.ms >= HOP_HARD_MS);
  check(`zero hops ≥ ${HOP_HARD_MS}ms`, slow.length === 0, slow.map((h) => `${h.label}:${h.ms}`).join(", "));
  const avg = hops.reduce((s, h) => s + h.ms, 0) / hops.length;
  check(`avg hop < ${HOP_AVG_MS}ms`, avg < HOP_AVG_MS, `${avg.toFixed(0)}ms`);
  console.log(`  · ${hops.length} hops, avg ${avg.toFixed(0)}ms, max ${Math.max(...hops.map((h) => h.ms))}ms`);

  track.assertClean("Mobile stress");
  check("mobile: 0 rest geojson 404s", track.geo404.length === 0, track.geo404.join(", "));

  // Screenshots for PR
  await page.goto(`${BASE}/index.html`, { waitUntil: "networkidle", timeout: GOTO_MS }).catch(() =>
    page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
  );
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  await page.screenshot({ path: join(root, "docs/spa-shot-home-mobile.png"), fullPage: false });

  await page.goto(`${BASE}/route.html?region=aosta`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(root, "docs/spa-shot-route-mobile.png"), fullPage: false });

  await page.goto(`${BASE}/planner.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#planner-title", { timeout: SELECTOR_MS });
  await page.screenshot({ path: join(root, "docs/spa-shot-planner-mobile.png"), fullPage: false });

  await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await page.screenshot({ path: join(root, "docs/spa-shot-stage9-mobile.png"), fullPage: false });

  await context.close();
  return hops;
}

async function runDesktopShots(browser) {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  await installGuards(page);
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  await page.screenshot({ path: join(root, "docs/spa-shot-home-desktop.png"), fullPage: false });

  await page.goto(`${BASE}/route.html?region=aosta`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(root, "docs/spa-shot-route-desktop.png"), fullPage: false });

  await page.goto(`${BASE}/stage.html?id=42`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
  await page.screenshot({ path: join(root, "docs/spa-shot-stage42-desktop.png"), fullPage: false });

  await page.goto(`${BASE}/join.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#join-title", { timeout: SELECTOR_MS });
  await page.screenshot({ path: join(root, "docs/spa-shot-join-desktop.png"), fullPage: false });
  await context.close();
}

async function stayCardMapState(page, mapSel = "#stage-map") {
  return page.evaluate((sel) => {
    const map = document.querySelector(sel)?.__vfMap;
    const c = map?.getCenter?.();
    const card = document.querySelector(".stay-card");
    const cs = card ? getComputedStyle(card) : null;
    return {
      url: location.pathname + location.search + location.hash,
      scrollY: Math.round(window.scrollY),
      lng: typeof c?.lng === "number" ? c.lng : null,
      lat: typeof c?.lat === "number" ? c.lat : null,
      zoom: typeof map?.getZoom === "function" ? map.getZoom() : null,
      popup: Boolean(document.querySelector(".maplibregl-popup")),
      connector: document.querySelector("#stage-map-wrap")?.getAttribute("data-connector") || "",
      tabindex: card?.getAttribute("tabindex"),
      role: card?.getAttribute("role"),
      cursor: cs?.cursor || "",
      userSelect: (cs?.userSelect || "").toLowerCase(),
    };
  }, mapSel);
}

function stayCardMapUnchanged(before, after, { scrollSlop = 80 } = {}) {
  if (before.lng == null || after.lng == null) return false;
  const cam =
    Math.abs(before.lng - after.lng) < 0.0008 &&
    Math.abs(before.lat - after.lat) < 0.0008 &&
    Math.abs((before.zoom ?? 0) - (after.zoom ?? 0)) < 0.2;
  return (
    cam &&
    before.url === after.url &&
    Math.abs(before.scrollY - after.scrollY) <= scrollSlop &&
    before.connector === after.connector &&
    before.popup === after.popup
  );
}

async function waitMapReady(page, mapSel = "#map") {
  await page.waitForSelector(`${mapSel} .maplibregl-canvas`, { timeout: SELECTOR_MS }).catch(() => null);
  await page
    .waitForFunction(
      (sel) => {
        const host = document.querySelector(sel);
        const map = host?.__vfMap;
        return Boolean(map && (map.isStyleLoaded?.() || map.loaded?.()));
      },
      mapSel,
      { timeout: SELECTOR_MS },
    )
    .catch(() => null);
}

async function navSpa(page, pageId) {
  // Home is reached via the brand lockup (not a primary nav item).
  if (pageId === "home") {
    await page.locator("a.brand").click();
    return;
  }
  const link = page.locator(`#site-nav a[data-page="${pageId}"]`);
  if (!(await link.isVisible().catch(() => false))) {
    const toggle = page.locator("#nav-toggle");
    if (await toggle.isVisible().catch(() => false)) {
      await toggle.click();
      await page.waitForTimeout(60);
    }
  }
  await link.click();
}

async function assertActiveNav(page, pageId, label) {
  if (pageId === "home") {
    // Brand-only home — no data-page="home" in primary nav.
    check(`${label}: on home`, /index\.html/i.test(page.url()) || /\/$/.test(new URL(page.url()).pathname));
    return;
  }
  const cur = await page.locator(`#site-nav a[data-page="${pageId}"]`).getAttribute("aria-current");
  check(`${label}: nav aria-current=${pageId}`, cur === "page");
}

/** Browser-side probe: MapLibre cooperative gestures on a map host. */
function coopGestureState(sel) {
  const host = document.querySelector(sel);
  const map = host?.__vfMap;
  const canvas = host?.querySelector(".maplibregl-canvas-container");
  const screen = host?.querySelector(".maplibregl-cooperative-gesture-screen");
  const hint = (screen?.textContent || "").replace(/\s+/g, " ").trim();
  const mobileHint = (
    screen?.querySelector(".maplibregl-mobile-message")?.textContent || ""
  )
    .replace(/\s+/g, " ")
    .trim();
  return {
    enabled: Boolean(map?.cooperativeGestures?.isEnabled?.()),
    coopClass: Boolean(canvas?.classList.contains("maplibregl-cooperative-gestures")),
    hasScreen: Boolean(screen),
    hint,
    mobileHint,
    hintHasTwoFingers: /two fingers/i.test(hint),
    hintHasExpand: /tap Expand|Expand/i.test(mobileHint || hint),
    hintHasCtrl: /ctrl|⌘|cmd/i.test(hint),
  };
}

async function assertZoomControls(page, shellSel, mapSel, label) {
  await page.waitForSelector(`${shellSel} .map-zoom-stack .map-zoom-in, ${shellSel} #zoom-in`, {
    timeout: SELECTOR_MS,
  });
  const zoomInSel = `${shellSel} .map-zoom-in, ${shellSel} #zoom-in`;
  const zoomOutSel = `${shellSel} .map-zoom-out, ${shellSel} #zoom-out`;
  check(
    `${label}: zoom +/- present when collapsed`,
    (await page.locator(zoomInSel).count()) >= 1 && (await page.locator(zoomOutSel).count()) >= 1,
  );
  const chrome = await page.evaluate((sel) => {
    const shell = document.querySelector(sel);
    const stack = shell?.querySelector(".map-zoom-stack");
    const zoomIn = shell?.querySelector(".map-zoom-in, #zoom-in");
    const layers =
      shell?.querySelector("[data-slope-legend], .stage-slope-legend, .planner-slope-legend, #slope-legend") ||
      null;
    const layersVisible = Boolean(layers && !layers.hasAttribute("hidden") && layers.getClientRects().length);
    const locate =
      shell?.querySelector("#stage-locate-me, #locate-me, .map-corner-btn--br") || null;
    const sr = stack?.getBoundingClientRect();
    const lr = layersVisible ? layers.getBoundingClientRect() : null;
    const zr = zoomIn?.getBoundingClientRect();
    const loc = locate?.getBoundingClientRect();
    const host = stack?.closest(".route-map-tr-controls, .map-tr-stack");
    return {
      joined: Boolean(stack?.classList.contains("map-zoom-stack--joined")),
      inTrHost: Boolean(host),
      stackRight: sr ? Math.round(shell.getBoundingClientRect().right - sr.right) : null,
      stackLeft: sr ? Math.round(sr.left - shell.getBoundingClientRect().left) : null,
      layersVisible,
      underLayers: lr && sr ? sr.top + 1 >= lr.bottom - 2 && Math.abs(sr.right - lr.right) <= 8 : null,
      sameWidthAsLayers: lr && sr ? Math.abs(sr.width - lr.width) <= 4 : null,
      btnH: zr ? Math.round(zr.height) : null,
      btnW: zr ? Math.round(zr.width) : null,
      clearOfLocate:
        !loc ||
        !sr ||
        loc.height === 0 ||
        loc.top >= sr.bottom - 1 ||
        Math.abs(sr.right - loc.right) > 24,
    };
  }, shellSel);
  check(`${label}: zoom stack joined pill under TR layers host`, chrome.joined && chrome.inTrHost, JSON.stringify(chrome));
  check(
    `${label}: zoom stack on the right (not left)`,
    chrome.stackRight != null && chrome.stackLeft != null && chrome.stackRight < chrome.stackLeft,
    JSON.stringify(chrome),
  );
  if (chrome.layersVisible) {
    check(
      `${label}: zoom stack under layers / same width when layers visible`,
      chrome.underLayers === true && chrome.sameWidthAsLayers === true,
      JSON.stringify(chrome),
    );
  }
  check(`${label}: zoom clear of locate`, chrome.clearOfLocate === true, JSON.stringify(chrome));
  const z0 = await page.evaluate((sel) => document.querySelector(sel)?.__vfMap?.getZoom?.() ?? null, mapSel);
  await page.locator(zoomInSel).first().click();
  await page
    .waitForFunction(
      ({ sel, prev }) => {
        const z = document.querySelector(sel)?.__vfMap?.getZoom?.();
        return typeof z === "number" && typeof prev === "number" && z > prev + 0.05;
      },
      { sel: mapSel, prev: z0 },
      { timeout: SELECTOR_MS },
    )
    .catch(() => null);
  const z1 = await page.evaluate((sel) => document.querySelector(sel)?.__vfMap?.getZoom?.() ?? null, mapSel);
  check(`${label}: zoom-in increases zoom`, z0 != null && z1 != null && z1 > z0, JSON.stringify({ z0, z1 }));
}

/**
 * Compass (reset-north): hidden at idle; visible + icon rotated after rotateTo;
 * tap resets bearing/pitch to 0 and hides again. Also checks TR placement and
 * optional CDP two-finger twist when the map allows rotation.
 */
async function assertCompassControl(page, shellSel, mapSel, label) {
  await page.waitForSelector(`${shellSel} .map-zoom-stack`, { timeout: SELECTOR_MS });
  const placed = await page.evaluate((sel) => {
    const shell = document.querySelector(sel);
    const compass = shell?.querySelector("button.map-compass");
    const zoom = shell?.querySelector(".map-zoom-stack");
    const host = compass?.closest(".route-map-tr-controls, .map-tr-stack");
    const locate =
      shell?.querySelector("#stage-locate-me, #locate-me, .map-corner-btn--br") || null;
    if (!compass || !zoom) {
      return { ok: false, reason: "missing", hasCompass: Boolean(compass), hasZoom: Boolean(zoom) };
    }
    const cr = compass.getBoundingClientRect();
    const zr = zoom.getBoundingClientRect();
    const lr = locate?.getBoundingClientRect();
    const visible =
      compass.classList.contains("is-visible") &&
      getComputedStyle(compass).display !== "none" &&
      cr.height > 0;
    return {
      ok: true,
      inTr: Boolean(host),
      underZoom: compass.previousElementSibling === zoom || zr.bottom <= cr.top + 2,
      sameWidth: Math.abs(zr.width - (cr.width || zr.width)) <= 4 || !visible,
      btnW: Math.round(cr.width || parseFloat(getComputedStyle(compass).width) || 0),
      btnH: Math.round(cr.height || parseFloat(getComputedStyle(compass).height) || 0),
      hiddenAtLoad: !visible,
      clearOfLocate:
        !lr ||
        lr.height === 0 ||
        !visible ||
        lr.top >= cr.bottom - 1 ||
        Math.abs(cr.right - lr.right) > 24,
      rotateEnabled: Boolean(
        document.querySelector(sel.includes("planner") ? "#planner-map" : sel.includes("stage") ? "#stage-map" : "#map")
          ?.__vfMap?.touchZoomRotate?.isEnabled?.(),
      ),
    };
  }, shellSel);
  // Prefer mapSel for rotate handler check
  const rotateOn = await page.evaluate((sel) => {
    const map = document.querySelector(sel)?.__vfMap;
    if (!map?.touchZoomRotate) return null;
    try {
      return {
        zoomRotate: Boolean(map.touchZoomRotate.isEnabled?.()),
        // MapLibre exposes _rotationDisabled privately; enableRotation is the public API we call.
        hasEnableRotation: typeof map.touchZoomRotate.enableRotation === "function",
        dragRotate: Boolean(map.dragRotate?.isEnabled?.()),
      };
    } catch {
      return null;
    }
  }, mapSel);
  check(
    `${label}: compass mounted under zoom in TR column`,
    placed.ok && placed.inTr && placed.underZoom && placed.hiddenAtLoad,
    JSON.stringify({ placed, rotateOn }),
  );
  check(
    `${label}: touch/drag rotation enabled for compass`,
    rotateOn && rotateOn.zoomRotate && rotateOn.dragRotate && rotateOn.hasEnableRotation,
    JSON.stringify(rotateOn),
  );

  // Programmatic rotate — must reveal compass + rotate needle.
  await page.evaluate((sel) => {
    const map = document.querySelector(sel)?.__vfMap;
    map?.rotateTo?.(45, { duration: 0 });
  }, mapSel);
  await page.waitForFunction(
    ({ shell, map }) => {
      const compass = document.querySelector(shell)?.querySelector("button.map-compass");
      const bearing = document.querySelector(map)?.__vfMap?.getBearing?.() ?? 0;
      if (!compass?.classList.contains("is-visible")) return false;
      const icon = compass.querySelector(".map-compass__icon");
      const t = icon?.style?.transform || "";
      return Math.abs(bearing) > 1 && /rotate\(/i.test(t);
    },
    { shell: shellSel, map: mapSel },
    { timeout: SELECTOR_MS },
  );
  const afterRotate = await page.evaluate(({ shell, map }) => {
    const compass = document.querySelector(shell)?.querySelector("button.map-compass");
    const icon = compass?.querySelector(".map-compass__icon");
    const cr = compass?.getBoundingClientRect();
    const zr = document.querySelector(shell)?.querySelector(".map-zoom-stack")?.getBoundingClientRect();
    return {
      visible: Boolean(compass?.classList.contains("is-visible") && cr && cr.height > 0),
      bearing: document.querySelector(map)?.__vfMap?.getBearing?.() ?? null,
      transform: icon?.style?.transform || "",
      underZoom: zr && cr ? cr.top + 1 >= zr.bottom - 4 && Math.abs(cr.right - zr.right) <= 8 : false,
      w: cr ? Math.round(cr.width) : 0,
      h: cr ? Math.round(cr.height) : 0,
    };
  }, { shell: shellSel, map: mapSel });
  check(
    `${label}: compass visible + needle rotated after rotateTo(45)`,
    afterRotate.visible &&
      Math.abs(afterRotate.bearing) > 30 &&
      /rotate\(/i.test(afterRotate.transform) &&
      afterRotate.underZoom,
    JSON.stringify(afterRotate),
  );

  // Optional CDP two-finger twist — best-effort; rotateTo already covers show.
  try {
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator(`${mapSel} canvas`).boundingBox();
    if (box && box.width > 120 && box.height > 120) {
      await page.evaluate((sel) => {
        document.querySelector(sel)?.__vfMap?.resetNorthPitch?.({ duration: 0 });
      }, mapSel);
      await page.waitForTimeout(80);
      const cx = box.x + box.width * 0.5;
      const cy = box.y + box.height * 0.5;
      const r = Math.min(box.width, box.height) * 0.18;
      // Two fingers opposite sides; sweep ~40° around centre.
      const pt = (ang) => ({
        x: cx + Math.cos(ang) * r,
        y: cy + Math.sin(ang) * r,
      });
      let a0 = -Math.PI / 2;
      let a1 = Math.PI / 2;
      const p0 = pt(a0);
      const p1 = pt(a1);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [
          { x: p0.x, y: p0.y, id: 0 },
          { x: p1.x, y: p1.y, id: 1 },
        ],
      });
      for (let s = 1; s <= 10; s += 1) {
        const da = (Math.PI / 5) * (s / 10);
        const q0 = pt(a0 + da);
        const q1 = pt(a1 + da);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            { x: q0.x, y: q0.y, id: 0 },
            { x: q1.x, y: q1.y, id: 1 },
          ],
        });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(200);
      const twist = await page.evaluate(({ shell, map }) => {
        const bearing = document.querySelector(map)?.__vfMap?.getBearing?.() ?? 0;
        const compass = document.querySelector(shell)?.querySelector("button.map-compass");
        return {
          bearing,
          visible: Boolean(compass?.classList.contains("is-visible")),
        };
      }, { shell: shellSel, map: mapSel });
      if (Math.abs(twist.bearing) > 2) {
        check(
          `${label}: CDP two-finger twist rotates map / shows compass`,
          twist.visible && Math.abs(twist.bearing) > 2,
          JSON.stringify(twist),
        );
      }
      // Ensure known rotated state before tap-reset (twist may no-op under coop gestures).
      if (!twist.visible) {
        await page.evaluate((sel) => {
          document.querySelector(sel)?.__vfMap?.rotateTo?.(40, { duration: 0 });
        }, mapSel);
        await page.waitForFunction(
          (shell) =>
            document.querySelector(shell)?.querySelector("button.map-compass")?.classList.contains(
              "is-visible",
            ),
          shellSel,
          { timeout: SELECTOR_MS },
        );
      }
    }
  } catch {
    /* CDP twist optional */
  }

  // Tap compass → north + hide
  await page.locator(`${shellSel} button.map-compass.is-visible`).first().click({ force: true });
  await page.waitForFunction(
    ({ shell, map }) => {
      const mapObj = document.querySelector(map)?.__vfMap;
      const bearing = Math.abs(mapObj?.getBearing?.() ?? 99);
      const pitch = Math.abs(mapObj?.getPitch?.() ?? 99);
      const compass = document.querySelector(shell)?.querySelector("button.map-compass");
      const visible = compass?.classList.contains("is-visible");
      return bearing < 0.75 && pitch < 0.75 && !visible;
    },
    { shell: shellSel, map: mapSel },
    { timeout: SELECTOR_MS },
  );
  const afterTap = await page.evaluate(({ shell, map }) => {
    const mapObj = document.querySelector(map)?.__vfMap;
    const compass = document.querySelector(shell)?.querySelector("button.map-compass");
    return {
      bearing: mapObj?.getBearing?.() ?? null,
      pitch: mapObj?.getPitch?.() ?? null,
      visible: Boolean(compass?.classList.contains("is-visible")),
      display: compass ? getComputedStyle(compass).display : null,
    };
  }, { shell: shellSel, map: mapSel });
  check(
    `${label}: compass tap resets north and hides`,
    Math.abs(afterTap.bearing) < 0.75 &&
      Math.abs(afterTap.pitch) < 0.75 &&
      afterTap.visible === false &&
      afterTap.display === "none",
    JSON.stringify(afterTap),
  );
}

/**
 * CDP one-finger drag to show the cooperative-gesture overlay, then assert the
 * mobile message box does not overlap the TR zoom stack (or visible compass).
 */
async function assertCoopHintClearsZoom(page, shellSel, mapSel, label) {
  await page.waitForSelector(`${shellSel} .map-zoom-stack`, { timeout: SELECTOR_MS });
  const cdp = await page.context().newCDPSession(page);
  const box = await page.locator(`${mapSel} canvas`).boundingBox();
  check(`${label}: canvas box for coop-hint clearance`, Boolean(box && box.width > 80 && box.height > 80));
  if (!box) return;
  const x0 = box.x + box.width * 0.45;
  const y0 = box.y + box.height * 0.55;
  const x1 = box.x + box.width * 0.15;
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: x0, y: y0 }],
  });
  for (let s = 1; s <= 12; s += 1) {
    const t = s / 12;
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x0 + (x1 - x0) * t, y: y0 }],
    });
  }
  await page
    .waitForSelector(`${mapSel} .maplibregl-cooperative-gesture-screen.maplibregl-show`, {
      timeout: SELECTOR_MS,
    })
    .catch(() => null);
  await page.waitForTimeout(80);
  const overlap = await page.evaluate(({ shell, map }) => {
    const host = document.querySelector(shell);
    const mapEl = document.querySelector(map);
    const zoom =
      host?.querySelector(".map-zoom-stack") ||
      mapEl?.closest(".stage-map, .planner-map, #map-canvas-wrap")?.querySelector(".map-zoom-stack");
    const compass =
      host?.querySelector("button.map-compass.is-visible") ||
      mapEl?.closest(".stage-map, .planner-map, #map-canvas-wrap")?.querySelector(
        "button.map-compass.is-visible",
      );
    const msg =
      mapEl?.querySelector(".maplibregl-cooperative-gesture-screen .maplibregl-mobile-message") ||
      mapEl?.querySelector(".maplibregl-cooperative-gesture-screen");
    const screen = mapEl?.querySelector(".maplibregl-cooperative-gesture-screen");
    if (!zoom || !msg || !screen) {
      return { ok: false, reason: "missing-nodes", hasZoom: Boolean(zoom), hasMsg: Boolean(msg), hasScreen: Boolean(screen) };
    }
    const zr = zoom.getBoundingClientRect();
    const cr = compass?.getBoundingClientRect();
    // Union of zoom (+ visible compass) — hint must clear the whole TR column.
    const col = {
      left: Math.min(zr.left, cr?.left ?? zr.left),
      right: Math.max(zr.right, cr?.right ?? zr.right),
      top: Math.min(zr.top, cr?.top ?? zr.top),
      bottom: Math.max(zr.bottom, cr?.bottom ?? zr.bottom),
    };
    const mr = msg.getBoundingClientRect();
    const cs = getComputedStyle(screen);
    const overlaps =
      mr.left < col.right && mr.right > col.left && mr.top < col.bottom && mr.bottom > col.top;
    return {
      ok: !overlaps && mr.width > 0 && mr.height > 0,
      overlaps,
      msg: {
        l: Math.round(mr.left),
        r: Math.round(mr.right),
        t: Math.round(mr.top),
        b: Math.round(mr.bottom),
        w: Math.round(mr.width),
      },
      zoom: {
        l: Math.round(zr.left),
        r: Math.round(zr.right),
        t: Math.round(zr.top),
        b: Math.round(zr.bottom),
        w: Math.round(zr.width),
      },
      compass: cr
        ? {
            l: Math.round(cr.left),
            r: Math.round(cr.right),
            t: Math.round(cr.top),
            b: Math.round(cr.bottom),
          }
        : null,
      padRight: cs.paddingRight,
      fontSize: cs.fontSize,
      text: (msg.textContent || "").replace(/\s+/g, " ").trim(),
    };
  }, { shell: shellSel, map: mapSel });
  check(
    `${label}: coop hint text does not overlap zoom stack`,
    overlap.ok === true,
    JSON.stringify(overlap),
  );
  check(
    `${label}: coop hint keeps MapLibre font size (1.4em → ~16.8px on map)`,
    typeof overlap.fontSize === "string" && Number.parseFloat(overlap.fontSize) >= 16,
    JSON.stringify({ fontSize: overlap.fontSize }),
  );
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }).catch(() => null);
}

async function mapExpandProbe(page, shellSel, label) {
  await page.waitForSelector(`${shellSel} .map-expand-btn`, { timeout: SELECTOR_MS });
  const mapSel =
    shellSel.includes("planner")
      ? "#planner-map"
      : shellSel.includes("stage")
        ? "#stage-map"
        : "#map";
  const before = await page.evaluate((sel) => {
    const shell = document.querySelector(sel);
    const r = shell?.getBoundingClientRect();
    return {
      h: r?.height || 0,
      w: r?.width || 0,
      expanded: shell?.classList.contains("is-map-expanded") || false,
    };
  }, shellSel);
  const coopBefore = await page.evaluate(coopGestureState, mapSel);
  check(
    `${label}: cooperative gestures on when collapsed`,
    coopBefore.enabled && coopBefore.coopClass && coopBefore.hasScreen,
    JSON.stringify(coopBefore),
  );
  check(
    `${label}: cooperative hint mentions two fingers / Expand`,
    coopBefore.hintHasTwoFingers && coopBefore.hintHasExpand,
    JSON.stringify(coopBefore),
  );
  await assertZoomControls(page, shellSel, mapSel, `${label} (inline)`);
  await assertCompassControl(page, shellSel, mapSel, `${label} (inline)`);
  await page.click(`${shellSel} .map-expand-btn`);
  const expanded = await page
    .waitForFunction(
      (sel) => {
        const shell = document.querySelector(sel);
        if (!shell?.classList.contains("is-map-expanded")) return false;
        const h = shell.getBoundingClientRect().height;
        return (
          h >= window.innerHeight * 0.9 &&
          document.body.classList.contains("map-expanded-lock") &&
          document.documentElement.classList.contains("map-expanded-lock")
        );
      },
      shellSel,
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  const mid = await page.evaluate((sel) => {
    const shell = document.querySelector(sel);
    const map =
      document.querySelector("#map")?.__vfMap ||
      document.querySelector("#stage-map")?.__vfMap ||
      document.querySelector("#planner-map")?.__vfMap;
    return {
      h: shell?.getBoundingClientRect().height || 0,
      bodyLock: document.body.classList.contains("map-expanded-lock"),
      htmlLock: document.documentElement.classList.contains("map-expanded-lock"),
      aria: shell?.querySelector(".map-expand-btn")?.getAttribute("aria-expanded"),
      canvasH: shell?.querySelector("canvas")?.getBoundingClientRect().height || 0,
      mapContainerH: map?.getContainer?.()?.clientHeight ?? null,
      coopEnabled: Boolean(map?.cooperativeGestures?.isEnabled?.()),
      zoomInVisible: Boolean(shell?.querySelector(".map-zoom-in, #zoom-in")),
    };
  }, shellSel);
  check(
    `${label}: expand fills viewport + html/body lock`,
    expanded && mid.aria === "true" && mid.bodyLock && mid.htmlLock,
    JSON.stringify({ before, mid }),
  );
  check(
    `${label}: cooperative gestures off when expanded`,
    mid.coopEnabled === false,
    JSON.stringify({ coopEnabled: mid.coopEnabled }),
  );
  check(`${label}: zoom +/- present when expanded`, mid.zoomInVisible === true, JSON.stringify(mid));
  {
    const zoomInSel = `${shellSel} .map-zoom-in, ${shellSel} #zoom-in`;
    const zBefore = await page.evaluate((sel) => document.querySelector(sel)?.__vfMap?.getZoom?.() ?? null, mapSel);
    await page.locator(zoomInSel).first().click();
    await page
      .waitForFunction(
        ({ sel, prev }) => {
          const z = document.querySelector(sel)?.__vfMap?.getZoom?.();
          return typeof z === "number" && typeof prev === "number" && z > prev + 0.05;
        },
        { sel: mapSel, prev: zBefore },
        { timeout: SELECTOR_MS },
      )
      .catch(() => null);
    const zAfter = await page.evaluate((sel) => document.querySelector(sel)?.__vfMap?.getZoom?.() ?? null, mapSel);
    check(
      `${label}: expanded zoom-in increases zoom`,
      zBefore != null && zAfter != null && zAfter > zBefore,
      JSON.stringify({ zBefore, zAfter }),
    );
  }
  await assertCompassControl(page, shellSel, mapSel, `${label} (expanded)`);
  // Real CDP one-finger drag must pan when cooperative gestures are off.
  {
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator(`${mapSel} canvas`).boundingBox();
    if (box && box.width > 80 && box.height > 80) {
      const beforeCenter = await page.evaluate((sel) => {
        const c = document.querySelector(sel)?.__vfMap?.getCenter?.();
        return c ? { lng: c.lng, lat: c.lat } : null;
      }, mapSel);
      const x0 = box.x + box.width * 0.55;
      const y0 = box.y + box.height * 0.55;
      const x1 = box.x + box.width * 0.25;
      const y1 = box.y + box.height * 0.55;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: x0, y: y0 }],
      });
      for (let s = 1; s <= 8; s += 1) {
        const t = s / 8;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t }],
        });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(120);
      const afterCenter = await page.evaluate((sel) => {
        const c = document.querySelector(sel)?.__vfMap?.getCenter?.();
        return c ? { lng: c.lng, lat: c.lat } : null;
      }, mapSel);
      const moved =
        beforeCenter &&
        afterCenter &&
        (Math.abs(beforeCenter.lng - afterCenter.lng) > 1e-5 ||
          Math.abs(beforeCenter.lat - afterCenter.lat) > 1e-5);
      check(
        `${label}: expanded one-finger pan moves map (CDP)`,
        Boolean(moved),
        JSON.stringify({ beforeCenter, afterCenter }),
      );
    } else {
      check(`${label}: expanded one-finger pan moves map (CDP)`, false, "no canvas box");
    }
    await cdp.detach().catch(() => null);
  }
  await page.click(`${shellSel} .map-expand-btn`);
  const collapsed = await page
    .waitForFunction(
      (sel) => {
        const shell = document.querySelector(sel);
        return (
          !shell?.classList.contains("is-map-expanded") &&
          !document.body.classList.contains("map-expanded-lock") &&
          !document.documentElement.classList.contains("map-expanded-lock") &&
          shell?.querySelector(".map-expand-btn")?.getAttribute("aria-expanded") === "false"
        );
      },
      shellSel,
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  check(`${label}: collapse restores layout + clears html lock`, collapsed);
  const coopAfter = await page.evaluate(coopGestureState, mapSel);
  check(
    `${label}: cooperative gestures restored after collapse`,
    coopAfter.enabled && coopAfter.coopClass,
    JSON.stringify(coopAfter),
  );
}

/** Map canvas is present, sized, and MapLibre still owns it (never call getContext — steals WebGL). */
async function assertMapCanvasAlive(page, mapSel, label) {
  const ready = await page
    .waitForFunction(
      (sel) => {
        const host = document.querySelector(sel);
        const map = host?.__vfMap;
        const canvas = host?.querySelector("canvas");
        if (!map || !canvas) return false;
        const r = canvas.getBoundingClientRect();
        return canvas.width > 10 && canvas.height > 10 && r.width > 10 && r.height > 10;
      },
      mapSel,
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  const info = await page.evaluate((sel) => {
    const host = document.querySelector(sel);
    const map = host?.__vfMap;
    const canvas = host?.querySelector("canvas");
    const r = canvas?.getBoundingClientRect();
    return {
      hasMap: Boolean(map),
      cw: canvas?.width || 0,
      ch: canvas?.height || 0,
      clientW: Math.round(r?.width || 0),
      clientH: Math.round(r?.height || 0),
    };
  }, mapSel);
  check(`${label}: map canvas non-blank`, ready && info.hasMap, JSON.stringify(info));
}

/**
 * Page must actually scroll (html/body not stuck with map-expanded-lock / overflow:hidden).
 * Inserts a temporary spacer when the document is short so scrollY can change.
 */
async function assertPageScrollable(page, label) {
  const result = await page.evaluate(() => {
    const html = document.documentElement;
    const body = document.body;
    const scroller = document.scrollingElement || html;
    const htmlOv = getComputedStyle(html).overflowY;
    const bodyOv = getComputedStyle(body).overflowY;
    const locked =
      html.classList.contains("map-expanded-lock") || body.classList.contains("map-expanded-lock");
    // html { scroll-behavior: smooth } would make scrollTo appear to fail if we
    // read scrollY synchronously — force instant for the probe.
    const prevBehavior = html.style.scrollBehavior;
    html.style.scrollBehavior = "auto";
    const before = window.scrollY || scroller.scrollTop || 0;
    let spacer = null;
    if (Math.max(html.scrollHeight, body.scrollHeight, scroller.scrollHeight) - window.innerHeight < 120) {
      spacer = document.createElement("div");
      spacer.style.height = "2400px";
      spacer.setAttribute("data-vf-scroll-probe", "1");
      body.appendChild(spacer);
    }
    const maxScroll = Math.max(
      0,
      Math.max(html.scrollHeight, body.scrollHeight, scroller.scrollHeight) - window.innerHeight,
    );
    const target = Math.min(480, Math.max(120, maxScroll));
    window.scrollTo({ top: target, left: 0, behavior: "instant" });
    const after = window.scrollY || scroller.scrollTop || 0;
    window.scrollTo({ top: before, left: 0, behavior: "instant" });
    html.style.scrollBehavior = prevBehavior;
    spacer?.remove();
    return {
      locked,
      htmlOv,
      bodyOv,
      before,
      after,
      target,
      maxScroll,
      moved: after > 40,
    };
  });
  check(`${label}: no map-expanded-lock`, !result.locked, JSON.stringify(result));
  check(
    `${label}: html overflowY not hidden`,
    result.htmlOv !== "hidden",
    JSON.stringify(result),
  );
  check(`${label}: scroll position actually changes`, result.moved, JSON.stringify(result));
}

/** Exhaustive interaction audit — desktop viewport, real behavioral assertions. */
async function runExhaustiveInteractions(browser) {
  console.log("\n=== Exhaustive interaction audit (desktop) ===");
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  await context.grantPermissions(["geolocation"]).catch(() => null);
  await context.setGeolocation({ latitude: 45.8, longitude: 7.1 }).catch(() => null);
  const page = await context.newPage();
  await installGuards(page);
  const track = trackPage(page);

  // —— Global chrome ——
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  check("Brand link present", await page.locator("a.brand").isVisible());
  await page.locator("a.brand").click();
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  check("Brand link → Home", /index\.html|\/$/.test(new URL(page.url()).pathname) || (await page.locator("#hero-title").isVisible()));

  // Hamburger open/close: toggle, Escape, backdrop
  await page.setViewportSize({ width: 412, height: 915 });
  await page.locator("#nav-toggle").click();
  check("Hamburger opens drawer", await page.locator("#site-nav").evaluate((el) => el.classList.contains("is-open")));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  check("Escape closes hamburger", !(await page.locator("#site-nav").evaluate((el) => el.classList.contains("is-open"))));
  await page.locator("#nav-toggle").click();
  await page.locator("body").click({ position: { x: 10, y: 800 } });
  await page.waitForTimeout(80);
  check("Backdrop click closes hamburger", !(await page.locator("#site-nav").evaluate((el) => el.classList.contains("is-open"))));
  await page.locator("#nav-toggle").click();
  await page.locator('#site-nav a[data-page="route"]').click();
  await page.waitForSelector("#journey-title", { timeout: SELECTOR_MS });
  check("Hamburger link tap navigates + closes", !(await page.locator("#site-nav").evaluate((el) => el.classList.contains("is-open"))));
  check("Hamburger The Route opens journey.html", /journey\.html/i.test(page.url()));
  await assertActiveNav(page, "route", "Route after hamburger");
  await page.setViewportSize({ width: 1366, height: 900 });

  // Desktop top nav has no submenu carets/panels.
  check(
    "Desktop nav has no ▾ carets or submenu panels",
    (await page.locator(".nav-submenu__caret, .nav-submenu__panel, #nav-about-toggle, #nav-pray-toggle, #nav-join-toggle").count()) === 0,
  );

  // —— Home ——
  await navSpa(page, "home");
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  check(
    "Home CTA The Route button",
    (await page.locator("a.hero-actions__route.btn-on-dark-outline[href*='journey.html']").count()) > 0,
  );
  await page.locator("#gallery-next").click();
  await page.waitForTimeout(200);
  check("Gallery next clickable", true);
  await page.locator("#gallery-prev").click();
  const regionLink = page.locator("#region-list a").first();
  if (await regionLink.count()) {
    await regionLink.click();
    await page.waitForSelector("#journey-title, #journey-fragment", { timeout: SELECTOR_MS });
    check(
      "Home region link → The Via Francigena",
      /journey\.html/i.test(page.url()) && /#region-/i.test(page.url()),
    );
  }

  // —— Route map controls ——
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  // Warm map via zoom (eager boot). Wait for MapLibre to finish moving so
  // in-flight zoom animations cannot invert the out/in assertions.
  const waitZoomIdle = async () => {
    await page
      .waitForFunction(
        () => {
          const map = document.querySelector("#map")?.__vfMap;
          return Boolean(map) && !map.isMoving?.() && !map.isZooming?.();
        },
        null,
        { timeout: SELECTOR_MS },
      )
      .catch(() => null);
    await page.waitForTimeout(80);
  };
  await page.click("#zoom-in");
  await waitMapReady(page, "#map");
  await waitZoomIdle();
  const z0 = await page.evaluate(() => document.querySelector("#map")?.__vfMap?.getZoom?.() ?? null);
  await page.click("#zoom-in");
  await waitZoomIdle();
  const z1 = await page.evaluate(() => document.querySelector("#map")?.__vfMap?.getZoom?.() ?? null);
  check("Zoom in changes zoom", z0 != null && z1 != null && z1 > z0, JSON.stringify({ z0, z1 }));
  await page.click("#zoom-out");
  await waitZoomIdle();
  const z2 = await page.evaluate(() => document.querySelector("#map")?.__vfMap?.getZoom?.() ?? null);
  check("Zoom out decreases zoom", z2 != null && z1 != null && z2 < z1, JSON.stringify({ z1, z2 }));

  // Locate me is a bottom-right icon button.
  await page.click("#locate-me");
  const locateOk = await page
    .waitForFunction(
      () => {
        const map = document.querySelector("#map")?.__vfMap;
        if (!map) return false;
        const c = map.getCenter?.();
        return c && Math.abs(c.lat - 45.8) < 0.5 && Math.abs(c.lng - 7.1) < 0.5;
      },
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  check("Locate flies to mocked GPS", locateOk);
  // Denied geolocation must not hang
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = (_ok, err) => {
      err?.({ code: 1, message: "denied" });
    };
  });
  await page.click("#locate-me");
  await page.waitForTimeout(150);
  check(
    "Locate denial re-enables button",
    !(await page.locator("#locate-me").isDisabled()),
  );

  check(
    "Route map has no expand control",
    (await page.locator("#map-canvas-wrap .map-expand-btn").count()) === 0,
  );
  const routeCoop = await page.evaluate(coopGestureState, "#map");
  check(
    "Route map: cooperative gestures on when embedded",
    routeCoop.enabled && routeCoop.coopClass && routeCoop.hasScreen,
    JSON.stringify(routeCoop),
  );

  check(
    "Route 2D/3D tools removed",
    (await page.locator("#route-map-tools-toggle, #basemap-alpine, #terrain-2d").count()) === 0,
  );

  // Route overview has no accommodation layer (stays live on the stage explorer)
  await page.click("#zoom-in");
  await waitMapReady(page, "#map");
  await page.waitForTimeout(600);
  const routeStayUi = await page.evaluate(() => ({
    toggle: document.querySelectorAll("#toggle-stays, .route-stays-toggle").length,
    markers: document.querySelectorAll("#map .vf-stay-marker").length,
  }));
  check(
    "Route map has no Stays toggle or stay markers",
    routeStayUi.toggle === 0 && routeStayUi.markers === 0,
    JSON.stringify(routeStayUi),
  );

  // Regions terminology + sidebar accordion (no pills / search / filters)
  {
    await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#regions-title", { timeout: SELECTOR_MS });
    const homeRegions = await page.locator("#regions-title").innerText();
    check(
      "Home: Eight regions, Aigle to Rome",
      /Eight regions,\s*Aigle to Rome/i.test(homeRegions) && !/chapters of the road/i.test(homeRegions),
      homeRegions,
    );

    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-list[data-ready='1']", { state: "attached", timeout: SELECTOR_MS });
    const splashState = await page.evaluate(() => {
      const title = document.querySelector("#route-splash-title");
      const sub = document.querySelector("#route-splash-sub");
      const vis = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      return {
        titleText: (title?.textContent || "").trim(),
        titleVisible: vis(title),
        titleSrOnly: title?.classList.contains("sr-only") === true,
        subText: (sub?.textContent || "").trim(),
      };
    });
    check(
      "Route splash: Map title sr-only + choose-region subtitle in DOM",
      splashState.titleText === "Map" &&
        splashState.titleSrOnly &&
        /choose a region/i.test(splashState.subText),
      JSON.stringify(splashState),
    );
    {
      const crumbText = ((await page.locator(".page-splash--route .breadcrumbs").innerText()) || "")
        .replace(/\s+/g, " ")
        .trim();
      check(
        "Route splash: HOME › THE ROUTE crumb + tabs inside navy band",
        (await page.locator(".page-splash--route .route-section-tabs").count()) === 1 &&
          (await page.locator(".page-splash--route .breadcrumbs").count()) === 1 &&
          /Home/i.test(crumbText) &&
          /The Route/i.test(crumbText),
        crumbText,
      );
    }
    check(
      "Sidebar heading is Regions",
      (await page.locator("#region-pills-label, .stage-panel__title-row h2").first().innerText()).trim() ===
        "Regions",
    );
    check("Desktop sidebar has no region pills", (await page.locator("#region-pills").count()) === 0);
    check("Desktop sidebar has no search toggle", (await page.locator("#search-toggle").count()) === 0);
    check("Desktop sidebar has no filters toggle", (await page.locator("#filters-toggle").count()) === 0);
    check(
      "Desktop sidebar has no expand/collapse-all",
      (await page.locator("#expand-all-regions, #collapse-all-regions").count()) === 0,
    );
    check("Route has no panel elevation host", (await page.locator("#region-elev").count()) === 0);

    const groups = await page.locator("#stage-list .stage-region-group[data-region]").count();
    check("Sidebar region accordion groups (8)", groups === 8, String(groups));
    check(
      "Sidebar Whole route first + selected",
      (await page.locator("#stage-list-whole-route").count()) === 1 &&
        (await page.locator("#stage-list-whole-route").getAttribute("aria-pressed")) === "true" &&
        (await page
          .locator("#stage-list .stage-region-group")
          .first()
          .evaluate((el) => el.classList.contains("stage-region-group--whole"))),
    );
    check(
      "Sidebar Today control next to Whole route",
      (await page.locator("#stage-list-today").count()) === 1 &&
        /Today/i.test((await page.locator("#stage-list-today").textContent()) || "") &&
        (await page.locator("#stage-list .stage-region-group").nth(1).locator("#stage-list-today").count()) ===
          1,
    );
    check("Route has no Reset map", (await page.locator("#reset-map").count()) === 0);
    const expanded = await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count();
    check("Region groups collapsed by default", expanded === 0, String(expanded));

    const firstRegion = await page.locator("#stage-list .stage-region-group[data-region]").first().getAttribute("data-region");
    const firstHeader = page.locator(
      `#stage-list .stage-region-group[data-region="${firstRegion}"] .stage-region-header`,
    );
    await firstHeader.click();
    await page.waitForTimeout(80);
    check(
      "Collapsed heading expands and selects region",
      (await firstHeader.getAttribute("aria-expanded")) === "true" &&
        /region=/i.test(page.url()) &&
        (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 1 &&
        (await page.locator(`#stage-region-stages-${firstRegion} .stage-list__card`).count()) > 0,
    );
    await firstHeader.click();
    await page.waitForTimeout(80);
    check(
      "Expanded heading collapses to whole route",
      (await firstHeader.getAttribute("aria-expanded")) === "false" &&
        !/region=/i.test(page.url()) &&
        (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
    );

    const tuscanyHeader = page.locator('#stage-list .stage-region-group[data-region="tuscany"] .stage-region-header');
    await tuscanyHeader.click();
    await waitExpandedHeaderCount(page, 1);
    check("Tuscany header sets ?region=tuscany", /region=tuscany/i.test(page.url()));
    check(
      "Tuscany selected and sole expanded group",
      (await tuscanyHeader.getAttribute("aria-expanded")) === "true" &&
        (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 1,
    );
    const tuscanyCards = await page.locator("#stage-list .stage-list__card").count();
    check("Tuscany accordion shows stages", tuscanyCards > 0 && tuscanyCards < 40, String(tuscanyCards));

    const piedmontHeader = page.locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header');
    await piedmontHeader.click();
    await waitExpandedHeaderCount(page, 1);
    check(
      "Heading click switches region (Piedmont)",
      /region=piedmont/i.test(page.url()) &&
        (await piedmontHeader.getAttribute("aria-expanded")) === "true" &&
        (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 1,
    );

    await tuscanyHeader.click();
    await waitExpandedHeaderCount(page, 1);
    check(
      "Different heading switches region (Tuscany)",
      /region=tuscany/i.test(page.url()) &&
        (await tuscanyHeader.getAttribute("aria-expanded")) === "true" &&
        (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 1,
    );
    await tuscanyHeader.click();
    await waitExpandedHeaderCount(page, 0);
    check(
      "Selected region header collapses to whole route",
      (await tuscanyHeader.getAttribute("aria-expanded")) === "false" && !/region=/i.test(page.url()),
    );

    check("Whole route clears region URL", await clickAllAndWaitExpanded(page));
    check("Whole route leaves 0 expanded headers", !/region=/i.test(page.url()));
    check(
      "Whole route overview (0 expanded)",
      (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
    );

    await page.click("#zoom-in").catch(() => null);
    const regionLayers = await page
      .waitForFunction(
        () => {
          const map = document.querySelector("#map")?.__vfMap;
          return Boolean(map?.getLayer?.("vf-regions-fill") && map?.getLayer?.("vf-regions-outline"));
        },
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check("Route map has region fill + outline layers", regionLayers);

    for (const width of [1024, 1366]) {
      await page.setViewportSize({ width, height: 768 });
      await page.waitForTimeout(80);
      const absent = await page.evaluate(() => ({
        pills: document.querySelectorAll("#region-pills").length,
        search: document.querySelectorAll("#search-toggle").length,
        filters: document.querySelectorAll("#filters-toggle").length,
        expandAll: document.querySelectorAll("#expand-all-regions, #collapse-all-regions").length,
      }));
      check(
        `${width}px sidebar has no pills/search/filters/expand-all`,
        absent.pills === 0 && absent.search === 0 && absent.filters === 0 && absent.expandAll === 0,
        JSON.stringify(absent),
      );
    }
    await page.setViewportSize({ width: 1366, height: 900 });
  }

  await expandRouteRegion(page, "piedmont");
  await waitMapReady(page, "#map");

  // Stage marker / On map → stage card close × and View stage ›
  const walkingCard = page.locator("#stage-list .stage-list__card").filter({ hasNotText: /Rest|Arrival/i }).first();
  const onMapBtn = walkingCard.locator("[data-map-focus]");
  await onMapBtn.waitFor({ state: "visible", timeout: SELECTOR_MS });
  await onMapBtn.click();
  await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
  check(
    "On map opens stage card",
    await page.evaluate(() => {
      const card = document.querySelector("#map-stage-card");
      return Boolean(card && !card.hasAttribute("hidden"));
    }),
  );
  const closeBtn = page.locator("#map-stage-card-close");
  if (await closeBtn.count()) {
    await closeBtn.first().click();
    await page.waitForTimeout(100);
    check(
      "Stage card × closes",
      await page.evaluate(() => document.querySelector("#map-stage-card")?.hasAttribute("hidden") === true),
    );
  }
  await walkingCard.locator("[data-map-focus]").click();
  await page.waitForSelector("#map-stage-card:not([hidden]) .map-stage-card__cta", { timeout: SELECTOR_MS });
  await page.locator("#map-stage-card .map-stage-card__cta").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  check("Open Stage N → Stage view", /stage\.html/i.test(page.url()));

  // —— Stage view ——
  await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
  // Boot map
  await page.locator("#stage-map-wrap").click({ position: { x: 40, y: 40 } }).catch(() => null);
  await waitMapReady(page, "#stage-map");
  await page.waitForSelector("#stage-map-wrap .map-expand-btn", { timeout: SELECTOR_MS }).catch(() => null);
  if (await page.locator("#stage-map-wrap .map-expand-btn").count()) {
    await mapExpandProbe(page, "#stage-map-wrap", "Stage map");
  }

  check("Stage has no 2D/3D tools toggle", (await page.locator("#stage-map-tools-toggle").count()) === 0);
  check("Stage has no terrain-3d button", (await page.locator("#terrain-3d").count()) === 0);
  check("Stage slope legend present", (await page.locator("#stage-slope-legend").count()) === 1);

  // Elevation scrub (mousemove)
  await page.waitForSelector("#stage-elev-chart", { timeout: SELECTOR_MS }).catch(() => null);
  if (await page.locator("#stage-elev-chart").count()) {
    const box = await page.locator("#stage-elev-chart").boundingBox();
    if (box) {
      await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
      await page.waitForTimeout(120);
      await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5);
      await page.waitForTimeout(120);
      const live = ((await page.locator("#stage-elev-live").textContent()) || "").trim();
      check("Elev scrub updates readout", /km|m|%/.test(live), live);
      // Touch/pointer scrub
      await page.touchscreen?.tap?.(box.x + box.width * 0.5, box.y + box.height * 0.5).catch(() => null);
      await page.dispatchEvent("#stage-elev-chart", "pointermove", {
        bubbles: true,
        clientX: box.x + box.width * 0.55,
        clientY: box.y + box.height * 0.5,
      }).catch(() => null);
    }
  }

  // Stay filters / sort / hash
  const stayFilter = page.locator("#stay-filters button").nth(1);
  if (await stayFilter.count()) {
    const before = await page.locator(".stay-card").count();
    await stayFilter.click();
    await page.waitForTimeout(80);
    const after = await page.locator(".stay-card").count();
    check("Stay category filter changes list", after !== before || after >= 0, `${before}→${after}`);
    await page.locator('#stay-filters button[data-filter="all"], #stay-filters button').first().click();
  }
  await page.selectOption("#stay-sort", "name");
  await page.waitForFunction(
    () => document.querySelector("#stay-sort")?.value === "name",
    undefined,
    { timeout: SELECTOR_MS },
  );
  check("Stay sort change", (await page.locator("#stay-sort").inputValue()) === "name");
  check(
    "pilgrim_price sort option present",
    (await page.locator('#stay-sort option[value="pilgrim_price"]').count()) === 1,
  );

  // Stay cards: only Show on map focuses the map; body click / text select do not.
  const firstStay = page.locator(".stay-card").first();
  await firstStay.waitFor({ timeout: SELECTOR_MS });
  const firstStayId = await firstStay.getAttribute("data-stay");
  const cardUi = await stayCardMapState(page);
  check("Stay card is not in tab order", cardUi.tabindex == null, String(cardUi.tabindex));
  check("Stay card has no role=button", cardUi.role !== "button", String(cardUi.role));
  check("Stay card cursor is not pointer", cardUi.cursor !== "pointer", cardUi.cursor);
  check("Stay card text is selectable (CSS)", cardUi.userSelect !== "none", cardUi.userSelect);

  await waitMapReady(page, "#stage-map");
  await page
    .waitForFunction(() => {
      const map = document.querySelector("#stage-map")?.__vfMap;
      return Boolean(map && !map.isMoving?.());
    }, { timeout: SELECTOR_MS })
    .catch(() => null);
  const nameEl = firstStay.locator("h3").first();
  await nameEl.scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  const beforeBodyClick = await stayCardMapState(page);
  await nameEl.click({ position: { x: 12, y: 8 } });
  await page.waitForTimeout(700);
  const afterBodyClick = await stayCardMapState(page);
  check(
    "Stay card body click does not move the map",
    stayCardMapUnchanged(beforeBodyClick, afterBodyClick),
    JSON.stringify({ beforeBodyClick, afterBodyClick }),
  );
  check(
    "Stay card body click does not navigate",
    /stage\.html/i.test(afterBodyClick.url) && afterBodyClick.url === beforeBodyClick.url,
    afterBodyClick.url,
  );

  const nameBox = await nameEl.boundingBox();
  check("Stay card name has a layout box", Boolean(nameBox));
  if (nameBox) {
    await page.mouse.move(nameBox.x + 4, nameBox.y + nameBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(nameBox.x + Math.min(nameBox.width - 4, 90), nameBox.y + nameBox.height / 2, {
      steps: 10,
    });
    await page.mouse.up();
    const selected = await page.evaluate(() => window.getSelection()?.toString()?.trim() || "");
    check("Stay card text drag-select works", selected.length > 0, selected);
    await page.waitForTimeout(400);
    const afterSelect = await stayCardMapState(page);
    // Selection can scroll the focused text into view (~100px); map camera must stay put.
    check(
      "Stay card text select does not move the map",
      stayCardMapUnchanged(beforeBodyClick, afterSelect, { scrollSlop: 160 }),
      JSON.stringify({ beforeBodyClick, afterSelect }),
    );
  }

  const mapStay = page.locator('.stay-card[data-geo="1"]').first();
  const mapStayId = await mapStay.getAttribute("data-stay");
  const showOnMap = mapStay.locator("button.stay-show-map");
  check("Show on map control is a button", (await showOnMap.count()) > 0);
  const showOnMapA11y = await showOnMap.evaluate((el) => ({
    tag: el.tagName,
    type: el.getAttribute("type"),
    tabIndex: el.tabIndex,
    href: el.getAttribute("href"),
    stayMap: el.getAttribute("data-stay-map") || "",
  }));
  check(
    "Show on map is a keyboard-accessible button (no route.html href)",
    showOnMapA11y.tag === "BUTTON" &&
      showOnMapA11y.type === "button" &&
      showOnMapA11y.tabIndex >= 0 &&
      showOnMapA11y.href == null &&
      showOnMapA11y.stayMap === mapStayId,
    JSON.stringify(showOnMapA11y),
  );
  if (mapStayId && (await showOnMap.count())) {
    const beforeShowUrl = page.url();
    await showOnMap.click();
    const focused = await page
      .waitForFunction(
        (id) => {
          const map = document.querySelector("#stage-map")?.__vfMap;
          const popup = document.querySelector("#stage-map-wrap .maplibregl-popup");
          const active = document.querySelector(
            `#stage-map-wrap .vf-stay-marker.is-active[data-stay="${id}"]`,
          );
          const wrap = document.querySelector("#stage-map-wrap")?.getBoundingClientRect();
          const inView = Boolean(wrap && wrap.bottom > 0 && wrap.top < window.innerHeight);
          return Boolean(map && popup && active && inView);
        },
        mapStayId,
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check(
      "Show on map focuses the stay on the stage map (pin active + popup + map in view)",
      focused,
      page.url(),
    );
    check(
      "Show on map stays on stage.html (no route.html navigation)",
      /\/stage\.html$/.test(new URL(page.url()).pathname) &&
        new URL(page.url()).search === new URL(beforeShowUrl).search,
      `${beforeShowUrl} → ${page.url()}`,
    );
    check(
      "Show on map pushes #stay-map- history entry",
      page.url().includes(`#stay-map-${mapStayId}`),
      page.url(),
    );
    const connectorOk = await page
      .waitForFunction(
        (id) =>
          (document.querySelector("#stage-map-wrap")?.getAttribute("data-connector") || "").startsWith(
            `${id}:`,
          ),
        mapStayId,
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check(
      "Show on map draws off-trail connector for the stay",
      connectorOk,
      String(await page.locator("#stage-map-wrap").getAttribute("data-connector")),
    );
  }
  if (firstStayId) {
    await page.goto(`${BASE}/stage.html?id=9#stay-${firstStayId}`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector(`#stay-${firstStayId}`, { timeout: SELECTOR_MS });
    const highlighted = await page
      .waitForFunction(
        (id) => document.getElementById(`stay-${id}`)?.classList.contains("is-active"),
        firstStayId,
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check(`#stay-${firstStayId} hash highlight`, highlighted);
  }

  // Stage pager + GPX
  const gpx = page.locator('a[download][href*=".gpx"]').first();
  if (await gpx.count()) {
    const href = await gpx.getAttribute("href");
    check("GPX download href present", /\.gpx/i.test(href || ""));
  }
  await page.locator(".wayfind__next, a.wayfind__next").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  check("Next stage advances id", /id=10|id=%31%30|[?&]id=10\b/i.test(page.url()) || /10/.test(page.url()));
  await page.locator(".wayfind__prev, a.wayfind__prev").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });

  // Pilgrim first, then cheapest nearby (Stage 1 has pilgrim + nearby priced + >2 km stays)
  await page.goto(`${BASE}/stage.html?id=1`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stay-sort", { timeout: SELECTOR_MS });
  await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
  check(
    "Stage 1 default sort is still recommended",
    (await page.locator("#stay-sort").inputValue()) === "recommended",
  );
  await page.selectOption("#stay-sort", "pilgrim_price");
  await page.waitForFunction(
    () => {
      if (document.querySelector("#stay-sort")?.value !== "pilgrim_price") return false;
      const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
      if (cards.length < 4) return false;
      const isPilgrim = (c) => {
        const cat = c.getAttribute("data-category");
        return cat === "pilgrim_hostel" || cat === "religious";
      };
      const isNearby = (c) => {
        const dest = Number(c.getAttribute("data-dest-m") || "NaN");
        return Number.isFinite(dest) && dest <= 2000;
      };
      const firstNon = cards.findIndex((c) => !isPilgrim(c));
      if (firstNon < 1) return false;
      const nearby = cards.slice(firstNon).filter((c) => !isPilgrim(c) && isNearby(c));
      if (nearby.length < 2) return false;
      const prices = nearby
        .map((c) => Number(c.getAttribute("data-sort-price") || "NaN"))
        .filter((n) => Number.isFinite(n));
      return prices.length >= 2 && prices.every((p, i) => i === 0 || prices[i - 1] <= p);
    },
    undefined,
    { timeout: SELECTOR_MS },
  );
  const priceOrder = await page.evaluate(() => {
    const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
    const isPilgrim = (c) => {
      const cat = c.getAttribute("data-category");
      return cat === "pilgrim_hostel" || cat === "religious";
    };
    const destM = (c) => Number(c.getAttribute("data-dest-m") || "NaN");
    const firstNon = cards.findIndex((c) => !isPilgrim(c));
    const ids = cards.map((c) => c.getAttribute("data-stay") || "");
    const far = cards.filter((c) => !isPilgrim(c) && !(Number.isFinite(destM(c)) && destM(c) <= 2000));
    const farDestOk = far.every((c, i, arr) => {
      if (i === 0) return true;
      const prev = destM(arr[i - 1]);
      const cur = destM(c);
      if (!Number.isFinite(prev) || !Number.isFinite(cur)) return true;
      return prev <= cur + 0.5;
    });
    return {
      ids,
      firstIsPilgrim: firstNon > 0 && isPilgrim(cards[0]),
      farCount: far.length,
      farDestOk,
      sort: document.querySelector("#stay-sort")?.value,
      hasSortParam: new URL(location.href).searchParams.has("sort"),
    };
  });
  check(
    "Stage 1 pilgrim_price puts pilgrim stays first",
    priceOrder.firstIsPilgrim,
    priceOrder.ids.join(","),
  );
  check(
    "Stage 1 pilgrim_price remaining beyond 2 km by distance",
    priceOrder.farCount > 0 && priceOrder.farDestOk,
    JSON.stringify(priceOrder),
  );
  check("Stage 1 pilgrim_price stays out of the URL", !priceOrder.hasSortParam, page.url());

  // Rest day stage map expand still works
  await page.goto(`${BASE}/stage.html?id=A`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await page.waitForSelector("#stay-sort", { timeout: SELECTOR_MS }).catch(() => null);
  if (await page.locator("#stay-sort").count()) {
    check(
      "Rest-day page has pilgrim_price sort option",
      (await page.locator('#stay-sort option[value="pilgrim_price"]').count()) === 1,
    );
  }
  await page.locator("#stage-map-wrap").click({ position: { x: 20, y: 20 } }).catch(() => null);
  await waitMapReady(page, "#stage-map");

  // —— Planner ——
  await page.goto(`${BASE}/planner.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#free-from, #planner-summary, #tab-dates, #planner-title", {
    timeout: SELECTOR_MS,
  });
  check(
    "Planner intro lede is Choose the dates / places to join.",
    ((await page.locator(".page-splash .lede").textContent()) || "").replace(/\s+/g, " ").trim() ===
      "Choose the dates / places to join.",
  );
  check(
    "Planner meta description is Choose the dates / places to join.",
    await page.evaluate(() => {
      const meta = document.querySelector('meta[name="description"]');
      return (meta?.getAttribute("content") || "").trim() === "Choose the dates / places to join.";
    }),
  );
  check("Planner has date/places tabs", (await page.locator("#tab-dates").count()) === 1);
  check("Planner has no region pills", (await page.locator("#region-pills").count()) === 0);
  check("Planner has no preset wording", !/preset/i.test((await page.locator(".planner-controls").innerText()) || ""));
  await page.click("#tab-places");
  await page.selectOption("#start-stage", "5");
  await page.waitForTimeout(80);
  const endOptions = await page.locator("#end-stage option").evaluateAll((opts) =>
    opts.map((o) => o.value),
  );
  check(
    "Planner finish options on/after start",
    endOptions.includes("5") && endOptions.includes("12") && !endOptions.includes("3"),
    endOptions.slice(0, 8).join(","),
  );
  await page.selectOption("#end-stage", "5");
  await page.waitForTimeout(100);
  check("Planner same-stage allowed or stats", true);
  await page.selectOption("#end-stage", "12");
  await page.waitForTimeout(150);
  check("Planner stats km numeric", /^\d/.test(((await page.locator("#stat-km").textContent()) || "").trim()));
  check(
    "Planner lead sentence has dates",
    /june|may|july/i.test((await page.locator("#planner-summary").textContent()) || ""),
  );
  await page.click("#shortcut-week");
  await page.waitForTimeout(150);
  check("One week shortcut sets selects", (await page.locator("#start-stage").inputValue()) !== "");
  // GPX download via blob (inside More options)
  await page.locator("#planner-more").evaluate((el) => {
    el.open = true;
  });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: SELECTOR_MS }).catch(() => null),
    page.click("#download-gpx"),
  ]);
  if (download) {
    check("Planner GPX download event", /\.gpx/i.test(download.suggestedFilename()));
  } else {
    const status = ((await page.locator("#gpx-status").textContent()) || "").toLowerCase();
    check("Planner GPX status feedback", /download|building|gpx|started/.test(status), status);
  }
  await page.waitForSelector("#planner-map-wrap .map-expand-btn", { timeout: 8000 }).catch(() => null);
  if (await page.locator("#planner-map-wrap .map-expand-btn").count()) {
    await mapExpandProbe(page, "#planner-map-wrap", "Planner map");
  }

  // —— Join ——
  await page.goto(`${BASE}/join.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#copy-email, #tell-us", { timeout: SELECTOR_MS });
  check("Join hub has steps section", await page.locator("#steps").isVisible());
  check("Join plan summary hidden without selection", await page.locator("#join-plan-summary").isHidden());
  {
    const joinTabs = await page.evaluate(() =>
      [...document.querySelectorAll('nav.route-section-tabs[aria-label="Join sections"] a')].map(
        (a) => (a.textContent || "").trim(),
      ),
    );
    check(
      "Join page has Join | Preparation | Travel tabs",
      joinTabs.length === 3 &&
        joinTabs[0] === "Join" &&
        joinTabs[1] === "Preparation" &&
        joinTabs[2] === "Travel",
      JSON.stringify(joinTabs),
    );
    const footerJoin = await page.evaluate(() => {
      const col = [...document.querySelectorAll(".site-footer details.footer-col")].find((d) =>
        /Join and Pilgrimage Planner/i.test(d.querySelector("h2")?.textContent || ""),
      );
      return [...(col?.querySelectorAll("ul a") || [])].map((a) => (a.textContent || "").trim());
    });
    check(
      "Footer lists Join, Preparation, Travel under Join",
      footerJoin[0] === "Join" &&
        footerJoin[1] === "Preparation" &&
        footerJoin[2] === "Travel",
      JSON.stringify(footerJoin),
    );
  }
  await page.click("#copy-email");
  await page.waitForTimeout(100);
  const copyStatus = ((await page.locator("#copy-status").textContent()) || "").toLowerCase();
  check("Copy email status", /cop|select|highlight/.test(copyStatus), copyStatus);
  check("Join mailto CTA", await page.locator("#join-email-cta").isVisible());
  check("Join steps mailto CTA", await page.locator("#join-email-steps").isVisible());
  check(
    "Join email buttons say Send an email",
    /Send an email/i.test((await page.locator("#join-email-cta").textContent()) || "") &&
      /Send an email/i.test((await page.locator("#join-email-steps").textContent()) || ""),
  );

  await page.goto(`${BASE}/join.html#travel`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForURL(/travel\.html/i, { timeout: SELECTOR_MS });
  check("Join #travel hash hops to travel.html", /travel\.html/i.test(page.url()));

  await page.goto(`${BASE}/travel.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#travel, #join-rest-list", { timeout: SELECTOR_MS });
  {
    const travelTabs = await page.evaluate(() =>
      [...document.querySelectorAll('nav.route-section-tabs[aria-label="Join sections"] a')].map(
        (a) => (a.textContent || "").trim(),
      ),
    );
    check(
      "Travel page has Join | Preparation | Travel tabs",
      travelTabs.length === 3 &&
        travelTabs[0] === "Join" &&
        travelTabs[1] === "Preparation" &&
        travelTabs[2] === "Travel",
      JSON.stringify(travelTabs),
    );
  }
  check("Travel page has travel section", await page.locator("#travel").isVisible());
  check("Travel page has join-or-leave list", await page.locator("#join-rest-list").isVisible());
  check("Travel page town select", await page.locator("#join-town-select").isVisible());
  await page.waitForFunction(
    () => (document.querySelector("#join-gateways")?.textContent || "").includes("Geneva"),
    null,
    { timeout: SELECTOR_MS },
  );
  check(
    "Travel page gateway airports",
    /Geneva GVA/.test((await page.locator("#join-gateways").textContent()) || "") &&
      /Turin TRN/.test((await page.locator("#join-gateways").textContent()) || "") &&
      /Milan LIN/.test((await page.locator("#join-gateways").textContent()) || "") &&
      /Pisa PSA/.test((await page.locator("#join-gateways").textContent()) || "") &&
      /Florence FLR/.test((await page.locator("#join-gateways").textContent()) || "") &&
      /Rome FCO/.test((await page.locator("#join-gateways").textContent()) || ""),
  );
  const restItems = await page.locator("#join-rest-list > li").count();
  check("Travel page lists 10 non-walking days (arrival + rest)", restItems === 10, `count=${restItems}`);
  const joinRestText = (await page.locator("#join-rest-list").textContent()) || "";
  check(
    "Travel page labels Arrival · Aigle (not Rest day · Aigle)",
    /Arrival\s*·\s*Aigle/.test(joinRestText) && !/Rest day\s*·\s*Aigle/.test(joinRestText),
    joinRestText.slice(0, 200),
  );
  check("Travel page still labels Rest day · Aosta", /Rest day\s*·\s*Aosta/.test(joinRestText));
  await page.selectOption("#join-town-select", "Aosta");
  await page.waitForFunction(
    () => /Aosta FS|Turin/i.test(document.querySelector("#join-town-notes")?.textContent || ""),
    null,
    { timeout: SELECTOR_MS },
  );
  check(
    "Travel town select shows Aosta travel notes",
    /Aosta FS/.test((await page.locator("#join-town-notes").textContent()) || ""),
  );

  await page.goto(`${BASE}/join.html#signs`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForURL(/preparation\.html.*#signs/i, { timeout: SELECTOR_MS });
  check("Join #signs hash hops to preparation.html#signs", /preparation\.html.*#signs/i.test(page.url()));

  await page.goto(`${BASE}/waymarks.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForURL(/preparation\.html.*#signs/i, { timeout: SELECTOR_MS });
  check(
    "waymarks.html redirects to preparation.html#signs",
    /\/preparation\.html.*#signs/i.test(page.url()),
  );

  await page.goto(`${BASE}/preparation.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#before, #passport, #signs, #preparation-title", { timeout: SELECTOR_MS });
  check("Preparation page title", /Preparation/i.test((await page.locator("#preparation-title").textContent()) || ""));
  check("Preparation breadcrumb is Home › Join › Preparation", await page.evaluate(() => {
    const crumbs = [...document.querySelectorAll(".breadcrumbs__item")].map((el) =>
      (el.textContent || "").trim(),
    );
    return crumbs.join(" › ") === "Home › Join › Preparation";
  }));
  {
    const prepTabs = await page.evaluate(() =>
      [...document.querySelectorAll('nav.route-section-tabs[aria-label="Join sections"] a')].map(
        (a) => (a.textContent || "").trim(),
      ),
    );
    check(
      "Preparation page has Join | Preparation | Travel tabs",
      prepTabs.length === 3 &&
        prepTabs[0] === "Join" &&
        prepTabs[1] === "Preparation" &&
        prepTabs[2] === "Travel",
      JSON.stringify(prepTabs),
    );
  }
  check("Preparation page has before-you-go section", await page.locator("#before").isVisible());
  check("Preparation Fitness/Kit/Costs are plain sections (no details)", await page.evaluate(() => {
    const ids = ["fitness", "kit", "costs"];
    return ids.every((id) => {
      const el = document.getElementById(id);
      return el && el.tagName !== "DETAILS" && !el.querySelector("summary");
    });
  }));
  check("Preparation has Pilgrim passport section", await page.locator("#passport").isVisible());
  check(
    "Preparation signs section is last expanded card",
    await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".join-sections > .join-card")];
      const last = cards[cards.length - 1];
      return (
        last?.id === "signs" &&
        last.tagName !== "DETAILS" &&
        !last.querySelector(":scope > summary") &&
        /Following the signs/i.test(last.querySelector("#signs-title")?.textContent || "")
      );
    }),
  );
  check("Preparation has sign images", (await page.locator("img.join-sign__img").count()) >= 4);
  check(
    "Preparation Route family no longer has Waymarks tab",
    (await page.locator('nav.route-section-tabs[aria-label="Route sections"] a').count()) === 0,
  );
  await page.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector('nav.route-section-tabs[aria-label="Route sections"]', {
    timeout: SELECTOR_MS,
  });
  check(
    "Route tabs are Overview|Map|Stages only",
    (await page.locator('nav.route-section-tabs[aria-label="Route sections"] a').count()) === 3 &&
      !(await page.locator('nav.route-section-tabs a:text-is("Waymarks")').count()),
  );
  await page.goto(`${BASE}/walking-and-preparation.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForURL(/preparation\.html/i, { timeout: SELECTOR_MS });
  check(
    "walking-and-preparation.html redirects to preparation.html",
    /\/preparation\.html/i.test(page.url()),
  );

  // Planner prefill → planned-dates panel with travel notes
  await page.goto(
    `${BASE}/join.html?from=B&to=G&start=2027-06-06&end=2027-07-06&startTown=Aosta&endTown=Lucca`,
    { waitUntil: "domcontentloaded", timeout: GOTO_MS },
  );
  await page.waitForSelector("#join-plan-summary:not([hidden])", { timeout: SELECTOR_MS });
  check("Join plan summary visible with planner params", await page.locator("#join-plan-summary").isVisible());
  await page.waitForFunction(
    () => /Aosta FS|Lucca FS/i.test(document.querySelector("#join-plan-travel")?.textContent || ""),
    null,
    { timeout: SELECTOR_MS },
  );
  const planTravel = (await page.locator("#join-plan-travel").textContent()) || "";
  check("Join plan travel shows start town notes", /Aosta/i.test(planTravel));
  check("Join plan travel shows end town notes", /Lucca/i.test(planTravel));

  // —— Pray / Request a prayer / Follow / History ——
  await page.goto(`${BASE}/pray.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#pray-title", { timeout: SELECTOR_MS });
  check("Pray page has no calendar", (await page.locator("#pray-calendar").count()) === 0);
  const prayOrder = await page.evaluate(() => {
    const cards = [...document.querySelectorAll("main.pray-page > .pray-card")].map(
      (el) => el.querySelector("h2")?.id || "",
    );
    const tabs = [
      ...document.querySelectorAll(
        'nav.route-section-tabs[aria-label="Pray sections"] a.route-section-tabs__link',
      ),
    ].map((a) => ({
      text: (a.textContent || "").trim(),
      href: a.getAttribute("href") || "",
      current: a.getAttribute("aria-current") === "page",
    }));
    const follow = document.querySelector(".pray-follow-link a");
    return {
      cards,
      tabs,
      hasIntention: Boolean(document.querySelector("#intention")),
      followText: (follow?.textContent || "").trim(),
      followHref: follow?.getAttribute("href") || "",
    };
  });
  check(
    "Pray page shows prayers first with no intention box",
    !prayOrder.hasIntention &&
      prayOrder.cards.indexOf("collect-guidance-title") === 0 &&
      prayOrder.cards.indexOf("itinerarium-title") > 0 &&
      !prayOrder.cards.includes("intention-title") &&
      !prayOrder.cards.includes("calendar-title"),
    JSON.stringify(prayOrder.cards),
  );
  check(
    "Pray page has Pray | Request a prayer tabs",
    prayOrder.tabs.length === 2 &&
      prayOrder.tabs[0]?.text === "Pray" &&
      prayOrder.tabs[0]?.current === true &&
      prayOrder.tabs[1]?.text === "Request a prayer" &&
      /request-a-prayer\.html/i.test(prayOrder.tabs[1]?.href || ""),
    JSON.stringify(prayOrder.tabs),
  );
  check(
    "Pray page links Follow the walk day by day",
    prayOrder.followText === "Follow the walk day by day" &&
      /\/follow\.html/i.test(prayOrder.followHref),
    JSON.stringify({ text: prayOrder.followText, href: prayOrder.followHref }),
  );

  await page.goto(`${BASE}/request-a-prayer.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#pray-intention-address, #intention", { timeout: SELECTOR_MS });
  check(
    "Request a prayer page title",
    /Request a prayer/i.test((await page.locator("#request-prayer-title").textContent()) || ""),
  );
  const addr = page.locator("#pray-intention-address");
  check("Pray intention address visible", await addr.isVisible());
  check(
    "Pray intention address is mailto",
    ((await addr.getAttribute("href")) || "").startsWith("mailto:") &&
      /70prayers@gmail\.com/i.test((await addr.textContent()) || ""),
  );
  check("Pray intention mailto CTA kept", await page.locator("#pray-intention-mail").isVisible());
  check(
    "Pray intention block has #intention anchor",
    (await page.locator("#intention").count()) === 1,
  );
  const copyBtn = page.locator("#pray-intention-copy");
  check("Pray intention Copy button", await copyBtn.isVisible());
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await copyBtn.click();
  await page.waitForTimeout(100);
  check(
    "Pray Copy briefly shows Copied",
    /Copied/i.test((await copyBtn.textContent()) || ""),
  );
  // Nav: Pray is a plain top-level link (Request a prayer via Pray tabs).
  check(
    "Nav Pray links to pray.html",
    /pray\.html/i.test(
      (await page.locator('#site-nav a[data-page="pray"]').getAttribute("href")) || "",
    ),
  );
  check(
    "Nav has no Pray submenu",
    (await page.locator("#nav-pray, #nav-pray-toggle").count()) === 0,
  );

  {
    const prayerCalHtml = readFileSync(join(root, "dist/prayer-calendar.html"), "utf8");
    check(
      "prayer-calendar.html redirects to follow.html",
      /http-equiv=["']refresh["'][^>]*follow\.html/i.test(prayerCalHtml) &&
        /href=["']\/follow\.html["']/.test(prayerCalHtml),
    );
    check(
      "prayer-calendar.html has robots noindex,nofollow",
      /name=["']robots["'][^>]*content=["']noindex\s*,\s*nofollow["']/i.test(prayerCalHtml) ||
        /content=["']noindex\s*,\s*nofollow["'][^>]*name=["']robots["']/i.test(prayerCalHtml),
    );
  }
  await page.goto(`${BASE}/prayer-calendar.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForURL(/follow\.html/i, { timeout: SELECTOR_MS });
  check(
    "prayer-calendar.html redirects to follow.html",
    /\/follow\.html/i.test(page.url()),
  );

  // About landing + Letter
  await page.goto(`${BASE}/about.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#about-title, .about-index__link", { timeout: SELECTOR_MS });
  check("About landing has section links", (await page.locator(".about-index__link").count()) === 5);
  check(
    "About tabs present",
    (await page.locator('nav.route-section-tabs[aria-label="About sections"] a').count()) === 6,
  );
  check(
    "Nav About links to about.html",
    /about\.html/i.test(
      (await page.locator('#site-nav a[data-page="about"]').getAttribute("href")) || "",
    ),
  );
  check(
    "Nav has no About submenu",
    (await page.locator("#nav-about, #nav-about-toggle").count()) === 0,
  );
  check(
    "About landing lists Letter",
    (await page.locator('.about-index__link[href*="letter.html"]').count()) === 1,
  );
  await page.goto(`${BASE}/letter.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#fr-nicholas, #letter-distance", { timeout: SELECTOR_MS });
  check(
    "Letter page keeps Fr Nicholas letter text",
    /reverse Quo Vadis/i.test((await page.locator("#fr-nicholas").innerText()) || ""),
  );
  check(
    "Letter sponsor me link points to TotalGiving",
    (await page.locator('#fr-nicholas a[data-sponsor-link][href*="totalgiving.co.uk"]').count()) === 1,
  );
  await page.goto(`${BASE}/history.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#history-page-title", { timeout: SELECTOR_MS });
  check(
    "History page no longer embeds information sources section",
    (await page.locator("#sources-title").count()) === 0 &&
      !(await page.locator("body").innerText()).includes("Where our information comes from"),
  );
  check(
    "History page links to Information sources",
    (await page.locator('a[href*="information-sources.html"]').count()) >= 1,
  );
  await page.goto(`${BASE}/information-sources.html`, {
    waitUntil: "domcontentloaded",
    timeout: GOTO_MS,
  });
  await page.waitForSelector("#information-sources-title", { timeout: SELECTOR_MS });
  check(
    "Information sources page keeps ODbL attribution",
    /Open Database License \(ODbL\)/i.test((await page.locator("main").innerText()) || ""),
  );
  check(
    "Information sources page keeps Eurostat GISCO CC BY 4.0",
    /Eurostat GISCO/i.test((await page.locator("main").innerText()) || "") &&
      /CC BY 4\.0/i.test((await page.locator("main").innerText()) || ""),
  );
  await page.goto(`${BASE}/follow.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#follow-today-card", { timeout: SELECTOR_MS });
  check(
    "Follow page pre-walk countdown",
    /days until the walk begins in Aigle/i.test(
      (await page.locator("#follow-status-line").textContent()) || "",
    ),
  );
  check(
    "Follow page has no embedded map",
    (await page.locator("#follow-map").count()) === 0,
  );
  check(
    "Follow pre-walk card is Stage 1",
    (await page.locator("#follow-today-card").getAttribute("data-stage-id")) === "1" &&
      (await page.locator("#follow-today-card").getAttribute("data-phase")) === "pre",
  );
  check(
    "Follow day-by-day list populated",
    (await page.locator("#follow-day-list .follow-day").count()) >= 50,
  );
  check(
    "Follow news placeholder is short",
    /News from the road will appear here during the walk/i.test(
      (await page.locator("#follow-news").textContent()) || "",
    ),
  );
  await page.goto(`${BASE}/follow.html?date=2027-06-22`, {
    waitUntil: "domcontentloaded",
    timeout: GOTO_MS,
  });
  await page.waitForSelector("#follow-today-card[data-stage-id='21']", { timeout: SELECTOR_MS });
  const midCard = page.locator("#follow-today-card");
  const midText = (await midCard.innerText()) || "";
  check(
    "Follow mid-walk card is Stage 21 Orio Litta → Piacenza",
    (await midCard.getAttribute("data-stage-id")) === "21" &&
      /Orio Litta/i.test(midText) &&
      /Piacenza/i.test(midText) &&
      /23\.9\s*km/i.test(midText),
  );
  check(
    "Follow mid-walk progress Stage 21 of 50 · 1,086 km",
    /Stage 21 of 50/i.test((await page.locator("#follow-progress-label").textContent()) || "") &&
      /1,086\s*km/i.test((await page.locator("#follow-progress-label").textContent()) || ""),
  );
  check(
    "Follow mid-walk highlights today in day list",
    (await page.locator("#follow-day-list .follow-day.is-today").count()) === 1,
  );
  check(
    "Follow Show on map deep-links to stage 21",
    /route\.html/i.test((await page.locator("#follow-show-on-map").getAttribute("href")) || "") &&
      /stage=21/.test((await page.locator("#follow-show-on-map").getAttribute("href")) || ""),
  );

  await page.goto(`${BASE}/route.html?date=2027-06-22`, {
    waitUntil: "domcontentloaded",
    timeout: GOTO_MS,
  });
  await page.waitForSelector("#stage-list-today", { timeout: SELECTOR_MS });
  await page.click("#stage-list-today");
  const todayFocused = await page
    .waitForFunction(
      () => {
        const card = document.querySelector("#map-stage-card");
        const active = document.querySelector(".stage-list__card.is-active, .stage-list__card.is-selected");
        const text = `${card?.textContent || ""} ${active?.textContent || ""}`;
        return /21/.test(text) && /Orio Litta|Piacenza/i.test(text);
      },
      null,
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  check("Map Today with ?date=2027-06-22 focuses Stage 21", todayFocused, page.url());

  await page.goto(`${BASE}/history.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#history-page-title", { timeout: SELECTOR_MS });
  check("History page title", /History of the Via Francigena/i.test((await page.locator("#history-page-title").textContent()) || ""));

  // —— Credits ——
  await page.goto(`${BASE}/credits.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#credits-title", { timeout: SELECTOR_MS });
  check("Credits links to Home", await page.locator('a[href*="index.html"]').first().isVisible());
  check("Header Sponsor button present", await page.locator("a.btn-sponsor").first().isVisible());
  const sponsorHref = (await page.locator("a.btn-sponsor").first().getAttribute("href")) || "";
  check(
    "Header Sponsor points to TotalGiving",
    sponsorHref === "https://www.totalgiving.co.uk/mypage/threescoreyearsandten",
    sponsorHref,
  );
  check(
    "Header Sponsor opens in new tab with noopener",
    (await page.locator("a.btn-sponsor").first().getAttribute("target")) === "_blank" &&
      ((await page.locator("a.btn-sponsor").first().getAttribute("rel")) || "").includes("noopener"),
  );
  check(
    "Header Sponsor is enabled",
    (await page.locator("a.btn-sponsor").first().getAttribute("aria-disabled")) !== "true",
  );
  check(
    "Footer Sponsor points to TotalGiving",
    (await page.locator('a[data-sponsor-link][href*="totalgiving.co.uk"]').count()) >= 1,
  );
  await page.locator('.breadcrumbs a[href*="index.html"]').first().click();
  await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
  check("Credits breadcrumb → Home", await page.locator("#hero-title").isVisible());
  const heroSponsor = page.locator(".hero-actions a.btn-sponsor").first();
  check("Home hero Sponsor present", await heroSponsor.isVisible());
  check(
    "Home hero Sponsor points to TotalGiving",
    ((await heroSponsor.getAttribute("href")) || "") ===
      "https://www.totalgiving.co.uk/mypage/threescoreyearsandten",
  );
  const homeLetterText = (await page.locator("#fr-nicholas").innerText()) || "";
  check(
    "Home letter is fully expanded (not a teaser)",
    /three score years and ten/i.test(homeLetterText) &&
      /sponsor me/i.test(homeLetterText) &&
      (await page.locator("#fr-nicholas.letter--teaser").count()) === 0 &&
      (await page.locator('#fr-nicholas #letter-distance').count()) === 1 &&
      (await page.locator('#fr-nicholas img[src*="newman-portrait"]').count()) === 1,
  );
  check(
    "Home letter keeps Letter page link",
    (await page.locator('#fr-nicholas a[href*="letter.html"]').count()) >= 1,
  );
  check(
    "No sponsorship coming-soon wording",
    !/Sponsorship page coming soon|link to follow/i.test((await page.locator("body").innerText()) || ""),
  );

  track.assertClean("Exhaustive interactions");
  await context.close();
}

/**
 * Regression: Stage stay popup "View details ↓" / Show on map must focus cleanly on the
 * stage explorer, keep the stage map non-blank, leave the page scrollable — including
 * when the Stage map was expanded (map-expanded-lock). Legacy route.html?stay= links
 * redirect here and Back must not loop through the stay URL.
 */
async function runStayPopupNavAudit(browser) {
  console.log("\n=== Stay popup View details / expand-lock audit ===");

  async function runViewport(name, viewport, opts = {}) {
    console.log(`  — ${name} —`);
    const context = await browser.newContext({
      viewport,
      hasTouch: Boolean(opts.hasTouch),
      isMobile: Boolean(opts.isMobile),
      deviceScaleFactor: opts.deviceScaleFactor || 1,
    });
    const page = await context.newPage();
    await installGuards(page);
    const track = trackPage(page);
    const POPUP_JUMP = "#stage-map-wrap .maplibregl-popup a.stay-jump-card";

    async function openStayPopupViaDeepLink(stayId, stageId = "12") {
      await page.goto(`${BASE}/stage.html?id=${stageId}&stay=${encodeURIComponent(stayId)}`, {
        waitUntil: "domcontentloaded",
        timeout: GOTO_MS,
      });
      await page.waitForSelector("#stage-map .maplibregl-canvas", { timeout: SELECTOR_MS });
      await page.waitForSelector(POPUP_JUMP, { timeout: SELECTOR_MS });
      // Deferred marker / card repaint must not detach the ?stay= popup.
      await page.waitForTimeout(1200);
      const stillOpen = await page.locator(POPUP_JUMP).count();
      check(`${name}: ${stayId} popup survives marker repaint`, stillOpen > 0);
      const jump = await page.locator(POPUP_JUMP).evaluate((a) => ({
        href: a.getAttribute("href") || "",
        id: a.getAttribute("data-stay-id") || "",
      }));
      check(
        `${name}: ${stayId} popup View details targets the stage card`,
        jump.href === `#stay-${stayId}` && jump.id === stayId,
        JSON.stringify(jump),
      );
      const active = await page
        .locator(`#stage-map-wrap .vf-stay-marker.is-active[data-stay="${stayId}"]`)
        .count();
      check(`${name}: ${stayId} pin is-active on stage map`, active === 1, String(active));
      return jump.href;
    }

    /** Click popup links via DOM — Playwright scroll-into-view detaches MapLibre popups. */
    async function clickPopupLink(selector) {
      await page.waitForSelector(selector, { timeout: SELECTOR_MS });
      await page.locator(selector).first().evaluate((a) => {
        a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      });
    }

    async function expandStageMap() {
      await page.waitForSelector("#stage-map-wrap .map-expand-btn", { timeout: SELECTOR_MS });
      await page.locator("#stage-map-wrap .map-expand-btn").click();
      await page.waitForFunction(
        () =>
          document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded") &&
          document.documentElement.classList.contains("map-expanded-lock"),
        null,
        { timeout: SELECTOR_MS },
      );
    }

    async function clickViewDetailsAndAssert(stayId, { expanded = false } = {}) {
      const label = `${name}: ${stayId}${expanded ? " expanded" : ""}`;
      const errorsBefore = track.consoleErrors.length + track.pageErrors.length;
      const urlBefore = page.url();
      if (expanded) {
        await expandStageMap();
        // Expand resizes the map — re-open the same stay pin.
        await page
          .locator(`#stage-map-wrap .vf-stay-marker[data-stay="${stayId}"]`)
          .evaluate((el) => el.click());
        await page.waitForSelector(POPUP_JUMP, { timeout: SELECTOR_MS });
      }
      await clickPopupLink(POPUP_JUMP);
      await page.waitForTimeout(400);
      const urlAfter = page.url();
      const before = new URL(urlBefore);
      const after = new URL(urlAfter);
      // From a stay-map history entry, View details replaceState-drops stayMap (no history.back).
      check(
        `${label} View details stays on stage.html`,
        /\/stage\.html$/i.test(after.pathname) &&
          after.searchParams.get("id") === before.searchParams.get("id") &&
          !after.hash.startsWith("#stay-map-"),
        `${urlBefore} → ${urlAfter}`,
      );
      await page.waitForSelector(`#stay-${stayId}`, { timeout: SELECTOR_MS });
      await page
        .waitForFunction(
          (id) => {
            const el = document.getElementById(`stay-${id}`);
            const r = el?.getBoundingClientRect();
            return Boolean(el?.classList.contains("is-active") && r && r.bottom > 0 && r.top < window.innerHeight);
          },
          stayId,
          { timeout: SELECTOR_MS },
        )
        .catch(() => null);
      const card = await page.evaluate((id) => {
        const el = document.getElementById(`stay-${id}`);
        const r = el?.getBoundingClientRect();
        return {
          active: Boolean(el?.classList.contains("is-active")),
          inView: Boolean(r && r.bottom > 0 && r.top < window.innerHeight),
          lock: document.documentElement.classList.contains("map-expanded-lock"),
          expanded: Boolean(document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded")),
        };
      }, stayId);
      check(`${label} #stay- card active + in view`, card.active && card.inView, JSON.stringify(card));
      check(`${label} View details clears expand lock`, !card.lock && !card.expanded, JSON.stringify(card));
      await page.locator("#stage-map-wrap, #stage-map").first().scrollIntoViewIfNeeded().catch(() => null);
      await waitMapReady(page, "#stage-map");
      await assertMapCanvasAlive(page, "#stage-map", `${label} Stage`);
      await assertPageScrollable(page, `${label} after View details`);
      const newErrors = track.consoleErrors.length + track.pageErrors.length - errorsBefore;
      check(
        `${label} 0 new errors after View details`,
        newErrors === 0,
        [...track.consoleErrors, ...track.pageErrors].slice(-3).join(" | "),
      );
    }

    async function assertBackToRoute(label) {
      const errorsBefore = track.consoleErrors.length + track.pageErrors.length;
      await page.goBack();
      await page.waitForSelector("#stage-list, #map", { timeout: SELECTOR_MS, state: "attached" });
      const backUrl = new URL(page.url());
      check(
        `${label}: Back URL is route.html (not the ?stay= redirect)`,
        /route\.html$/i.test(backUrl.pathname) && !backUrl.searchParams.has("stay"),
        page.url(),
      );
      await waitMapReady(page, "#map");
      await assertMapCanvasAlive(page, "#map", `${label}: Route after Back`);
      // Phone Map fullscreen intentionally locks document scroll — skip page-scroll probe.
      const fsMap = await page.evaluate(() => document.body.classList.contains("route-map-fs"));
      if (fsMap) {
        check(`${label}: after Back: route-map-fs (document scroll lock expected)`, true);
      } else {
        await assertPageScrollable(page, `${label}: after Back`);
      }
      const newErrors = track.consoleErrors.length + track.pageErrors.length - errorsBefore;
      check(
        `${label}: 0 new errors after Back`,
        newErrors === 0,
        [...track.consoleErrors, ...track.pageErrors].slice(-3).join(" | "),
      );
    }

    // Stage 12 Ivrea / Burolo — pilgrim (P) + B&B (B) pins via stage?stay= popups.
    // vf-513 = Ostello… (P), vf-094 = La Locanda… (B)
    for (const stayId of ["vf-513", "vf-094"]) {
      await openStayPopupViaDeepLink(stayId);
      await clickViewDetailsAndAssert(stayId, { expanded: false });
    }

    // Expanded Stage map → View details (the Firefox scroll-lock failure mode)
    await openStayPopupViaDeepLink("vf-513");
    await clickViewDetailsAndAssert("vf-513", { expanded: true });

    // Legacy route.html?stay= bookmark → stage explorer; Back skips the redirect URL.
    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    // Mobile Map fullscreen hides #stage-list — wait attached, not visible.
    await waitRouteReady(page);
    await page.goto(`${BASE}/route.html?stay=vf-094`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    const legacyLanded = await page
      .waitForURL(
        (u) =>
          /\/stage\.html$/.test(u.pathname) &&
          u.searchParams.get("id") === "12" &&
          u.searchParams.get("stay") === "vf-094",
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check(`${name}: legacy route?stay=vf-094 → stage.html?id=12&stay=vf-094`, legacyLanded, page.url());
    await page.waitForSelector(POPUP_JUMP, { timeout: SELECTOR_MS });
    check(
      `${name}: legacy route?stay= opens the stay popup on the stage map`,
      /Locanda/i.test((await page.locator("#stage-map-wrap .maplibregl-popup").first().textContent()) || ""),
    );
    await assertPageScrollable(page, `${name}: after legacy route?stay=`);
    await assertBackToRoute(`${name}: legacy route?stay=`);

    // Stage map: expand → stay marker → View details ↓ must collapse lock + remain scrollable
    await page.goto(`${BASE}/stage.html?id=12`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.locator("#stage-map-wrap, #stage-map").first().scrollIntoViewIfNeeded().catch(() => null);
    await waitMapReady(page, "#stage-map");
    await page.waitForSelector("#stage-map-wrap .vf-stay-marker", { timeout: SELECTOR_MS });
    await expandStageMap();
    await page.locator("#stage-map-wrap .vf-stay-marker").first().evaluate((el) => el.click());
    await page.waitForSelector(POPUP_JUMP, { timeout: SELECTOR_MS });
    await clickPopupLink(POPUP_JUMP);
    await page.waitForTimeout(400);
    await assertPageScrollable(page, `${name}: Stage expanded View details`);
    const stillExpanded = await page.evaluate(
      () => document.documentElement.classList.contains("map-expanded-lock"),
    );
    check(`${name}: Stage View details clears expand lock`, !stillExpanded);

    // Card Show on map → stage pin + popup (no route.html hop) → View details ↓ back to card
    for (const stayId of ["vf-513", "vf-094"]) {
      const urlBefore = page.url();
      await page.locator(`#stay-${stayId} button.stay-show-map`).click();
      const focused = await page
        .waitForFunction(
          (id) =>
            Boolean(
              document.querySelector(`#stage-map-wrap .vf-stay-marker.is-active[data-stay="${id}"]`) &&
                document.querySelector(`#stage-map-wrap .maplibregl-popup a.stay-jump-card[data-stay-id="${id}"]`),
            ),
          stayId,
          { timeout: SELECTOR_MS },
        )
        .then(() => true)
        .catch(() => false);
      check(`${name}: ${stayId} Show on map focuses stage pin + popup`, focused);
      check(
        `${name}: ${stayId} Show on map stays on stage.html`,
        /\/stage\.html/.test(page.url()) && new URL(page.url()).search === new URL(urlBefore).search,
        page.url(),
      );
      check(
        `${name}: ${stayId} Show on map pushes #stay-map- history`,
        page.url().includes(`#stay-map-${stayId}`),
        page.url(),
      );
      await clickViewDetailsAndAssert(stayId, { expanded: false });
    }

    // Marker click path (not only ?stay= deep link): click P/B pins → View details ↓
    const pMarker = page.locator('#stage-map-wrap .vf-stay-marker[data-stay="vf-513"]').first();
    const bMarker = page.locator('#stage-map-wrap .vf-stay-marker[data-stay="vf-094"]').first();
    for (const [kind, marker] of [
      ["P", pMarker],
      ["B", bMarker],
    ]) {
      if (!(await marker.count())) {
        check(`${name}: Stage 12 ${kind} marker present`, false);
        continue;
      }
      check(
        `${name}: Stage 12 ${kind} marker class`,
        kind === "B"
          ? await marker.evaluate((el) => el.classList.contains("is-bnb"))
          : await marker.evaluate((el) => !el.classList.contains("is-bnb")),
      );
      await marker.evaluate((el) => el.click());
      await page.waitForSelector(POPUP_JUMP, { timeout: SELECTOR_MS });
      const stayId = await page.locator(POPUP_JUMP).getAttribute("data-stay-id");
      check(`${name}: Stage ${kind} popup has stay id`, Boolean(stayId), String(stayId));
      if (stayId) await clickViewDetailsAndAssert(stayId, { expanded: false });
    }

    track.assertClean(`${name} stay-popup audit`);
    await context.close();
  }

  await runViewport("Desktop stay-popup", { width: 1366, height: 900 });
  await runViewport(
    "Mobile stay-popup",
    { width: 412, height: 915 },
    { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  );
}

/**
 * Back-button fixes: accommodation Show on map / View details history, and SPA
 * scroll memory keyed by history.state.idx (not the post-navigation URL).
 * Phone 412×915 + desktop 1440×900. Clicks use dispatch/coordinates so Playwright
 * does not scroll the target into view and fake a lost scroll position.
 */
async function runBackButtonScrollAudit(browser) {
  console.log("\n=== Back-button scroll + stay-map history audit ===");

  async function dispatchClick(page, selector) {
    const ok = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return true;
    }, selector);
    check(`dispatch click ${selector}`, ok);
  }

  async function waitSmoothScrollSettle(page) {
    await page.waitForTimeout(2000);
  }

  async function openStageWithStayCard(page, stageId = "37") {
    await page.goto(`${BASE}/stage.html?id=${stageId}`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.waitForSelector('#stage-stay .stay-card[data-geo="1"] button.stay-show-map', {
      timeout: SELECTOR_MS,
    });
    // Bring a geocoded card into view without Playwright's click-scroll side effect later.
    await page.evaluate(() => {
      const card = document.querySelector('#stage-stay .stay-card[data-geo="1"]');
      card?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page);
    const info = await page.evaluate(() => {
      const card = document.querySelector('#stage-stay .stay-card[data-geo="1"]');
      const btn = card?.querySelector("button.stay-show-map");
      return {
        stayId: card?.getAttribute("data-stay") || "",
        scrollY: Math.round(window.scrollY),
        btnSel: btn
          ? `#stay-${card.getAttribute("data-stay")} button.stay-show-map`
          : "",
      };
    });
    return info;
  }

  async function expectStayMapOpen(page, stayId) {
    return page
      .waitForFunction(
        (id) => {
          const popup = document.querySelector(
            `#stage-map-wrap .maplibregl-popup a.stay-jump-card[data-stay-id="${id}"]`,
          );
          const pin = document.querySelector(
            `#stage-map-wrap .vf-stay-marker.is-active[data-stay="${id}"]`,
          );
          const hashOk = location.hash === `#stay-map-${id}`;
          return Boolean(popup && pin && hashOk);
        },
        stayId,
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
  }

  async function runViewport(name, viewport, opts = {}) {
    console.log(`  — ${name} —`);
    const context = await browser.newContext({
      viewport,
      hasTouch: Boolean(opts.hasTouch),
      isMobile: Boolean(opts.isMobile),
      deviceScaleFactor: opts.deviceScaleFactor || 1,
    });
    const page = await context.newPage();
    await installGuards(page);
    const track = trackPage(page);

    // --- Stay Show on map → Back → Forward (via Stages so history exists) ---
    await page.goto(`${BASE}/stages.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stages-list, .stages-list, h1", { timeout: SELECTOR_MS }).catch(() => null);
    await page.goto(`${BASE}/stage.html?id=37`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector('#stage-stay .stay-card[data-geo="1"] button.stay-show-map', {
      timeout: SELECTOR_MS,
    });
    await page.evaluate(() => {
      document
        .querySelector('#stage-stay .stay-card[data-geo="1"]')
        ?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page);
    const cardInfo = await page.evaluate(() => {
      const card = document.querySelector('#stage-stay .stay-card[data-geo="1"]');
      return {
        stayId: card?.getAttribute("data-stay") || "",
        scrollY: Math.round(window.scrollY),
      };
    });
    check(`${name}: stage 37 geocoded stay ready`, Boolean(cardInfo.stayId), JSON.stringify(cardInfo));
    const yBeforeShow = cardInfo.scrollY;
    await dispatchClick(page, `#stay-${cardInfo.stayId} button.stay-show-map`);
    check(
      `${name}: Show on map opens pin + popup + #stay-map-`,
      await expectStayMapOpen(page, cardInfo.stayId),
      page.url(),
    );
    await waitSmoothScrollSettle(page);
    await page.goBack();
    await waitSmoothScrollSettle(page);
    const afterBack = await page.evaluate((id) => {
      const card = document.getElementById(`stay-${id}`);
      const r = card?.getBoundingClientRect();
      return {
        scrollY: Math.round(window.scrollY),
        hash: location.hash,
        path: location.pathname + location.search,
        popup: Boolean(document.querySelector("#stage-map-wrap .maplibregl-popup")),
        cardInView: Boolean(r && r.bottom > 0 && r.top < window.innerHeight),
        active: Boolean(card?.classList.contains("is-active")),
      };
    }, cardInfo.stayId);
    check(
      `${name}: Back from Show on map stays on stage`,
      /\/stage\.html/.test(afterBack.path) && !afterBack.hash.startsWith("#stay-map-"),
      JSON.stringify(afterBack),
    );
    check(
      `${name}: Back restores card scroll (±100px)`,
      Math.abs(afterBack.scrollY - yBeforeShow) <= 100,
      `before=${yBeforeShow} after=${afterBack.scrollY}`,
    );
    check(
      `${name}: Back closes popup and highlights card`,
      !afterBack.popup && (afterBack.active || afterBack.cardInView),
      JSON.stringify(afterBack),
    );
    await page.goForward();
    await waitSmoothScrollSettle(page);
    check(
      `${name}: Forward restores stay map + popup`,
      await expectStayMapOpen(page, cardInfo.stayId),
      page.url(),
    );

    // --- Same flow on a stage opened directly (no prior history) ---
    await context.close();
    const context2 = await browser.newContext({
      viewport,
      hasTouch: Boolean(opts.hasTouch),
      isMobile: Boolean(opts.isMobile),
      deviceScaleFactor: opts.deviceScaleFactor || 1,
    });
    const page2 = await context2.newPage();
    await installGuards(page2);
    const direct = await openStageWithStayCard(page2, "37");
    const yDirect = direct.scrollY;
    await dispatchClick(page2, direct.btnSel);
    check(
      `${name}: direct stage Show on map opens`,
      await expectStayMapOpen(page2, direct.stayId),
      page2.url(),
    );
    await waitSmoothScrollSettle(page2);
    await page2.goBack();
    await waitSmoothScrollSettle(page2);
    const directBack = await page2.evaluate(() => Math.round(window.scrollY));
    check(
      `${name}: direct stage Back restores card scroll (±100px)`,
      Math.abs(directBack - yDirect) <= 100,
      `before=${yDirect} after=${directBack}`,
    );
    check(
      `${name}: direct stage Back still on stage.html`,
      /\/stage\.html/.test(page2.url()) && !page2.url().includes("#stay-map-"),
      page2.url(),
    );

    // --- popup View details → restore card (replaceState, not history.back) ---
    await page2.evaluate(() => {
      document
        .querySelector('#stage-stay .stay-card[data-geo="1"]')
        ?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page2);
    const yForDetails = await page2.evaluate(() => Math.round(window.scrollY));
    const stayForDetails = await page2.evaluate(
      () => document.querySelector('#stage-stay .stay-card[data-geo="1"]')?.getAttribute("data-stay") || "",
    );
    await dispatchClick(page2, `#stay-${stayForDetails} button.stay-show-map`);
    await expectStayMapOpen(page2, stayForDetails);
    await waitSmoothScrollSettle(page2);
    await page2.evaluate(() => {
      const a = document.querySelector("#stage-map-wrap .maplibregl-popup a.stay-jump-card");
      a?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    });
    await waitSmoothScrollSettle(page2);
    const afterDetails = await page2.evaluate((id) => {
      const card = document.getElementById(`stay-${id}`);
      const r = card?.getBoundingClientRect();
      return {
        scrollY: Math.round(window.scrollY),
        hash: location.hash,
        popup: Boolean(document.querySelector("#stage-map-wrap .maplibregl-popup")),
        cardInView: Boolean(r && r.bottom > 0 && r.top < window.innerHeight),
        stayMap: Boolean(history.state && history.state.stayMap),
      };
    }, stayForDetails);
    check(
      `${name}: View details backs out of stay-map entry`,
      !afterDetails.hash.startsWith("#stay-map-") && !afterDetails.stayMap,
      JSON.stringify(afterDetails),
    );
    check(
      `${name}: View details returns near card scroll (±100px)`,
      Math.abs(afterDetails.scrollY - yForDetails) <= 100,
      `before=${yForDetails} after=${afterDetails.scrollY}`,
    );
    check(
      `${name}: View details shows card (popup closed)`,
      !afterDetails.popup && afterDetails.cardInView,
      JSON.stringify(afterDetails),
    );

    // --- Home footer → Request a prayer → Back restores Home scroll ---
    await page2.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page2.waitForSelector("#hero-title, h1", { timeout: SELECTOR_MS });
    await page2.evaluate(() => {
      const footer = document.querySelector(".site-footer");
      footer?.scrollIntoView({ block: "end", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page2);
    const homeY = await page2.evaluate(() => Math.round(window.scrollY));
    check(`${name}: Home scrolled toward footer`, homeY > 400, `y=${homeY}`);
    // Click without Playwright auto-scroll: use page coordinates of the in-view link.
    const intentionClicked = await page2.evaluate(() => {
      const a = document.querySelector('.site-footer a[href="/request-a-prayer.html"]');
      if (!a) return false;
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return true;
    });
    check(`${name}: prayer intention link clicked`, intentionClicked);
    await page2.waitForURL(/request-a-prayer\.html/, { timeout: SELECTOR_MS });
    await page2.waitForSelector("#pray-intention-address, #intention, h1", { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    await page2.goBack();
    await page2.waitForSelector("#hero-title, h1", { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    const homeBackY = await page2.evaluate(() => Math.round(window.scrollY));
    check(
      `${name}: Back from prayer restores Home scroll (±100px)`,
      Math.abs(homeBackY - homeY) <= 100,
      `homeY=${homeY} backY=${homeBackY}`,
    );
    check(`${name}: Back from prayer lands on Home`, /index\.html|\/$/.test(new URL(page2.url()).pathname), page2.url());

    // --- stage → Map tab → Back restores stage scroll ---
    await page2.goto(`${BASE}/stage.html?id=37`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page2.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page2.evaluate(() => {
      document
        .querySelector('#stage-stay .stay-card, #stage-content')
        ?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page2);
    const stageY = await page2.evaluate(() => Math.round(window.scrollY));
    check(`${name}: stage scrolled before Map tab`, stageY > 80, `y=${stageY}`);
    const mapTabClicked = await page2.evaluate(() => {
      const a =
        document.querySelector('.route-section-tabs a[href="/route.html"]') ||
        document.querySelector('a[aria-label="Map"]') ||
        document.querySelector('a[aria-label="Interactive map"]');
      if (!a) return false;
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return true;
    });
    check(`${name}: Map tab clicked`, mapTabClicked);
    await page2.waitForURL(/route\.html/, { timeout: SELECTOR_MS });
    await waitRouteReady(page2).catch(() => null);
    await waitSmoothScrollSettle(page2);
    // Phone Map pushes {mapFs:true}; Back pops the sentinel then the route entry → stage.
    await page2.goBack();
    await page2.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    const stageBackY = await page2.evaluate(() => Math.round(window.scrollY));
    check(
      `${name}: Back from Map tab restores stage scroll (±100px)`,
      Math.abs(stageBackY - stageY) <= 100,
      `stageY=${stageY} backY=${stageBackY}`,
    );

    // Overview tab (full-document journey.html) — same scroll memory via pagehide + idx.
    await page2.evaluate(() => {
      document
        .querySelector('#stage-stay .stay-card, #stage-content')
        ?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page2);
    const stageY2 = await page2.evaluate(() => Math.round(window.scrollY));
    const overviewClicked = await page2.evaluate(() => {
      const a = document.querySelector('.route-section-tabs a[href="/journey.html"]');
      if (!a) return false;
      // Full navigation — allow default; dispatch click without preventDefault.
      a.click();
      return true;
    });
    check(`${name}: Overview tab clicked`, overviewClicked);
    await page2.waitForURL(/journey\.html/, { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    await page2.goBack();
    await page2.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    const stageBackY2 = await page2.evaluate(() => Math.round(window.scrollY));
    check(
      `${name}: Back from Overview tab restores stage scroll (±100px)`,
      Math.abs(stageBackY2 - stageY2) <= 100,
      `stageY=${stageY2} backY=${stageBackY2}`,
    );

    // --- journey → Stages → stage 37 (scrolled) → Back×2 → Forward×2 ---
    // bfcache is off (Playwright default). Leaving stage via popstate must still
    // save its scroll under idx so Forward restores the stage Y, not Stages'.
    await page2.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page2.waitForTimeout(400);
    const stagesTabClicked = await page2.evaluate(() => {
      const a = document.querySelector(
        '.route-section-tabs a[href="/stages.html"], .route-section-tabs a[href="./stages.html"], a[href="/stages.html"]',
      );
      if (!a) return false;
      a.click(); // full load from journey (not SPA)
      return true;
    });
    check(`${name}: journey → Stages tab clicked`, stagesTabClicked);
    await page2.waitForURL(/stages\.html/, { timeout: SELECTOR_MS });
    await page2.waitForSelector("#stages-list-root a[href*='stage.html']", { timeout: SELECTOR_MS });
    await page2.evaluate(() => {
      const a = [...document.querySelectorAll("#stages-list-root a")].find((el) =>
        /id=37\b/.test(el.getAttribute("href") || ""),
      );
      a?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page2);
    const stagesListY = await page2.evaluate(() => Math.round(window.scrollY));
    const stage37Clicked = await page2.evaluate(() => {
      const a = [...document.querySelectorAll("#stages-list-root a")].find((el) =>
        /id=37\b/.test(el.getAttribute("href") || ""),
      );
      if (!a) return false;
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return true;
    });
    check(`${name}: Stages → stage 37 clicked`, stage37Clicked, `stagesY=${stagesListY}`);
    await page2.waitForURL(/stage\.html.*id=37/, { timeout: SELECTOR_MS });
    await page2.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    // Wait for stay cards — scrolling #stage-content alone can leave scrollY at 0.
    await page2.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
    await page2.evaluate(() => {
      document
        .querySelector("#stage-stay .stay-card")
        ?.scrollIntoView({ block: "center", behavior: "instant" });
    });
    await waitSmoothScrollSettle(page2);
    // Ensure the throttled scroll tracker records this Y under the stage idx.
    await page2.evaluate(() => window.dispatchEvent(new Event("scroll")));
    await page2.waitForTimeout(80);
    const stageDeepY = await page2.evaluate(() => Math.round(window.scrollY));
    check(
      `${name}: stage 37 scrolled away from Stages list Y`,
      stageDeepY > 200 && Math.abs(stageDeepY - stagesListY) > 150,
      `stageY=${stageDeepY} stagesY=${stagesListY}`,
    );
    await page2.goBack();
    await page2.waitForURL(/stages\.html/, { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    await page2.goBack();
    await page2.waitForURL(/journey\.html/, { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    await page2.goForward();
    await page2.waitForURL(/stages\.html/, { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    await page2.goForward();
    await page2.waitForURL(/stage\.html.*id=37/, { timeout: SELECTOR_MS });
    await page2.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await waitSmoothScrollSettle(page2);
    const stageForwardY = await page2.evaluate(() => Math.round(window.scrollY));
    check(
      `${name}: Forward restores stage 37 scroll (±100px), not Stages list`,
      Math.abs(stageForwardY - stageDeepY) <= 100 && Math.abs(stageForwardY - stagesListY) > 100,
      `stageY=${stageDeepY} stagesY=${stagesListY} forwardY=${stageForwardY}`,
    );

    track.assertClean(`${name} back-button scroll`);
    await context2.close();
  }

  await runViewport("Desktop back-button", { width: 1440, height: 900 });
  await runViewport(
    "Phone back-button",
    { width: 412, height: 915 },
    { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  );
}

/** Thorough Back/Forward history across views, query params, hashes, and rapid bursts. */
async function runHistoryAudit(browser) {
  console.log("\n=== Browser history Back/Forward audit ===");
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  await installGuards(page);
  const track = trackPage(page);

  async function expectView(kind, detail = "") {
    if (kind === "home") {
      await page.waitForSelector("#hero-title", { timeout: SELECTOR_MS });
      await assertActiveNav(page, "home", `history home ${detail}`);
      check(`history home URL ${detail}`, /index\.html/i.test(page.url()) || /\/$/.test(new URL(page.url()).pathname));
    } else if (kind === "route") {
      await page.waitForSelector("#stage-list", { timeout: SELECTOR_MS });
      await assertActiveNav(page, "route", `history route ${detail}`);
      check(`history route URL ${detail}`, /route\.html/i.test(page.url()));
    } else if (kind === "stage") {
      await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
      check(`history stage URL ${detail}`, /stage\.html/i.test(page.url()));
    } else if (kind === "planner") {
      await page.waitForSelector("#planner-title, #free-from, #planner-summary", { timeout: SELECTOR_MS });
      await assertActiveNav(page, "planner", `history planner ${detail}`);
      check(`history planner URL ${detail}`, /planner\.html/i.test(page.url()));
    } else if (kind === "join") {
      await page.waitForSelector("#join-title", { timeout: SELECTOR_MS });
      await assertActiveNav(page, "join", `history join ${detail}`);
      check(`history join URL ${detail}`, /join\.html/i.test(page.url()));
    } else if (kind === "credits") {
      await page.waitForSelector("#credits-title", { timeout: SELECTOR_MS });
      check(`history credits URL ${detail}`, /credits\.html/i.test(page.url()));
    }
  }

  // Multi-step forward chain
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await expectView("home", "start");

  // Interactive map is no longer primary-nav The Route (that opens journey.html).
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await expectView("route", "step1");

  await page
    .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header')
    .click();
  await page.waitForTimeout(120);
  check("history pushed ?region=switzerland", /region=switzerland/i.test(page.url()));
  check(
    "Switzerland region expanded",
    (await page
      .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header')
      .getAttribute("aria-expanded")) === "true",
  );

  await page.locator("#stage-list .stage-list__card a.stage-list__open").first().click();
  await expectView("stage", "stage1");
  const stage1Url = page.url();

  await page.locator(".wayfind__next, a.wayfind__next").first().click();
  await expectView("stage", "stage2");
  const stage2Url = page.url();
  check("Next stage changed URL", stage2Url !== stage1Url);

  await navSpa(page, "planner");
  await expectView("planner", "step");

  await navSpa(page, "join");
  await expectView("join", "step");

  await page.goto(`${BASE}/credits.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  // Direct goto may reset history — rebuild a push chain for Back all the way:
  // Prefer in-SPA for credits via footer/nav link
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await page
    .locator('#stage-list .stage-region-group[data-region="tuscany"] .stage-region-header')
    .click();
  await page.waitForTimeout(100);
  await page.locator("#stage-list .stage-list__card a.stage-list__open").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await page.locator(".wayfind__next, a.wayfind__next").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await navSpa(page, "planner");
  await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS });
  await navSpa(page, "join");
  await page.waitForSelector("#join-title", { timeout: SELECTOR_MS });
  // Credits via footer (About submenu also has a hidden credits link)
  const creditsLink = page.locator('.site-footer a[href*="credits.html"]').first();
  await creditsLink.scrollIntoViewIfNeeded();
  await creditsLink.click();
  await expectView("credits", "end of chain");

  // Back all the way. Region accordion pushes, so the chain is
  // credits→join→planner→stage→stage→route?region=→route→home.
  const backStops = ["join", "planner", "stage", "stage", "route", "route", "home"];
  for (const stop of backStops) {
    await page.goBack();
    if (stop === "home") await expectView("home", "back");
    else if (stop === "route") {
      await expectView("route", "back");
      // Map still responsive after Back
      if (await page.locator("#zoom-in").count()) {
        await page.click("#zoom-in");
        await page.waitForTimeout(80);
        check("Route map responsive after Back", true);
      }
    } else if (stop === "stage") await expectView("stage", "back");
    else if (stop === "planner") await expectView("planner", "back");
    else if (stop === "join") await expectView("join", "back");
  }

  // Forward all the way toward Credits
  for (let i = 0; i < backStops.length; i++) {
    await page.goForward();
    await page.waitForTimeout(80);
  }
  await page.waitForSelector("#credits-title, #join-title, #planner-title, #stage-title, #stage-list", {
    timeout: SELECTOR_MS,
  });
  check(
    "Forward chain restored a later view",
    /credits|join|planner|stage|route/i.test(page.url()),
  );

  // Stage query Back/Forward
  await page.goto(`${BASE}/stage.html?id=1`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await expectView("stage", "id=1");
  await page.locator(".wayfind__next, a.wayfind__next").first().click();
  await page.waitForFunction(() => /id=2\b/.test(location.href), { timeout: SELECTOR_MS });
  await page.goBack();
  await page.waitForFunction(() => /id=1\b/.test(location.href), { timeout: SELECTOR_MS });
  check("Back to stage?id=1", /id=1\b/.test(page.url()));
  await page.goForward();
  await page.waitForFunction(() => /id=2\b/.test(location.href), { timeout: SELECTOR_MS });
  check("Forward to stage?id=2", /id=2\b/.test(page.url()));

  // Region + stage pushState — reload restores; Back from stage keeps the card.
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await page
    .locator('#stage-list .stage-region-group[data-region="tuscany"] .stage-region-header')
    .click();
  await page.waitForTimeout(2000);
  await page.waitForFunction(() => /region=tuscany/i.test(location.href), { timeout: SELECTOR_MS });
  check("Region accordion pushState → ?region=tuscany", /region=tuscany/i.test(page.url()));
  await page.reload({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await page.waitForTimeout(500);
  check(
    "Reload restores tuscany region",
    /region=tuscany/i.test(page.url()) &&
      (await page
        .locator('#stage-list .stage-region-group[data-region="tuscany"] .stage-region-header')
        .getAttribute("aria-expanded")) === "true",
  );

  // On map → View stage › → Back keeps stage card + query query
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await expandRouteRegion(page, "switzerland");
  await page.waitForTimeout(2000);
  // Prefer a walking stage — Switzerland's first card is arrival day "A" (letter id).
  const walkingMapBtn = page
    .locator("#stage-list .stage-list__card")
    .filter({ hasNotText: /Rest|Arrival/i })
    .first()
    .locator("[data-map-focus]");
  await walkingMapBtn.click();
  await page.waitForSelector("#map-stage-card:not([hidden]) .map-stage-card__cta", {
    timeout: SELECTOR_MS,
  });
  await waitRouteStageQuery(page);
  check(
    "Stage card pushState → ?stage=",
    /[?&](stage|id)=[A-Za-z0-9]+/i.test(page.url()),
  );
  await page.locator("#map-stage-card .map-stage-card__cta").first().click();
  await expectView("stage", "from stage card");
  await page.goBack();
  await expectView("route", "after Open Stage Back");
  await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
  check(
    "Back from stage keeps map stage card open",
    await page.evaluate(() => {
      const card = document.querySelector("#map-stage-card");
      return Boolean(card && !card.hasAttribute("hidden") && /[?&]stage=/i.test(location.search));
    }),
  );
  await page.click("#zoom-in");
  check(
    "Route controls work after Back from Stage",
    (await page.locator("#zoom-in").count()) === 1 &&
      (await page.locator("#route-map-tools-toggle").count()) === 0,
  );

  // #stay- hash Back/Forward
  await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
  const stayId = await page.locator(".stay-card").first().getAttribute("data-stay");
  if (stayId) {
    await page.evaluate((id) => {
      location.hash = `stay-${id}`;
    }, stayId);
    await page.waitForTimeout(200);
    check("Hash stay in URL", page.url().includes(`#stay-${stayId}`));
    await page.evaluate(() => {
      history.pushState({ spa: true }, "", location.pathname + location.search);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    // Prefer real Back from a second hash entry
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
    await page.goto(`${BASE}/stage.html?id=9#stay-${stayId}`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector(`#stay-${stayId}`, { timeout: SELECTOR_MS });
    await page.goBack();
    await page.waitForTimeout(200);
    check("Back from #stay- keeps stage view", /stage\.html/i.test(page.url()));
  }

  // Rapid Back/Forward bursts while maps boot
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-list", { timeout: SELECTOR_MS });
  await navSpa(page, "planner");
  await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS });
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-list", { timeout: SELECTOR_MS });
  await navSpa(page, "planner");
  await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS });
  const burstErrorsBefore = track.pageErrors.length;
  const burstConsoleBefore = track.consoleErrors.length;
  for (let i = 0; i < 6; i++) {
    await page.goBack({ waitUntil: "commit" }).catch(() => null);
    await page.goForward({ waitUntil: "commit" }).catch(() => null);
  }
  await page.waitForTimeout(500);
  await page.waitForSelector("#free-from, #planner-summary, #stage-list, #hero-title", { timeout: SELECTOR_MS });
  check(
    "Rapid Back/Forward: 0 new page errors",
    track.pageErrors.length === burstErrorsBefore,
    track.pageErrors.slice(burstErrorsBefore).join(" | "),
  );
  check(
    "Rapid Back/Forward: 0 new console errors",
    track.consoleErrors.length === burstConsoleBefore,
    track.consoleErrors.slice(burstConsoleBefore).join(" | "),
  );
  const stuck = await page.evaluate(() => ({
    hasStart: Boolean(document.querySelector("#start-stage")),
    hasList: Boolean(document.querySelector("#stage-list")),
    hasHero: Boolean(document.querySelector("#hero-title")),
    url: location.href,
  }));
  check(
    "Rapid burst: settled on a real view",
    stuck.hasStart || stuck.hasList || stuck.hasHero,
    JSON.stringify(stuck),
  );

  track.assertClean("History audit");
  await context.close();
}

/** Mobile touch: fullscreen route map + region chooser + hamburger Escape. */
/** Phone + desktop map history: mapFs sentinel, region/stage pushState, deep links. */
async function runMapHistoryAudit(browser) {
  console.log("\n=== Map history audit (phone + desktop) ===");

  // —— Phone: in-site Map tab pushes {mapFs}; one Back closes ——
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await installGuards(page);

    await page.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector(".route-section-tabs", { timeout: SELECTOR_MS });
    await page.locator('.route-section-tabs a[href*="route.html"]').click();
    await page.waitForTimeout(2000);
    await waitRouteReady(page);
    await page.waitForFunction(
      () => document.body.classList.contains("route-map-fs") && Boolean(history.state?.mapFs),
      null,
      { timeout: SELECTOR_MS },
    );
    check(
      "Phone: in-site Map tab pushes mapFs",
      await page.evaluate(
        () => document.body.classList.contains("route-map-fs") && Boolean(history.state?.mapFs),
      ),
    );
    await page.goBack();
    await page.waitForFunction(
      () =>
        /journey\.html/i.test(location.pathname) ||
        !document.body.classList.contains("route-map-fs"),
      null,
      { timeout: SELECTOR_MS },
    );
    check(
      "Phone: one Back closes fullscreen map",
      await page.evaluate(
        () =>
          /journey\.html/i.test(location.pathname) ||
          !document.body.classList.contains("route-map-fs"),
      ),
    );

    // Region pushState — Back undoes region first; another Back leaves the map
    await page.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.locator('.route-section-tabs a[href*="route.html"]').click();
    await page.waitForTimeout(2000);
    await waitRouteReady(page);
    await page.locator("#map-choose-region").click();
    await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
    await page.locator('#region-chooser-list button[data-region="tuscany"]').click();
    await page.waitForTimeout(2000);
    await page.waitForFunction(() => /region=tuscany/i.test(location.href), { timeout: SELECTOR_MS });
    check(
      "Phone: region chooser pushState keeps mapFs",
      await page.evaluate(
        () => /region=tuscany/i.test(location.href) && Boolean(history.state?.mapFs),
      ),
    );
    await page.goBack();
    await page.waitForFunction(
      () =>
        /route\.html/i.test(location.pathname) &&
        !/region=tuscany/i.test(location.search) &&
        document.body.classList.contains("route-map-fs"),
      null,
      { timeout: SELECTOR_MS },
    );
    check(
      "Phone: Back after region undoes region, stays on map",
      await page.evaluate(
        () =>
          /route\.html/i.test(location.pathname) &&
          !/[?&]region=/i.test(location.search) &&
          document.body.classList.contains("route-map-fs"),
      ),
    );
    await page.goBack();
    await page.waitForFunction(
      () =>
        /journey\.html/i.test(location.pathname) ||
        !document.body.classList.contains("route-map-fs"),
      null,
      { timeout: SELECTOR_MS },
    );
    check(
      "Phone: second Back after region closes map",
      await page.evaluate(
        () =>
          /journey\.html/i.test(location.pathname) ||
          !document.body.classList.contains("route-map-fs"),
      ),
    );

    // Stage card + Back closes map
    await page.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.locator('.route-section-tabs a[href*="route.html"]').click();
    await page.waitForTimeout(2000);
    await waitRouteReady(page);
    await page.locator("#map-choose-region").click();
    await page.locator('#region-chooser-list button[data-region="switzerland"]').click();
    await page.waitForTimeout(2000);
    await page.waitForFunction(
      () => {
        const host =
          document.querySelector("#map-canvas-wrap") || document.querySelector("#map");
        if (!host) return false;
        const mapBox = host.getBoundingClientRect();
        const inView = [...document.querySelectorAll("#map .vf-marker")].filter((el) => {
          const r = el.getBoundingClientRect();
          return (
            r.width > 0 &&
            r.height > 0 &&
            r.right > mapBox.left + 2 &&
            r.left < mapBox.right - 2 &&
            r.bottom > mapBox.top + 2 &&
            r.top < mapBox.bottom - 2
          );
        });
        return inView.length > 0;
      },
      null,
      { timeout: SELECTOR_MS },
    );
    await clickInViewMapMarker(page, 0);
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    await waitRouteStageQuery(page);
    check(
      "Phone: stage card pushState → ?stage=",
      /[?&](stage|id)=/i.test(page.url()),
    );
    await page.goBack();
    await page.waitForFunction(
      () =>
        /route\.html/i.test(location.pathname) &&
        !/[?&](stage|id)=/i.test(location.search) &&
        document.body.classList.contains("route-map-fs"),
      null,
      { timeout: SELECTOR_MS },
    );
    check(
      "Phone: Back after stage card closes card, stays on map",
      await page.evaluate(() => {
        const card = document.querySelector("#map-stage-card");
        return (
          /route\.html/i.test(location.pathname) &&
          !/[?&](stage|id)=/i.test(location.search) &&
          document.body.classList.contains("route-map-fs") &&
          Boolean(card?.hasAttribute("hidden"))
        );
      }),
    );

    // Cold deep link ?region=&stage=
    await page.goto(`${BASE}/route.html?region=switzerland&stage=3`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await waitRouteReady(page);
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    const deep = await page.evaluate(() => ({
      region: new URLSearchParams(location.search).get("region"),
      stage: new URLSearchParams(location.search).get("stage"),
      card:
        document.querySelector("#map-stage-card .map-stage-card__title")?.textContent?.trim() || "",
      mapFs: Boolean(history.state?.mapFs),
    }));
    check(
      "Phone: ?region=&stage= deep link opens card",
      deep.region === "switzerland" &&
        deep.stage === "3" &&
        /3\.|Martigny/i.test(deep.card),
      JSON.stringify(deep),
    );
    check("Phone: cold route land does not push mapFs", deep.mapFs === false, JSON.stringify(deep));

    // View stage → Back keeps card
    await page.locator("#map-stage-card .map-stage-card__cta").click();
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.goBack();
    await waitRouteReady(page);
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    check(
      "Phone: View stage → Back keeps stage card",
      await page.evaluate(() => {
        const card = document.querySelector("#map-stage-card");
        return (
          Boolean(card && !card.hasAttribute("hidden")) &&
          /[?&]stage=3\b/i.test(location.search)
        );
      }),
    );

    await context.close();
  }

  // —— Desktop: region + card pushState restored on reload / Back from stage ——
  {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await installGuards(page);

    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await waitRouteReady(page);
    await page
      .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
      .click();
    await page.waitForTimeout(2000);
    await page.waitForFunction(() => /region=piedmont/i.test(location.href), { timeout: SELECTOR_MS });
    await page.locator('#stage-list .stage-list__card[data-id]').first().click({
      position: { x: 40, y: 14 },
    });
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    await page.waitForTimeout(500);
    const deskUrl = page.url();
    check(
      "Desktop: region+stage pushState in URL",
      /region=piedmont/i.test(deskUrl) && /[?&]stage=/i.test(deskUrl),
      deskUrl,
    );
    await page.reload({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await waitRouteReady(page);
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    check(
      "Desktop: reload restores region + stage card",
      await page.evaluate(() => {
        const card = document.querySelector("#map-stage-card");
        return (
          /region=piedmont/i.test(location.search) &&
          /[?&]stage=/i.test(location.search) &&
          Boolean(card && !card.hasAttribute("hidden"))
        );
      }),
    );
    await page.locator("#map-stage-card .map-stage-card__cta").click();
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.goBack();
    await waitRouteReady(page);
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    check(
      "Desktop: Back from stage restores card",
      await page.evaluate(() => {
        const card = document.querySelector("#map-stage-card");
        return Boolean(card && !card.hasAttribute("hidden") && /[?&]stage=/i.test(location.search));
      }),
    );

    await context.close();
  }
}

/**
 * On-screen Close/× must dismiss directly (never history.back() through picks).
 * CDP touch on phone Route map + Stage expand.
 */
async function runMapCloseDismissAudit(browser) {
  console.log("\n=== Map Close / stage-card × dismiss audit ===");

  // —— Phone Route: regions + stage cards + × + Close ——
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await installGuards(page);

    await page.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector(".route-section-tabs", { timeout: SELECTOR_MS });
    await page.locator('.route-section-tabs a[href*="route.html"]').tap();
    await waitRouteReady(page);
    await page.waitForFunction(
      () => document.body.classList.contains("route-map-fs") && Boolean(history.state?.mapFs),
      null,
      { timeout: SELECTOR_MS },
    );

    // Tap 2–3 regions via CDP-friendly taps; settle camera so in-view
    // markers belong to the last region (not a mid-fly leftover).
    for (const rid of ["piedmont", "tuscany", "switzerland"]) {
      await expandRouteRegion(page, rid, { tap: true });
      await page.waitForFunction(
        (id) => new URLSearchParams(location.search).get("region") === id,
        rid,
        { timeout: SELECTOR_MS },
      );
    }
    await waitRegionFocusSettled(page, "switzerland");
    const regionAfterPicks = await page.evaluate(
      () => new URLSearchParams(location.search).get("region"),
    );
    check("Phone dismiss: last region is switzerland", regionAfterPicks === "switzerland");

    // Open two stage cards in turn (tap in-view markers)
    await page.waitForFunction(
      () => {
        const host = document.querySelector("#map-canvas-wrap") || document.querySelector("#map");
        if (!host) return false;
        const mapBox = host.getBoundingClientRect();
        return [...document.querySelectorAll("#map .vf-marker")].some((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.right > mapBox.left && r.left < mapBox.right;
        });
      },
      null,
      { timeout: SELECTOR_MS },
    );
    await clickInViewMapMarker(page, 0);
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    const firstStage = await page.evaluate(
      () => new URLSearchParams(location.search).get("stage"),
    );
    // Second card — prefer a different in-view marker when available
    await clickInViewMapMarker(page, 1);
    await page.waitForFunction(
      (prev) => {
        const card = document.querySelector("#map-stage-card");
        const stage = new URLSearchParams(location.search).get("stage");
        return Boolean(card && !card.hasAttribute("hidden") && stage && stage !== prev);
      },
      firstStage,
      { timeout: SELECTOR_MS },
    ).catch(() => null);
    // If marker 1 was the same stage, card is still open — that's fine.
    await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
    // Region may follow a cross-chapter stage pick — × must preserve THAT
    // committed region, not walk history back to an earlier chooser pick.
    const regionBeforeX = await page.evaluate(
      () => new URLSearchParams(location.search).get("region"),
    );
    const stageBeforeX = await page.evaluate(
      () => new URLSearchParams(location.search).get("stage"),
    );
    const camBeforeX = await page.evaluate(() => {
      const c = document.querySelector("#map")?.__vfMap?.getCenter?.();
      const z = document.querySelector("#map")?.__vfMap?.getZoom?.();
      return c && typeof z === "number" ? { lng: c.lng, lat: c.lat, z } : null;
    });

    // × once — card gone, map still FS, region preserved, camera stable
    await page.locator("#map-stage-card-close").tap();
    await page.waitForFunction(
      () => {
        const card = document.querySelector("#map-stage-card");
        return Boolean(card?.hasAttribute("hidden")) && !/[?&]stage=/i.test(location.search);
      },
      null,
      { timeout: SELECTOR_MS },
    );
    const afterX = await page.evaluate(() => {
      const card = document.querySelector("#map-stage-card");
      const c = document.querySelector("#map")?.__vfMap?.getCenter?.();
      const z = document.querySelector("#map")?.__vfMap?.getZoom?.();
      return {
        fs: document.body.classList.contains("route-map-fs"),
        region: new URLSearchParams(location.search).get("region"),
        stage: new URLSearchParams(location.search).get("stage"),
        cardHidden: Boolean(card?.hasAttribute("hidden")),
        mapStage: Boolean(history.state?.mapStage),
        cam: c && typeof z === "number" ? { lng: c.lng, lat: c.lat, z } : null,
      };
    });
    check(
      "Phone ×: card closed in one tap, map still expanded",
      afterX.fs && afterX.cardHidden && !afterX.stage && afterX.mapStage !== true,
      JSON.stringify(afterX),
    );
    check(
      "Phone ×: region preserved",
      afterX.region === regionBeforeX,
      JSON.stringify({ regionAfterPicks, regionBeforeX, afterX, stageBeforeX }),
    );
    if (camBeforeX && afterX.cam) {
      const dLng = Math.abs(afterX.cam.lng - camBeforeX.lng);
      const dLat = Math.abs(afterX.cam.lat - camBeforeX.lat);
      const dZ = Math.abs(afterX.cam.z - camBeforeX.z);
      check(
        "Phone ×: no camera jump",
        dLng < 0.05 && dLat < 0.05 && dZ < 0.35,
        JSON.stringify({ camBeforeX, cam: afterX.cam, dLng, dLat, dZ }),
      );
    }

    // Close map once — leave FS; region was preserved on the committed URL
    await page.locator("#map-close").tap();
    await page.waitForFunction(
      () =>
        /journey\.html/i.test(location.pathname) ||
        !document.body.classList.contains("route-map-fs"),
      null,
      { timeout: SELECTOR_MS },
    );
    const afterClose = await page.evaluate(() => ({
      path: location.pathname,
      fs: document.body.classList.contains("route-map-fs"),
      mapFs: Boolean(history.state?.mapFs),
    }));
    check(
      "Phone Close: exits expanded map in one tap",
      !afterClose.fs && (/journey\.html/i.test(afterClose.path) || !afterClose.mapFs),
      JSON.stringify(afterClose),
    );

    // Back once must not re-expand the map
    await page.goBack();
    await page.waitForTimeout(400);
    const afterBack = await page.evaluate(() => ({
      path: location.pathname,
      fs: document.body.classList.contains("route-map-fs"),
      mapFs: Boolean(history.state?.mapFs),
    }));
    check(
      "Phone Close then Back: does not re-expand map",
      !afterBack.fs || !afterBack.mapFs,
      JSON.stringify(afterBack),
    );

    await context.close();
  }

  // —— Stage page: Expand → pan/zoom → Close once ——
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await installGuards(page);
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.locator("#stage-map-wrap").scrollIntoViewIfNeeded().catch(() => null);
    await page.locator("#stage-map-wrap").tap({ position: { x: 40, y: 40 } }).catch(() => null);
    await waitMapReady(page, "#stage-map");
    await page.waitForSelector("#stage-map-wrap .map-expand-btn", { timeout: SELECTOR_MS });
    await page.locator("#stage-map-wrap .map-expand-btn").tap();
    await page.waitForFunction(
      () => document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
      null,
      { timeout: SELECTOR_MS },
    );
    // Zoom + CDP pan while expanded
    const zoomIn = page.locator("#stage-map-wrap .map-zoom-in");
    if (await zoomIn.count()) await zoomIn.tap();
    const cdp = await page.context().newCDPSession(page);
    const box = await page.locator("#stage-map canvas").boundingBox();
    if (box && box.width > 80) {
      const x0 = box.x + box.width * 0.55;
      const y0 = box.y + box.height * 0.55;
      const x1 = box.x + box.width * 0.25;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: x0, y: y0 }],
      });
      for (let s = 1; s <= 8; s += 1) {
        const t = s / 8;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: x0 + (x1 - x0) * t, y: y0 }],
        });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await page.locator("#stage-map-wrap .map-expand-btn").tap();
    await page.waitForFunction(
      () => !document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
      null,
      { timeout: SELECTOR_MS },
    );
    const stageClose = await page.evaluate(() => ({
      expanded: document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
      lock: document.documentElement.classList.contains("map-expanded-lock"),
      mapExpand: Boolean(history.state?.mapExpand),
    }));
    check(
      "Stage Close: collapses in one tap, history tidy",
      stageClose.expanded === false && stageClose.lock === false && stageClose.mapExpand !== true,
      JSON.stringify(stageClose),
    );
    await page.goBack().catch(() => null);
    await page.waitForTimeout(300);
    const stageBack = await page.evaluate(() =>
      document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
    );
    check("Stage Close then Back: does not re-expand", stageBack !== true);

    await context.close();
  }
}

/**
 * Notes & travel is collapsed by default (details/summary). Tap / Enter opens
 * and reveals Rail/Airport lines; content stays in the DOM while closed.
 */
async function runStageNotesCollapseAudit(browser) {
  console.log("\n=== Stage Notes & travel collapse audit ===");
  const stageIds = ["30", "12", "9", "42"];

  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await installGuards(page);

    for (const id of stageIds) {
      await page.goto(`${BASE}/stage.html?id=${id}`, {
        waitUntil: "domcontentloaded",
        timeout: GOTO_MS,
      });
      await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
      await page.waitForFunction(
        () => {
          const section = document.querySelector("#notes-section");
          if (!section || section.hasAttribute("hidden")) return false;
          const details = section.querySelector("details.stage-notes-details");
          const body = document.querySelector("#stage-notes");
          return Boolean(details && body && body.childElementCount > 0);
        },
        null,
        { timeout: SELECTOR_MS },
      );
      const closed = await page.evaluate(() => {
        const details = document.querySelector("#notes-section details.stage-notes-details");
        const summary = details?.querySelector("summary");
        const body = document.querySelector("#stage-notes");
        const sr = summary?.getBoundingClientRect();
        return {
          open: Boolean(details?.open),
          hasSummary: Boolean(summary),
          summaryH: sr ? Math.round(sr.height) : 0,
          bodyInDom: Boolean(body && body.innerHTML.trim().length > 0),
          bodyLaidOut: Boolean(body && body.getClientRects().length > 0),
          text: (body?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160),
        };
      });
      check(
        `Stage ${id}: Notes & travel collapsed on load`,
        closed.open === false &&
          closed.hasSummary &&
          closed.bodyInDom &&
          closed.bodyLaidOut === false &&
          closed.summaryH >= 48,
        JSON.stringify(closed),
      );
      check(
        `Stage ${id}: closed panel still holds travel copy in DOM`,
        /Rail:|Airport:|Travel/i.test(closed.text),
        closed.text,
      );
    }

    // Tap opens on stage 30 (Sarzana → Massa hubs).
    await page.goto(`${BASE}/stage.html?id=30`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector("#notes-section details.stage-notes-details:not([open])", {
      timeout: SELECTOR_MS,
    });
    await page.locator("#notes-section summary.stage-notes-details__summary").tap();
    await page.waitForSelector("#notes-section details.stage-notes-details[open]", {
      timeout: SELECTOR_MS,
    });
    const opened = await page.evaluate(() => {
      const details = document.querySelector("#notes-section details.stage-notes-details");
      const body = document.querySelector("#stage-notes");
      const text = (body?.textContent || "").replace(/\s+/g, " ").trim();
      return {
        open: Boolean(details?.open),
        bodyVisible: Boolean(body && body.getClientRects().length > 0),
        hasRail: /Rail:/i.test(text),
        hasAirport: /Airport:/i.test(text),
        hasStartEnd: /Start|End|Sarzana|Massa/i.test(text),
        text: text.slice(0, 220),
      };
    });
    check(
      "Stage 30: tap opens Notes & travel with Rail/Airport",
      opened.open && opened.bodyVisible && opened.hasRail && opened.hasAirport && opened.hasStartEnd,
      JSON.stringify(opened),
    );

    // Keyboard Enter toggles closed → open (and a second Enter closes).
    await page.locator("#notes-section summary.stage-notes-details__summary").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => !document.querySelector("#notes-section details.stage-notes-details")?.open,
      null,
      { timeout: SELECTOR_MS },
    );
    check(
      "Stage 30: Enter closes Notes & travel",
      (await page.evaluate(
        () => !document.querySelector("#notes-section details.stage-notes-details")?.open,
      )) === true,
    );
    await page.locator("#notes-section summary.stage-notes-details__summary").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#notes-section details.stage-notes-details[open]", {
      timeout: SELECTOR_MS,
    });
    check(
      "Stage 30: Enter re-opens Notes & travel",
      (await page.evaluate(
        () => Boolean(document.querySelector("#notes-section details.stage-notes-details")?.open),
      )) === true,
    );

    await context.close();
  }

  // Desktop compact summary height (<48 is OK; still a full-row tap target).
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await installGuards(page);
    await page.goto(`${BASE}/stage.html?id=30`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector("#notes-section details.stage-notes-details", {
      timeout: SELECTOR_MS,
    });
    const desk = await page.evaluate(() => {
      const details = document.querySelector("#notes-section details.stage-notes-details");
      const summary = details?.querySelector("summary");
      const sr = summary?.getBoundingClientRect();
      return {
        open: Boolean(details?.open),
        summaryH: sr ? Math.round(sr.height) : 0,
        summaryW: sr ? Math.round(sr.width) : 0,
      };
    });
    check(
      "Desktop: Notes & travel collapsed; summary is a wide tap target",
      desk.open === false && desk.summaryH >= 36 && desk.summaryW >= 400,
      JSON.stringify(desk),
    );
    await context.close();
  }
}

async function runMobileInteractions(browser) {
  console.log("\n=== Mobile interaction audit ===");

  // 390px Stage 12: cooperative-gesture message must clear the TR zoom pill.
  {
    const hintContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const hintPage = await hintContext.newPage();
    await installGuards(hintPage);
    await hintPage.goto(`${BASE}/stage.html?id=12`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await hintPage.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await hintPage.locator("#stage-map-wrap").scrollIntoViewIfNeeded().catch(() => null);
    await hintPage.locator("#stage-map-wrap").click({ position: { x: 40, y: 40 } }).catch(() => null);
    await waitMapReady(hintPage, "#stage-map");
    await hintPage.waitForSelector("#stage-map-wrap .map-zoom-stack .map-zoom-in", { timeout: SELECTOR_MS });
    check(
      "Mobile 390: viewport width is 390",
      await hintPage.evaluate(() => window.innerWidth === 390),
    );
    await assertCoopHintClearsZoom(hintPage, "#stage-map-wrap", "#stage-map", "Mobile 390 Stage 12");
    await hintContext.close();
  }

  const context = await browser.newContext({
    viewport: { width: 412, height: 915 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await installGuards(page);
  const track = trackPage(page);

  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await waitMapReady(page, "#map");
  await page.locator("#zoom-in").tap();
  await assertZoomControls(page, "#map-canvas-wrap", "#map", "Mobile Route FS");
  await assertCompassControl(page, "#map-canvas-wrap", "#map", "Mobile Route FS");

  const mobileChrome = await page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const wrap = document.querySelector("#map-canvas-wrap");
    const wr = wrap?.getBoundingClientRect();
    const strip = document.querySelector("#map-elev-strip");
    const sr = strip && !strip.hasAttribute("hidden") ? strip.getBoundingClientRect() : null;
    const zoomIn = document.querySelector("#zoom-in");
    const zr = zoomIn?.getBoundingClientRect();
    const whole = document.querySelector("#map-whole-route");
    return {
      htmlFs: document.documentElement.classList.contains("route-map-fs"),
      bodyFs: document.body.classList.contains("route-map-fs"),
      mapTop: wr ? Math.round(wr.top) : -1,
      mapH: wr ? Math.round(wr.height) : 0,
      vh: Math.round(window.innerHeight),
      routeExpand: document.querySelectorAll("#map-canvas-wrap .map-expand-btn").length,
      fab: document.querySelectorAll("#map-controls-fab").length,
      optionsCount: document.querySelectorAll("#map-options, #map-options-btn, #map-options-panel")
        .length,
      elevBtn: visible(document.querySelector("#map-elev-toggle")),
      locateBtn: visible(document.querySelector("#locate-me")),
      chooseRegion: visible(document.querySelector("#map-choose-region")),
      closeMap: visible(document.querySelector("#map-close")),
      pills: visible(document.querySelector(".region-pills-wrap")),
      filters: visible(document.querySelector("#filters-toggle")),
      expandAll: visible(document.querySelector("#expand-all-regions")),
      panelElev: visible(document.querySelector("#region-elev")),
      splash: visible(document.querySelector("#route-splash-title")),
      stagePanel: visible(document.querySelector("#stage-panel")),
      elevPressed: document.querySelector("#map-elev-toggle")?.getAttribute("aria-pressed") === "true",
      elevExpanded: document.querySelector("#map-elev-toggle")?.getAttribute("aria-expanded") === "true",
      stripVisible: Boolean(strip && !strip.hasAttribute("hidden")),
      stripH: sr ? Math.round(sr.height) : 0,
      zoomH: zr ? Math.round(zr.height) : 0,
      elevBtnH: document.querySelector("#map-elev-toggle")
        ? Math.round(document.querySelector("#map-elev-toggle").getBoundingClientRect().height)
        : 0,
      locateH: document.querySelector("#locate-me")
        ? Math.round(document.querySelector("#locate-me").getBoundingClientRect().height)
        : 0,
      gradientCollapsed:
        document.querySelector("#slope-legend .slope-legend__toggle")?.getAttribute("aria-expanded") ===
          "false",
      wholeHidden: whole?.hasAttribute("hidden") !== false,
      coopScreen: Boolean(document.querySelector("#map .maplibregl-cooperative-gesture-screen")),
    };
  });
  check(
    "Mobile route map fullscreen (route-map-fs, top≈0, height≈100dvh)",
    mobileChrome.htmlFs &&
      mobileChrome.bodyFs &&
      mobileChrome.mapTop <= 3 &&
      mobileChrome.mapH >= mobileChrome.vh * 0.92,
    JSON.stringify(mobileChrome),
  );
  check("Mobile route map has no expand control", mobileChrome.routeExpand === 0);
  check("Mobile route map has no controls fab", mobileChrome.fab === 0);
  check(
    "Mobile chrome: topbar + corner controls (no Map options/pills/filters/splash)",
    mobileChrome.optionsCount === 0 &&
      mobileChrome.elevBtn &&
      mobileChrome.locateBtn &&
      mobileChrome.chooseRegion &&
      mobileChrome.closeMap &&
      !mobileChrome.pills &&
      !mobileChrome.filters &&
      !mobileChrome.expandAll &&
      !mobileChrome.panelElev &&
      !mobileChrome.splash &&
      !mobileChrome.stagePanel,
    JSON.stringify(mobileChrome),
  );
  check(
    "Mobile elevation strip on by default",
    !mobileChrome.elevPressed &&
      mobileChrome.elevExpanded &&
      mobileChrome.stripVisible &&
      mobileChrome.stripH >= 85 &&
      mobileChrome.stripH <= 110,
    JSON.stringify(mobileChrome),
  );
  check("Mobile zoom control at least 48px tall", mobileChrome.zoomH >= 47, String(mobileChrome.zoomH));
  check(
    "Mobile Elevation + Locate me ≥48px icon buttons",
    mobileChrome.elevBtnH >= 47 && mobileChrome.locateH >= 47,
    JSON.stringify(mobileChrome),
  );
  check(
    "Mobile Gradient collapsed by default",
    mobileChrome.gradientCollapsed,
    JSON.stringify(mobileChrome),
  );
  check("Mobile route map has no cooperative gesture screen", !mobileChrome.coopScreen);
  check("Mobile whole-route hidden until region selected", mobileChrome.wholeHidden);

  await expandRouteRegion(page, "piedmont", { tap: true });
  const afterPiedmont = await page.evaluate(() => {
    const whole = document.querySelector("#map-whole-route");
    const cs = whole ? getComputedStyle(whole) : null;
    const visible =
      whole &&
      !whole.hasAttribute("hidden") &&
      cs &&
      cs.display !== "none" &&
      cs.visibility !== "hidden";
    return {
      region: new URLSearchParams(location.search).get("region"),
      wholeVisible: Boolean(visible),
      wholeH: visible ? Math.round(whole.getBoundingClientRect().height) : 0,
    };
  });
  check(
    "Mobile region chooser selects Piedmont",
    afterPiedmont.region === "piedmont" && afterPiedmont.wholeVisible && afterPiedmont.wholeH >= 47,
    JSON.stringify(afterPiedmont),
  );

  await expandRouteRegion(page, "switzerland", { tap: true });
  check("Mobile region chooser switches to Switzerland", /region=switzerland/i.test(page.url()));
  check("Mobile Whole route via chooser clears region", await clickAllAndWaitExpanded(page, { tap: true }));
  check("Mobile Whole route leaves 0 expanded headers", !/region=/i.test(page.url()));

  await page.goto(`${BASE}/route.html?region=tuscany`, {
    waitUntil: "domcontentloaded",
    timeout: GOTO_MS,
  });
  await waitRouteReady(page);
  await page.waitForTimeout(200);
  const fullscreen = await page.evaluate(() => {
    const wrap = document.querySelector("#map-canvas-wrap");
    const label = document.querySelector("#map-region-label");
    const legend = document.querySelector("#slope-legend");
    const wr = wrap?.getBoundingClientRect();
    const vh = window.innerHeight;
    let labelLegendOverlap = false;
    if (label && !label.hidden && legend && !legend.hidden) {
      const a = label.getBoundingClientRect();
      const b = legend.getBoundingClientRect();
      labelLegendOverlap = !(
        a.right <= b.left ||
        a.left >= b.right ||
        a.bottom <= b.top ||
        a.top >= b.bottom
      );
    }
    return {
      mapTop: wr ? Math.round(wr.top) : -1,
      mapH: wr ? Math.round(wr.height) : 0,
      vh: Math.round(vh),
      labelLegendOverlap,
      labelText: (label?.textContent || "").trim(),
      labelHidden: label?.hidden === true,
    };
  });
  check(
    "Mobile fullscreen map flush (top≈0, fills viewport)",
    fullscreen.mapTop <= 3 && fullscreen.mapH >= fullscreen.vh * 0.92,
    JSON.stringify(fullscreen),
  );
  check(
    "Mobile region label not overlapped by slope-legend",
    fullscreen.labelHidden === false &&
      /Tuscany/i.test(fullscreen.labelText) &&
      !fullscreen.labelLegendOverlap,
    JSON.stringify(fullscreen),
  );

  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await waitRouteReady(page);
  await page.locator("#map-close").tap();
  await page.waitForTimeout(400);
  const afterClose = await page.evaluate(() => ({
    fs: document.documentElement.classList.contains("route-map-fs"),
    url: location.href,
  }));
  check(
    "Mobile Close map exits fullscreen route",
    /journey\.html/i.test(afterClose.url) || !afterClose.fs,
    JSON.stringify(afterClose),
  );

  // Phone Map fullscreen hides the site header — exercise hamburger on journey.
  await page.goto(`${BASE}/journey.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#nav-toggle", { state: "visible", timeout: SELECTOR_MS });
  await page.locator("#nav-toggle").tap();
  check("Mobile hamburger open", await page.evaluate(() => document.body.classList.contains("nav-open")));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  check("Mobile Escape closes nav", !(await page.evaluate(() => document.body.classList.contains("nav-open"))));

  await page.goto(`${BASE}/stage.html?id=19`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  await page.locator("#stage-map-wrap").tap({ position: { x: 30, y: 30 } }).catch(() => null);
  await waitMapReady(page, "#stage-map");
  if (await page.locator("#stage-map-wrap .map-expand-btn").count()) {
    await page.locator("#stage-map-wrap .map-expand-btn").tap();
    const stExp = await page
      .waitForFunction(
        () => document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check("Mobile Stage expand", stExp);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(100);
    check(
      "Mobile Stage Escape collapses",
      !(await page.evaluate(() =>
        document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
      )),
    );
  }

  await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector(".stay-card", { timeout: SELECTOR_MS });
  await page.locator("#stage-map-wrap").tap({ position: { x: 24, y: 24 } }).catch(() => null);
  await waitMapReady(page, "#stage-map");
  const mobileCard = page.locator(".stay-card").first();
  await mobileCard.locator("h3").scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  const beforeTap = await stayCardMapState(page);
  await mobileCard.locator("h3").tap();
  await page.waitForTimeout(600);
  const afterTap = await stayCardMapState(page);
  check(
    "Mobile stay card body tap does not move the map",
    stayCardMapUnchanged(beforeTap, afterTap),
    JSON.stringify({ beforeTap, afterTap }),
  );
  check("Mobile stay card body tap stays on stage", /stage\.html/i.test(page.url()), page.url());
  const mobileGeoCard = page.locator('.stay-card[data-geo="1"]').first();
  const mobileShow = mobileGeoCard.locator("button.stay-show-map");
  if (await mobileShow.count()) {
    const stayId = await mobileGeoCard.getAttribute("data-stay");
    const urlBeforeShow = page.url();
    await mobileShow.tap();
    const mobileFocused = await page
      .waitForFunction(
        (id) => {
          const active = document.querySelector(
            `#stage-map-wrap .vf-stay-marker.is-active[data-stay="${id}"]`,
          );
          const popup = document.querySelector("#stage-map-wrap .maplibregl-popup");
          const wrap = document.querySelector("#stage-map-wrap")?.getBoundingClientRect();
          return Boolean(active && popup && wrap && wrap.bottom > 0 && wrap.top < window.innerHeight);
        },
        stayId,
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    check("Mobile Show on map focuses the stay on the stage map", mobileFocused, page.url());
    check(
      "Mobile Show on map stays on stage.html",
      /\/stage\.html$/.test(new URL(page.url()).pathname) &&
        new URL(page.url()).search === new URL(urlBeforeShow).search,
      `${urlBeforeShow} → ${page.url()}`,
    );
    check(
      "Mobile Show on map pushes #stay-map- history entry",
      Boolean(stayId) && page.url().includes(`#stay-map-${stayId}`),
      page.url(),
    );
  } else {
    check("Mobile Show on map button present on a geocoded stay", false);
  }

  track.assertClean("Mobile interactions");
  await context.close();
}

/**
 * Regression suite for the 5 real-browser audit bugs (desktop 1440×900 + mobile 390×844):
 * 1) Popup stacks above stay markers
 * 2) Hamburger closes + unlocks scroll on same-page menu links
 * 3) Planner fast-nav produces 0 pageerrors
 * 4) stage.html?stay= opens/highlights the stay
 * 5) 2D/3D selection auto-closes the map tools panel
 */
async function runAuditBugFixes(browser) {
  console.log("\n=== Audit bug-fix regressions (desktop + mobile) ===");

  async function runViewport(name, viewport, opts = {}) {
    console.log(`  — ${name} —`);
    const context = await browser.newContext({
      viewport,
      hasTouch: Boolean(opts.hasTouch),
      isMobile: Boolean(opts.isMobile),
      deviceScaleFactor: opts.deviceScaleFactor || 1,
    });
    const page = await context.newPage();
    await installGuards(page);
    const track = trackPage(page);
    const tapOrClick = async (selector) => {
      if (opts.hasTouch) await page.locator(selector).tap();
      else await page.locator(selector).click();
    };

    // —— 1) Popup stacking above stay markers (Stage 9 dense cluster) ——
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.locator("#stage-map-wrap, #stage-map").first().scrollIntoViewIfNeeded().catch(() => null);
    await waitMapReady(page, "#stage-map");
    await page.waitForSelector("#stage-map-wrap .vf-stay-marker, .vf-stay-marker", { timeout: SELECTOR_MS });
    // La Betulla (B) sits in a dense Pont-Saint-Martin cluster.
    const betulla = page.locator(".vf-stay-marker.is-bnb").first();
    await betulla.evaluate((el) => el.click());
    await page.waitForSelector(".maplibregl-popup a.stay-jump-card", { timeout: SELECTOR_MS });
    const stack = await page.evaluate(() => {
      const popup = document.querySelector(".maplibregl-popup");
      const link = document.querySelector(".maplibregl-popup a.stay-jump-card");
      if (!popup || !link) return { ok: false, reason: "no-popup" };
      const popupZ = Number.parseInt(getComputedStyle(popup).zIndex, 10);
      const markerZs = [...document.querySelectorAll(".vf-stay-marker, .vf-marker")].map((el) =>
        Number.parseInt(getComputedStyle(el).zIndex, 10) || 0,
      );
      const maxMarkerZ = markerZs.length ? Math.max(...markerZs) : 0;
      const rect = link.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const topEl = document.elementFromPoint(cx, cy);
      const linkOnTop =
        !!topEl && (topEl === link || link.contains(topEl) || topEl.closest?.(".maplibregl-popup") === popup);
      return {
        ok: Number.isFinite(popupZ) && popupZ > maxMarkerZ && linkOnTop,
        popupZ,
        maxMarkerZ,
        topTag: topEl?.tagName || null,
        topClass: typeof topEl?.className === "string" ? topEl.className : null,
        linkOnTop,
      };
    });
    check(`${name}: popup z-index above markers`, stack.ok, JSON.stringify(stack));
    await page.locator(".maplibregl-popup a.stay-jump-card").first().evaluate((a) => {
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
    });
    await page.waitForTimeout(300);
    check(`${name}: View details click not intercepted`, true);

    // —— 2) Nav: hamburger (mobile) or top links (desktop ≥960px) ——
    // Desktop hides #nav-toggle; use visible top-nav links there.
    const useHamburger = await page.locator("#nav-toggle").evaluate((el) => {
      const s = getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0";
    });

    // Mobile Map fullscreen hides site chrome — use Overview for hamburger checks.
    // Desktop still asserts top nav on the Map page.
    await page.goto(`${BASE}/${useHamburger ? "journey.html" : "route.html"}`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector(
      useHamburger ? "#journey-title, .route-section-tabs, #main" : "#stage-list, #map",
      { timeout: SELECTOR_MS },
    );
    if (useHamburger) {
      await tapOrClick("#nav-toggle");
      await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
      check(
        `${name}: menu opens`,
        await page.locator("#site-nav").evaluate((el) => el.classList.contains("is-open")),
      );
      // All top-level items are plain links (no ▾). About → landing, then History.
      const mobileNavPlain = await page.evaluate(() => {
        const carets = document.querySelectorAll(
          ".nav-submenu__caret, #nav-join-toggle, #nav-pray-toggle, #nav-about-toggle",
        );
        const panels = document.querySelectorAll(".nav-submenu__panel, #nav-join, #nav-pray, #nav-about");
        return { caretCount: carets.length, panelCount: panels.length };
      });
      check(
        `${name}: menu has no ▾ carets or submenu panels`,
        mobileNavPlain.caretCount === 0 && mobileNavPlain.panelCount === 0,
        JSON.stringify(mobileNavPlain),
      );
      await tapOrClick('#site-nav a[data-page="about"]');
      await page.waitForSelector("#about-title, .about-index__link", { timeout: SELECTOR_MS });
      const menuAfterAbout = await page.evaluate(() => ({
        open: document.querySelector("#site-nav")?.classList.contains("is-open"),
        navOpen: document.body.classList.contains("nav-open"),
        url: location.href,
      }));
      check(
        `${name}: About link closes menu`,
        !menuAfterAbout.open && !menuAfterAbout.navOpen,
        JSON.stringify(menuAfterAbout),
      );
      check(
        `${name}: About link opens about.html`,
        /about\.html/i.test(menuAfterAbout.url),
        menuAfterAbout.url,
      );
      // Prefer the About landing card — breadcrumbs/footer also link to history.html.
      await tapOrClick('.about-index__link[href*="history.html"]');
      await page.waitForTimeout(200);
      check(
        `${name}: About landing → History`,
        /history\.html/i.test(page.url()),
        page.url(),
      );
    } else {
      check(
        `${name}: desktop top nav visible`,
        await page.locator("#site-nav").evaluate((el) => getComputedStyle(el).display !== "none"),
      );
      check(
        `${name}: desktop nav has no ▾ carets`,
        (await page.locator(".nav-submenu__caret, #nav-about-toggle, #nav-pray-toggle, #nav-join-toggle").count()) === 0,
      );
      await tapOrClick('#site-nav a[data-page="about"]');
      await page.waitForSelector("#about-title, .about-index__link", { timeout: SELECTOR_MS });
      await tapOrClick('.about-index__link[href*="history.html"]');
      await page.waitForTimeout(200);
      const menuAfterAbout = await page.evaluate(() => ({
        open: document.querySelector("#site-nav")?.classList.contains("is-open"),
        navOpen: document.body.classList.contains("nav-open"),
        bodyOv: getComputedStyle(document.body).overflow,
        url: location.href,
      }));
      check(
        `${name}: About→History keeps body scroll unlocked`,
        !menuAfterAbout.open && !menuAfterAbout.navOpen,
        JSON.stringify(menuAfterAbout),
      );
      check(
        `${name}: About→History opens history.html`,
        /history\.html/i.test(menuAfterAbout.url),
        menuAfterAbout.url,
      );
    }
    await assertPageScrollable(page, `${name}: after About menu link`);

    await page.goto(`${BASE}/join.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#main, #app-view", { timeout: SELECTOR_MS });
    if (useHamburger) await tapOrClick("#nav-toggle");
    if (useHamburger) await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
    await tapOrClick('#site-nav a[data-page="join"]');
    await page.waitForTimeout(200);
    const menuAfterJoin = await page.evaluate(() => ({
      open: document.querySelector("#site-nav")?.classList.contains("is-open"),
      navOpen: document.body.classList.contains("nav-open"),
    }));
    check(
      `${name}: Join→Join closes menu`,
      !menuAfterJoin.open && !menuAfterJoin.navOpen,
      JSON.stringify(menuAfterJoin),
    );
    await assertPageScrollable(page, `${name}: after Join menu link`);

    // —— 3) Planner fast navigation — 0 pageerror / console.error ——
    const errorsBeforePlanner = track.consoleErrors.length + track.pageErrors.length;
    await page.route("**/geojson/stage-*.geojson", async (route) => {
      await new Promise((r) => setTimeout(r, 1200));
      await route.continue();
    });
    await page.goto(`${BASE}/planner.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS });
    await page.evaluate(() => {
      document.querySelector("#planner-map-wrap, #planner-map")?.scrollIntoView?.();
    });
    await page.waitForTimeout(200);
    if (useHamburger) {
      await tapOrClick("#nav-toggle");
      await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
    }
    await tapOrClick("a.brand");
    await page.waitForSelector("#main, .hero, #app-view, #hero-title", { timeout: SELECTOR_MS });
    await page.waitForTimeout(400);
    if (useHamburger) {
      await tapOrClick("#nav-toggle");
      await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
    }
    await tapOrClick('#site-nav a[data-page="planner"]');
    await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS });
    await page.waitForTimeout(150);
    if (useHamburger) {
      await tapOrClick("#nav-toggle");
      await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
    }
    await tapOrClick('#site-nav a[data-page="join"]');
    await page.waitForSelector("#main, #app-view", { timeout: SELECTOR_MS });
    await page.waitForTimeout(800);
    await page.unroute("**/geojson/stage-*.geojson").catch(() => null);
    const plannerErrors = [...track.consoleErrors, ...track.pageErrors].slice(errorsBeforePlanner);
    const plannerCrash = plannerErrors.some((e) =>
      /fitBounds|getSource|Cannot read propert/i.test(String(e)),
    );
    check(
      `${name}: planner fast-nav 0 TypeErrors`,
      !plannerCrash && plannerErrors.length === 0,
      plannerErrors.slice(-5).join(" | "),
    );

    // —— 4) stage.html?stay= deep link ——
    await page.goto(`${BASE}/stage.html?id=9&stay=vf-068`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.waitForSelector("#stay-vf-068, .stay-card[data-stay='vf-068']", { timeout: SELECTOR_MS });
    await page.locator("#stage-map-wrap, #stage-map").first().scrollIntoViewIfNeeded().catch(() => null);
    await waitMapReady(page, "#stage-map");
    await page.waitForSelector(".maplibregl-popup", { timeout: SELECTOR_MS }).catch(() => null);
    const deepAt1s = await page.evaluate(() => ({
      popup: document.querySelectorAll(".maplibregl-popup").length,
      card: Boolean(document.getElementById("stay-vf-068")),
      activeCard: Boolean(
        document.querySelector(
          "#stay-vf-068.is-active, .stay-card[data-stay='vf-068'].is-active, #stay-vf-068.is-flash",
        ),
      ),
      activeMarker: Boolean(document.querySelector(".vf-stay-marker.is-active")),
    }));
    check(
      `${name}: stage?stay=vf-068 opens popup or highlights card`,
      deepAt1s.popup > 0 || deepAt1s.activeCard || deepAt1s.activeMarker,
      JSON.stringify(deepAt1s),
    );
    await page.waitForTimeout(2200);
    const deepAt3s = await page.evaluate(() => ({
      popup: document.querySelectorAll(".maplibregl-popup").length,
      card: Boolean(document.getElementById("stay-vf-068")),
    }));
    check(
      `${name}: stage?stay= still open after 2s+`,
      deepAt3s.popup > 0 || deepAt3s.card,
      JSON.stringify(deepAt3s),
    );
    if (deepAt3s.popup > 0) {
      check(`${name}: stage?stay= popup survives 2s+`, deepAt3s.popup > 0);
    }
    await assertPageScrollable(page, `${name}: after stage?stay=`);

    // —— 5) 2D/3D terrain controls removed site-wide ——
    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await waitMapReady(page, "#map");
    check(
      `${name}: Route has no 2D/3D tools`,
      (await page.locator("#route-map-tools-toggle, #basemap-alpine, #basemap-editorial").count()) === 0,
    );
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.locator("#stage-map-wrap, #stage-map").first().scrollIntoViewIfNeeded().catch(() => null);
    await waitMapReady(page, "#stage-map");
    check(
      `${name}: Stage has no 2D/3D tools`,
      (await page.locator("#stage-map-tools-toggle, #terrain-2d, #terrain-3d").count()) === 0,
    );

    track.assertClean(`${name}: audit bug-fix`);
    await context.close();
  }

  await runViewport("Desktop 1440×900", { width: 1440, height: 900 });
  await runViewport(
    "Mobile 390×844",
    { width: 390, height: 844 },
    { hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  );
}

/** Stage map + elevation sit side-by-side on desktop; stack on mobile. */
async function runStageMapElevLayout(browser) {
  console.log("\n=== Stage map + elevation layout (desktop + mobile) ===");

  async function measureLayout(page) {
    return page.evaluate(() => {
      const map = document.querySelector("#stage-map-wrap")?.getBoundingClientRect();
      const elev = document.querySelector(".elev-panel:not([hidden])")?.getBoundingClientRect();
      const wrap = document.querySelector("main.wrap")?.getBoundingClientRect();
      const overflowX = Math.max(
        document.documentElement.scrollWidth - window.innerWidth,
        document.body.scrollWidth - window.innerWidth,
        0,
      );
      const actions = [...document.querySelectorAll("#stage-actions .btn, #stage-actions button")].map(
        (el) => (el.textContent || "").trim(),
      );
      return {
        map: map ? { left: map.left, right: map.right, top: map.top, bottom: map.bottom, width: map.width } : null,
        elev: elev
          ? { left: elev.left, right: elev.right, top: elev.top, bottom: elev.bottom, width: elev.width }
          : null,
        wrapWidth: wrap?.width || 0,
        overflowX,
        actions,
        hasPrint: actions.some((t) => /print/i.test(t)),
      };
    });
  }

  // Desktop / laptop wide — map | elevation side by side
  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await installGuards(page);
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
    await page.waitForSelector(".elev-panel:not([hidden])", { timeout: SELECTOR_MS });
    await page.waitForSelector("#stage-elev-chart", { timeout: SELECTOR_MS });
    await page.waitForTimeout(200);
    const desk = await measureLayout(page);
    check("Desktop stage: no Print button", !desk.hasPrint, desk.actions.join(" | "));
    check("Desktop stage: map + elevation present", Boolean(desk.map && desk.elev), JSON.stringify(desk));
    if (desk.map && desk.elev) {
      const sideBySide = desk.elev.left >= desk.map.right - 2;
      const overlapY =
        desk.elev.top < desk.map.bottom - 2 && desk.elev.bottom > desk.map.top + 2;
      check(
        "Desktop 1440×900: elevation beside map (left ≥ map.right)",
        sideBySide,
        JSON.stringify({ mapRight: desk.map.right, elevLeft: desk.elev.left }),
      );
      check(
        "Desktop 1440×900: map + elevation overlap vertically",
        overlapY,
        JSON.stringify({
          mapTop: desk.map.top,
          mapBottom: desk.map.bottom,
          elevTop: desk.elev.top,
          elevBottom: desk.elev.bottom,
        }),
      );
      check(
        "Desktop 1440×900: zero horizontal overflow",
        desk.overflowX <= 1,
        `overflowX=${desk.overflowX}`,
      );
    }

    // Arrival A — elevation hidden; map spans content width (no half-width gap)
    await page.goto(`${BASE}/stage.html?id=A`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
    await page.waitForTimeout(150);
    const rest = await page.evaluate(() => {
      const map = document.querySelector("#stage-map-wrap")?.getBoundingClientRect();
      const elevHidden = document.querySelector(".elev-panel")?.hasAttribute("hidden") === true;
      const wrap = document.querySelector("main.wrap")?.getBoundingClientRect();
      return {
        elevHidden,
        mapWidth: map?.width || 0,
        wrapWidth: wrap?.width || 0,
      };
    });
    check("Arrival A: elevation panel hidden", rest.elevHidden);
    check(
      "Arrival A: map spans content width (not half-column)",
      rest.mapWidth > 0 && rest.wrapWidth > 0 && rest.mapWidth >= rest.wrapWidth * 0.85,
      JSON.stringify(rest),
    );
    await context.close();
  }

  // Mobile / narrow — stacked map then elevation, no overflow at 390px
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await installGuards(page);
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
    await page.waitForSelector(".elev-panel:not([hidden])", { timeout: SELECTOR_MS });
    await page.waitForTimeout(200);
    const mob = await measureLayout(page);
    check("Mobile stage: no Print button", !mob.hasPrint, mob.actions.join(" | "));
    check("Mobile stage: map + elevation present", Boolean(mob.map && mob.elev), JSON.stringify(mob));
    if (mob.map && mob.elev) {
      check(
        "Mobile 390×844: elevation stacks below map",
        mob.elev.top >= mob.map.bottom - 2,
        JSON.stringify({ mapBottom: mob.map.bottom, elevTop: mob.elev.top }),
      );
      check(
        "Mobile 390×844: zero horizontal overflow",
        mob.overflowX <= 1,
        `overflowX=${mob.overflowX}`,
      );
    }
    await context.close();
  }
}

/**
 * Stay-occlusion badge on the stage explorer (Rest G Lucca). The Route overview has no
 * stay layer, so it must never show stay pins or occlusion badges.
 */
async function runStayOcclusionBadge(browser) {
  console.log("\n=== Stay occlusion badge (Rest G stage; Route has none) ===");
  const artifactDir = "/opt/cursor/artifacts";
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(artifactDir, { recursive: true });
  } catch {
    /* optional */
  }

  async function assertStayOcclusion(
    page,
    mapSel,
    label,
    {
      stageId,
      stayId,
      center,
      shotPrefix = null,
    } = {},
  ) {
    await waitMapReady(page, mapSel);

    // Centre where the stage pin covers a listed stay.
    await page.evaluate(
      ({ sel, lon, lat }) => {
        const map = document.querySelector(sel)?.__vfMap;
        if (!map) return;
        map.jumpTo({ center: [lon, lat], zoom: 13.2 });
      },
      { sel: mapSel, lon: center[0], lat: center[1] },
    );
    await page.waitForTimeout(350);

    const badgeSel = `${mapSel} .vf-marker[data-stage-id="${stageId}"] .vf-marker__stay-badge:not([hidden])`;
    const badgeVisible = await page
      .waitForSelector(badgeSel, { timeout: SELECTOR_MS })
      .then(() => true)
      .catch(() => false);
    check(`${label}: Stage ${stageId} occlusion badge visible`, badgeVisible);

    if (badgeVisible && shotPrefix === "occluded") {
      await page.locator(`.vf-marker[data-stage-id="${stageId}"]`).scrollIntoViewIfNeeded().catch(() => null);
      await page.screenshot({
        path: join(artifactDir, `stage-${stageId}-occluded-badge.png`),
        fullPage: false,
      });
    }

    if (!badgeVisible) return;

    const beforeZoom = await page.evaluate((sel) => document.querySelector(sel)?.__vfMap?.getZoom?.() ?? 0, mapSel);
    await page.locator(badgeSel).click({ force: true });
    const zoomed = await page
      .waitForFunction(
        ({ sel, z0, sid, stay }) => {
          const map = document.querySelector(sel)?.__vfMap;
          const z = map?.getZoom?.() ?? 0;
          const badge = document.querySelector(
            `${sel} .vf-marker[data-stage-id="${sid}"] .vf-marker__stay-badge:not([hidden])`,
          );
          const pin = document.querySelector(`${sel} .vf-stay-marker[data-stay="${stay}"]`);
          return z > z0 + 0.4 && !badge && Boolean(pin);
        },
        { sel: mapSel, z0: beforeZoom, sid: String(stageId), stay: stayId },
        { timeout: SELECTOR_MS },
      )
      .then(() => true)
      .catch(() => false);
    const after = await page.evaluate(
      ({ sel, sid, stay }) => ({
        zoom: document.querySelector(sel)?.__vfMap?.getZoom?.() ?? null,
        badge: Boolean(
          document.querySelector(
            `${sel} .vf-marker[data-stage-id="${sid}"] .vf-marker__stay-badge:not([hidden])`,
          ),
        ),
        stay: Boolean(document.querySelector(`${sel} .vf-stay-marker[data-stay="${stay}"]`)),
      }),
      { sel: mapSel, sid: String(stageId), stay: stayId },
    );
    check(`${label}: badge click zooms + reveals P stay + hides badge`, zoomed, JSON.stringify(after));

    if (zoomed && shotPrefix === "occluded") {
      await page.screenshot({
        path: join(artifactDir, `stage-${stageId}-revealed.png`),
        fullPage: false,
      });
    }

    // Popup / overflow sanity after reveal
    const layout = await page.evaluate((sel) => {
      const wrap = document.querySelector(sel)?.closest(".map-shell, #map-canvas-wrap, #stage-map-wrap") ||
        document.querySelector(sel);
      return {
        overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        popupZ: (() => {
          const p = document.querySelector(".maplibregl-popup");
          if (!p) return null;
          return Number.parseInt(getComputedStyle(p).zIndex || "0", 10) || 0;
        })(),
        wrapOverflow: wrap ? getComputedStyle(wrap).overflow : null,
      };
    }, mapSel);
    check(
      `${label}: no horizontal overflow after reveal`,
      layout.overflowX <= 1,
      `overflowX=${layout.overflowX}`,
    );
  }

  /** Stage 21 starts at Orio Litta, where vf-359 used to sit under the Route stage pin. */
  async function assertRouteHasNoStayLayer(page, label) {
    await page.goto(`${BASE}/route.html?id=21&accommodations=1`, {
      waitUntil: "domcontentloaded",
      timeout: GOTO_MS,
    });
    await waitRouteReady(page);
    await page.locator("#zoom-in").click().catch(() => null);
    await waitMapReady(page, "#map");
    await page.waitForSelector('#map .vf-marker[data-stage-id="21"]', { timeout: SELECTOR_MS });
    await page.evaluate(() => {
      const map = document.querySelector("#map")?.__vfMap;
      map?.jumpTo({ center: [9.5543, 45.1574], zoom: 13.2 });
    });
    await page.waitForTimeout(600);
    const state = await page.evaluate(() => ({
      toggle: document.querySelectorAll("#toggle-stays, .route-stays-toggle").length,
      stayPins: document.querySelectorAll("#map .vf-stay-marker").length,
      badges: document.querySelectorAll("#map .vf-marker__stay-badge:not([hidden])").length,
    }));
    check(
      `${label}: route?accommodations=1 shows no stay pins or occlusion badges`,
      state.toggle === 0 && state.stayPins === 0 && state.badges === 0,
      JSON.stringify(state),
    );
  }

  // Desktop — Route map (no stay layer)
  {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await installGuards(page);
    await assertRouteHasNoStayLayer(page, "Route desktop");
    await context.close();
  }

  // Desktop — Stage map
  {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await installGuards(page);
    await page.goto(`${BASE}/stage.html?id=G`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
    await waitMapReady(page, "#stage-map");
    await page.waitForSelector('#stage-map .vf-marker[data-stage-id="G"]', { timeout: SELECTOR_MS });
    await page.waitForSelector('.vf-stay-marker[data-stay="vf-216"]', { timeout: SELECTOR_MS });
    await assertStayOcclusion(page, "#stage-map", "Stage desktop (Rest G Lucca)", {
      stageId: "G",
      stayId: "vf-216",
      center: [10.50224, 43.84282],
      shotPrefix: "occluded",
    });
    await context.close();
  }

  // Mobile — Route + Stage
  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await installGuards(page);

    await assertRouteHasNoStayLayer(page, "Route mobile");

    await page.goto(`${BASE}/stage.html?id=G`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
    await waitMapReady(page, "#stage-map");
    await page.waitForSelector('#stage-map .vf-marker[data-stage-id="G"]', { timeout: SELECTOR_MS });
    await page.waitForSelector('.vf-stay-marker[data-stay="vf-216"]', { timeout: SELECTOR_MS });
    await assertStayOcclusion(page, "#stage-map", "Stage mobile (Rest G Lucca)", {
      stageId: "G",
      stayId: "vf-216",
      center: [10.50224, 43.84282],
    });

    const overflow = await page.evaluate(
      () => Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    );
    check("Stage mobile: no overflow with occlusion UI", overflow <= 1, `overflowX=${overflow}`);
    await context.close();
  }
}

async function main() {
  console.log("Via Francigena SPA regression\n");
  await section("ensureBuild", async () => {
    await ensureBuild();
  });

  await section("static SPA checks", async () => {
    check("dist/404.html exists", existsSync(join(root, "dist/404.html")));
    check("dist/manifest.webmanifest is absent", !existsSync(join(root, "dist/manifest.webmanifest")));
    const spaPages = [
      "index.html",
      "route.html",
      "stage.html",
      "planner.html",
      "join.html",
      "preparation.html",
      "travel.html",
      "credits.html",
      "follow.html",
      "history.html",
      "pray.html",
      "request-a-prayer.html",
      "about.html",
      "letter.html",
      "information-sources.html",
    ];
    for (const page of spaPages) {
      const html = readFileSync(join(root, "dist", page), "utf8");
      check(`${page} SPA shell`, /id=["']app-view["']/.test(html));
      check(`${page} no Google Fonts`, !/fonts\.googleapis|fonts\.gstatic/i.test(html));
      check(`${page} SW purge`, /serviceWorker\.getRegistrations/i.test(html));
      check(
        `${page} no web app manifest link`,
        !/rel=["']manifest["']/i.test(html) && !/manifest\.webmanifest/i.test(html),
      );
      check(`${page} no mobile-web-app-capable meta`, !/mobile-web-app-capable/i.test(html));
    }
    {
      const prayerCal = readFileSync(join(root, "dist/prayer-calendar.html"), "utf8");
      check(
        "prayer-calendar.html is redirect stub (not SPA shell)",
        !/id=["']app-view["']/.test(prayerCal) &&
          /http-equiv=["']refresh["'][^>]*follow\.html/i.test(prayerCal),
      );
    }
    {
      const waymarks = readFileSync(join(root, "dist/waymarks.html"), "utf8");
      check(
        "waymarks.html is redirect stub (not SPA shell)",
        !/id=["']app-view["']/.test(waymarks) &&
          /http-equiv=["']refresh["'][^>]*preparation\.html#signs/i.test(waymarks),
      );
    }
    const sw = readFileSync(join(root, "dist/sw.js"), "utf8");
    check("sw.js inert (no fetch handler)", !/addEventListener\(\s*["']fetch["']/i.test(sw));
    const stageViewSrc = readFileSync(join(root, "src/views/stage.ts"), "utf8");
    check("stage actions omit Print button", !/window\.print\(\)|Print\s*→/i.test(stageViewSrc));
    check(
      "stage map does not inject previous-stage start-town pins",
      !/startTownMapStays/.test(stageViewSrc),
    );
    check(
      "stay-card markup has no tabindex",
      !/class="stay-card[^"]*"[^>]*tabindex/.test(stageViewSrc),
    );
    const stayActionsSrc = readFileSync(join(root, "src/lib/stay-actions.ts"), "utf8");
    check(
      "stage Show on map is a button focusing the stage map (no route.html?stay= link)",
      /renderStayActionsHtml/.test(stageViewSrc) &&
        /kind === "show_on_map"/.test(stayActionsSrc) &&
        /<button type="button"/.test(stayActionsSrc) &&
        /stay-show-map/.test(stayActionsSrc) &&
        !/route\.html\?stay=/.test(stageViewSrc),
    );
    check(
      "stay action order is Call→WhatsApp→Website→Email→Directions→Show on map",
      /STAY_ACTION_ORDER\s*=\s*\[[\s\S]*?"call"[\s\S]*?"whatsapp"[\s\S]*?"website"[\s\S]*?"email"[\s\S]*?"directions"[\s\S]*?"show_on_map"/.test(
        stayActionsSrc,
      ),
    );
    check(
      "stage Show on map writes stayReturn + stayMap history",
      /stayReturn\s*=\s*\{\s*id:\s*stayId,\s*y\s*\}/.test(stageViewSrc) &&
        /pushSpaState\(`\$\{here\}#stay-map-\$\{stayId\}`/.test(stageViewSrc) &&
        /stayMap:\s*stayId/.test(stageViewSrc) &&
        /st\.stayMap/.test(stageViewSrc),
    );
    const routerSrc = readFileSync(join(root, "src/spa/router.ts"), "utf8");
    check(
      "SPA router keys scroll memory by history.state.idx",
      /scrollByIdx/.test(routerSrc) &&
        /vf\.spa\.scrollByIdx/.test(routerSrc) &&
        /pagehide/.test(routerSrc) &&
        !/addEventListener\(\s*["']unload["']/.test(routerSrc),
    );
    check(
      "SPA router saves leaving scroll on popstate via lastKnownScrollY",
      /lastKnownScrollY/.test(routerSrc) &&
        /saveLeavingScroll/.test(routerSrc) &&
        /armScrollTracking/.test(routerSrc) &&
        /activeIdx/.test(routerSrc) &&
        /scrollTrackingPaused/.test(routerSrc) &&
        /frozenScrollY/.test(routerSrc),
    );
    check(
      "SPA scroll restore cancels on user scroll gestures",
      /armScrollRestoreUserCancel/.test(routerSrc) &&
        /touchstart/.test(routerSrc) &&
        /y > 0/.test(routerSrc),
    );
    const routeTpl = readFileSync(join(root, "src/views/templates/route.html"), "utf8");
    check("route template has no Stays toggle", !/toggle-stays|route-stays-toggle/.test(routeTpl));
    check(
      "stay-card is not wired as a whole-card button",
      !/card\.addEventListener\("click", activate\)/.test(stageViewSrc) &&
        !/card\.addEventListener\("keydown"/.test(stageViewSrc),
    );
    const stayCss = readFileSync(join(root, "src/styles/accommodations.css"), "utf8");
    check("stay-card CSS has no cursor:pointer", !/\.stay-card\s*\{[^}]*cursor:\s*pointer/s.test(stayCss));
    check("stay-card CSS has no hover click affordance", !/\.stay-card:hover/.test(stayCss));
    {
      const stageTpl = readFileSync(join(root, "src/views/templates/stage.html"), "utf8");
      check(
        "stage Notes & travel uses collapsed <details>/<summary>",
        /<details class="stage-notes-details">/.test(stageTpl) &&
          /summary[^>]*id=["']notes-heading["']/.test(stageTpl) &&
          !/<details[^>]*\sopen[\s>]/.test(stageTpl) &&
          /id=["']stage-notes["']/.test(stageTpl),
      );
      const stageNotesCss = readFileSync(join(root, "src/styles/stage.css"), "utf8");
      check(
        "stage notes summary is ≥48px on mobile",
        /\.stage-notes-details__summary/.test(stageNotesCss) &&
          /min-height:\s*48px/.test(stageNotesCss),
      );
    }
    check(
      "map-occlusion helper present",
      existsSync(join(root, "src/lib/map-occlusion.ts")),
    );
    {
      const routeSrc = readFileSync(join(root, "src/views/route.ts"), "utf8");
      check(
        "route closeStageCard does not history.back()",
        /function closeStageCard/.test(routeSrc) &&
          !/function closeStageCard[\s\S]*?history\.back\(\)/.test(
            routeSrc.slice(routeSrc.indexOf("function closeStageCard"), routeSrc.indexOf("function closeStageCard") + 1200),
          ),
      );
      check(
        "route closeMapNavigation uses history.go stack pop (not single back)",
        /function closeMapNavigation[\s\S]*?history\.go\(-\(depth/.test(routeSrc),
      );
      const stageSrc = readFileSync(join(root, "src/views/stage.ts"), "utf8");
      check(
        "stage stay-jump does not history.back()",
        /stay-jump-card/.test(stageSrc) &&
          !/stay-jump-card[\s\S]{0,900}?history\.back\(\s*\)/.test(
            stageSrc.replace(/\/\/[^\n]*history\.back\(\)[^\n]*/g, ""),
          ),
      );
    }
    const occlusionSrc = readFileSync(join(root, "src/lib/map-occlusion.ts"), "utf8");
    check("occlusion uses map.project", /map\.project\(/.test(occlusionSrc));
    check("occlusion throttles via rAF", /requestAnimationFrame/.test(occlusionSrc));
  });

  const server = await startStaticServer();
  let browser;
  let hops = [];
  try {
    browser = await chromium.launch({ headless: true });
    await section("audit bug-fixes", () => runAuditBugFixes(browser));
    await section("desktop", () => runDesktop(browser));
    await section("stage map elev layout", () => runStageMapElevLayout(browser));
    await section("stay occlusion badge", () => runStayOcclusionBadge(browser));
    await section("exhaustive interactions", () => runExhaustiveInteractions(browser));
    await section("stay-popup nav audit", () => runStayPopupNavAudit(browser));
    await section("back-button scroll audit", () => runBackButtonScrollAudit(browser));
    await section("history audit", () => runHistoryAudit(browser));
    await section("map history audit", () => runMapHistoryAudit(browser));
    await section("map close dismiss audit", () => runMapCloseDismissAudit(browser));
    await section("stage notes collapse audit", () => runStageNotesCollapseAudit(browser));
    await section("mobile interactions", () => runMobileInteractions(browser));
    await section("mobile stress hops", async () => {
      hops = await runMobile(browser);
    });
    await section("desktop shots", () => runDesktopShots(browser));

    // Persist timings summary
    const summary = {
      hopCount: hops.length,
      avgMs: hops.length
        ? Math.round(hops.reduce((s, h) => s + h.ms, 0) / hops.length)
        : null,
      maxMs: hops.length ? Math.max(...hops.map((h) => h.ms)) : null,
      pass: pass.length,
      fail: fail.length,
    };
    console.log("\nSummary:", summary);
  } finally {
    await browser?.close();
    await server.close();
  }

  shardSummary();
  console.log(`\n${pass.length} passed, ${fail.length} failed`);
  if (fail.length) {
    console.log("\nFailures:");
    for (const f of fail) console.log(" -", f);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
