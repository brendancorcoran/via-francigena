#!/usr/bin/env node
/**
 * Mobile Slow-4G cold + SW-refresh timings for index.html and stage.html.
 * Usage: node scripts/profile-mobile-load.mjs [label]
 */
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, extname } from "node:path";
import { chromium, devices } from "playwright";

const root = join(process.cwd(), "dist");
const label = process.argv[2] || "run";
const outDir = "/opt/cursor/artifacts";
mkdirSync(outDir, { recursive: true });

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
const { port } = server.address();
const BASE = `http://127.0.0.1:${port}`;

const pixel = devices["Pixel 7"];
const browser = await chromium.launch({ args: ["--no-sandbox"] });

async function measure(path, { warmSw = false } = {}) {
  const context = await browser.newContext({
    ...pixel,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: ((1.6 * 1024 * 1024) / 8) * 0.8, // ~1.6 Mbps Slow 4G-ish
    uploadThroughput: ((750 * 1024) / 8) * 0.8,
    connectionType: "cellular3g",
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  let transfer = 0;
  const blockedHosts = [];
  page.on("response", async (res) => {
    try {
      const url = res.url();
      const headers = res.headers();
      const len = Number(headers["content-length"] || 0);
      if (len) transfer += len;
      else {
        const buf = await res.body().catch(() => null);
        if (buf) transfer += buf.length;
      }
      if (/fonts\.googleapis|fonts\.gstatic|arcgisonline|opentopomap|openfreemap/.test(url)) {
        blockedHosts.push({ url: url.slice(0, 120), status: res.status(), ms: 0 });
      }
    } catch {
      /* ignore */
    }
  });

  if (warmSw) {
    // Install SW on a prior navigation, then refresh.
    await page.goto(`${BASE}${path}`, { waitUntil: "load", timeout: 120000 });
    await page.waitForTimeout(2500);
    transfer = 0;
    await page.reload({ waitUntil: "load", timeout: 120000 });
  } else {
    await page.goto(`${BASE}${path}`, { waitUntil: "load", timeout: 120000 });
  }

  await page.waitForTimeout(800);
  const metrics = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const paints = performance.getEntriesByType("paint");
    const fcp = paints.find((p) => p.name === "first-contentful-paint")?.startTime || null;
    let lcp = null;
    const lcpEntries = performance.getEntriesByType("largest-contentful-paint");
    if (lcpEntries.length) lcp = lcpEntries[lcpEntries.length - 1].startTime;
    return {
      domContentLoaded: nav ? nav.domContentLoadedEventEnd : null,
      load: nav ? nav.loadEventEnd : null,
      responseStart: nav ? nav.responseStart : null,
      fcp,
      lcp,
      transferSizeNav: nav ? nav.transferSize : null,
    };
  });

  // Best-effort LCP via PerformanceObserver buffer
  const lcpPo = await page.evaluate(() => {
    return new Promise((resolve) => {
      let last = null;
      try {
        const obs = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          if (entries.length) last = entries[entries.length - 1].startTime;
        });
        obs.observe({ type: "largest-contentful-paint", buffered: true });
        setTimeout(() => {
          obs.disconnect();
          resolve(last);
        }, 50);
      } catch {
        resolve(null);
      }
    });
  });

  await context.close();
  return {
    path,
    mode: warmSw ? "sw-refresh" : "cold",
    ...metrics,
    lcp: lcpPo ?? metrics.lcp,
    transferBytes: transfer,
    externalHits: blockedHosts.length,
  };
}

const targets = ["/index.html", "/stage.html?id=2", "/stage.html?id=19"];
const results = [];
for (const path of targets) {
  results.push(await measure(path, { warmSw: false }));
  results.push(await measure(path, { warmSw: true }));
}

const out = { label, generated: new Date().toISOString(), results };
const outPath = join(outDir, `mobile-load-${label}.json`);
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
console.log(`wrote ${outPath}`);

await browser.close();
server.close();
