/** Verify route map has no GPX/Stays/2D-3D toolbar chrome; stage/planner GPX intact. */
import { chromium } from "playwright";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173";
const fail = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fail.push(name);
};

const browser = await chromium.launch({ headless: true });

for (const size of [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
]) {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height } });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(`${BASE}/route.html`, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForSelector("#map", { state: "attached", timeout: 30000 });

  const toolbar = await page.evaluate(() => {
    const tr = document.querySelector(".route-map-tr-controls");
    return {
      hasGpx: !!document.querySelector("#dl-full-gpx"),
      has2d: !!document.querySelector("#basemap-editorial, #terrain-2d, #route-map-tools-toggle"),
      has3d: !!document.querySelector("#basemap-alpine, #terrain-3d"),
      hasStays: !!document.querySelector("#toggle-stays, .route-stays-toggle"),
      trText: (tr?.textContent || "").replace(/\s+/g, " ").trim(),
      hasSlopeLegend: !!document.querySelector("#slope-legend"),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });

  check(`${size.name} route: no GPX toolbar button`, !toolbar.hasGpx);
  check(
    `${size.name} route: no 2D/3D or Stays chrome`,
    !toolbar.has2d && !toolbar.has3d && !toolbar.hasStays && !/\bStays\b/.test(toolbar.trText),
    JSON.stringify(toolbar),
  );
  check(`${size.name} route: slope legend present`, toolbar.hasSlopeLegend);
  check(`${size.name} route: no console/page errors`, errors.length === 0, errors.join(" | "));
  check(`${size.name} route: no horizontal overflow`, !toolbar.overflow);

  await context.close();
}

// Stage GPX
{
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${BASE}/stage.html?id=1`, { waitUntil: "networkidle", timeout: 60000 });
  const gpx = page.locator("a[download]", { hasText: /GPX/i });
  check("stage1: GPX download present", (await gpx.count()) >= 1);
  const href = await gpx.first().getAttribute("href");
  check("stage1: GPX href looks valid", !!href && /stage-1\.gpx/i.test(href), String(href));
  const res = await page.request.get(new URL(href, page.url()).href);
  check("stage1: GPX asset HTTP 200", res.ok(), String(res.status()));
  await context.close();
}

// Planner GPX
{
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${BASE}/planner.html`, { waitUntil: "networkidle", timeout: 60000 });
  // Planner (#36) builds GPX via button, not a static <a download>.
  const btn = page.locator("#download-gpx");
  check("planner: GPX button present", (await btn.count()) === 1);
  check("planner: GPX button enabled label", /GPX/i.test((await btn.textContent()) || ""));
  await context.close();
}

await browser.close();
if (fail.length) {
  console.error(`\n${fail.length} failure(s)`);
  process.exit(1);
}
console.log("\nAll map-toolbar checks passed.");
