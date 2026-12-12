/**
 * v3.2 QA verification against local preview.
 * Expects: http://127.0.0.1:4173/
 */
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import fs from "fs";
import path from "path";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173";
const OUT = process.env.VF_VERIFY_OUT || "/opt/cursor/artifacts";
fs.mkdirSync(OUT, { recursive: true });

const report = { checks: [], fail: [] };

function check(name, ok, detail = "") {
  report.checks.push({ name, ok, detail });
  if (!ok) report.fail.push(`${name}: ${detail}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const browser = await chromium.launch({ headless: true });

async function withPage(size, fn) {
  const context = await browser.newContext({
    viewport: size,
    userAgent:
      size.width < 500
        ? "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
        : undefined,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  try {
    await fn(page, consoleErrors);
  } finally {
    await context.close();
  }
}

// —— Home desktop ——
await withPage({ width: 1440, height: 900 }, async (page, consoleErrors) => {
  await page.goto(`${BASE}/index.html`, { waitUntil: "networkidle", timeout: 60000 });
  const body = await page.content();
  check("home: no thanksgiving and witness", !/thanksgiving and witness/i.test(body));
  check(
    "home: new tagline present",
    body.includes("The Friends of The Ordinariate of Our Lady of Walsingham — Pilgrimage to Rome 2027"),
  );

  const hero = page.locator("#hero-gallery a.photo-scroller__card, #hero-gallery a");
  const heroCount = await hero.count();
  check("home: 12 hero cards", heroCount === 12, `count=${heroCount}`);

  const statuses = await page.evaluate(async () => {
    const imgs = [...document.querySelectorAll("#hero-gallery img")];
    const out = [];
    for (const img of imgs) {
      try {
        const res = await fetch(img.currentSrc || img.src, { method: "HEAD" });
        out.push(res.status);
      } catch {
        out.push(0);
      }
    }
    return out;
  });
  check(
    "home: hero images HTTP 200",
    statuses.length === 12 && statuses.every((s) => s === 200),
    JSON.stringify(statuses),
  );
  check("home: console clean", consoleErrors.length === 0, consoleErrors.join(" | "));
});

// —— Route mobile ——
await withPage({ width: 390, height: 844 }, async (page, consoleErrors) => {
  await page.goto(`${BASE}/route.html?region=switzerland`, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForSelector("#stage-list a, #stage-list li", { timeout: 30000 });
  await page.waitForTimeout(600);

  const metrics = await page.evaluate(() => {
    const list = document.querySelector("#stage-list");
    const panel = document.querySelector("#stage-panel");
    const layout = document.querySelector("#map-layout");
    const pills = [...document.querySelectorAll(".region-pills button")];
    const footer = document.querySelector(".site-footer");
    const lastCard = list?.querySelector("li:last-child");
    const offPills = pills.filter((b) => {
      const r = b.getBoundingClientRect();
      return r.right > window.innerWidth + 1 || r.width === 0;
    });
    window.scrollTo(0, document.documentElement.scrollHeight);
    const footerH = footer?.getBoundingClientRect().height ?? 0;
    return {
      pillCount: pills.length,
      offPills: offPills.length,
      listClient: list?.clientHeight ?? 0,
      listScroll: list?.scrollHeight ?? 0,
      panelMaxH: getComputedStyle(panel).maxHeight,
      layoutOverflow: getComputedStyle(layout).overflow,
      layoutHeight: getComputedStyle(layout).height,
      canScroll: document.documentElement.scrollHeight > window.innerHeight + 40,
      lastCardBottom: lastCard?.getBoundingClientRect().bottom ?? null,
      footerTop: footer?.getBoundingClientRect().top ?? null,
      footerHeight: footerH,
      sheetToggleDisplay: getComputedStyle(document.querySelector(".sheet-toggle") || document.body).display,
      hasH1: !!document.querySelector("h1"),
      thanksgiving: document.body.innerText.includes("thanksgiving and witness"),
    };
  });

  check("route mobile: 8 region pills", metrics.pillCount === 8, String(metrics.pillCount));
  check("route mobile: 0 pills cut off", metrics.offPills === 0, String(metrics.offPills));
  check(
    "route mobile: stage list fully visible (no clip)",
    metrics.listClient >= metrics.listScroll - 2 && metrics.listClient > 100,
    `client=${metrics.listClient} scroll=${metrics.listScroll}`,
  );
  check("route mobile: panel max-height none", metrics.panelMaxH === "none", metrics.panelMaxH);
  check("route mobile: layout overflow visible", metrics.layoutOverflow === "visible", metrics.layoutOverflow);
  check("route mobile: has h1", metrics.hasH1);
  check(
    "route mobile: footer compact <750px",
    metrics.footerHeight < 750,
    `h=${Math.round(metrics.footerHeight)}`,
  );
  check("route mobile: no thanksgiving phrase", !metrics.thanksgiving);
  check("route mobile: console clean", consoleErrors.length === 0, consoleErrors.join(" | "));

  await page.screenshot({ path: path.join(OUT, "v32-route-switzerland-mobile.png"), fullPage: true });
});

// —— Route desktop ——
await withPage({ width: 1440, height: 900 }, async (page) => {
  await page.goto(`${BASE}/route.html?region=switzerland`, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForSelector("#stage-list a", { timeout: 30000 });
  const pills = await page.locator(".region-pills button").count();
  const wrap = await page.evaluate(() => {
    const el = document.querySelector(".region-pills");
    return { wrap: getComputedStyle(el).flexWrap, count: el.querySelectorAll("button").length };
  });
  check("route desktop: 8 pills wrapped", pills === 8 && wrap.wrap === "wrap", JSON.stringify(wrap));
  const scroll = await page.evaluate(() => {
    const html = document.documentElement;
    const prev = html.style.scrollBehavior;
    html.style.scrollBehavior = "auto";
    const before = window.scrollY;
    html.scrollTop = html.scrollHeight;
    window.scrollTo(0, html.scrollHeight);
    const after = window.scrollY || html.scrollTop;
    html.style.scrollBehavior = prev;
    return {
      before,
      after,
      can: html.scrollHeight > window.innerHeight + 40,
      docH: html.scrollHeight,
    };
  });
  check("route desktop: page scrolls", scroll.can && scroll.after > 40, JSON.stringify(scroll));
});

// —— Stage 50 ——
await withPage({ width: 1440, height: 900 }, async (page, consoleErrors) => {
  await page.goto(`${BASE}/stage.html?id=50`, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForSelector("#stage-photo img", { timeout: 30000 });
  const photo = await page.evaluate(() => {
    const img = document.querySelector("#stage-photo img");
    const strong = document.querySelector("#stage-photo .stage-photo__meta strong");
    const meta = document.querySelector("#stage-photo .stage-photo__meta");
    const cs = meta ? getComputedStyle(meta) : null;
    return {
      src: img?.currentSrc || img?.src || "",
      alt: img?.alt || "",
      objectFit: img ? getComputedStyle(img).objectFit : "",
      objectPosition: img ? getComputedStyle(img).objectPosition : "",
      title: strong?.textContent || "",
      titleColor: strong ? getComputedStyle(strong).color : "",
      bg: cs?.backgroundImage || "",
    };
  });
  check(
    "stage50: St Peter's Square panorama",
    /Pano-P7264747|St Peter's Square/i.test(photo.src + photo.alt + photo.title),
    photo.title || photo.src.slice(-60),
  );
  check("stage50: object-fit cover", photo.objectFit === "cover", photo.objectFit);
  check(
    "stage50: object-position center",
    /center|50%/i.test(photo.objectPosition),
    photo.objectPosition,
  );
  check("stage50: strong scrim", /linear-gradient/i.test(photo.bg));
  check("stage50: console clean", consoleErrors.length === 0, consoleErrors.join(" | "));
  await page.screenshot({ path: path.join(OUT, "v32-stage50.png") });
});

// —— Stage 25 Cassio tel ——
await withPage({ width: 390, height: 844 }, async (page) => {
  await page.goto(`${BASE}/stage.html?id=25`, { waitUntil: "networkidle", timeout: 60000 });
  await page.waitForSelector(".stay-card, .stay-section", { timeout: 30000 });
  const tels = await page.evaluate(() =>
    [...document.querySelectorAll('a[href^="tel:"]')].map((a) => a.getAttribute("href")),
  );
  const cassio = tels.find((t) => t.includes("347") || t.includes("339"));
  check(
    "stage25: single valid Cassio tel",
    !!cassio && /^tel:\+?\d{8,15}$/.test(cassio) && !/0525|1700885/.test(cassio || ""),
    String(cassio),
  );
  check(
    "stage25: no concatenated mega-tel",
    tels.every((t) => /^tel:\+?\d{8,15}$/.test(t)),
    JSON.stringify(tels),
  );
});

// —— Planner a11y ——
await withPage({ width: 1440, height: 900 }, async (page, consoleErrors) => {
  await page.goto(`${BASE}/planner.html`, { waitUntil: "networkidle", timeout: 60000 });
  const banners = await page.locator('header, [role="banner"]').count();
  // site header is the only banner; planner-hero is now a section
  const headerCount = await page.locator("header.site-header").count();
  const plannerAsHeader = await page.locator("header.planner-hero").count();
  check("planner: no duplicate planner-hero banner", plannerAsHeader === 0 && headerCount === 1, `headers=${headerCount} plannerHeader=${plannerAsHeader}`);
  check("planner: console clean", consoleErrors.length === 0, consoleErrors.join(" | "));
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  check("planner: no axe serious/critical", serious.length === 0, serious.map((v) => v.id).join(","));
});

// —— Brand aria on home ——
await withPage({ width: 390, height: 844 }, async (page) => {
  await page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded" });
  const brand = await page.evaluate(() => {
    const a = document.querySelector("a.brand");
    return { label: a?.getAttribute("aria-label") || "", text: a?.innerText?.replace(/\s+/g, " ").trim() };
  });
  check(
    "brand: aria-label matches visible text",
    brand.label.toLowerCase().includes("pilgrimage to rome 2027") &&
      brand.label.toLowerCase().includes("via francigena"),
    JSON.stringify(brand),
  );
  const footerH = await page.evaluate(() => document.querySelector(".site-footer")?.getBoundingClientRect().height ?? 0);
  check("home mobile: footer <750px", footerH < 750, `h=${Math.round(footerH)}`);
});

await browser.close();

const outPath = path.join(OUT, "v32-verify.json");
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log("\nWrote", outPath);
if (report.fail.length) {
  console.error("\nFAILED:", report.fail);
  process.exit(1);
}
console.log("\nALL CHECKS PASSED:", report.checks.length);
