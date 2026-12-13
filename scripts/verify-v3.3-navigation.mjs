/** Verify v3.3 breadcrumbs + route→stage wayfinding */
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173";
const fail = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fail.push(name);
};

const browser = await chromium.launch({ headless: true });

async function run(size, fn) {
  const context = await browser.newContext({ viewport: size });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await fn(page, errors);
  } finally {
    await context.close();
  }
}

for (const size of [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
]) {
  await run({ width: size.width, height: size.height }, async (page, errors) => {
    await page.goto(`${BASE}/stage.html?id=18`, { waitUntil: "networkidle", timeout: 60000 });
    await page.waitForSelector("#stage-wayfind:not([hidden])", { timeout: 30000 });
    const crumbText = await page.locator(".breadcrumbs").innerText();
    check(
      `${size.name} stage18 crumbs`,
      /Home/i.test(crumbText) && /Route Map/i.test(crumbText) && /Lombardy/i.test(crumbText) && /Stage 18/i.test(crumbText),
      crumbText.replace(/\s+/g, " "),
    );
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    check(`${size.name} stage18 no overflow`, !overflow);

    const lombardy = page.locator('.breadcrumbs a', { hasText: "Lombardy" });
    check(`${size.name} stage18 Lombardy link`, (await lombardy.count()) === 1);
    await lombardy.click();
    await page.waitForURL(/route\.html\?region=lombardy/, { timeout: 15000 });
    check(`${size.name} Lombardy → route?region=lombardy`, /region=lombardy/.test(page.url()));

    // Back to stage for prev/next
    await page.goto(`${BASE}/stage.html?id=18`, { waitUntil: "networkidle", timeout: 60000 });
    await page.waitForSelector("#stage-wayfind-nav");
    await page.locator(".wayfind__prev").click();
    await page.waitForURL(/stage\.html\?id=17/, { timeout: 15000 });
    check(`${size.name} prev → stage 17`, /id=17/.test(page.url()));
    await page.locator(".wayfind__next").click();
    await page.waitForURL(/stage\.html\?id=18/, { timeout: 15000 });
    await page.locator(".wayfind__next").click();
    await page.waitForURL(/stage\.html\?id=D|id=19/, { timeout: 15000 });
    // calendar next after 18 is rest D then 19 — accept either if order is 18,D,19
    check(`${size.name} next after 18 advances`, /stage\.html\?id=/.test(page.url()));
    check(`${size.name} stage console clean`, errors.length === 0, errors.join(" | "));
  });

  await run({ width: size.width, height: size.height }, async (page, errors) => {
    await page.goto(`${BASE}/route.html?region=lombardy`, { waitUntil: "networkidle", timeout: 60000 });
    await page.waitForSelector("#stage-list a.stage-list__card", { timeout: 30000 });
    const crumb = await page.locator(".breadcrumbs").innerText();
    check(
      `${size.name} route crumbs`,
      /Home/i.test(crumb) && /Route Map/i.test(crumb) && /Lombardy/i.test(crumb),
      crumb.replace(/\s+/g, " "),
    );

    // Card primary click opens stage
    const card = page.locator("#stage-list a.stage-list__card").first();
    const href = await card.getAttribute("href");
    await card.click();
    await page.waitForURL(/stage\.html\?id=/, { timeout: 15000 });
    check(`${size.name} card opens stage`, /stage\.html\?id=/.test(page.url()), href || "");

    // Map focus without navigating
    await page.goto(`${BASE}/route.html?region=lombardy`, { waitUntil: "networkidle", timeout: 60000 });
    await page.waitForSelector("[data-map-focus]", { timeout: 30000 });
    await page.locator("[data-map-focus]").first().click();
    await page.waitForTimeout(500);
    check(`${size.name} map-focus stays on route`, /route\.html/.test(page.url()));

    // Breadcrumb Route Map clears region
    await page.locator('.breadcrumbs a', { hasText: "Route Map" }).click();
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => new URL(location.href).searchParams.get("region"));
    check(`${size.name} region param cleared`, after == null, String(after));
    check(`${size.name} route console clean`, errors.length === 0, errors.join(" | "));
  });
}

await run({ width: 1440, height: 900 }, async (page, errors) => {
  await page.goto(`${BASE}/planner.html`, { waitUntil: "networkidle", timeout: 60000 });
  const crumb = await page.locator(".breadcrumbs").innerText();
  check("planner crumbs", /Home/i.test(crumb) && /Pilgrimage Planner/i.test(crumb), crumb);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  check("planner axe serious/critical", serious.length === 0, serious.map((v) => v.id).join(","));
  check("planner console clean", errors.length === 0, errors.join(" | "));
});

await run({ width: 390, height: 844 }, async (page, errors) => {
  await page.goto(`${BASE}/join.html`, { waitUntil: "networkidle", timeout: 60000 });
  const crumb = await page.locator(".breadcrumbs").innerText();
  check("join crumbs", /Home/i.test(crumb) && /How to Join/i.test(crumb), crumb);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  check("join axe serious/critical", serious.length === 0, serious.map((v) => v.id).join(","));
  check("join console clean", errors.length === 0, errors.join(" | "));
});

await browser.close();
if (fail.length) {
  console.error("FAILED", fail);
  process.exit(1);
}
console.log("\nALL PASSED");
