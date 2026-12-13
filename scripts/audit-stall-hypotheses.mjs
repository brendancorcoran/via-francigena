#!/usr/bin/env node
/**
 * Reproduce intermittent stall hypotheses:
 * A) SW cleanup re-register thrashing on every navigation
 * B) MapLibre tile storm + navigate-away without map.destroy
 * C) Residual Workbox NetworkFirst with long network timeout
 * D) Main-thread blocked by maplibre parse while click pending
 */
import { chromium, devices } from "playwright";
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, extname } from "node:path";
import { spawnSync } from "node:child_process";

const root = join(process.cwd(), "dist");
const OUT = "/opt/cursor/artifacts";
mkdirSync(OUT, { recursive: true });

if (!existsSync(join(root, "index.html"))) {
  console.log("Building…");
  const r = spawnSync("npm", ["run", "build"], { cwd: process.cwd(), stdio: "inherit", env: { ...process.env, VF_BASE: "./" } });
  if (r.status !== 0) process.exit(r.status || 1);
}

const mime = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".geojson": "application/geo+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
  ".txt": "text/plain",
  ".pbf": "application/x-protobuf",
};

const server = createServer((req, res) => {
  let p = decodeURIComponent((req.url || "/").split("?")[0]);
  if (p.endsWith("/")) p += "index.html";
  const file = join(root, p.replace(/^\//, ""));
  if (!existsSync(file) || statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end("missing");
    return;
  }
  res.writeWrite = undefined;
  res.writeHead(200, {
    "Content-Type": mime[extname(file)] || "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const BASE = `http://127.0.0.1:${port}`;
console.log("Serving", BASE);

const pixel = devices["Pixel 7"];
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
const findings = { hypotheses: [] };

async function withPage(fn) {
  const context = await browser.newContext({
    ...pixel,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    serviceWorkers: "allow",
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
  try {
    return await fn(page, context, cdp);
  } finally {
    await context.close();
  }
}

// --- Hypothesis A: SW register thrashing ---
{
  const result = await withPage(async (page) => {
    const swOps = [];
    await page.addInitScript(() => {
      const orig = navigator.serviceWorker.register.bind(navigator.serviceWorker);
      navigator.serviceWorker.register = async (...args) => {
        const t0 = performance.now();
        performance.mark("sw-register-start");
        try {
          const reg = await orig(...args);
          const ms = performance.now() - t0;
          window.__swRegisterTimings = window.__swRegisterTimings || [];
          window.__swRegisterTimings.push({ ms, url: String(args[0]) });
          return reg;
        } catch (e) {
          window.__swRegisterTimings = window.__swRegisterTimings || [];
          window.__swRegisterTimings.push({ ms: performance.now() - t0, error: String(e) });
          throw e;
        }
      };
    });

    const navTimes = [];
    for (let i = 0; i < 8; i++) {
      const paths = ["/route.html", "/planner.html", "/stage.html?id=9", "/index.html"];
      const path = paths[i % paths.length];
      const t0 = Date.now();
      await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(400);
      const timings = await page.evaluate(() => window.__swRegisterTimings || []);
      navTimes.push({ path, dcl: Date.now() - t0, swRegisters: timings.slice() });
      await page.evaluate(() => {
        window.__swRegisterTimings = [];
      });
    }
    return navTimes;
  });
  findings.hypotheses.push({ id: "A_sw_register_thrash", navTimes: result });
  console.log("A SW thrash:", JSON.stringify(result, null, 2));
}

// --- Hypothesis B: tile storm then navigate (with delayed Esri) ---
{
  const result = await withPage(async (page) => {
    // Delay ArcGIS tiles by 8s to saturate pending requests like flaky mobile CDN
    await page.route(/arcgisonline\.com|openfreemap\.org|opentopomap\.org/, async (route) => {
      await new Promise((r) => setTimeout(r, 8000));
      await route.abort("timedout");
    });

    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("#stage-list .stage-list__card", { timeout: 20000 });
    // Let map start + fire many tile requests
    await page.waitForTimeout(1500);

    // Count inflight
    const pendingBefore = await page.evaluate(() => performance.getEntriesByType("resource").length);

    // Click planner in hamburger while tiles are pending/hanging
    await page.click("#nav-toggle");
    const tClick = Date.now();
    const navP = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 45000 });
    await page.click('#site-nav a[data-page="planner"]');
    await navP;
    const clickToDcl = Date.now() - tClick;

    // Also measure stage deep nav under tile stall
    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector("#stage-list .stage-list__card", { timeout: 20000 });
    await page.waitForTimeout(1200);
    const t2 = Date.now();
    const nav2 = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 45000 });
    await page.click("#stage-list .stage-list__card a.stage-list__open");
    await nav2;
    const stageNav = Date.now() - t2;

    // Stage content under stalled tiles
    const stageUi = await page.evaluate(async () => {
      const start = performance.now();
      await new Promise((r) => {
        const done = () => r();
        if (document.querySelector("#stage-content:not(.is-loading)")) done();
        else {
          const ob = new MutationObserver(() => {
            if (document.querySelector("#stage-content:not(.is-loading)")) {
              ob.disconnect();
              done();
            }
          });
          ob.observe(document.documentElement, { childList: true, subtree: true });
          setTimeout(done, 15000);
        }
      });
      const hero = document.querySelector("#stage-photo img");
      const stays = document.querySelectorAll(".stay-card").length;
      const mapLoad = document.querySelector(".map-loading:not([hidden])");
      return {
        contentMs: Math.round(performance.now() - start),
        heroComplete: hero?.complete ?? null,
        stayCards: stays,
        mapLoadingVisible: Boolean(mapLoad && !mapLoad.classList.contains("is-done")),
      };
    });

    return { pendingBefore, clickToDcl, stageNav, stageUi };
  });
  findings.hypotheses.push({ id: "B_tile_storm_navigate", ...result });
  console.log("B tile storm:", JSON.stringify(result, null, 2));
}

// --- Hypothesis C: install a fake NetworkFirst SW with 10s timeout, then visit ---
{
  const result = await withPage(async (page, context) => {
    // First install a hostile SW that delays all fetches by 10s
    await page.goto(`${BASE}/index.html`);
    await page.evaluate(async () => {
      const swCode = `
        self.addEventListener('install', e => self.skipWaiting());
        self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', event => {
          event.respondWith((async () => {
            await new Promise(r => setTimeout(r, 10000));
            return fetch(event.request);
          })());
        });
      `;
      const blob = new Blob([swCode], { type: "text/javascript" });
      const url = URL.createObjectURL(blob);
      // blob SW may fail — use inline via cache workaround
    });

    // Serve hostile SW from same origin via route
    await page.route("**/hostile-sw.js", async (route) => {
      await route.fulfill({
        contentType: "application/javascript",
        body: `
          self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(Promise.resolve()); });
          self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });
          self.addEventListener('fetch', event => {
            const u = event.request.url;
            // Delay HTML and JSON like a stuck NetworkFirst
            if (/\\.html(\\?|$)/.test(u) || /stages\\.json|accommodations/.test(u) || /stage-\\d/.test(u)) {
              event.respondWith((async () => {
                await new Promise(r => setTimeout(r, 10000));
                return fetch(event.request);
              })());
              return;
            }
            event.respondWith(fetch(event.request));
          });
        `,
      });
    });

    await page.goto(`${BASE}/index.html`);
    const regOk = await page.evaluate(async () => {
      try {
        const reg = await navigator.serviceWorker.register("./hostile-sw.js", { scope: "./" });
        await navigator.serviceWorker.ready;
        return Boolean(reg.active || reg.waiting || reg.installing);
      } catch (e) {
        return String(e);
      }
    });

    // Reload so hostile SW controls
    await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    const controlled = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL || null);

    // Now navigate to stage — should be ~10s if SW delays
    const t0 = Date.now();
    await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded", timeout: 60000 }).catch((e) => e.message);
    const dcl = Date.now() - t0;
    const ui = await page.evaluate(() => ({
      title: document.querySelector("#stage-title")?.textContent || null,
      heroComplete: document.querySelector("#stage-photo img")?.complete ?? null,
      stays: document.querySelectorAll(".stay-card").length,
      sw: navigator.serviceWorker.controller?.scriptURL || null,
    }));

    // Visit again — site's cleanup SW should try to replace hostile SW
    const t1 = Date.now();
    await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: 60000 }).catch((e) => e.message);
    await page.waitForTimeout(2000);
    const afterCleanup = {
      dcl: Date.now() - t1,
      sw: await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL || null),
      regs: await page.evaluate(async () =>
        (await navigator.serviceWorker.getRegistrations()).map((r) => ({
          active: r.active?.scriptURL,
          waiting: r.waiting?.scriptURL,
          installing: r.installing?.scriptURL,
        })),
      ),
    };

    return { regOk, controlled, hostileStageDcl: dcl, ui, afterCleanup };
  });
  findings.hypotheses.push({ id: "C_hostile_sw_10s", ...result });
  console.log("C hostile SW:", JSON.stringify(result, null, 2));
}

// --- Hypothesis D: click delay while maplibre parses (main thread) ---
{
  const result = await withPage(async (page) => {
    await page.goto(`${BASE}/route.html`, { waitUntil: "commit", timeout: 30000 });
    // Immediately try to open nav and click while JS still evaluating
    const t0 = Date.now();
    let clickDelay = null;
    try {
      await page.waitForSelector("#nav-toggle", { timeout: 10000 });
      await page.click("#nav-toggle", { timeout: 10000 });
      const tClick = Date.now();
      // measure time until click handler runs via forcing the link click
      await page.click('#site-nav a[data-page="planner"]', { timeout: 20000 });
      clickDelay = Date.now() - tClick;
      await page.waitForURL(/planner/, { timeout: 20000 });
    } catch (e) {
      return { error: String(e), total: Date.now() - t0 };
    }
    return { clickDelay, total: Date.now() - t0, landed: page.url() };
  });
  findings.hypotheses.push({ id: "D_click_during_boot", ...result });
  console.log("D click during boot:", JSON.stringify(result, null, 2));
}

writeFileSync(join(OUT, "stall-hypotheses.json"), JSON.stringify(findings, null, 2));
console.log("Wrote", join(OUT, "stall-hypotheses.json"));
await browser.close();
server.close();
