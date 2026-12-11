#!/usr/bin/env node
import { createServer } from "node:http";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const root = join(fileURLToPath(new URL("..", import.meta.url)), "dist");
const outDir = "/opt/cursor/artifacts";
const botDir = "/cursor/stores/bot/vf-review";
mkdirSync(outDir, { recursive: true });
mkdirSync(botDir, { recursive: true });

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".geojson": "application/geo+json",
  ".gpx": "application/gpx+xml",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
  ".md": "text/plain",
};

function serveDist(port = 4173) {
  const server = createServer((req, res) => {
    let path = decodeURIComponent((req.url || "/").split("?")[0]);
    if (path.endsWith("/")) path += "index.html";
    const file = join(root, path.replace(/^\//, ""));
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": mime[extname(file)] || "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

async function checkOverflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      overflow: doc.scrollWidth > doc.clientWidth + 1,
    };
  });
}

async function checkPage(browser, url, name, viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const consoleErrors = [];
  const failedRequests = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  page.on("requestfailed", (req) => {
    const u = req.url();
    if (/tile|opentopomap|arcgisonline|fontsource|jsdelivr|terrarium|amazonaws|cartocdn|demotiles/i.test(u))
      return;
    failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
  });

  await page.goto(url, { waitUntil: "networkidle", timeout: 90000 });
  await page.waitForTimeout(3200);

  // Open mobile sheet if toggle present
  const toggle = page.locator("#sheet-toggle");
  if ((await toggle.count()) && viewport.width < 960) {
    try {
      await toggle.click({ timeout: 1000 });
      await page.waitForTimeout(400);
    } catch {
      /* ignore */
    }
  }

  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const overflow = await checkOverflow(page);
  const shot = join(outDir, `${name}.png`);
  await page.screenshot({
    path: shot,
    fullPage: /home|join|planner|chapter|journey-home/i.test(name),
  });
  copyFileSync(shot, join(botDir, `${name}.png`));

  await context.close();
  return {
    name,
    url,
    viewport,
    consoleErrors,
    failedRequests,
    overflow,
    axeViolations: axe.violations
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
    screenshot: shot,
  };
}

const pages = [
  // Concept 1 Editorial
  ["index.html", "c1-home-desktop", { width: 1440, height: 900 }],
  ["index.html", "c1-home-mobile", { width: 390, height: 844 }],
  ["route.html", "c1-route-desktop", { width: 1440, height: 900 }],
  ["route.html", "c1-route-mobile", { width: 390, height: 844 }],
  ["stage.html?id=5", "c1-stage5-desktop", { width: 1440, height: 900 }],
  ["stage.html?id=5", "c1-stage5-mobile", { width: 390, height: 844 }],
  // Concept 2 Alpine
  ["alpine/index.html", "c2-home-desktop", { width: 1440, height: 900 }],
  ["alpine/index.html", "c2-home-mobile", { width: 390, height: 844 }],
  ["alpine/route.html", "c2-route-desktop", { width: 1440, height: 900 }],
  ["alpine/route.html", "c2-route-mobile", { width: 390, height: 844 }],
  ["alpine/stage.html?id=5", "c2-stage5-desktop", { width: 1440, height: 900 }],
  ["alpine/stage.html?id=5", "c2-stage5-mobile", { width: 390, height: 844 }],
  // Concept 3 Journey
  ["journey/index.html", "c3-home-desktop", { width: 1440, height: 900 }],
  ["journey/index.html", "c3-home-mobile", { width: 390, height: 844 }],
  ["journey/route.html", "c3-chapters-desktop", { width: 1440, height: 900 }],
  ["journey/route.html", "c3-chapters-mobile", { width: 390, height: 844 }],
  ["journey/planner.html", "c3-planner-desktop", { width: 1440, height: 900 }],
  ["journey/planner.html", "c3-planner-mobile", { width: 390, height: 844 }],
  ["journey/stage.html?id=5", "c3-stage5-desktop", { width: 1440, height: 900 }],
  // Overflow probe 360
  ["route.html", "c1-route-360", { width: 360, height: 800 }],
  ["alpine/route.html", "c2-route-360", { width: 360, height: 800 }],
  ["journey/planner.html", "c3-planner-360", { width: 360, height: 800 }],
];

const server = await serveDist(4173);
const browser = await chromium.launch({ headless: true });
const base = "http://127.0.0.1:4173";
const results = [];

try {
  for (const [path, name, viewport] of pages) {
    // Enable 3D on alpine stage5 desktop for richer shot
    if (name === "c2-stage5-desktop" || name === "c2-route-desktop") {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
      const page = await context.newPage();
      const consoleErrors = [];
      const failedRequests = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => consoleErrors.push(String(err)));
      page.on("requestfailed", (req) => {
        const u = req.url();
        if (/tile|opentopomap|arcgisonline|fontsource|jsdelivr|terrarium|amazonaws|cartocdn/i.test(u))
          return;
        failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
      });
      await page.goto(`${base}/${path}`, { waitUntil: "networkidle", timeout: 90000 });
      await page.waitForTimeout(2000);
      const t3 = page.locator("#terrain-3d");
      if (await t3.count()) {
        await t3.click();
        await page.waitForTimeout(3500);
      }
      const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      const overflow = await checkOverflow(page);
      const shot = join(outDir, `${name}.png`);
      await page.screenshot({ path: shot, fullPage: false });
      copyFileSync(shot, join(botDir, `${name}.png`));
      results.push({
        name,
        url: `${base}/${path}`,
        viewport,
        consoleErrors,
        failedRequests,
        overflow,
        axeViolations: axe.violations
          .filter((v) => v.impact === "critical" || v.impact === "serious")
          .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
        screenshot: shot,
      });
      await context.close();
    } else {
      results.push(await checkPage(browser, `${base}/${path}`, name, viewport));
    }
  }
} finally {
  await browser.close();
  server.close();
}

const summary = {
  ok: results.every(
    (r) =>
      r.consoleErrors.length === 0 &&
      r.failedRequests.length === 0 &&
      !r.overflow.overflow &&
      r.axeViolations.length === 0,
  ),
  screenshots: results.map((r) => r.screenshot),
  results,
};

writeFileSync(join(outDir, "verify-report.json"), JSON.stringify(summary, null, 2));
writeFileSync(join(botDir, "verify-report.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ok: summary.ok, count: results.length, screenshots: summary.screenshots }, null, 2));
for (const r of results) {
  if (r.consoleErrors.length || r.failedRequests.length || r.overflow.overflow || r.axeViolations.length) {
    console.log("ISSUE", r.name, {
      consoleErrors: r.consoleErrors,
      failedRequests: r.failedRequests,
      overflow: r.overflow,
      axe: r.axeViolations,
    });
  }
}
process.exit(summary.ok ? 0 : 1);
