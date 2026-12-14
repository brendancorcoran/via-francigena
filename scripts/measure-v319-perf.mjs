#!/usr/bin/env node
/**
 * Before/after-style measurements for v3.19 content-shell runtime.
 * Writes /opt/cursor/artifacts/v319-perf-measurements.json
 */
import { chromium, devices } from "playwright";
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, extname } from "node:path";

const root = join(process.cwd(), "dist");
const OUT = "/opt/cursor/artifacts";
mkdirSync(OUT, { recursive: true });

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
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
  ".txt": "text/plain",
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
  res.writeHead(200, { "Content-Type": mime[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const pixel = devices["Pixel 7"];
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const results = { label: "v3.19 content-shell", base: BASE, runs: [] };

async function run(name, fn) {
  const context = await browser.newContext({
    ...pixel,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    serviceWorkers: "allow",
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  // Stall tiles (good-WiFi CDN flake simulation) — content must stay snappy.
  await page.route(/arcgisonline\.com|opentopomap\.org|openfreemap\.org/, async (route) => {
    await new Promise((r) => setTimeout(r, 10000));
    await route.abort("timedout");
  });
  try {
    const out = await fn(page);
    results.runs.push({ name, ...out });
    console.log(name, JSON.stringify(out));
  } finally {
    await context.close();
  }
}

await run("cold-stage-9", async (page) => {
  const t0 = Date.now();
  await page.goto(`${BASE}/stage.html?id=9`, { waitUntil: "domcontentloaded" });
  const titleAt = await page.waitForSelector("#stage-title").then(() => Date.now() - t0);
  const staysAt = await page.waitForSelector("#stage-stay .stay-card").then(() => Date.now() - t0);
  const heroAt = await page.waitForSelector("#stage-photo img").then(() => Date.now() - t0);
  const googleFonts = await page.evaluate(() =>
    [...performance.getEntriesByType("resource")].some((r) =>
      /fonts\.googleapis|fonts\.gstatic/i.test(r.name),
    ),
  );
  const sw = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL || null);
  return { titleAt, staysAt, heroAt, googleFonts, sw };
});

await run("cold-route", async (page) => {
  const t0 = Date.now();
  await page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded" });
  const cardsAt = await page
    .waitForSelector("#stage-list .stage-list__card")
    .then(() => Date.now() - t0);
  return { cardsAt };
});

await run("multi-click-site-journey", async (page) => {
  const hops = [];
  async function hop(label, action, ready) {
    const t0 = Date.now();
    await action();
    await ready();
    hops.push({ label, ms: Date.now() - t0 });
  }
  async function openNav(pageId) {
    const toggle = page.locator("#nav-toggle");
    if (await toggle.isVisible()) {
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
      await page.waitForTimeout(60);
    }
    await page.click(`#site-nav a[data-page="${pageId}"]`);
  }

  await hop(
    "cold-home",
    () => page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" }),
    () => page.waitForSelector("h1"),
  );
  await hop(
    "home→route",
    () => openNav("route"),
    () => page.waitForSelector("#stage-list .stage-list__card"),
  );
  await page.waitForSelector("#map .maplibregl-canvas", { timeout: 15000 }).catch(() => null);
  await page.waitForTimeout(500);

  for (const region of ["switzerland", "tuscany"]) {
    await hop(
      `region-${region}`,
      () => page.click(`#region-pills button[data-region="${region}"]`),
      () => page.waitForSelector("#stage-list .stage-list__card"),
    );
  }

  // Same region pill ×6
  for (let i = 0; i < 6; i++) {
    await hop(
      `same-region-ch-${i + 1}`,
      () => page.click('#region-pills button[data-region="switzerland"]'),
      () => page.waitForSelector("#stage-list .stage-list__card"),
    );
  }

  const mapBtns = page.locator("#stage-list .stage-list__card [data-map-focus]");
  const n = Math.min(6, await mapBtns.count());
  const waitMapIdle = () =>
    page
      .waitForFunction(() => {
        const el = document.querySelector("#map-loading");
        return !el || el.hidden || el.classList.contains("is-done");
      }, { timeout: 8000 })
      .catch(() => {});
  for (let i = 0; i < n; i++) {
    await hop(`on-map-${i + 1}`, () => mapBtns.nth(i).click(), waitMapIdle);
  }
  // Same On-map card ×8
  for (let i = 0; i < 8; i++) {
    await hop(`same-on-map-${i + 1}`, () => mapBtns.nth(0).click(), waitMapIdle);
  }

  // Same Fairphone hamburger path ×6
  for (let i = 0; i < 6; i++) {
    await hop(
      `same-to-planner-${i + 1}`,
      () => openNav("planner"),
      () => page.waitForSelector("#region-pills, h1"),
    );
    await hop(
      `same-to-route-${i + 1}`,
      () => openNav("route"),
      () => page.waitForSelector("#stage-list .stage-list__card"),
    );
    await page.waitForTimeout(200);
  }

  await hop(
    "view-stage",
    () => page.click("#stage-list .stage-list__card a.stage-list__open"),
    () => page.waitForSelector("#stage-title"),
  );
  await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty").catch(() => null);

  const filters = page.locator("#stay-filters button[data-filter]");
  const fN = Math.min(3, await filters.count());
  for (let i = 0; i < fN; i++) {
    await hop(`filter-${i}`, () => filters.nth(i).click(), async () => page.waitForTimeout(80));
  }
  if (fN > 0) {
    for (let i = 0; i < 6; i++) {
      await hop(`same-filter-${i + 1}`, () => filters.nth(0).click(), async () => page.waitForTimeout(60));
    }
  }

  // Same stage URL ×4 each
  for (const id of ["9", "42"]) {
    for (let i = 0; i < 4; i++) {
      await hop(
        `same-stage-${id}-${i + 1}`,
        () => page.goto(`${BASE}/stage.html?id=${id}`, { waitUntil: "domcontentloaded" }),
        async () => {
          await page.waitForSelector("#stage-title");
          await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty");
        },
      );
    }
  }

  // Same View stage link ×5
  for (let i = 0; i < 5; i++) {
    await hop(
      `same-view-stage-setup-${i + 1}`,
      () => openNav("route"),
      () => page.waitForSelector("#stage-list .stage-list__card a.stage-list__open"),
    );
    await hop(
      `same-view-stage-${i + 1}`,
      () => page.click("#stage-list .stage-list__card a.stage-list__open"),
      () => page.waitForSelector("#stage-title"),
    );
  }

  const maxMs = Math.max(...hops.map((h) => h.ms));
  const avgMs = Math.round(hops.reduce((s, h) => s + h.ms, 0) / hops.length);
  return {
    hops: hops.length,
    maxMs,
    avgMs,
    over3s: hops.filter((h) => h.ms >= 3000).map((h) => `${h.label}:${h.ms}`),
    over10s: hops.filter((h) => h.ms >= 10000).map((h) => `${h.label}:${h.ms}`),
    slowest: hops
      .slice()
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 5),
  };
});

await run("hostile-leftover-cache-purge", async (page) => {
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
  await page.evaluate(async () => {
    await caches.open("workbox-precache-v2-fake");
    await caches.open("vf-html-fake");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const state = await page.evaluate(async () => ({
    regs: (await navigator.serviceWorker.getRegistrations()).length,
    keys: await caches.keys(),
    controller: navigator.serviceWorker.controller?.scriptURL || null,
  }));
  return state;
});

const path = join(OUT, "v319-perf-measurements.json");
writeFileSync(path, JSON.stringify(results, null, 2));
console.log("Wrote", path);
await browser.close();
server.close();
