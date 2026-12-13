#!/usr/bin/env node
import { createServer } from "node:http";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const root = join(fileURLToPath(new URL("..", import.meta.url)), "dist");
const outDir = "/opt/cursor/artifacts/v3-accommodations-gallery";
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
  ".csv": "text/csv; charset=utf-8",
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

async function settle(page, ms = 2500) {
  await page.waitForTimeout(ms);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.waitForTimeout(700);
}

const server = await serveDist(4173);
const browser = await chromium.launch({ headless: true });
const base = "http://127.0.0.1:4173";
const results = [];
const screenshots = [];

async function runAxe(page, name, viewport) {
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const overflow = await checkOverflow(page);
  const consoleErrors = [];
  return {
    name,
    viewport,
    overflow,
    consoleErrors,
    axeViolations: axe.violations
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
  };
}

try {
  // Home gallery desktop + mobile
  for (const [name, viewport] of [
    ["home-gallery-desktop", { width: 1440, height: 900 }],
    ["home-gallery-mobile", { width: 390, height: 844 }],
  ]) {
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
      if (/tile|opentopomap|arcgisonline|googleapis|gstatic|terrarium|amazonaws|openfreemap|wikimedia|wikipedia/i.test(u))
        return;
      failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
    });
    await page.goto(`${base}/index.html`, { waitUntil: "networkidle", timeout: 90000 });
    await settle(page, 2500);
    await page.waitForFunction(
      () => {
        const imgs = [...document.querySelectorAll("#hero-gallery img")];
        return imgs.length >= 12 && imgs.filter((img) => img.complete && img.naturalWidth > 0).length >= 10;
      },
      { timeout: 45000 },
    );
    await page.waitForTimeout(800);
    const galleryOk = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll("#hero-gallery img")];
      return {
        count: imgs.length,
        loaded: imgs.filter((img) => img.complete && img.naturalWidth > 0).length,
      };
    });
    const path = join(outDir, `${name}.png`);
    await page.screenshot({ path, fullPage: false });
    screenshots.push(path);
    const baseResult = await runAxe(page, name, viewport);
    results.push({
      ...baseResult,
      consoleErrors,
      failedRequests,
      galleryOk,
      screenshot: path,
    });
    await context.close();
  }

  // Stage 38 Siena — click accommodation, verify connector
  for (const [name, viewport] of [
    ["stage38-siena-accommodations-desktop", { width: 1440, height: 900 }],
    ["stage38-siena-accommodations-mobile", { width: 390, height: 844 }],
  ]) {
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
      if (/tile|opentopomap|arcgisonline|googleapis|gstatic|terrarium|amazonaws|openfreemap|wikimedia|wikipedia/i.test(u))
        return;
      failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
    });
    await page.goto(`${base}/stage.html?id=38`, { waitUntil: "networkidle", timeout: 90000 });
    await settle(page, 4000);
    const card = page.locator(".stay-card").first();
    await card.waitFor({ timeout: 15000 });
    await card.click();
    await page.waitForTimeout(2200);
    const connectorOk = await page.evaluate(() => {
      const active = document.querySelector(".stay-card.is-active");
      const connector = document.querySelector("#stage-map-wrap")?.getAttribute("data-connector");
      const canvas = document.querySelector("#stage-map .maplibregl-canvas");
      return Boolean(active && canvas && connector && connector.includes(":"));
    });
    const hasConnector = connectorOk;
    const path = join(outDir, `${name}.png`);
    await page.screenshot({ path, fullPage: true });
    screenshots.push(path);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    const overflow = await checkOverflow(page);
    results.push({
      name,
      viewport,
      consoleErrors,
      failedRequests,
      overflow,
      connectorOk: connectorOk && hasConnector,
      axeViolations: axe.violations
        .filter((v) => v.impact === "critical" || v.impact === "serious")
        .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
      screenshot: path,
    });
    await context.close();
  }

  // Stage 50 Rome St Peter's
  {
    const name = "stage50-rome-stpeters-desktop";
    const viewport = { width: 1440, height: 900 };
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
      if (/tile|opentopomap|arcgisonline|googleapis|gstatic|terrarium|amazonaws|openfreemap|wikimedia|wikipedia/i.test(u))
        return;
      failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
    });
    await page.goto(`${base}/stage.html?id=50`, { waitUntil: "networkidle", timeout: 90000 });
    await settle(page, 4000);
    const photoOk = await page.evaluate(() => {
      const img = document.querySelector("#stage-photo img");
      const text = document.querySelector("#stage-photo")?.textContent || "";
      return {
        naturalWidth: img && img.complete ? img.naturalWidth : 0,
        hasStPeters: /St Peter|Basilica/i.test(text),
      };
    });
    const path = join(outDir, `${name}.png`);
    await page.screenshot({ path, fullPage: true });
    screenshots.push(path);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    const overflow = await checkOverflow(page);
    results.push({
      name,
      viewport,
      consoleErrors,
      failedRequests,
      overflow,
      photoOk,
      axeViolations: axe.violations
        .filter((v) => v.impact === "critical" || v.impact === "serious")
        .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
      screenshot: path,
    });
    await context.close();
  }

  // Stage map accommodations (stays live on the stage explorer, not the Route overview)
  {
    const name = "stage-map-accommodations-desktop";
    const viewport = { width: 1440, height: 900 };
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
      if (/tile|opentopomap|arcgisonline|googleapis|gstatic|terrarium|amazonaws|openfreemap|wikimedia|wikipedia/i.test(u))
        return;
      failedRequests.push(`${req.failure()?.errorText || "fail"} ${u}`);
    });
    await page.goto(`${base}/stage.html?id=13`, { waitUntil: "networkidle", timeout: 90000 });
    await page.locator("#stage-map-wrap").scrollIntoViewIfNeeded();
    await page.waitForSelector("#stage-map-wrap .vf-stay-marker", { timeout: 30000 }).catch(() => null);
    await settle(page, 1500);
    const staysOn = await page.evaluate(() => ({
      pins: document.querySelectorAll("#stage-map-wrap .vf-stay-marker").length,
      geocodedCards: document.querySelectorAll('#stage-stay .stay-card[data-geo="1"]').length,
      routeToggle: Boolean(document.querySelector("#toggle-stays")),
    }));
    const path = join(outDir, `${name}.png`);
    await page.screenshot({ path, fullPage: false });
    screenshots.push(path);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    const overflow = await checkOverflow(page);
    results.push({
      name,
      viewport,
      consoleErrors,
      failedRequests,
      overflow,
      staysOn,
      axeViolations: axe.violations
        .filter((v) => v.impact === "critical" || v.impact === "serious")
        .map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })),
      screenshot: path,
    });
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}

const summary = {
  ok: results.every((r) => {
    const galleryOk = !r.galleryOk || (r.galleryOk.loaded >= 8 && r.galleryOk.count >= 8);
    const photoOk = !r.photoOk || (r.photoOk.naturalWidth > 0 && r.photoOk.hasStPeters);
    const staysOk =
      !r.staysOn ||
      (r.staysOn.pins > 0 && r.staysOn.pins === r.staysOn.geocodedCards && !r.staysOn.routeToggle);
    const connectorOk = r.connectorOk === undefined || r.connectorOk;
    return (
      (r.consoleErrors?.length || 0) === 0 &&
      (r.failedRequests?.length || 0) === 0 &&
      !r.overflow?.overflow &&
      (r.axeViolations?.length || 0) === 0 &&
      galleryOk &&
      photoOk &&
      staysOk &&
      connectorOk
    );
  }),
  screenshots,
  results,
};

writeFileSync(join(outDir, "verify-report.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ok: summary.ok, screenshots: summary.screenshots }, null, 2));
for (const r of results) {
  const bad =
    (r.consoleErrors?.length || 0) ||
    (r.failedRequests?.length || 0) ||
    r.overflow?.overflow ||
    (r.axeViolations?.length || 0) ||
    (r.galleryOk && r.galleryOk.loaded < 8) ||
    (r.photoOk && !(r.photoOk.naturalWidth > 0 && r.photoOk.hasStPeters)) ||
    (r.staysOn &&
      !(r.staysOn.pins > 0 && r.staysOn.pins === r.staysOn.geocodedCards && !r.staysOn.routeToggle)) ||
    r.connectorOk === false;
  if (bad) console.log("ISSUE", r.name, r);
}
process.exit(summary.ok ? 0 : 1);
