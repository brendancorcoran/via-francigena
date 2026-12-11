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

async function settleMap(page) {
  await page.waitForTimeout(2800);
  await page.evaluate(() => {
    document.querySelectorAll(".maplibregl-map").forEach((el) => {
      el.dispatchEvent(new Event("resize"));
    });
    window.dispatchEvent(new Event("resize"));
  });
  await page.waitForTimeout(1200);
}

async function checkPage(browser, url, name, viewport, { alpine = false, fullPage = false } = {}) {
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
    if (
      /tile|opentopomap|arcgisonline|fontsource|jsdelivr|terrarium|amazonaws|cartocdn|demotiles|openfreemap/i.test(
        u,
      )
    )
      return;
    failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
  });

  await page.goto(url, { waitUntil: "networkidle", timeout: 90000 });
  await settleMap(page);

  if (alpine) {
    const alpineBtn = page.locator("#basemap-alpine");
    if (await alpineBtn.count()) {
      await alpineBtn.click();
      await settleMap(page);
      // Flagship Alpine framing: Great St Bernard Pass corridor
      const gsb = page.locator('button.vf-milestone[aria-label="Great St Bernard"]');
      if (await gsb.count()) {
        await gsb.click();
        await page.waitForTimeout(2800);
      } else {
        const ch = page.locator('#region-pills button[data-region="switzerland"]');
        if (await ch.count()) {
          await ch.click();
          await page.waitForTimeout(2800);
        }
      }
      await settleMap(page);
    }
  }

  // Keep mobile sheet peeking (don't open full) so map fills most of viewport
  if (viewport.width < 960) {
    const layout = page.locator("#map-layout");
    if (await layout.count()) {
      await page.evaluate(() => {
        const el = document.querySelector("#map-layout");
        if (!el) return;
        el.classList.remove("sheet-open");
        el.classList.add("sheet-peek");
      });
      await page.waitForTimeout(400);
    }
  }

  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const overflow = await checkOverflow(page);
  const shot = join(outDir, `${name}.png`);
  await page.screenshot({
    path: shot,
    fullPage: fullPage || /home|join|planner/i.test(name),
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
  ["index.html", "final-home-desktop", { width: 1440, height: 900 }, {}],
  ["index.html", "final-home-mobile", { width: 390, height: 844 }, {}],
  ["route.html", "final-route-editorial-desktop", { width: 1440, height: 900 }, {}],
  ["route.html", "final-route-alpine3d-desktop", { width: 1440, height: 900 }, { alpine: true }],
  ["route.html", "final-route-mobile", { width: 390, height: 844 }, {}],
  ["stage.html?id=5", "final-stage5-desktop", { width: 1440, height: 900 }, {}],
  ["stage.html?id=5", "final-stage5-mobile", { width: 390, height: 844 }, {}],
  ["planner.html", "final-planner-desktop", { width: 1440, height: 900 }, {}],
  ["planner.html", "final-planner-mobile", { width: 390, height: 844 }, {}],
  // Overflow probes
  ["route.html", "probe-route-360", { width: 360, height: 800 }, {}],
  ["planner.html", "probe-planner-360", { width: 360, height: 800 }, {}],
  ["index.html", "probe-home-360", { width: 360, height: 800 }, {}],
];

const server = await serveDist(4173);
const browser = await chromium.launch({ headless: true });
const base = "http://127.0.0.1:4173";
const results = [];

try {
  for (const [path, name, viewport, opts] of pages) {
    results.push(await checkPage(browser, `${base}/${path}`, name, viewport, opts));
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
  screenshots: results.filter((r) => r.name.startsWith("final-")).map((r) => r.screenshot),
  results,
};

writeFileSync(join(outDir, "verify-report.json"), JSON.stringify(summary, null, 2));
writeFileSync(join(botDir, "verify-report.json"), JSON.stringify(summary, null, 2));
console.log(
  JSON.stringify(
    { ok: summary.ok, count: results.length, screenshots: summary.screenshots },
    null,
    2,
  ),
);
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
