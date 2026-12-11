#!/usr/bin/env node
/**
 * Headless verification: console errors, broken assets, axe-core, screenshots.
 */
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const root = join(fileURLToPath(new URL("..", import.meta.url)), "dist");
const outDir = "/opt/cursor/artifacts";
mkdirSync(outDir, { recursive: true });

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
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function checkPage(browser, url, name, viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const consoleErrors = [];
  const failedRequests = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  page.on("requestfailed", (req) => {
    failedRequests.push(`${req.failure()?.errorText || "fail"} ${req.url()}`);
  });

  await page.goto(url, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForTimeout(2500);

  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();

  const shot = join(outDir, `${name}.png`);
  await page.screenshot({ path: shot, fullPage: name.includes("home") || name.includes("join") });

  await context.close();
  return {
    name,
    consoleErrors,
    failedRequests: failedRequests.filter(
      (f) => !/tile|opentopomap|cartocdn|fontsource|jsdelivr|demotiles/i.test(f),
    ),
    axeViolations: axe.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.length,
    })),
    screenshot: shot,
  };
}

const server = await serveDist(4173);
const browser = await chromium.launch({ headless: true });
const base = "http://127.0.0.1:4173";

const results = [];
try {
  results.push(await checkPage(browser, `${base}/index.html`, "home-desktop", { width: 1440, height: 900 }));
  results.push(await checkPage(browser, `${base}/route.html`, "route-desktop", { width: 1440, height: 900 }));
  results.push(await checkPage(browser, `${base}/route.html`, "route-mobile", { width: 390, height: 844 }));
  results.push(
    await checkPage(browser, `${base}/stage.html?id=5`, "stage5-desktop", { width: 1440, height: 900 }),
  );
  results.push(
    await checkPage(browser, `${base}/stage.html?id=5`, "stage5-mobile", { width: 390, height: 844 }),
  );
  results.push(await checkPage(browser, `${base}/join.html`, "join-mobile", { width: 390, height: 844 }));
} finally {
  await browser.close();
  server.close();
}

const summary = {
  ok: results.every(
    (r) =>
      r.consoleErrors.length === 0 &&
      r.failedRequests.length === 0 &&
      r.axeViolations.filter((v) => v.impact === "critical" || v.impact === "serious").length === 0,
  ),
  results,
};

writeFileSync(join(outDir, "verify-report.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);
