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
const outDir = "/opt/cursor/artifacts/v2-southwark";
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

async function settle(page) {
  await page.waitForTimeout(2200);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.waitForTimeout(800);
}

async function shot(page, name, fullPage = false) {
  const path = join(outDir, `${name}.png`);
  await page.screenshot({ path, fullPage });
  return path;
}

async function runCase(browser, url, name, viewport, opts = {}) {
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
    if (/tile|opentopomap|arcgisonline|googleapis|gstatic|terrarium|amazonaws|openfreemap|fontsource/i.test(u))
      return;
    failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
  });

  await page.goto(url, { waitUntil: "networkidle", timeout: 90000 });
  await settle(page);

  if (opts.openMenu) {
    await page.locator("#nav-toggle").click();
    await page.waitForTimeout(500);
  }

  if (opts.scrollFooter) {
    const footer = page.locator(".site-footer");
    await footer.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
  }

  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const overflow = await checkOverflow(page);
  let screenshot;
  if (opts.scrollFooter) {
    const path = join(outDir, `${name}.png`);
    await page.locator(".site-footer").screenshot({ path });
    screenshot = path;
  } else {
    screenshot = await shot(page, name, Boolean(opts.fullPage));
  }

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
    screenshot,
  };
}

const cases = [
  ["index.html", "home-hero-desktop", { width: 1440, height: 900 }, { fullPage: false }],
  ["index.html", "home-hero-mobile", { width: 390, height: 844 }, { fullPage: false }],
  ["index.html", "menu-open-desktop", { width: 1440, height: 900 }, { openMenu: true }],
  ["index.html", "menu-open-mobile", { width: 390, height: 844 }, { openMenu: true }],
  ["index.html", "footer-desktop", { width: 1440, height: 900 }, { scrollFooter: true, fullPage: false }],
  ["index.html", "footer-mobile", { width: 390, height: 844 }, { scrollFooter: true, fullPage: false }],
  ["route.html", "route-desktop", { width: 1440, height: 900 }, {}],
  ["stage.html?id=5", "stage5-desktop", { width: 1440, height: 900 }, {}],
  ["planner.html", "planner-desktop", { width: 1440, height: 900 }, { fullPage: true }],
  // probes
  ["index.html", "probe-home-360", { width: 360, height: 800 }, {}],
  ["route.html", "probe-route-390", { width: 390, height: 844 }, {}],
  ["planner.html", "probe-planner-1440", { width: 1440, height: 900 }, {}],
];

const server = await serveDist(4173);
const browser = await chromium.launch({ headless: true });
const base = "http://127.0.0.1:4173";
const results = [];

try {
  for (const [path, name, viewport, opts] of cases) {
    results.push(await runCase(browser, `${base}/${path}`, name, viewport, opts));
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
  screenshots: results.filter((r) => !r.name.startsWith("probe-")).map((r) => r.screenshot),
  results,
};

writeFileSync(join(outDir, "verify-report.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ok: summary.ok, screenshots: summary.screenshots }, null, 2));
for (const r of results) {
  if (
    r.consoleErrors.length ||
    r.failedRequests.length ||
    r.overflow.overflow ||
    r.axeViolations.length
  ) {
    console.log("ISSUE", r.name, {
      consoleErrors: r.consoleErrors,
      failedRequests: r.failedRequests,
      overflow: r.overflow,
      axe: r.axeViolations,
    });
  }
}
process.exit(summary.ok ? 0 : 1);
