/** Verify route map toolbar no longer shows GPX; stage/planner GPX intact. */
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
  await page.waitForSelector("#basemap-editorial", { state: "attached", timeout: 30000 });

  const toolbar = await page.evaluate(() => {
    const tr = document.querySelector(".map-glass--tr");
    const texts = [...(tr?.querySelectorAll("button, a") || [])].map((el) => el.textContent?.trim());
    return {
      texts,
      hasGpx: !!document.querySelector("#dl-full-gpx") || texts.some((t) => /^GPX$/i.test(t || "")),
      has2d: !!document.querySelector("#basemap-editorial"),
      has3d: !!document.querySelector("#basemap-alpine"),
      hasTopo: !!document.querySelector("#basemap-topo"),
      hasStays: !!document.querySelector("#toggle-stays, .route-stays-toggle"),
      trText: (document.querySelector(".route-map-tr-controls")?.textContent || "").replace(/\s+/g, " ").trim(),
      modeLabel: (document.querySelector("#route-map-tools-mode")?.textContent || "").trim(),
      hasEditorialLabel: texts.some((t) => /\bEditorial\b/i.test(t || "")),
      separatePills: !!document.querySelector(".route-map-tr-controls"),
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });

  check(`${size.name} route: no GPX toolbar button`, !toolbar.hasGpx, JSON.stringify(toolbar.texts));
  check(
    `${size.name} route: 2D/3D terrain present, no Stays toggle`,
    toolbar.has2d &&
      toolbar.has3d &&
      !toolbar.hasTopo &&
      !toolbar.hasStays &&
      !/\bStays\b/.test(toolbar.trText) &&
      toolbar.separatePills,
    JSON.stringify(toolbar),
  );
  check(
    `${size.name} route: no Editorial user label`,
    !toolbar.hasEditorialLabel && toolbar.modeLabel === "2D",
    JSON.stringify(toolbar),
  );
  check(`${size.name} route: no console/page errors`, errors.length === 0, errors.join(" | "));
  check(`${size.name} route: no horizontal overflow`, !toolbar.overflow);

  await context.close();
}

// Stage GPX
{
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${BASE}/stage.html?id=1`, { waitUntil: "networkidle", timeout: 60000 });
  const gpx = page.locator('a[download]', { hasText: /GPX/i });
  check("stage1: GPX download present", (await gpx.count()) >= 1);
  const href = await gpx.first().getAttribute("href");
  check("stage1: GPX href looks valid", !!href && /stage-1\.gpx/i.test(href), String(href));
  const res = await page.request.get(new URL(href, page.url()).href);
  check("stage1: GPX asset HTTP 200", res.ok(), String(res.status()));
  await context.close();
}

// Planner GPX
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${BASE}/planner.html`, { waitUntil: "networkidle", timeout: 60000 });
  const btn = page.locator("#download-leg-gpx");
  check("planner: GPX button present", (await btn.count()) === 1);
  check("planner: GPX button enabled label", /GPX/i.test((await btn.textContent()) || ""));
  await context.close();
}

await browser.close();
if (fail.length) {
  console.error("FAILED", fail);
  process.exit(1);
}
console.log(`\nALL PASSED`);
