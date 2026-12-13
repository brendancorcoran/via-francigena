#!/usr/bin/env node
/**
 * Live-site performance audit for intermittent Android Chrome stalls.
 * Profiles https://brendancorcoran.github.io/via-francigena/ with Pixel 7
 * emulation, CPU throttle, and real third-party network (fonts/tiles/glyphs).
 */
import { chromium, devices } from "playwright";
import { writeFileSync, mkdirSync } from "node:fs";

const BASE = process.env.VF_LIVE || "https://brendancorcoran.github.io/via-francigena";
const OUT = "/opt/cursor/artifacts";
mkdirSync(OUT, { recursive: true });

const pixel = devices["Pixel 7"];

function isExternal(url) {
  return /arcgisonline\.com|opentopomap\.org|openfreemap\.org|fonts\.googleapis\.com|fonts\.gstatic\.com|elevation-tiles|amazonaws\.com|wikimedia\.org/i.test(
    url,
  );
}

async function profile() {
  const browser = await chromium.launch({
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({
    ...pixel,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    userAgent: pixel.userAgent.replace("Chrome/", "Chrome/131."),
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Performance.enable");
  // Mild CPU throttle only — Brendan has good WiFi; do NOT throttle network.
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  const findings = {
    base: BASE,
    runs: [],
    slowExternal: [],
    longTasks: [],
    swEvents: [],
    navTimings: [],
  };

  page.on("console", (msg) => {
    const t = msg.text();
    if (/service.?worker|workbox|Failed|error|timeout/i.test(t)) {
      findings.swEvents.push({ type: "console", text: t.slice(0, 300) });
    }
  });

  const reqMeta = new Map();
  page.on("request", (req) => {
    reqMeta.set(req.url(), { start: Date.now(), resourceType: req.resourceType() });
  });
  page.on("response", async (res) => {
    const url = res.url();
    const meta = reqMeta.get(url);
    const ms = meta ? Date.now() - meta.start : null;
    if (ms != null && ms >= 2000) {
      findings.slowExternal.push({
        url: url.slice(0, 180),
        ms,
        status: res.status(),
        type: meta?.resourceType,
        external: isExternal(url),
      });
    }
  });
  page.on("requestfailed", (req) => {
    const url = req.url();
    const meta = reqMeta.get(url);
    findings.slowExternal.push({
      url: url.slice(0, 180),
      ms: meta ? Date.now() - meta.start : null,
      status: "FAILED",
      failure: req.failure()?.errorText,
      type: req.resourceType(),
      external: isExternal(url),
    });
  });

  async function measurePage(path, label) {
    const run = { label, path, timings: {}, resources: [], longTasks: [], errors: [] };
    const t0 = Date.now();
    try {
      await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded", timeout: 60000 });
      run.timings.domcontentloaded = Date.now() - t0;

      // Inject long-task observer
      await page.evaluate(() => {
        window.__vfLongTasks = [];
        try {
          const ob = new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              window.__vfLongTasks.push({ name: e.name, duration: e.duration, start: e.startTime });
            }
          });
          ob.observe({ type: "longtask", buffered: true });
        } catch (_) {}
      });

      // Wait for key content
      const readySel =
        path.includes("route")
          ? "#stage-list [data-ready], #stage-list li, #stage-list .stage-list__card"
          : path.includes("stage")
            ? "#stage-content:not(.is-loading)"
            : path.includes("planner")
              ? "#chapter-grid button, h1"
              : "h1";
      await page.waitForSelector(readySel, { timeout: 30000 }).catch((e) => {
        run.errors.push(`readySel: ${e.message}`);
      });
      run.timings.contentReady = Date.now() - t0;

      // Collect paint metrics
      const paints = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        const paint = Object.fromEntries(
          performance.getEntriesByType("paint").map((p) => [p.name, Math.round(p.startTime)]),
        );
        const resources = performance
          .getEntriesByType("resource")
          .filter((r) => r.duration >= 1500)
          .map((r) => ({
            name: String(r.name).slice(0, 160),
            duration: Math.round(r.duration),
            transferSize: r.transferSize,
            initiatorType: r.initiatorType,
            ttfb: Math.round(r.responseStart - r.requestStart),
          }))
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 25);
        const sw = navigator.serviceWorker?.controller?.scriptURL || null;
        return {
          paint,
          nav: nav
            ? {
                domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
                loadEvent: Math.round(nav.loadEventEnd),
                responseStart: Math.round(nav.responseStart),
                transferSize: nav.transferSize,
              }
            : null,
          resources,
          sw,
          readyState: document.readyState,
        };
      });
      Object.assign(run.timings, paints.paint, paints.nav || {});
      run.resources = paints.resources;
      run.sw = paints.sw;

      // Settle briefly then sample long tasks + pending
      await page.waitForTimeout(2500);
      const after = await page.evaluate(() => ({
        longTasks: (window.__vfLongTasks || [])
          .filter((t) => t.duration >= 50)
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 20),
        pendingImages: [...document.images].filter((i) => !i.complete).length,
        mapCanvas: !!document.querySelector(".maplibregl-canvas"),
        stayCards: document.querySelectorAll(".stay-card").length,
        stageCards: document.querySelectorAll(".stage-list__card").length,
        heroSrc: document.querySelector("#stage-photo img")?.currentSrc || null,
        heroComplete: document.querySelector("#stage-photo img")?.complete ?? null,
        mapLoading: document.querySelector(".map-loading:not([hidden])")?.textContent?.trim() || null,
      }));
      run.longTasks = after.longTasks;
      run.ui = after;
      run.timings.totalProbe = Date.now() - t0;
    } catch (err) {
      run.errors.push(String(err));
      run.timings.failedAt = Date.now() - t0;
    }
    findings.runs.push(run);
    return run;
  }

  async function measureNavClick(fromPath, clickSel, expectPath, label) {
    const run = {
      label,
      fromPath,
      clickSel,
      expectPath,
      clickToCommitMs: null,
      clickToDclMs: null,
      clickToContentMs: null,
      errors: [],
    };
    try {
      await page.goto(`${BASE}${fromPath}`, { waitUntil: "domcontentloaded", timeout: 60000 });
      if (fromPath.includes("route")) {
        await page.waitForSelector("#stage-list .stage-list__card, #stage-list li", {
          timeout: 30000,
        });
        // Let MapLibre start requesting tiles (connection pressure)
        await page.waitForTimeout(3500);
      } else {
        await page.waitForTimeout(1500);
      }

      // Open hamburger if needed
      const toggle = page.locator("#nav-toggle");
      if (await toggle.isVisible()) {
        await toggle.click();
        await page.waitForTimeout(200);
      }

      const tClick = Date.now();
      const navPromise = page
        .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 45000 })
        .then(() => Date.now() - tClick)
        .catch((e) => {
          run.errors.push(`nav: ${e.message}`);
          return null;
        });

      await page.locator(clickSel).first().click({ timeout: 10000 });
      run.clickToCommitMs = await navPromise;

      if (run.clickToCommitMs != null) {
        run.landed = page.url();
        const ready =
          expectPath.includes("planner")
            ? "h1, #chapter-grid"
            : expectPath.includes("stage")
              ? "#stage-content:not(.is-loading), #stage-title"
              : "h1";
        const t2 = Date.now();
        await page.waitForSelector(ready, { timeout: 30000 }).catch((e) => {
          run.errors.push(`content: ${e.message}`);
        });
        run.clickToContentMs = Date.now() - tClick;
        run.contentWaitMs = Date.now() - t2;
      }
    } catch (err) {
      run.errors.push(String(err));
    }
    findings.navTimings.push(run);
    return run;
  }

  async function measureRepeatedClicks() {
    const run = { label: "route-card-clicks", clicks: [], errors: [] };
    try {
      await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForSelector("#stage-list .stage-list__card", { timeout: 30000 });
      await page.waitForTimeout(2000);

      const cards = page.locator("#stage-list .stage-list__card [data-map-focus], #stage-list .stage-list__card");
      const n = Math.min(6, await cards.count());
      for (let i = 0; i < n; i++) {
        const t0 = Date.now();
        await cards.nth(i).click({ timeout: 10000 }).catch((e) => {
          run.errors.push(`click ${i}: ${e.message}`);
        });
        // Wait until map loading overlay hides or 15s
        await page
          .waitForFunction(
            () => {
              const el = document.querySelector("#map-loading");
              return !el || el.hidden || el.classList.contains("is-done");
            },
            { timeout: 15000 },
          )
          .catch(() => {});
        const ms = Date.now() - t0;
        run.clicks.push({ i, ms });
        await page.waitForTimeout(400);
      }
    } catch (err) {
      run.errors.push(String(err));
    }
    findings.navTimings.push(run);
    return run;
  }

  console.log("=== Cold page loads (real network, 4× CPU) ===");
  for (const [path, label] of [
    ["/index.html", "home-cold"],
    ["/route.html", "route-cold"],
    ["/stage.html?id=9", "stage9-cold"],
    ["/stage.html?id=42", "stage42-cold"],
    ["/planner.html", "planner-cold"],
    ["/join.html", "join-cold"],
  ]) {
    // Fresh context-ish: clear cache between colds via CDP
    await cdp.send("Network.clearBrowserCache").catch(() => {});
    const r = await measurePage(path, label);
    console.log(
      `${label}: dcl=${r.timings.domcontentloaded}ms content=${r.timings.contentReady}ms fcp=${r.timings["first-contentful-paint"]} longTasks=${r.longTasks?.length || 0} slowRes=${r.resources?.length || 0}`,
    );
    if (r.ui) console.log("  ui", JSON.stringify(r.ui));
    if (r.errors?.length) console.log("  errors", r.errors);
  }

  console.log("\n=== Navigation clicks (map page → other) ===");
  for (const spec of [
    {
      from: "/route.html",
      sel: '#site-nav a[data-page="planner"]',
      expect: "/planner.html",
      label: "route→planner via hamburger",
    },
    {
      from: "/route.html",
      sel: '#site-nav a[data-page="home"]',
      expect: "/index.html",
      label: "route→home via hamburger",
    },
    {
      from: "/stage.html?id=9",
      sel: '#site-nav a[data-page="route"]',
      expect: "/route.html",
      label: "stage9→route via hamburger",
    },
    {
      from: "/route.html",
      sel: '#stage-list .stage-list__card a.stage-list__open',
      expect: "/stage.html",
      label: "route→stage via View stage",
    },
  ]) {
    const r = await measureNavClick(spec.from, spec.sel, spec.expect, spec.label);
    console.log(
      `${r.label}: click→dcl=${r.clickToCommitMs}ms click→content=${r.clickToContentMs}ms errors=${r.errors.length}`,
    );
  }

  console.log("\n=== Repeated On-map clicks ===");
  const clicks = await measureRepeatedClicks();
  console.log(JSON.stringify(clicks.clicks));

  // Summarize slowest externals
  findings.slowExternal.sort((a, b) => (b.ms || 0) - (a.ms || 0));
  const topSlow = findings.slowExternal.slice(0, 40);
  console.log("\n=== Top slow/failed requests (≥2s) ===");
  for (const s of topSlow.slice(0, 20)) {
    console.log(`${s.ms}ms ${s.status} ${s.type} ${s.url}`);
  }

  const outPath = `${OUT}/live-perf-audit.json`;
  writeFileSync(outPath, JSON.stringify(findings, null, 2));
  console.log(`\nWrote ${outPath}`);

  await browser.close();
}

profile().catch((e) => {
  console.error(e);
  process.exit(1);
});
