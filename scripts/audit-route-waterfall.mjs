import { chromium, devices } from "playwright";
import { createServer } from "http";
import { readFileSync, existsSync, statSync, readdirSync, writeFileSync } from "fs";
import { gzipSync } from "zlib";
import { join, extname } from "path";

const root = join(process.cwd(), "dist");
const mime = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".geojson": "application/geo+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
  ".map": "application/json",
  ".gpx": "application/gpx+xml",
};
const server = createServer((req, res) => {
  let p = decodeURIComponent((req.url || "/").split("?")[0]);
  if (p.endsWith("/")) p += "index.html";
  const f = join(root, p.replace(/^\//, ""));
  if (!existsSync(f) || statSync(f).isDirectory()) {
    res.writeHead(404);
    res.end("x");
    return;
  }
  const body = readFileSync(f);
  res.writeHead(200, {
    "Content-Type": mime[extname(f)] || "application/octet-stream",
    "Content-Length": body.length,
  });
  res.end(body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const rows = [];
function add(rel) {
  const f = join(root, rel);
  if (!existsSync(f) || statSync(f).isDirectory()) return;
  const raw = readFileSync(f);
  rows.push({
    file: rel,
    rawKB: +(raw.length / 1024).toFixed(1),
    gzKB: +(gzipSync(raw).length / 1024).toFixed(1),
  });
}
const html = readFileSync(join(root, "route.html"), "utf8");
add("route.html");
for (const m of html.matchAll(/(?:src|href)="(\.\/[^"]+)"/g)) add(m[1].replace(/^\.\//, ""));
for (const d of [
  "data/stages.json",
  "data/geojson/stages-overview.geojson",
  "data/geojson/full-route.geojson",
  "data/accommodations.json",
  "sw.js",
]) {
  add(d);
}
for (const f of readdirSync(join(root, "assets"))) {
  if (/\.(js|css)$/.test(f) && !f.endsWith(".map")) add(`assets/${f}`);
}
for (const f of readdirSync(root)) {
  if (/^workbox-/.test(f) && f.endsWith(".js")) add(f);
}
rows.sort((a, b) => b.gzKB - a.gzKB);
console.log("=== ASSETS BY GZIP SIZE ===");
console.table(rows.filter((r) => r.gzKB >= 1).slice(0, 35));

const sw = readFileSync(join(root, "sw.js"), "utf8");
const urls = [...sw.matchAll(/url:\s*["']([^"']+)["']/g)].map((m) => m[1]);
let precacheRaw = 0;
let precacheGz = 0;
for (const u of [...new Set(urls)]) {
  const f = join(root, u.replace(/^\//, ""));
  if (existsSync(f) && statSync(f).isFile()) {
    const raw = readFileSync(f);
    precacheRaw += raw.length;
    precacheGz += gzipSync(raw).length;
  }
}
console.log({
  swPrecacheEntries: new Set(urls).size,
  precacheRawKB: +(precacheRaw / 1024).toFixed(1),
  precacheGzKB: +(precacheGz / 1024).toFixed(1),
  networkFirst: /NetworkFirst/.test(sw),
  networkTimeoutSeconds: /networkTimeoutSeconds/.test(sw),
  mapAppInPrecache: urls.some((u) => /map-app/.test(u)),
});

async function profile(label, { useSw = false } = {}) {
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const ctx = await browser.newContext({
    ...devices["Pixel 7"],
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const page = await ctx.newPage();
  if (!useSw) {
    await page.route(/\/sw\.js(\?|$)/, (r) => r.fulfill({ status: 404, body: "no" }));
    await page.route(/workbox-/, (r) => r.fulfill({ status: 404, body: "no" }));
  }
  // Stub only tiles/fonts so we measure OWN payload, but with Slow4G on local files
  await page.route(
    /fonts\.googleapis|fonts\.gstatic|arcgisonline|opentopomap|openfreemap|elevation-tiles|wikimedia|amazonaws\.com/,
    (r) => r.abort(),
  );
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: ((1.6 * 1024 * 1024) / 8) * 0.8,
    uploadThroughput: ((750 * 1024) / 8) * 0.8,
    connectionType: "cellular3g",
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });

  const reqs = [];
  page.on("response", async (res) => {
    try {
      const req = res.request();
      const url = res.url();
      const timing = req.timing();
      let size = Number(res.headers()["content-length"] || 0);
      if (!size) {
        const b = await res.body().catch(() => null);
        size = b ? b.length : 0;
      }
      reqs.push({
        url: url.replace(BASE, "").slice(0, 90),
        type: req.resourceType(),
        kb: +(size / 1024).toFixed(1),
        end: Math.round(timing.responseEnd),
      });
    } catch {
      /* ignore */
    }
  });

  const t0 = Date.now();
  await page.goto(`${BASE}/route.html`, { waitUntil: "commit", timeout: 120000 });
  let fcp = null;
  for (let i = 0; i < 100; i++) {
    try {
      fcp = await page.evaluate(
        () =>
          performance.getEntriesByType("paint").find((p) => p.name === "first-contentful-paint")
            ?.startTime || null,
      );
      if (fcp != null) break;
    } catch {
      /* nav */
    }
    await page.waitForTimeout(50);
  }
  const fcpWall = Date.now() - t0;

  const listMs = await page
    .waitForSelector("#stage-list[data-ready='1'] .stage-list__card", { timeout: 60000 })
    .then(async () => Date.now() - t0)
    .catch(() => null);
  const cards = await page.locator("#stage-list .stage-list__card").count();
  const h1 = await page.locator("h1").first().textContent();

  // When did map-app finish?
  const mapAppReq = reqs.find((r) => /map-app/.test(r.url));
  const overviewReq = reqs.find((r) => /stages-overview/.test(r.url));
  const routeJs = reqs.find((r) => /\/assets\/route-/.test(r.url));

  const localKb = reqs
    .filter((r) => r.url.startsWith("/") || r.url.startsWith("./") || !/^https?:/.test(r.url))
    .reduce((s, r) => s + r.kb, 0);

  const summary = {
    label,
    fcp: fcp != null ? Math.round(fcp) : null,
    fcpWall,
    stageListVisibleMs: listMs,
    cards,
    h1: (h1 || "").trim().slice(0, 40),
    localTransferKB: +localKb.toFixed(1),
    mapAppEnd: mapAppReq?.end ?? null,
    mapAppKB: mapAppReq?.kb ?? null,
    overviewEnd: overviewReq?.end ?? null,
    overviewKB: overviewReq?.kb ?? null,
    routeJsEnd: routeJs?.end ?? null,
    routeJsKB: routeJs?.kb ?? null,
  };
  console.log(`\n=== ${label} ===`);
  console.log(summary);
  console.log("waterfall (local, by end ms):");
  console.table(
    reqs
      .filter((r) => !/^https?:/.test(r.url) && r.kb >= 0.5)
      .sort((a, b) => a.end - b.end)
      .slice(0, 40),
  );

  await browser.close();
  return { summary, reqs };
}

const noSw = await profile("route Slow4G no-SW");
// With SW cold install
const withSw = await profile("route Slow4G with-SW", { useSw: true });

writeFileSync(
  "/opt/cursor/artifacts/route-waterfall.json",
  JSON.stringify({ noSw: noSw.summary, withSw: withSw.summary, assets: rows.slice(0, 25) }, null, 2),
);
server.close();
