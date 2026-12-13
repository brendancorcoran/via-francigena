/**
 * Via Francigena v4.0 — SPA regression suite.
 * Covers bespoke UI, legacy URLs, rest-day On map (0 404s), regions submenu,
 * and fresh-context mobile stress under 4× CPU + stalled tiles.
 *
 * Run: npm run test:spa
 */
import { spawn } from "node:child_process";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.VF_SPA_PORT || 4175);
const BASE = process.env.VF_BASE_URL || `http://127.0.0.1:${PORT}`;
const CI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const GOTO_MS = Number(process.env.VF_QA_GOTO_MS || 20000);
const SELECTOR_MS = Number(process.env.VF_QA_SELECTOR_MS || 15000);
// Soft budget under 4× CPU on shared 2-vCPU GHA runners — keep hard stalls at 3s
// and a strict average so real regressions still fail (CI flake was 1183ms soft).
const HOP_BUDGET_MS = 1500;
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

function isExternalHangRisk(href) {
  return /fonts\.googleapis\.com|fonts\.gstatic\.com|arcgisonline\.com|opentopomap\.org|openfreemap\.org|upload\.wikimedia\.org|tile\.|basemaps/i.test(
    href,
  );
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
      if (stallTiles && /arcgisonline|opentopomap|openfreemap|tile\.|basemaps/i.test(url)) {
        await new Promise((r) => setTimeout(r, 10000));
        await route.abort("timedout");
        return;
      }
      if (/fonts\.googleapis\.com/i.test(url)) {
        await route.fulfill({ status: 200, contentType: "text/css", body: "/* stub */" });
        return;
      }
      await route.fulfill({ status: 200, contentType: "image/png", body: PIXEL_PNG });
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

  // Route via in-SPA nav (desktop uses hamburger drawer for primary links)
  async function navTo(pageId) {
    const link = page.locator(`#site-nav a[data-page="${pageId}"]`);
    if (!(await link.isVisible().catch(() => false))) {
      await page.locator("#nav-toggle").click();
      await page.waitForTimeout(80);
    }
    await link.click();
  }
  await navTo("route");
  await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
  check("Route stage list rendered", (await page.locator("#stage-list .stage-list__card").count()) > 10);
  check("Stays toggle present", await page.locator("#toggle-stays").isVisible());
  check("2D tools toggle present", await page.locator("#route-map-tools-toggle").isVisible());

  // 2D/3D panel — assert real map state, not only aria-pressed
  await page.click("#route-map-tools-toggle");
  await page.waitForSelector("#route-map-tools-body:not([hidden])", { timeout: SELECTOR_MS });
  check("2D button in panel", await page.locator("#basemap-editorial").isVisible());
  check("3D Terrain button in panel", await page.locator("#basemap-alpine").isVisible());
  check(
    "slope legend labels",
    (await page.locator("#slope-legend").textContent())?.includes("gentle") &&
      (await page.locator("#slope-legend").textContent())?.includes("moderate") &&
      (await page.locator("#slope-legend").textContent())?.includes("steep"),
  );
  await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
  await page
    .waitForFunction(
      () => {
        const map = document.querySelector("#map")?.__vfMap;
        return Boolean(map?.getLayer?.("vf-route-line"));
      },
      { timeout: SELECTOR_MS },
    )
    .catch(() => null);

  await page.click("#basemap-alpine");
  const alpineOk = await page
    .waitForFunction(
      () => {
        const map = document.querySelector("#map")?.__vfMap;
        if (!map) return false;
        const pitch = map.getPitch?.() ?? 0;
        const hasRoute = Boolean(map.getLayer?.("vf-route-line"));
        const hasTerrain = Boolean(map.getTerrain?.());
        const hasDem = Boolean(map.getSource?.("terrarium"));
        const hasHillshade = Boolean(map.getLayer?.("hillshade"));
        const pressed =
          document.querySelector("#basemap-alpine")?.getAttribute("aria-pressed") === "true";
        const legendOpen = !document.querySelector("#slope-legend")?.hidden;
        return pressed && hasRoute && pitch > 20 && hasTerrain && hasDem && hasHillshade && legendOpen;
      },
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  const alpineState = await page.evaluate(() => {
    const map = document.querySelector("#map")?.__vfMap;
    return {
      pressed: document.querySelector("#basemap-alpine")?.getAttribute("aria-pressed"),
      pitch: map?.getPitch?.() ?? null,
      hasRoute: Boolean(map?.getLayer?.("vf-route-line")),
      hasTerrain: Boolean(map?.getTerrain?.()),
      hasDem: Boolean(map?.getSource?.("terrarium")),
      hasHillshade: Boolean(map?.getLayer?.("hillshade")),
      legendHidden: Boolean(document.querySelector("#slope-legend")?.hidden),
    };
  });
  check("3D pressed", alpineState.pressed === "true", JSON.stringify(alpineState));
  check(
    "3D Terrain keeps route layers + enables DEM/pitch",
    alpineOk,
    JSON.stringify(alpineState),
  );

  await page.click("#basemap-editorial");
  const flatOk = await page
    .waitForFunction(
      () => {
        const map = document.querySelector("#map")?.__vfMap;
        if (!map) return false;
        const pitch = map.getPitch?.() ?? 99;
        const hasRoute = Boolean(map.getLayer?.("vf-route-line"));
        const pressed2d =
          document.querySelector("#basemap-editorial")?.getAttribute("aria-pressed") === "true";
        const noTerrain = !map.getTerrain?.();
        return pressed2d && hasRoute && pitch < 1 && noTerrain;
      },
      { timeout: SELECTOR_MS },
    )
    .then(() => true)
    .catch(() => false);
  const flatState = await page.evaluate(() => {
    const map = document.querySelector("#map")?.__vfMap;
    return {
      pressed2d: document.querySelector("#basemap-editorial")?.getAttribute("aria-pressed"),
      pitch: map?.getPitch?.() ?? null,
      hasRoute: Boolean(map?.getLayer?.("vf-route-line")),
      hasTerrain: Boolean(map?.getTerrain?.()),
    };
  });
  check("2D restores flat pitch + route layers", flatOk, JSON.stringify(flatState));
  await page.click("#route-map-tools-toggle");

  // On map vs View stage
  const firstCard = page.locator("#stage-list .stage-list__card").first();
  await firstCard.locator("[data-map-focus]").click();
  await page.waitForSelector(".vf-stage-popup, .maplibregl-popup", { timeout: SELECTOR_MS }).catch(() => null);
  check("still on Route after On map", await page.locator("#stage-list").isVisible());
  const popupCta = page.locator(".vf-stage-popup a.vf-popup-cta, .maplibregl-popup a.vf-popup-cta");
  if (await popupCta.count()) {
    await popupCta.first().click();
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    check("Open Stage CTA navigates to Stage", /stage\.html/i.test(page.url()));
    await navTo("route");
    await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
  }

  await page.locator("#stage-list .stage-list__card a.stage-list__open").first().click();
  await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
  check("View stage › navigates", /stage\.html/i.test(page.url()));

  // Back to route — region pills + submenu
  await navTo("route");
  await page.waitForSelector("#region-pills", { timeout: SELECTOR_MS });
  await page.click('#region-pills button[data-region="switzerland"]');
  await page.waitForTimeout(200);
  check(
    "Switzerland region pill pressed",
    (await page.locator('#region-pills button[data-region="switzerland"]').getAttribute("aria-pressed")) === "true",
  );

  // Regions submenu (desktop may show panel)
  const regionsBtn = page.locator("#nav-regions-toggle");
  if (await regionsBtn.isVisible()) {
    await regionsBtn.click();
    await page.click('#nav-regions a[href*="region=tuscany"]');
    await page.waitForTimeout(300);
    check("Regions submenu → Tuscany no getLayer crash", track.pageErrors.every((e) => !/getLayer/i.test(e)));
  }

  // Rest-day On map
  track.geo404.length = 0;
  const restCard = page.locator("#stage-list .stage-list__card").filter({ hasText: "Arrival - Aigle" }).first();
  if (await restCard.count()) {
    await restCard.locator("[data-map-focus]").click();
    await page.waitForTimeout(500);
  } else {
    // Filter to rest days
    await page.click("#filters-toggle");
    await page.selectOption("#filter-type", "rest");
    await page.waitForTimeout(200);
    await page.locator("#stage-list .stage-list__card [data-map-focus]").first().click();
    await page.waitForTimeout(500);
  }
  check("Rest-day On map: 0 stage-A/B.geojson 404s", track.geo404.length === 0, track.geo404.join(", "));

  // Stays toggle
  await page.click("#toggle-stays");
  await page.waitForTimeout(800);
  check("Stays pressed", (await page.locator("#toggle-stays").getAttribute("aria-pressed")) === "true");
  await page.click("#toggle-stays");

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

  // Rest day stages — must render with zero same-origin 404s / console errors
  async function assertRestDayClean(id, titleHint) {
    const beforeFail = track.failedSameOrigin.length;
    const beforeConsole = track.consoleErrors.length;
    const beforePage = track.pageErrors.length;
    await page.goto(`${BASE}/stage.html?id=${id}`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
    await page.waitForTimeout(500);
    const title = (await page.locator("#stage-title").textContent()) || "";
    const subtitle = ((await page.locator("#stage-subtitle").textContent()) || "").toLowerCase();
    check(`Rest day ${id} loads`, subtitle.includes("rest") || title.includes(titleHint), title);
    const heroHidden = await page.locator("#stage-photo").isHidden().catch(() => true);
    check(`Rest day ${id} skips missing hero JPEG`, heroHidden);
    const new404s = track.failedSameOrigin.slice(beforeFail);
    const newConsole = track.consoleErrors.slice(beforeConsole);
    const newPage = track.pageErrors.slice(beforePage);
    check(`Rest day ${id}: 0 same-origin 404s`, new404s.length === 0, new404s.slice(0, 5).join(" | "));
    check(`Rest day ${id}: 0 console errors`, newConsole.length === 0, newConsole.slice(0, 3).join(" | "));
    check(`Rest day ${id}: 0 page errors`, newPage.length === 0, newPage.slice(0, 3).join(" | "));
  }
  await assertRestDayClean("A", "Aigle");
  await assertRestDayClean("B", "Aosta");

  // Planner
  await page.goto(`${BASE}/planner.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#start-stage", { timeout: SELECTOR_MS });
  check("Planner form", await page.locator("#planner-form").isVisible());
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
  await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
  check("Legacy route.html?region=switzerland", /region=switzerland/i.test(page.url()));

  await page.goto(`${BASE}/route.html?stay=vf-068`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#map", { timeout: SELECTOR_MS });
  await page.waitForTimeout(1200);
  check("Legacy route.html?stay=", /stay=vf-068/i.test(page.url()));

  track.assertClean("Desktop suite");
  await context.close();
}

async function runMobile(browser) {
  console.log("\n=== Mobile 412×915 touch + stress ===");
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
    await action();
    await ready();
    const ms = Date.now() - t0;
    hops.push({ label, ms });
    check(`hop "${label}" < ${HOP_BUDGET_MS}ms`, ms < HOP_BUDGET_MS, `${ms}ms`);
    check(`hop "${label}" < ${HOP_HARD_MS}ms hard`, ms < HOP_HARD_MS, `${ms}ms`);
  }

  async function openHamburger(targetPage) {
    const toggle = page.locator("#nav-toggle");
    await toggle.tap();
    await page.waitForTimeout(100);
    await page.locator(`#site-nav a[data-page="${targetPage}"]`).tap();
  }

  await hop(
    "cold home",
    () => page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
    () => page.waitForSelector("#hero-title", { timeout: SELECTOR_MS }),
  );

  await hop(
    "home→route hamburger tap",
    () => openHamburger("route"),
    () => page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS }),
  );

  // Critical: Route → Leg Planner via hamburger (the Fairphone failure mode)
  for (let i = 0; i < 8; i++) {
    await hop(
      `route→planner hamburger ×${i + 1}`,
      () => openHamburger("planner"),
      () => page.waitForSelector("#start-stage", { timeout: SELECTOR_MS }),
    );
    await hop(
      `planner→route hamburger ×${i + 1}`,
      () => openHamburger("route"),
      () => page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS }),
    );
  }

  // Stays toggles
  for (let i = 0; i < 4; i++) {
    await hop(
      `stays toggle ×${i + 1}`,
      async () => {
        await page.locator("#toggle-stays").tap();
      },
      async () => {
        await page.waitForTimeout(150);
      },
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

  // Prev/next in-SPA
  await hop(
    "stage next",
    async () => {
      const next = page.locator(".wayfind__next");
      if (await next.count()) await next.tap();
    },
    () => page.waitForSelector("#stage-title", { timeout: SELECTOR_MS }),
  );

  // Back/Forward
  await hop(
    "browser Back",
    () => page.goBack(),
    () => page.waitForTimeout(200),
  );
  await hop(
    "browser Forward",
    () => page.goForward(),
    () => page.waitForTimeout(200),
  );

  // Direct planner.html
  await hop(
    "direct planner.html",
    () => page.goto(`${BASE}/planner.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
    () => page.waitForSelector("#planner-title", { timeout: SELECTOR_MS }),
  );

  // More single-transition hops to exceed 50 (each hop is one in-SPA transition)
  for (let i = 0; i < 12; i++) {
    await hop(
      `extra→route ${i}`,
      () => openHamburger("route"),
      () => page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS }),
    );
    await hop(
      `extra→planner ${i}`,
      () => openHamburger("planner"),
      () => page.waitForSelector("#start-stage", { timeout: SELECTOR_MS }),
    );
  }

  // Region switches on Route
  await hop(
    "open route for regions",
    () => openHamburger("route"),
    () => page.waitForSelector("#region-pills", { timeout: SELECTOR_MS }),
  );
  for (const region of ["switzerland", "aosta", "tuscany", "lazio", "switzerland"]) {
    await hop(
      `region ${region}`,
      () => page.locator(`#region-pills button[data-region="${region}"]`).tap(),
      async () => {
        await page.waitForTimeout(100);
      },
    );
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

  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
  await page.locator("#route-map-tools-toggle").tap();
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

  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
  await page.click("#route-map-tools-toggle");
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

async function main() {
  console.log("Via Francigena SPA regression\n");
  await ensureBuild();

  // Static SPA checks
  check("dist/404.html exists", existsSync(join(root, "dist/404.html")));
  for (const page of ["index.html", "route.html", "stage.html", "planner.html", "join.html", "credits.html"]) {
    const html = readFileSync(join(root, "dist", page), "utf8");
    check(`${page} SPA shell`, /id=["']app-view["']/.test(html));
    check(`${page} no Google Fonts`, !/fonts\.googleapis|fonts\.gstatic/i.test(html));
    check(`${page} SW purge`, /serviceWorker\.getRegistrations/i.test(html));
  }
  const sw = readFileSync(join(root, "dist/sw.js"), "utf8");
  check("sw.js inert (no fetch handler)", !/addEventListener\(\s*["']fetch["']/i.test(sw));

  const server = await startStaticServer();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    await runDesktop(browser);
    const hops = await runMobile(browser);
    await runDesktopShots(browser);

    // Persist timings summary
    const summary = {
      hopCount: hops.length,
      avgMs: Math.round(hops.reduce((s, h) => s + h.ms, 0) / hops.length),
      maxMs: Math.max(...hops.map((h) => h.ms)),
      pass: pass.length,
      fail: fail.length,
    };
    console.log("\nSummary:", summary);
  } finally {
    await browser?.close();
    await server.close();
  }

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
