/**
 * Verify route page scroll + region UX after v3.1 fixes.
 * Expects preview at http://127.0.0.1:4173/via-francigena/
 */
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import fs from "fs";
import path from "path";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173/via-francigena";
const OUT = process.env.VF_VERIFY_OUT || "/opt/cursor/artifacts";
fs.mkdirSync(OUT, { recursive: true });

const results = {
  desktop: {},
  mobile: {},
  overviewBytes: null,
  accommodationsFetchedOnLoad: false,
  errors: [],
};

async function measureViewport(browser, name, size) {
  const context = await browser.newContext({ viewport: size });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  const geojsonRequests = [];
  const jsonRequests = [];
  page.on("request", (req) => {
    const u = req.url();
    if (u.includes("stages-overview.geojson")) geojsonRequests.push({ type: "overview", url: u });
    if (u.includes("full-route.geojson")) geojsonRequests.push({ type: "full", url: u });
    if (/stage-\d+\.geojson/.test(u)) geojsonRequests.push({ type: "stage", url: u });
    if (u.includes("accommodations.json")) jsonRequests.push(u);
  });
  page.on("response", async (res) => {
    const u = res.url();
    if (u.includes("stages-overview.geojson")) {
      try {
        const buf = await res.body();
        results.overviewBytes = buf.length;
      } catch {
        /* ignore */
      }
    }
  });

  const t0 = Date.now();
  await page.goto(`${BASE}/route.html?region=piedmont`, { waitUntil: "networkidle", timeout: 60000 });
  // Wait for map canvas / stage list
  await page.waitForSelector("#stage-list li, #stage-list .muted", { timeout: 30000 });
  await page.waitForTimeout(800);
  const loadMs = Date.now() - t0;

  const accommodationsOnLoad = jsonRequests.length > 0;
  results.accommodationsFetchedOnLoad = results.accommodationsFetchedOnLoad || accommodationsOnLoad;

  // Scroll verification
  const scrollMetrics = await page.evaluate(async () => {
    const before = window.scrollY;
    const footer = document.querySelector(".site-footer, #app-chrome-footer");
    const docH = document.documentElement.scrollHeight;
    const viewH = window.innerHeight;
    window.scrollTo({ top: docH, behavior: "instant" });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const after = window.scrollY;
    const footerTop = footer ? footer.getBoundingClientRect().top : null;
    const footerInView =
      footer != null &&
      footer.getBoundingClientRect().top < window.innerHeight &&
      footer.getBoundingClientRect().bottom > 0;
    return {
      before,
      after,
      docH,
      viewH,
      canScroll: docH > viewH + 40,
      scrolledDown: after > before + 80,
      footerPresent: !!footer,
      footerInView,
      footerTop,
      bodyOverflowY: getComputedStyle(document.body).overflowY,
      shellHeight: document.querySelector(".map-shell")?.getBoundingClientRect().height ?? null,
      layoutHeight: document.querySelector(".map-layout")?.getBoundingClientRect().height ?? null,
    };
  });

  // Region pill click timing — measure synchronous handler (target <100ms)
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.waitForTimeout(200);
  await page.locator('.region-pills button[data-region="tuscany"]').waitFor({ state: "visible", timeout: 10000 });
  const reqCountBefore = geojsonRequests.length + jsonRequests.length;
  const clickMs = await page.evaluate(() => {
    const btn = document.querySelector('.region-pills button[data-region="tuscany"]');
    if (!btn) throw new Error("missing tuscany pill");
    const t0 = performance.now();
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return performance.now() - t0;
  });
  await page.waitForTimeout(200);
  const reqCountAfter = geojsonRequests.length + jsonRequests.length;
  const regionClickNetwork = reqCountAfter - reqCountBefore;
  const pillPressed = await page.evaluate(
    () => document.querySelector('.region-pills button[data-region="tuscany"]')?.getAttribute("aria-pressed") === "true",
  );
  const urlAfterPill = await page.evaluate(() => new URL(location.href).searchParams.get("region"));

  // Footer region link soft-nav (no full reload)
  const navTypeBefore = await page.evaluate(() => performance.getEntriesByType("navigation").length);
  const headerClickMs = await page.evaluate(() => {
    const a = document.querySelector('.site-footer a[href*="region=lazio"]');
    if (!a) throw new Error("missing footer lazio link");
    const t0 = performance.now();
    a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return performance.now() - t0;
  });
  await page.waitForTimeout(200);
  const urlAfterFooter = await page.evaluate(() => new URL(location.href).searchParams.get("region"));
  const navTypeAfter = await page.evaluate(() => performance.getEntriesByType("navigation").length);
  const stillOnSameDocument = navTypeAfter === navTypeBefore && urlAfterFooter === "lazio";
  // Horizontal overflow
  const overflowX = await page.evaluate(() => {
    const doc = document.documentElement;
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      overflow: doc.scrollWidth > doc.clientWidth + 1,
    };
  });

  // axe
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");

  await page.screenshot({
    path: path.join(OUT, `route-ux-${name}.png`),
    fullPage: true,
  });

  const pack = {
    loadMs,
    overviewBytes: results.overviewBytes,
    accommodationsOnLoad,
    stageGeojsonOnLoad: geojsonRequests.filter((r) => r.type === "stage").length,
    fullRouteOnLoad: geojsonRequests.filter((r) => r.type === "full").length,
    scroll: scrollMetrics,
    regionPillClickMs: clickMs,
    regionClickNetworkRequests: regionClickNetwork,
    pillPressed,
    urlAfterPill,
    headerRegionClickMs: headerClickMs,
    urlAfterFooter,
    stillOnSameDocument,
    overflowX,
    consoleErrors,
    axeSeriousCritical: serious.map((v) => ({ id: v.id, impact: v.impact, help: v.help })),
  };

  results[name] = pack;
  await context.close();
  return pack;
}

const browser = await chromium.launch({ headless: true });
try {
  await measureViewport(browser, "desktop", { width: 1440, height: 900 });
  await measureViewport(browser, "mobile", { width: 390, height: 844 });
} finally {
  await browser.close();
}

const reportPath = path.join(OUT, "route-ux-verify.json");
fs.writeFileSync(reportPath, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));

const d = results.desktop;
const fail = [];
if (!d.scroll?.canScroll || !d.scroll?.scrolledDown || !d.scroll?.footerInView) {
  fail.push("desktop scroll/footer failed");
}
if ((d.regionPillClickMs ?? 9999) > 100) fail.push(`region pill click ${d.regionPillClickMs}ms > 100ms`);
if ((d.regionClickNetworkRequests ?? 1) !== 0) fail.push("region click triggered network");
if (d.accommodationsOnLoad) fail.push("accommodations.json fetched on initial load");
if ((d.overviewBytes ?? 0) > 300_000) fail.push(`overview too large: ${d.overviewBytes}`);
if (d.overflowX?.overflow) fail.push("horizontal overflow");
if ((d.axeSeriousCritical || []).length) fail.push("axe serious/critical");
if ((d.consoleErrors || []).length) fail.push(`console errors: ${d.consoleErrors.join(" | ")}`);

if (fail.length) {
  console.error("VERIFY FAILED:", fail);
  process.exit(1);
}
console.log("VERIFY OK");
