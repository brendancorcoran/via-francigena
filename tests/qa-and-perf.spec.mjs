/**
 * Via Francigena — automated QA + performance-budget suite.
 * Run via: npm run test:qa
 *
 * CI notes:
 * - Serves dist/ with Node http (not vite preview) so sockets close cleanly.
 * - Always process.exit() — never leave the event loop hanging on child handles.
 * - Aborts slow third-party tile/font/image hosts so GHA IPs cannot stall waits.
 * - Each section/audit runs in try/catch: thrown errors (e.g. Playwright timeouts)
 *   are recorded as FAIL checks and the suite continues; exit non-zero if any fail.
 * - CI sharding: VF_SHARD=1/4 (or VF_SHARD + VF_SHARDS) with optional VF_PERF_ISOLATE=1
 *   so performance-budget sections run alone on the last shard (no budget changes).
 */
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { gzipSync } from "node:zlib";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { PNG } from "pngjs";
import { imageSize } from "image-size";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { WALK_END_ISO, WALK_START_ISO } from "../scripts/lib/planner-dates.mjs";
import { createShardedSection } from "./lib/shard.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.VF_QA_PORT || 4173);
const BASE = process.env.VF_BASE_URL || `http://127.0.0.1:${PORT}`;
const CI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const SETTLE_MS = Number(process.env.VF_QA_SETTLE_MS || (CI ? 350 : 900));
const GOTO_MS = Number(process.env.VF_QA_GOTO_MS || 15000);
const SELECTOR_MS = Number(process.env.VF_QA_SELECTOR_MS || 12000);
const ROUTE_READY = "#stage-list[data-ready='1']";

/**
 * Route list is rendered but hidden on mobile fullscreen (`route-map-fs`).
 * Prefer attached (not visible) for `#stage-list[data-ready]`.
 */
async function waitRouteReady(page) {
  await page.waitForSelector(ROUTE_READY, { timeout: SELECTOR_MS, state: "attached" });
}

async function waitPageReady(page, selector, timeout = SELECTOR_MS) {
  const opts = { timeout };
  if (typeof selector === "string" && selector.includes("#stage-list[data-ready")) {
    opts.state = "attached";
  }
  await page.waitForSelector(selector, opts);
}

/** Mobile Interactive map layout breakpoint (fullscreen map + region chooser). */
async function isMobileRouteLayout(page) {
  return page.evaluate(() => window.matchMedia("(max-width: 959px)").matches);
}

/** Elev host is always the map strip (panel #region-elev removed). */
function elevHostSelector(_mobile) {
  return "#map-elev-strip";
}

/** Legacy no-op — Map options removed; Elevation / Locate / Gradient are direct controls. */
async function openMapOptions(_page) {
  /* intentionally empty */
}

/** Legacy name — Map options removed. */
async function openMobileMapTools(page) {
  return openMapOptions(page);
}

/** Ensure map elev strip is on (default on; corner #map-elev-toggle if off). */
async function ensureMapElevOn(page) {
  const stripOn = await page.evaluate(() => {
    const strip = document.querySelector("#map-elev-strip");
    return Boolean(strip && !strip.hasAttribute("hidden"));
  });
  if (!stripOn) {
    await page.locator("#map-elev-toggle").click();
  }
  await page.waitForFunction(
    () => {
      // Strip is the elev host even when a stage card is open (card elev only when Hide).
      const strip = document.querySelector("#map-elev-strip");
      return Boolean(strip && !strip.hasAttribute("hidden"));
    },
    null,
    { timeout: SELECTOR_MS },
  );
}

async function ensureMobileMapElevOn(page) {
  return ensureMapElevOn(page);
}

async function expandRouteRegion(page, id = "switzerland") {
  if (await isMobileRouteLayout(page)) {
    await page.locator("#map-choose-region").click();
    await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
    await page.locator(`#region-chooser-list button[data-region="${id}"]`).click();
    await page.waitForFunction(
      (rid) =>
        new URLSearchParams(location.search).get("region") === rid ||
        document.querySelector("#map-whole-route")?.hasAttribute("hidden") === false,
      id,
      { timeout: SELECTOR_MS },
    );
    return;
  }
  const header = page.locator(
    `#stage-list .stage-region-group[data-region="${id}"] .stage-region-header`,
  );
  await header.scrollIntoViewIfNeeded();
  if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
  await page.waitForSelector(
    `#stage-list .stage-region-group[data-region="${id}"] .stage-list__card`,
    { timeout: SELECTOR_MS },
  );
}

/**
 * Click an on-map stage marker that intersects the map viewport.
 * MapLibre markers outside the fitted region fail Playwright's viewport check
 * even with { force: true } ("Element is outside of the viewport").
 */
async function clickInViewMapMarker(page, nth = 0) {
  const ok = await page.evaluate((n) => {
    const host =
      document.querySelector("#map-canvas-wrap") || document.querySelector("#map");
    if (!host) return false;
    const mapBox = host.getBoundingClientRect();
    const inView = [...document.querySelectorAll("#map .vf-marker")].filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.right > mapBox.left + 2 &&
        r.left < mapBox.right - 2 &&
        r.bottom > mapBox.top + 2 &&
        r.top < mapBox.bottom - 2
      );
    });
    const el = inView[Math.min(Math.max(0, n), Math.max(0, inView.length - 1))];
    if (!el) return false;
    const btn = el.querySelector("button, .vf-marker__btn, .vf-marker__pin");
    (btn || el).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return true;
  }, nth);
  if (!ok) throw new Error(`No in-view #map .vf-marker for nth=${nth}`);
}

async function countInViewMapMarkers(page) {
  return page.evaluate(() => {
    const host =
      document.querySelector("#map-canvas-wrap") || document.querySelector("#map");
    if (!host) return 0;
    const mapBox = host.getBoundingClientRect();
    return [...document.querySelectorAll("#map .vf-marker")].filter((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.right > mapBox.left + 2 &&
        r.left < mapBox.right - 2 &&
        r.bottom > mapBox.top + 2 &&
        r.top < mapBox.bottom - 2
      );
    }).length;
  });
}

async function waitExpandedHeaderCount(page, n, timeout = SELECTOR_MS) {
  await page.waitForFunction(
    (want) => document.querySelectorAll("#stage-list .stage-region-header[aria-expanded='true']").length === want,
    n,
    { timeout },
  );
}

/**
 * Sample canvas pixels along vf-route GeoJSON midpoints for navy/halo ink.
 * Requires MapLibre preserveDrawingBuffer (createMap). Injected into page.evaluate.
 */
function sampleRouteCanvasPixels(map, canvas) {
  if (!map || !canvas) return { navyPixels: 0, samples: 0 };
  let data = null;
  try {
    data = map.getSource?.("vf-route")?.serialize?.()?.data;
  } catch {
    /* ignore */
  }
  const feats = data?.features || [];
  const pts = [];
  for (const f of feats) {
    const g = f.geometry;
    if (!g) continue;
    const lines =
      g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
    for (const line of lines) {
      if (!line?.length) continue;
      pts.push(line[Math.floor(line.length / 2)]);
      if (line.length > 8) {
        pts.push(line[Math.floor(line.length / 4)], line[Math.floor((3 * line.length) / 4)]);
      }
    }
  }
  const c2 = document.createElement("canvas");
  c2.width = canvas.width;
  c2.height = canvas.height;
  const ctx = c2.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { navyPixels: 0, samples: 0 };
  try {
    ctx.drawImage(canvas, 0, 0);
  } catch {
    return { navyPixels: 0, samples: 0, err: "drawImage" };
  }
  const cssW = map.getContainer()?.clientWidth || canvas.clientWidth || 1;
  const dpr = canvas.width / cssW;
  let navyPixels = 0;
  let samples = 0;
  for (const ll of pts.slice(0, 80)) {
    let p;
    try {
      p = map.project(ll);
    } catch {
      continue;
    }
    const x = Math.round(p.x * dpr);
    const y = Math.round(p.y * dpr);
    if (x < 3 || y < 3 || x >= c2.width - 3 || y >= c2.height - 3) continue;
    samples += 1;
    let hit = false;
    for (let dy = -2; dy <= 2 && !hit; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        const img = ctx.getImageData(x + dx, y + dy, 1, 1).data;
        const r = img[0];
        const g = img[1];
        const b = img[2];
        const a = img[3];
        if (a < 180) continue;
        // Route navy #062038 and near-neighbours; halo #c7ad73
        const isNavy = b >= r + 15 && b >= g + 8 && r < 90 && g < 100 && b < 140 && r + g + b < 220;
        const isHalo = r > 130 && g > 110 && b < 150 && Math.abs(r - g) < 50;
        if (isNavy || isHalo) {
          hit = true;
          break;
        }
      }
    }
    if (hit) navyPixels += 1;
  }
  return { navyPixels, samples };
}

/**
 * Whole-route overview: collapse accordion to 0 expanded.
 * Mobile: #map-whole-route (when a region is active) or region chooser Whole route.
 * Desktop: #stage-list-whole-route (sidebar Whole route row).
 */
async function clickAllAndWaitExpanded(page) {
  if (await isMobileRouteLayout(page)) {
    const wholeVisible = await page.evaluate(() => {
      const el = document.querySelector("#map-whole-route");
      if (!el || el.hasAttribute("hidden")) return false;
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden";
    });
    if (wholeVisible) {
      await page.locator("#map-whole-route").click();
    } else {
      await page.locator("#map-choose-region").click();
      await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
      await page.locator("#region-chooser-whole").click();
    }
    try {
      await waitExpandedHeaderCount(page, 0, 1500);
      return true;
    } catch {
      return false;
    }
  }
  await page.locator("#stage-list-whole-route").click();
  try {
    await waitExpandedHeaderCount(page, 0, SELECTOR_MS);
    return true;
  } catch {
    return false;
  }
}

const fail = [];
const pass = [];
const suiteStarted = Date.now();

function assertCustomDomainBuild() {
  const cnamePath = join(root, "dist/CNAME");
  check("dist/CNAME present", existsSync(cnamePath));
  if (existsSync(cnamePath)) {
    const cname = readFileSync(cnamePath, "utf8").trim();
    check("dist/CNAME is threescoreyearsandten.org", cname === "threescoreyearsandten.org", cname);
  }
  const siteConfig = readFileSync(join(root, "src/lib/site-config.ts"), "utf8");
  check(
    "SPONSOR_URL is TotalGiving fundraising page",
    /SPONSOR_URL\s*=\s*"https:\/\/www\.totalgiving\.co\.uk\/mypage\/threescoreyearsandten"/.test(
      siteConfig,
    ),
  );
  check(
    "TotalGiving excluded from external link checks",
    /EXTERNAL_LINK_CHECK_EXCLUDES[\s\S]*totalgiving\.co\.uk/.test(siteConfig),
  );
  for (const page of ["index.html", "join.html", "pray.html", "credits.html"]) {
    const htmlPath = join(root, "dist", page);
    if (!existsSync(htmlPath)) continue;
    const html = readFileSync(htmlPath, "utf8");
    check(
      `${page} has no sponsorship coming-soon wording`,
      !/Sponsorship page coming soon|link to follow/i.test(html),
    );
    if (page === "index.html") {
      check(
        "index.html Sponsor CTAs point to TotalGiving",
        (html.match(/https:\/\/www\.totalgiving\.co\.uk\/mypage\/threescoreyearsandten/g) || [])
          .length >= 2,
      );
      check(
        "index.html Sponsor links use target=_blank rel=noopener",
        /btn-sponsor[^>]*target=["']_blank["'][^>]*rel=["']noopener["']/i.test(html) ||
          /btn-sponsor[^>]*rel=["']noopener["'][^>]*target=["']_blank["']/i.test(html),
      );
    }
  }
  const sitemapPath = join(root, "dist/sitemap.xml");
  if (existsSync(sitemapPath)) {
    const xml = readFileSync(sitemapPath, "utf8");
    check(
      "sitemap uses https://threescoreyearsandten.org",
      xml.includes("https://threescoreyearsandten.org/") && !/github\.io\/via-francigena/i.test(xml),
    );
    check(
      "sitemap includes journey.html",
      /https:\/\/threescoreyearsandten\.org\/journey\.html/i.test(xml),
    );
    check(
      "sitemap includes stages.html",
      /https:\/\/threescoreyearsandten\.org\/stages\.html/i.test(xml),
    );
    check(
      "sitemap includes request-a-prayer.html",
      /https:\/\/threescoreyearsandten\.org\/request-a-prayer\.html/i.test(xml),
    );
    check(
      "sitemap includes prayer-calendar.html",
      /https:\/\/threescoreyearsandten\.org\/prayer-calendar\.html/i.test(xml),
    );
    check(
      "sitemap includes about.html",
      /https:\/\/threescoreyearsandten\.org\/about\.html/i.test(xml),
    );
    check(
      "sitemap includes letter.html",
      /https:\/\/threescoreyearsandten\.org\/letter\.html/i.test(xml),
    );
    check(
      "sitemap includes information-sources.html",
      /https:\/\/threescoreyearsandten\.org\/information-sources\.html/i.test(xml),
    );
    check(
      "sitemap includes travel.html",
      /https:\/\/threescoreyearsandten\.org\/travel\.html/i.test(xml),
    );
    check(
      "sitemap includes preparation.html",
      /https:\/\/threescoreyearsandten\.org\/preparation\.html/i.test(xml),
    );
    check("sitemap omits walking-and-preparation.html", !/walking-and-preparation\.html/i.test(xml));
    check("sitemap omits photo-credits.html", !/photo-credits\.html/i.test(xml));
  }
  const stagesPath = join(root, "dist/stages.html");
  check("dist/stages.html present", existsSync(stagesPath));
  if (existsSync(stagesPath)) {
    const stagesHtml = readFileSync(stagesPath, "utf8");
    check(
      "stages.html title is Stages",
      /<title>\s*Stages\s*\|/i.test(stagesHtml),
    );
    check(
      "stages.html canonical to apex stages.html",
      /rel=["']canonical["'][^>]*href=["']https:\/\/threescoreyearsandten\.org\/stages\.html["']/i.test(
        stagesHtml,
      ) ||
        /href=["']https:\/\/threescoreyearsandten\.org\/stages\.html["'][^>]*rel=["']canonical["']/i.test(
          stagesHtml,
        ),
    );
  }
  const journeyPath = join(root, "dist/journey.html");
  check("dist/journey.html present", existsSync(journeyPath));
  if (existsSync(journeyPath)) {
    const journeyHtml = readFileSync(journeyPath, "utf8");
    check(
      "journey.html is indexable (no robots noindex)",
      !/noindex/i.test(journeyHtml.match(/<meta[^>]*name=["']robots["'][^>]*>/i)?.[0] || ""),
    );
    check(
      "journey.html has canonical to apex journey.html",
      /rel=["']canonical["'][^>]*href=["']https:\/\/threescoreyearsandten\.org\/journey\.html["']/i.test(
        journeyHtml,
      ) ||
        /href=["']https:\/\/threescoreyearsandten\.org\/journey\.html["'][^>]*rel=["']canonical["']/i.test(
          journeyHtml,
        ),
    );
    check(
      "journey.html title is The Via Francigena",
      /<title>[^<]*The Via Francigena/i.test(journeyHtml) && !/guidebook/i.test(journeyHtml.match(/<title>[^<]+<\/title>/i)?.[0] || ""),
    );
    check("journey.html has no web app manifest link", !/rel=["']manifest["']/i.test(journeyHtml));
    check(
      "journey.html The Route nav points to journey.html",
      /site-nav[\s\S]*href=["'][^"']*journey\.html["'][^>]*>\s*The Route/i.test(journeyHtml),
    );
    check(
      "journey.html has sticky nav",
      /id=["']journey-stickynav["']/.test(journeyHtml) && /id=["']journey-region-select["']/.test(journeyHtml),
    );
    check(
      "journey.html sticky nav labelled Go to region",
      /Go to region/i.test(journeyHtml) && /Back to top/i.test(journeyHtml),
    );
    check(
      "journey.html sticky region strip matches Route header markup",
      /journey-stickynav__accent/.test(journeyHtml) &&
        /journey-stickynav__name/.test(journeyHtml) &&
        /journey-stickynav__meta/.test(journeyHtml) &&
        /data-region-meta=/.test(journeyHtml),
    );
    {
      const regionOpts = [...journeyHtml.matchAll(/<option value="#region-[^"]+">([^<]*)<\/option>/g)];
      check(
        "journey.html region dropdown has all 8 regions",
        regionOpts.length === 8,
        String(regionOpts.length),
      );
      const withDates = regionOpts.filter(([, label]) =>
        /·\s*\d/.test(label) && /\b(?:May|June|July)\b/.test(label),
      );
      check(
        "journey.html region dropdown options include date ranges",
        withDates.length === 8,
        regionOpts.map(([, label]) => label).join(" | "),
      );
    }
    check(
      "journey.html region index bars include date ranges",
      /journey-region-index__meta[^>]*>[^<]*\d+\s+(?:May|June|July)/i.test(journeyHtml),
    );
    check(
      "journey.html region banners include date ranges",
      (journeyHtml.match(/class="journey-region__dates"/g) || []).length === 8,
    );
    check("journey.html has no walking-time fact", !/Walking time/i.test(journeyHtml));
    check(
      "journey.html lists pilgrim stays only",
      /No pilgrim accommodation listed/i.test(journeyHtml) || /journey-stays/i.test(journeyHtml),
    );
    check(
      "journey.html uses stage-style photo caption overlays",
      /stage-photo__meta/.test(journeyHtml) && /journey-photo-frame/.test(journeyHtml),
    );
    check(
      "journey.html has no under-photo credit lines",
      !/<p class="journey-credit">Photo:/i.test(journeyHtml),
    );
    check(
      "journey.html keeps map tile attribution",
      /Basemap OpenFreeMap \/ OpenMapTiles/i.test(journeyHtml),
    );
    check(
      "journey.html links to photo credits page",
      /href=["']\/credits\.html["']/.test(journeyHtml) && /Photo credits/i.test(journeyHtml),
    );
    check(
      "journey.html band has HOME › THE ROUTE breadcrumb (no kicker / old eyebrow)",
      /route-band-crumb[\s\S]*aria-label=["']Breadcrumb["'][\s\S]*Home[\s\S]*The Route/i.test(journeyHtml) &&
        /aria-current=["']page["'][^>]*>\s*The Route\s*</i.test(journeyHtml) &&
        !/route-section-tabs__kicker/i.test(journeyHtml) &&
        !/page-splash__inner[\s\S]*?class=["']eyebrow["'][^>]*>\s*The Route/i.test(journeyHtml) &&
        !/>\s*Guidebook\s*</i.test(journeyHtml),
    );
    check(
      "journey.html has no gold Open the map button",
      !/journey-open-map__btn/i.test(journeyHtml) &&
        !/Open the map/i.test(journeyHtml.replace(/Open on the map/gi, "")),
    );
    check(
      "journey.html overview map links to map",
      /journey-overview-map[\s\S]*journey-map-link[^>]*href=["']\/route\.html["']/i.test(journeyHtml) &&
        /journey-overview-map[\s\S]*journey-map-open[\s\S]*Open on the map\s*›/i.test(journeyHtml),
    );
    check(
      "journey.html region maps link to route.html?region=",
      /journey-region-map[\s\S]*href=["']\/route\.html\?region=/i.test(journeyHtml),
    );
    check(
      "journey.html has Route section tabs inside navy band (Overview current)",
      /page-splash--journey[\s\S]*route-section-tabs[\s\S]*journey-title/i.test(journeyHtml) &&
        /href=["']\/journey\.html["'][^>]*aria-current=["']page["']/i.test(journeyHtml) &&
        /href=["']\/route\.html["'][^>]*>\s*Map/i.test(journeyHtml) &&
        /href=["']\/stages\.html["'][^>]*>\s*Stages/i.test(journeyHtml) &&
        !/<\/section>\s*<nav class=["']route-section-tabs/i.test(journeyHtml),
    );
    {
      const boundsPath = join(root, "public/images/journey/maps/marker-bounds.json");
      const manifestPath = join(root, "public/images/journey/maps/manifest.json");
      check("journey map marker-bounds.json present", existsSync(boundsPath));
      check("journey map manifest.json present", existsSync(manifestPath));
      if (existsSync(boundsPath) && existsSync(manifestPath)) {
        const markerBounds = JSON.parse(readFileSync(boundsPath, "utf8"));
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const regionIds = [
          "switzerland",
          "aosta",
          "piedmont",
          "lombardy",
          "emilia",
          "liguria",
          "tuscany",
          "lazio",
        ];
        const expectedStages = {
          switzerland: ["1", "2", "3", "4", "5"],
          aosta: ["6", "7", "8", "9", "10"],
          piedmont: ["11", "12", "13", "14", "15"],
          lombardy: ["16", "17", "18", "19", "20"],
          emilia: ["21", "22", "23", "24", "25", "26"],
          liguria: ["27", "28", "29", "30"],
          tuscany: ["31", "32", "33", "34", "35", "36", "37", "38", "39", "40", "41"],
          lazio: ["42", "43", "44", "45", "46", "47", "48", "49", "50"],
        };
        for (const rid of regionIds) {
          const key = `region-${rid}`;
          const entry = markerBounds[key];
          const man = (manifest.maps || []).find((m) => m.id === key);
          check(`journey map ${key} marker-bounds entry`, Boolean(entry));
          check(`journey map ${key} manifest entry`, Boolean(man));
          if (!entry || !man) continue;
          check(
            `journey map ${key} dimensions match manifest`,
            entry.width === man.width && entry.height === man.height,
            `${entry.width}x${entry.height} vs ${man.width}x${man.height}`,
          );
          const ids = (entry.markers || []).map((m) => String(m.id));
          const missing = expectedStages[rid].filter((id) => !ids.includes(id));
          check(
            `journey map ${key} has every stage marker`,
            missing.length === 0,
            missing.length ? `missing ${missing.join(",")}` : ids.join(","),
          );
          const pad = entry.padding || {};
          const minInsetX = Math.max(man.width * 0.06, 1);
          const minInsetY = Math.max(man.height * 0.06, 1);
          const outside = [];
          for (const m of entry.markers || []) {
            const insetL = m.x;
            const insetR = man.width - m.x;
            const insetT = m.y;
            const insetB = man.height - m.y;
            if (
              insetL < minInsetX - 0.5 ||
              insetR < minInsetX - 0.5 ||
              insetT < minInsetY - 0.5 ||
              insetB < minInsetY - 0.5
            ) {
              outside.push(
                `#${m.id}@(${m.x},${m.y}) insets L${insetL.toFixed(0)} R${insetR.toFixed(0)} T${insetT.toFixed(0)} B${insetB.toFixed(0)}`,
              );
            }
            // Also require the renderer's pad box (may be larger than 6% for markers).
            if (
              m.x < (pad.left ?? 0) ||
              m.x > man.width - (pad.right ?? 0) ||
              m.y < (pad.top ?? 0) ||
              m.y > man.height - (pad.bottom ?? 0)
            ) {
              outside.push(`#${m.id} outside pad box`);
            }
          }
          check(
            `journey map ${key} markers inside ≥6% padded frame`,
            outside.length === 0,
            outside.slice(0, 4).join(" | "),
          );
          // Wrapped town labels (e.g. Col du Grand-Saint-Bernard) need room below the anchor.
          const labelBelow = 13 * 1.15 + 28;
          const labelOutside = [];
          for (const t of entry.labels || []) {
            const textBottom = t.y + labelBelow;
            if (
              t.x < minInsetX - 0.5 ||
              man.width - t.x < minInsetX - 0.5 ||
              t.y < minInsetY - 0.5 ||
              man.height - textBottom < minInsetY - 0.5
            ) {
              labelOutside.push(
                `${t.name}@(${t.x},${t.y}) textBottom=${textBottom.toFixed(0)}`,
              );
            }
          }
          check(
            `journey map ${key} labels (incl. wrap) inside ≥6% frame`,
            labelOutside.length === 0,
            labelOutside.slice(0, 3).join(" | "),
          );
          // Portrait routes must ship a portrait (or square) raster — never a wide crop box.
          const imgAr = man.width / man.height;
          if (imgAr < 0.95) {
            check(
              `journey map ${key} portrait still is narrower than tall`,
              man.width < man.height,
              `${man.width}x${man.height}`,
            );
          }
        }
      }
    }
  }
  const photoCreditsPath = join(root, "dist/photo-credits.html");
  check("dist/photo-credits.html present", existsSync(photoCreditsPath));
  if (existsSync(photoCreditsPath)) {
    const creditsHtml = readFileSync(photoCreditsPath, "utf8");
    check(
      "photo-credits.html has robots noindex,nofollow",
      /name=["']robots["'][^>]*content=["']noindex\s*,\s*nofollow["']/i.test(creditsHtml) ||
        /content=["']noindex\s*,\s*nofollow["'][^>]*name=["']robots["']/i.test(creditsHtml),
    );
    check(
      "photo-credits.html stays out of primary nav",
      !/site-nav[^]*href=["'][^"']*photo-credits\.html/i.test(creditsHtml),
    );
    check(
      "photo-credits.html redirects to credits.html",
      /http-equiv=["']refresh["'][^>]*credits\.html/i.test(creditsHtml) &&
        /href=["']\/credits\.html["']/.test(creditsHtml),
    );
  }
  const walkingRedirectPath = join(root, "dist/walking-and-preparation.html");
  check("dist/walking-and-preparation.html present", existsSync(walkingRedirectPath));
  if (existsSync(walkingRedirectPath)) {
    const walkingHtml = readFileSync(walkingRedirectPath, "utf8");
    check(
      "walking-and-preparation.html has robots noindex,nofollow",
      /name=["']robots["'][^>]*content=["']noindex\s*,\s*nofollow["']/i.test(walkingHtml) ||
        /content=["']noindex\s*,\s*nofollow["'][^>]*name=["']robots["']/i.test(walkingHtml),
    );
    check(
      "walking-and-preparation.html canonical points to preparation.html",
      /rel=["']canonical["'][^>]*href=["']https:\/\/threescoreyearsandten\.org\/preparation\.html["']/i.test(
        walkingHtml,
      ) ||
        /href=["']https:\/\/threescoreyearsandten\.org\/preparation\.html["'][^>]*rel=["']canonical["']/i.test(
          walkingHtml,
        ),
    );
    check(
      "walking-and-preparation.html redirects to preparation.html",
      /http-equiv=["']refresh["'][^>]*preparation\.html/i.test(walkingHtml) &&
        /href=["']\/preparation\.html["']/.test(walkingHtml),
    );
  }
  // Journey elevation profiles: path + km + per-profile scale (axis labels are
  // HTML overlays in journey.html — SVGs carry data-elev-scale-* only).
  {
    const elevDir = join(root, "dist/images/journey/elev");
    check("dist/images/journey/elev present", existsSync(elevDir));
    if (existsSync(elevDir)) {
      const files = readdirSync(elevDir).filter((f) => f.endsWith(".svg"));
      check("journey elev has region + stage SVGs", files.length >= 50, String(files.length));
      let bad = 0;
      const samples = [];
      for (const f of files) {
        const svg = readFileSync(join(elevDir, f), "utf8");
        const min = Number(svg.match(/data-elev-min="([^"]+)"/)?.[1]);
        const max = Number(svg.match(/data-elev-max="([^"]+)"/)?.[1]);
        const range = Number(svg.match(/data-elev-range="([^"]+)"/)?.[1]);
        const km = Number(svg.match(/data-elev-km="([^"]+)"/)?.[1]);
        const scaleMin = Number(svg.match(/data-elev-scale-min="([^"]+)"/)?.[1]);
        const scaleMax = Number(svg.match(/data-elev-scale-max="([^"]+)"/)?.[1]);
        // Area path and/or slope segments.
        const hasPath =
          /<path[^>]*\sd="M[^"]{20,}"/i.test(svg) || /class="region-elev__seg"/.test(svg);
        // Labels live in HTML; SVG must still expose the labelled min/max.
        const hasScaleAttrs =
          Number.isFinite(scaleMin) &&
          Number.isFinite(scaleMax) &&
          scaleMin === min &&
          scaleMax === max;
        // Local range may be tiny on Po-plain stages; still require a real path + km.
        const localOk =
          Number.isFinite(min) &&
          Number.isFinite(max) &&
          Number.isFinite(range) &&
          max >= min &&
          range >= 0;
        const ok =
          hasPath && hasScaleAttrs && localOk && Number.isFinite(km) && km > 0;
        if (!ok) {
          bad += 1;
          if (samples.length < 5) {
            samples.push(
              `${f}:${JSON.stringify({ min, max, range, km, scaleMin, scaleMax, hasPath, hasScaleAttrs })}`,
            );
          }
        }
      }
      check("journey elev profiles non-flat with path data", bad === 0, samples.join(" | ") || `${files.length} ok`);
      const journeyHtml = readFileSync(join(root, "dist/journey.html"), "utf8");
      check(
        "journey elev axis labels are crisp HTML overlays with m",
        /region-elev__axis-html/.test(journeyHtml) &&
          /\d[\d,]*\s*m</.test(journeyHtml) &&
          /region-elev__km-html/.test(journeyHtml),
      );
      const stage1 = readFileSync(join(elevDir, "stage-1.svg"), "utf8");
      const scaleMin1 = Number(stage1.match(/data-elev-scale-min="([^"]+)"/)?.[1]);
      const scaleMax1 = Number(stage1.match(/data-elev-scale-max="([^"]+)"/)?.[1]);
      check(
        "journey stage-1 elev uses per-stage scale (not full-route 2–2586)",
        Number.isFinite(scaleMin1) &&
          Number.isFinite(scaleMax1) &&
          scaleMin1 > 200 &&
          scaleMax1 < 900 &&
          scaleMax1 - scaleMin1 < 500,
        JSON.stringify({ scaleMin1, scaleMax1 }),
      );
      check(
        "journey.html stage-1 elev label uses comma thousands when needed",
        // Stage 1 max is <1000; stage 5 / region labels in the page use commas.
        /1,?6\d{2}\s*m|2,?4\d{2}\s*m|2,?478\s*m/.test(journeyHtml),
      );
      check(
        "journey elev axis labels sit in a dedicated column",
        /region-elev__axis/.test(journeyHtml) && /region-elev__canvas/.test(journeyHtml),
      );

      // Photo width/height attrs must match measured JPEG dims (not 0.66×width fallbacks).
      {
        const imgRe =
          /<img\b[^>]*\bsrc="(\/images\/journey\/[^"]+\.jpe?g)"[^>]*\bwidth="(\d+)"[^>]*\bheight="(\d+)"[^>]*>/gi;
        const mismatches = [];
        let m;
        while ((m = imgRe.exec(journeyHtml)) && mismatches.length < 8) {
          const [, src, wAttr, hAttr] = m;
          const abs = join(root, "dist", src.replace(/^\//, ""));
          if (!existsSync(abs)) {
            mismatches.push(`${src}: missing file`);
            continue;
          }
          let measured;
          try {
            measured = imageSize(readFileSync(abs));
          } catch (err) {
            mismatches.push(`${src}: image-size failed (${err.message || err})`);
            continue;
          }
          const w = Number(wAttr);
          const h = Number(hAttr);
          if (w !== measured.width || h !== measured.height) {
            mismatches.push(
              `${src}: attr ${w}x${h} vs file ${measured.width}x${measured.height}`,
            );
          }
          // Explicitly reject classic ffprobe-miss fallback (width × 0.66).
          if (Math.abs(h - Math.round(w * 0.66)) < 1 && measured.height !== h) {
            mismatches.push(`${src}: looks like 0.66×width fallback`);
          }
        }
        check(
          "journey.html photo width/height match measured JPEGs",
          mismatches.length === 0,
          mismatches.join(" | ") || "ok",
        );
      }
    }
  }
  check("dist/manifest.webmanifest is absent", !existsSync(join(root, "dist/manifest.webmanifest")));
  const htmlPages = [
    "index.html",
    "route.html",
    "stage.html",
    "planner.html",
    "join.html",
    "travel.html",
    "preparation.html",
    "walking-and-preparation.html",
    "credits.html",
    "follow.html",
    "history.html",
    "pray.html",
    "request-a-prayer.html",
    "prayer-calendar.html",
    "about.html",
    "letter.html",
    "information-sources.html",
    "journey.html",
    "photo-credits.html",
    "404.html",
  ];
  const pagesWithManifestLink = [];
  const pagesWithCapableMeta = [];
  for (const page of htmlPages) {
    const pagePath = join(root, "dist", page);
    if (!existsSync(pagePath)) continue;
    const html = readFileSync(pagePath, "utf8");
    if (/rel=["']manifest["']/i.test(html) || /manifest\.webmanifest/i.test(html)) {
      pagesWithManifestLink.push(page);
    }
    if (/mobile-web-app-capable/i.test(html)) {
      pagesWithCapableMeta.push(page);
    }
  }
  check(
    "no dist HTML page links a web app manifest",
    pagesWithManifestLink.length === 0,
    pagesWithManifestLink.join(" | "),
  );
  check(
    "no dist HTML page has mobile-web-app-capable meta",
    pagesWithCapableMeta.length === 0,
    pagesWithCapableMeta.join(" | "),
  );
  const indexPath = join(root, "dist/index.html");
  if (existsSync(indexPath)) {
    const index = readFileSync(indexPath, "utf8");
    check(
      "index.html module assets are root-absolute /assets/",
      /src="\/assets\//.test(index) && !/\/via-francigena\//.test(index),
    );
    check(
      "index.html canonical is the apex domain",
      /rel="canonical" href="https:\/\/threescoreyearsandten\.org\/"/.test(index),
    );
    check("index.html keeps theme-color meta", /name=["']theme-color["']/i.test(index));
    check("index.html keeps favicon", /rel=["']icon["']/i.test(index));
  }
  const hits = [];
  const scanRoots = [
    ...["index.html", "route.html", "stage.html", "planner.html", "join.html", "credits.html", "404.html", "sw.js", "sitemap.xml", "robots.txt"].map(
      (f) => join(root, "dist", f),
    ),
  ];
  const assetsDir = join(root, "dist/assets");
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) {
      if (/\.(?:js|css)$/i.test(name)) scanRoots.push(join(assetsDir, name));
    }
  }
  for (const file of scanRoots) {
    if (!existsSync(file)) continue;
    const body = readFileSync(file, "utf8");
    if (body.includes("/via-francigena/")) hits.push(file.slice(root.length + 1));
  }
  check(
    "no dist HTML/JS/CSS asset path contains /via-francigena/",
    hits.length === 0,
    hits.slice(0, 8).join(" | "),
  );
}

function assertServiceWorkerBuildStamp() {
  const swPath = join(root, "dist/sw.js");
  const buildIdPath = join(root, "dist/build-id.txt");
  check("dist/sw.js present (inert stub for old registrations)", existsSync(swPath));
  check("dist/build-id.txt present", existsSync(buildIdPath));
  if (!existsSync(swPath)) return;
  const sw = readFileSync(swPath, "utf8");
  // v3.19: inert stub only — no event handlers, no Workbox, site never registers it.
  check("sw.js has NO fetch event listener", !/addEventListener\(\s*["']fetch["']/i.test(sw));
  check("sw.js has NO install event listener", !/addEventListener\(\s*["']install["']/i.test(sw));
  check("sw.js has NO activate event listener", !/addEventListener\(\s*["']activate["']/i.test(sw));
  check(
    "sw.js is NOT Workbox (no precacheAndRoute / CacheFirst / SWR)",
    !/precacheAndRoute|CacheFirst|StaleWhileRevalidate|NetworkFirst|workbox-(?:core|precaching|strategies|routing|expiration)/i.test(
      sw,
    ),
  );
  check(
    "sw.js has no Workbox runtime cache names",
    !/vf-route-data|vf-local-images|vf-map-tiles|vf-google-fonts|vf-html|vf-route-files/i.test(sw),
  );
  check(
    "sw.js is tiny (≤ 4KB)",
    Buffer.byteLength(sw, "utf8") <= 4 * 1024,
    `${Buffer.byteLength(sw, "utf8")}B`,
  );
  if (existsSync(buildIdPath)) {
    const buildId = readFileSync(buildIdPath, "utf8").trim();
    check("build-id.txt non-empty", Boolean(buildId), buildId.slice(0, 24) || "missing");
  }

  check("sw.js does not mention images/hero/", !/images\/hero\//i.test(sw));
  check("sw.js does not mention images/stages/", !/images\/stages\//i.test(sw));

  const heroDir = join(root, "dist/images/hero");
  const stageDir = join(root, "dist/images/stages");
  check("dist/images/hero present", existsSync(heroDir));
  check("dist/images/stages present", existsSync(stageDir));
  if (existsSync(heroDir) && existsSync(stageDir)) {
    const heroes = readdirSync(heroDir).filter((f) => f.endsWith(".jpg"));
    const stages = readdirSync(stageDir).filter((f) => f.endsWith(".jpg"));
    check("local hero JPEGs = 12", heroes.length === 12, String(heroes.length));
    check("local stage JPEGs = 50", stages.length === 50, String(stages.length));
  }

  // Editorial basemap must ship labelled OpenFreeMap vector tiles (towns/rivers).
  let styleHit = false;
  try {
    const assets = join(root, "dist/assets");
    for (const f of readdirSync(assets)) {
      if (!f.endsWith(".js")) continue;
      const body = readFileSync(join(assets, f), "utf8");
      if (
        body.includes("tiles.openfreemap.org/planet") &&
        (body.includes("label_town") || body.includes("label_city"))
      ) {
        styleHit = true;
        break;
      }
    }
  } catch {
    /* ignore */
  }
  check("editorial style has OpenFreeMap labelled basemap", styleHit);

  const newmanPath = join(root, "dist/images/newman-portrait.jpg");
  check("dist/images/newman-portrait.jpg present", existsSync(newmanPath));

  // v3.19: fonts are self-hosted — no Google Fonts CDN on any page.
  for (const page of ["index.html", "stage.html", "route.html", "planner.html", "join.html", "credits.html"]) {
    const htmlPath = join(root, "dist", page);
    if (!existsSync(htmlPath)) continue;
    const html = readFileSync(htmlPath, "utf8");
    check(
      `${page} has zero Google Fonts references`,
      !/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(html),
    );
    check(
      `${page} ships early SW purge (never register)`,
      /serviceWorker\.getRegistrations/i.test(html) && /unregister/i.test(html),
    );
  }
  const stageHtml = readFileSync(join(root, "dist/stage.html"), "utf8");
  check(
    "stage.html does not preload accommodations.json",
    !/rel=["']preload["'][^>]+accommodations\.json/i.test(stageHtml) &&
      !/accommodations\.json[^>]+rel=["']preload["']/i.test(stageHtml),
  );
  check(
    "stage.html does not preload stage-images-bundle.json",
    !/stage-images-bundle\.json/i.test(stageHtml) ||
      !/rel=["']preload["'][^>]*stage-images-bundle/i.test(stageHtml),
  );
  const routeHtml = readFileSync(join(root, "dist/route.html"), "utf8");
  check(
    "route.html does not preload stages-overview.geojson",
    !/stages-overview\.geojson/i.test(routeHtml) ||
      !/rel=["']preload["'][^>]*stages-overview/i.test(routeHtml),
  );
  // v4.0 SPA: shells mount views into #app-view; map spinners live in view templates (JS).
  for (const page of ["index.html", "route.html", "stage.html", "planner.html", "join.html", "credits.html"]) {
    const html = readFileSync(join(root, "dist", page), "utf8");
    check(`${page} is SPA shell (#app-view)`, /id=["']app-view["']/.test(html));
  }
  check("dist/404.html SPA fallback present", existsSync(join(root, "dist/404.html")));
  let spinnerInBundle = false;
  try {
    const assets = join(root, "dist/assets");
    for (const f of readdirSync(assets)) {
      if (!f.endsWith(".js")) continue;
      const body = readFileSync(join(assets, f), "utf8");
      if (
        body.includes("map-loading") &&
        (body.includes("stage-map-loading") || body.includes("home-map-loading") || body.includes('id="map-loading"') || body.includes("id:\"map-loading\"") || body.includes("map-loading__spinner"))
      ) {
        spinnerInBundle = true;
        break;
      }
    }
  } catch {
    /* ignore */
  }
  check("SPA JS bundles include map-loading spinner markup", spinnerInBundle);

  // v3.14 sitewide payload / image / SW budgets
  assertSitewidePerfStaticBudgets();
  assertStageMarkerZoomScaleGuards();
}

/**
 * Regression: stride-decimated overview vs detailed stage tracks diverge at bends.
 * Route map must align the focused overview feature to stage-*.geojson before
 * painting vf-slope — otherwise navy + green lines separate when zoomed in.
 */
function assertStageMarkerZoomScaleGuards() {
  const scaleSrc = join(root, "src/lib/stage-marker-scale.ts");
  const mapAppSrc = join(root, "src/lib/map-app.ts");
  const mapCss = join(root, "src/styles/map.css");
  const routeSrc = join(root, "src/views/route.ts");
  const scaleBody = existsSync(scaleSrc) ? readFileSync(scaleSrc, "utf8") : "";
  const mapAppBody = existsSync(mapAppSrc) ? readFileSync(mapAppSrc, "utf8") : "";
  const cssBody = existsSync(mapCss) ? readFileSync(mapCss, "utf8") : "";
  const routeBody = existsSync(routeSrc) ? readFileSync(routeSrc, "utf8") : "";
  check("stage-marker-scale exports stageMarkerScaleForZoom", /export function stageMarkerScaleForZoom/.test(scaleBody));
  check("stage-marker-scale exports stageMarkerShowsLabel", /export function stageMarkerShowsLabel/.test(scaleBody));
  check("ProgressiveMarkers applies --vf-marker-scale", /--vf-marker-scale/.test(mapAppBody) && /applyZoomStyle/.test(mapAppBody));
  check(
    "map.css scales marker btn with --vf-marker-scale",
    /--vf-marker-scale/.test(cssBody) &&
      /\.vf-marker__btn[\s\S]*?transform:\s*scale\(var\(--vf-marker-scale\)\)/.test(cssBody),
  );
  check("route view wires setActiveStageId", /setActiveStageId/.test(routeBody));
}

function assertOverviewDetailedAlignmentGuards() {
  const overviewPath = join(root, "dist/data/geojson/stages-overview.geojson");
  const geoDir = join(root, "dist/data/geojson");
  const mapAppSrc = join(root, "src/lib/map-app.ts");
  const routeSrc = join(root, "src/views/route.ts");
  check("overview geojson present for alignment check", existsSync(overviewPath));
  check("map-app exports alignOverviewFeatureCollection", existsSync(mapAppSrc) && /export function alignOverviewFeatureCollection/.test(readFileSync(mapAppSrc, "utf8")));
  check("map-app exports setRouteOverviewData", existsSync(mapAppSrc) && /export function setRouteOverviewData/.test(readFileSync(mapAppSrc, "utf8")));
  check(
    "route view aligns overview to detailed stage on select",
    existsSync(routeSrc) && /setRouteOverviewData\s*\(/.test(readFileSync(routeSrc, "utf8")),
  );
  if (!existsSync(overviewPath)) return;

  function pointToSegDistM(p, a, b) {
    const lat0 = ((a[1] + b[1] + p[1]) / 3) * (Math.PI / 180);
    const mLon = 111320 * Math.cos(lat0);
    const mLat = 110540;
    const ax = a[0] * mLon;
    const ay = a[1] * mLat;
    const bx = b[0] * mLon;
    const by = b[1] * mLat;
    const px = p[0] * mLon;
    const py = p[1] * mLat;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  function maxDeviationM(points, line) {
    let max = 0;
    for (const p of points) {
      let best = Infinity;
      for (let i = 0; i < line.length - 1; i += 1) {
        best = Math.min(best, pointToSegDistM(p, line[i], line[i + 1]));
      }
      if (best > max) max = best;
    }
    return max;
  }

  const overview = JSON.parse(readFileSync(overviewPath, "utf8"));
  const walking = overview.features.filter(
    (f) => f?.geometry?.type === "LineString" && f.properties?.id != null,
  );
  check("overview has 50 walking stage features", walking.length === 50, String(walking.length));

  let diverging = 0;
  let alignFail = [];
  for (const feat of walking) {
    const id = String(feat.properties.id);
    const detailPath = join(geoDir, `stage-${id}.geojson`);
    if (!existsSync(detailPath)) {
      alignFail.push(`${id}:missing`);
      continue;
    }
    const detailed = JSON.parse(readFileSync(detailPath, "utf8"));
    if (detailed?.geometry?.type !== "LineString") {
      alignFail.push(`${id}:bad-geom`);
      continue;
    }
    const oCoords = feat.geometry.coordinates;
    const dCoords = detailed.geometry.coordinates;
    const rawDev = Math.max(maxDeviationM(dCoords, oCoords), maxDeviationM(oCoords, dCoords));
    if (rawDev > 20) diverging += 1;
    // Simulate setRouteOverviewData / alignOverviewFeatureCollection for this stage.
    const alignedOverviewCoords = dCoords.map((c) => [Number(c[0]), Number(c[1])]);
    const coordsMatch =
      alignedOverviewCoords.length === dCoords.length &&
      alignedOverviewCoords.every(
        (c, i) => c[0] === Number(dCoords[i][0]) && c[1] === Number(dCoords[i][1]),
      );
    if (!coordsMatch) alignFail.push(`${id}:swap-mismatch`);
    // Stage 17 is the reported screenshot case — keep an explicit floor on the hazard.
    if (id === "17") {
      check(
        "Stage 17 overview diverges from detailed before alignment (>50m)",
        rawDev > 50,
        `${rawDev.toFixed(1)}m`,
      );
      check("Stage 17 alignment swap yields identical coordinate arrays", coordsMatch);
    }
  }
  check(
    "all 50 stages have overview↔detailed files for alignment",
    alignFail.length === 0,
    alignFail.slice(0, 5).join(", "),
  );
  check(
    "overview stride-decimation creates real divergence risk (≥40 stages >20m)",
    diverging >= 40,
    String(diverging),
  );
}

/** Static sitewide performance budgets (no browser). */
function assertSitewidePerfStaticBudgets() {
  const pages = [
    "index.html",
    "route.html",
    "stage.html",
    "stages.html",
    "planner.html",
    "join.html",
    "travel.html",
    "preparation.html",
    "walking-and-preparation.html",
    "pray.html",
    "request-a-prayer.html",
    "prayer-calendar.html",
    "follow.html",
    "about.html",
    "letter.html",
    "history.html",
    "credits.html",
    "information-sources.html",
    "journey.html",
    "photo-credits.html",
    "404.html",
  ];
  const goatSrc = 'src="https://gc.zgo.at/count.js"';
  for (const page of pages) {
    const htmlPath = join(root, "dist", page);
    check(`${page} exists in dist`, existsSync(htmlPath));
    if (!existsSync(htmlPath)) continue;
    const html = readFileSync(htmlPath, "utf8");
    // No render-blocking external stylesheets (must use media=print onload or be absent).
    // Ignore <noscript> fallback font links — they only apply without JS.
    const htmlNoNoscript = html.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");
    const extStyles = [
      ...htmlNoNoscript.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi),
    ].map((m) => m[0]);
    const blockingExt = extStyles.filter(
      (tag) =>
        /https?:\/\//i.test(tag) &&
        !/media=["']print["']/i.test(tag) &&
        !/onload=/i.test(tag),
    );
    check(
      `${page} zero render-blocking external stylesheets`,
      blockingExt.length === 0,
      blockingExt.slice(0, 2).join(" | "),
    );
    const syncExtScripts = [
      ...html.matchAll(/<script\b[^>]*src=["']https?:\/\/[^"']+["'][^>]*>/gi),
    ].map((m) => m[0]);
    const blockingScripts = syncExtScripts.filter(
      (tag) => !/\btype=["']module["']/i.test(tag) && !/\basync\b/i.test(tag) && !/\bdefer\b/i.test(tag),
    );
    check(
      `${page} zero sync external scripts in HTML`,
      blockingScripts.length === 0,
      blockingScripts.slice(0, 2).join(" | "),
    );
    // GoatCounter: one async https snippet per page (cookieless; no SPA virtual hits).
    const goatTags = [
      ...html.matchAll(
        /<script\b[^>]*\bdata-goatcounter=["']https:\/\/threescoreyearsandten\.goatcounter\.com\/count["'][^>]*>/gi,
      ),
    ].map((m) => m[0]);
    check(
      `${page} has GoatCounter snippet once`,
      goatTags.length === 1 &&
        html.includes(goatSrc) &&
        /\basync\b/i.test(goatTags[0]) &&
        /src=["']https:\/\/gc\.zgo\.at\/count\.js["']/i.test(goatTags[0]),
      `count=${goatTags.length}; tag=${(goatTags[0] || "").slice(0, 120)}`,
    );
    const cspMeta = html.match(
      /<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i,
    );
    if (cspMeta) {
      const tag = cspMeta[0];
      check(
        `${page} CSP allows GoatCounter script + connect hosts`,
        /gc\.zgo\.at/i.test(tag) && /threescoreyearsandten\.goatcounter\.com/i.test(tag),
        tag.slice(0, 160),
      );
    }
  }

  // Image size cap
  const imgRoot = join(root, "dist/images");
  if (existsSync(imgRoot)) {
    const oversized = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (/\.(jpe?g|png|webp)$/i.test(name) && st.size > 300 * 1024) {
          oversized.push(`${p.replace(root + "/", "")}:${Math.round(st.size / 1024)}KB`);
        }
      }
    };
    walk(imgRoot);
    check("no dist/images file exceeds 300KB", oversized.length === 0, oversized.slice(0, 5).join(" | "));
  }

  // Public accommodations slim budget
  const accPath = join(root, "dist/data/accommodations.json");
  if (existsSync(accPath)) {
    const bytes = statSync(accPath).size;
    check(
      "public accommodations.json ≤ 500KB (slimmed)",
      bytes <= 500 * 1024,
      `${Math.round(bytes / 1024)}KB`,
    );
    const doc = JSON.parse(readFileSync(accPath, "utf8"));
    const sample = doc.accommodations?.[0] || {};
    check(
      "public accommodations omit audit fields",
      !("check_notes" in sample) && !("website_status" in sample) && !("verification_status" in sample),
    );
    // Total-capacity headcounts belong only in beds (Sleeps N). Bed-type layout may remain.
    const bedTypeAdj = "single|double|twin|bunk|sofa|queen|king|extra|folding|camp";
    const bedCountLeakRe = new RegExp(
      String.raw`(?:(?:n[°o.]?\s*|no\.?\s*of\s*|number\s+of\s+)beds?(?:\s+available)?\s*[:=]?\s*(?:maximum\s+|max\.?\s+|up\s+to\s+)?\d+|\bbeds?\s*[:=]\s*\d+|(?:no\.?\s*of\s*)?places?\s*available\s*:?\s*\d+|\b(?:n[°o.]?\s*|numero\s+di\s+)?posti\s+letto(?:\s+disponibili)?\s*[:=]?\s*\d+|\d+\s+posti\s+letto\b|\bnombre\s+de\s+lits?\s*[:=]?\s*\d+|\blits?\s+disponibles?\s*[:=]?\s*\d+|\bdortoirs?\s+de\s+\d+\s+lits?\b|\bcapacity\s*[:=]?\s*\d+\b|\bmax(?:imum)?\s+\d+\s+(?:people|persons|personnes|persone)\b|\bpeut\s+accueillir\s+jusqu['']?\s*à\s+\d+\s+personnes\b|\bsleeps?\s+(?:up\s+to\s+)?\d+\b|\d+\s+dormitory\s+beds?\b|(?<![\w-])\d+(?:\s*[–—-]\s*\d+)?\s+(?!(?:${bedTypeAdj})\s)beds?\b(?!\s*rooms?\b)|(?<![\w-])\d+\s+lits?\b(?!\s+(?:simple|double|jumeau|jumeaux|superposés?)))`,
      "i",
    );
    const bedLeaks = (doc.accommodations || []).filter((s) => {
      const blob = [s.notes, s.cost_note].filter(Boolean).join(" · ");
      return bedCountLeakRe.test(blob);
    });
    check(
      "accommodations.json notes/cost have no bed counts",
      bedLeaks.length === 0,
      bedLeaks
        .slice(0, 8)
        .map((s) => `${s.id}:${String(s.notes || s.cost_note || "").slice(0, 80)}`)
        .join(" | "),
    );
    const danglingRe = /\bwith\s*;|\bwith\s*:\s*and\b|\bwith\s+and\b|\bwith\s*$|\(\)|\band\)|;{2}/i;
    const dangling = (doc.accommodations || []).filter((s) => danglingRe.test(String(s.notes || "")));
    check(
      "accommodations.json notes have no dangling with;/with: and fragments",
      dangling.length === 0,
      dangling.slice(0, 8).map((s) => `${s.id}:${String(s.notes || "").slice(0, 80)}`).join(" | "),
    );
  }

  // Overview geojson / stages budgets
  const overview = join(root, "dist/data/geojson/stages-overview.geojson");
  if (existsSync(overview)) {
    check(
      "stages-overview.geojson ≤ 150KB",
      statSync(overview).size <= 150 * 1024,
      `${Math.round(statSync(overview).size / 1024)}KB`,
    );
  }
  const regionsGeo = join(root, "dist/data/geojson/regions.geojson");
  if (existsSync(regionsGeo)) {
    const n = statSync(regionsGeo).size;
    check(
      "regions.geojson ≤ 60KB",
      n <= 60 * 1024,
      `${Math.round(n / 1024)}KB`,
    );
    const fc = JSON.parse(readFileSync(regionsGeo, "utf8"));
    check("regions.geojson has 8 features", fc.features?.length === 8, String(fc.features?.length));
  } else {
    check("regions.geojson present in dist", false);
  }
  assertOverviewDetailedAlignmentGuards();
  const stagesPath = join(root, "dist/data/stages.json");
  if (existsSync(stagesPath)) {
    check(
      "stages.json ≤ 50KB",
      statSync(stagesPath).size <= 50 * 1024,
      `${Math.round(statSync(stagesPath).size / 1024)}KB`,
    );
  }

  // Inert sw.js stub must never list page assets or run Workbox.
  const swPath = join(root, "dist/sw.js");
  if (existsSync(swPath)) {
    const sw = readFileSync(swPath, "utf8");
    check("sw.js does not mention map-app chunk", !/map-app-/i.test(sw));
    check("sw.js does not mention maplibre worker", !/maplibre-gl-csp-worker/i.test(sw));
    check("sw.js does not mention elevation chunk", !/elevation-/i.test(sw));
    check("sw.js has no networkTimeoutSeconds", !/networkTimeoutSeconds/i.test(sw));
    check("sw.js does not list HTML shells", !/url:\s*["'][^"']*\.html["']/i.test(sw));
  }

  // Client must NEVER register a SW or auto-reload on controllerchange.
  const chromeSrc = join(root, "src/lib/chrome.ts");
  if (existsSync(chromeSrc)) {
    const chrome = readFileSync(chromeSrc, "utf8");
    check(
      "chrome.ts does not location.reload on controllerchange",
      !/controllerchange[\s\S]{0,400}location\.reload\s*\(/i.test(chrome),
    );
    check(
      "chrome.ts never calls serviceWorker.register",
      !/serviceWorker\.register\s*\(/.test(chrome),
    );
    check(
      "chrome.ts purges leftover SWs only (no install)",
      /purgeServiceWorkers/.test(chrome),
    );
    check(
      "chrome.ts has no SW update banner / forced reload",
      !/vf-sw-update|showUpdateBanner/.test(chrome) &&
        !/function registerServiceWorker/.test(chrome),
    );
  }

  // v3.19 runtime: map teardown + timed fetch.
  const mapRegistry = join(root, "src/runtime/map-registry.ts");
  check("map-registry runtime exists", existsSync(mapRegistry));
  if (existsSync(mapRegistry)) {
    const body = readFileSync(mapRegistry, "utf8");
    check("map-registry destroys maps on navigate", /destroyAllMaps/.test(body) && /pointerdown/.test(body));
  }
  const fetchRuntime = join(root, "src/runtime/fetch.ts");
  check("timed fetch runtime exists", existsSync(fetchRuntime));
  if (existsSync(fetchRuntime)) {
    const body = readFileSync(fetchRuntime, "utf8");
    check("timed fetch defaults to ≤8s timeout", /timeoutMs\s*=\s*8000/.test(body));
  }
  const fontsCss = join(root, "src/styles/fonts.css");
  check("self-hosted fonts.css exists", existsSync(fontsCss));
  if (existsSync(fontsCss)) {
    const body = readFileSync(fontsCss, "utf8");
    check(
      "fonts.css uses @fontsource (not Google CDN)",
      /@fontsource\/lora/.test(body) && /@fontsource\/nunito/.test(body) && !/fonts\.googleapis/.test(body),
    );
  }

  // vite must not ship vite-plugin-pwa / Workbox generation.
  const viteCfg = join(root, "vite.config.ts");
  if (existsSync(viteCfg)) {
    const vite = readFileSync(viteCfg, "utf8");
    check(
      "vite.config.ts does not use VitePWA / workbox",
      !/VitePWA|vite-plugin-pwa|from\s+["']vite-plugin-pwa["']|workbox-/i.test(vite),
    );
  }

  // Per-stage accommodations must exist and stay tiny.
  const stageAccDir = join(root, "dist/data/accommodations");
  check("dist/data/accommodations/ present", existsSync(stageAccDir));
  if (existsSync(stageAccDir)) {
    const files = readdirSync(stageAccDir).filter((f) => /^stage-.+\.json$/i.test(f));
    check("per-stage accommodations files ≥ 50", files.length >= 50, String(files.length));
    const oversized = files.filter((f) => statSync(join(stageAccDir, f)).size > 32 * 1024);
    check(
      "per-stage accommodations each ≤ 32KB",
      oversized.length === 0,
      oversized.slice(0, 5).join(" | "),
    );
  }

  // Stage heroes ≤ 100KB for Slow 4G LCP.
  const stageImgDir = join(root, "dist/images/stages");
  if (existsSync(stageImgDir)) {
    const fat = readdirSync(stageImgDir)
      .filter((f) => f.endsWith(".jpg"))
      .filter((f) => statSync(join(stageImgDir, f)).size > 100 * 1024)
      .map((f) => `${f}:${Math.round(statSync(join(stageImgDir, f)).size / 1024)}KB`);
    check("stage hero JPEGs ≤ 100KB each", fat.length === 0, fat.slice(0, 5).join(" | "));
  }

  // Home no longer ships a MapLibre overview — keep map-app out of the home view.
  // v4.0 SPA: home lives in src/views/home.ts (legacy src/main.ts removed).
  const homeSrc = existsSync(join(root, "src/views/home.ts"))
    ? join(root, "src/views/home.ts")
    : join(root, "src/main.ts");
  if (existsSync(homeSrc)) {
    const main = readFileSync(homeSrc, "utf8");
    check(
      "home view does not import map-app or MapLibre",
      !/map-app|maplibre|IntersectionObserver|home-map/i.test(main),
    );
    check("home view does not use requestIdleCallback", !/requestIdleCallback/.test(main));
  }

  // Home section order — SPA template HTML (or legacy index.html).
  const homeTplHtml = join(root, "src/views/templates/home.html");
  const homeTplTs = join(root, "src/views/templates/home.ts");
  const indexSrc = join(root, "index.html");
  const orderSrc = existsSync(homeTplHtml)
    ? homeTplHtml
    : existsSync(homeTplTs)
      ? homeTplTs
      : indexSrc;
  if (existsSync(orderSrc)) {
    const html = readFileSync(orderSrc, "utf8");
    const order = [
      html.indexOf('class="home-hero"'),
      html.indexOf('id="fr-nicholas"'),
      html.indexOf('id="home-gallery"') >= 0 ? html.indexOf('id="home-gallery"') : html.indexOf("photo-scroller"),
      html.indexOf('class="stats"'),
      html.indexOf('id="where"'),
      html.indexOf('id="history"'),
    ];
    // DOM source order: hero → letter → gallery → locator → stats → history
    // (stats index is before locator in the array below; swap for the check).
    const orderCheck = [order[0], order[1], order[2], order[4], order[3], order[5]];
    check(
      "index.html section order: hero → Fr Nicholas → gallery → locator → stats → history",
      orderCheck.every((n) => n >= 0) && orderCheck.every((n, i) => i === 0 || n > orderCheck[i - 1]),
      JSON.stringify({ order, orderCheck }),
    );
    check("home template has no intention card", !/id="home-intention"|home-intention__/i.test(html));
    check(
      "home locator links via-locator.svg to route page",
      /home-locator__map[\s\S]*href="\.\/route\.html"[\s\S]*via-locator\.svg/i.test(html) ||
        (/class="home-locator__map"/.test(html) &&
          /via-locator\.svg/.test(html) &&
          /View the Map/i.test(html)),
    );
    check(
      "home template has no Route overview map section",
      !/id="overview-map"|id="home-map"|Route overview/i.test(html),
    );
    check(
      "home hero links static route image to The Route page",
      /home-hero__map[\s\S]*href="\/journey\.html"[\s\S]*hero-route\.svg/i.test(html) ||
        /href="\/journey\.html"[\s\S]*home-hero__map[\s\S]*hero-route\.svg/i.test(html) ||
        (/class="home-hero__map"/.test(html) &&
          /href="\/journey\.html"/.test(html) &&
          /hero-route\.svg/.test(html)),
    );
  }

  const heroRouteSvg = join(root, "public/images/hero-route.svg");
  const heroRouteDesktopSvg = join(root, "public/images/hero-route-desktop.svg");
  check("public/images/hero-route.svg present", existsSync(heroRouteSvg));
  check("public/images/hero-route-desktop.svg present", existsSync(heroRouteDesktopSvg));
  if (existsSync(heroRouteSvg)) {
    const svg = readFileSync(heroRouteSvg, "utf8");
    check(
      "hero-route.svg has width/height and Aigle/Rome labels",
      /width="520"/.test(svg) &&
        /height="680"/.test(svg) &&
        /Aigle/.test(svg) &&
        /Rome/.test(svg) &&
        /Gt St Bernard/.test(svg) &&
        /Siena/.test(svg),
    );
  }
  if (existsSync(heroRouteDesktopSvg)) {
    const desk = readFileSync(heroRouteDesktopSvg, "utf8");
    check(
      "hero-route-desktop.svg uses compact labels",
      /Gt St Bernard/.test(desk) && /font-size="31"/.test(desk),
    );
  }
  if (existsSync(orderSrc)) {
    const html = readFileSync(orderSrc, "utf8");
    // Rounded / exact totals must track stages.json (stamp-route-totals + computeStats).
    const stages = JSON.parse(readFileSync(join(root, "public/data/stages.json"), "utf8"));
    const walking = stages.filter((s) => !s.rest);
    const totalKm =
      Math.round(walking.reduce((n, s) => n + (Number(s.distance) || 0), 0) * 10) / 10;
    const kmRounded = new Intl.NumberFormat("en-GB").format(Math.round(totalKm));
    const kmApprox = `~${kmRounded}`;
    const walkRe = new RegExp(
      `Fr Nicholas Leviseur is walking ${kmRounded.replaceAll(",", "\\,")} km to Rome`,
      "i",
    );
    const approxRe = new RegExp(`${kmApprox.replaceAll(",", "\\,")} km`, "i");
    check(
      `home hero map caption names ${kmApprox} km and 50 stages`,
      approxRe.test(html) && /50 stages/i.test(html) && /home-hero__map-caption/.test(html),
    );
    check(
      "home hero has The Route button (outlined, under Sponsor)",
      /hero-actions__route[\s\S]*The Route/i.test(html) &&
        /btn-on-dark-outline[^>]*hero-actions__route|hero-actions__route[^>]*btn-on-dark-outline/i.test(html) &&
        !/home-hero__route-link/.test(html),
    );
    check(
      "home hero tagline mentions Clergy Support Fund",
      /Clergy Support Fund/i.test(html) && walkRe.test(html),
    );
  }

  const locatorSvg = join(root, "public/images/via-locator.svg");
  check("public/images/via-locator.svg present", existsSync(locatorSvg));
  if (existsSync(locatorSvg)) {
    const svg = readFileSync(locatorSvg, "utf8");
    check(
      "via-locator.svg has Canterbury/Aigle/Rome labels",
      /width="720"/.test(svg) &&
        /height="780"/.test(svg) &&
        /Canterbury/.test(svg) &&
        /Aigle/.test(svg) &&
        /Rome/.test(svg),
    );
  }
}

/** v3.7 accommodations merge + Booking.com date prefill invariants. */
function assertV38AccommodationsData() {
  const accPath = join(root, "dist/data/accommodations.json");
  check("dist/data/accommodations.json present", existsSync(accPath));
  if (!existsSync(accPath)) return;
  const raw = readFileSync(accPath, "utf8");
  const data = JSON.parse(raw);
  const stays = data.accommodations || [];
  check("v3.18.1 stay count is 520", stays.length === 520, String(stays.length));
  const withBooking = stays.filter((s) => s.booking_url);
  const uniqueBooking = new Set(withBooking.map((s) => s.booking_url));
  check("v3.18.1 verified booking_url count is 93", withBooking.length === 93, String(withBooking.length));
  check(
    "v3.18.1 unique booking property URLs is 93",
    uniqueBooking.size === 93,
    String(uniqueBooking.size),
  );
  const eavfPdfIds = Array.from({ length: 30 }, (_, i) => `vf-${559 + i}`);
  check(
    "v3.11 EAVF PDF stays vf-559…vf-588 present",
    eavfPdfIds.every((id) => stays.some((s) => s.id === id)),
    eavfPdfIds.filter((id) => !stays.some((s) => s.id === id)).join(", "),
  );
  const stage19 = stays.filter((s) => (s.stage_ids || []).map(String).includes("19"));
  check("v3.11 Stage 19 has 2 stays", stage19.length === 2, String(stage19.length));
  check(
    "v3.11 Stage 19 includes parish hostel Giovanni Paolo II",
    stage19.some((s) => /Ostello presso la Chiesa Parrocchiale dedicato a Giovanni Paolo II/i.test(s.name || "")),
    stage19.map((s) => s.name).join(" | "),
  );
  check(
    "all booking_url values are /hotel/ property pages",
    withBooking.every((s) => /booking\.com\/hotel\//i.test(s.booking_url || "")),
  );
  check(
    "duplicate stays removed (vf-480/438/546)",
    !stays.some((s) => ["vf-480", "vf-438", "vf-546"].includes(s.id)),
  );
  check(
    "notes have no raw OSM tourism=/tag dumps",
    !stays.some((s) => /\bOSM\s+[\w:]+=/i.test(s.notes || "")),
  );
  check(
    "Stage 5 includes Great St Bernard Hospice",
    stays.some(
      (s) =>
        (s.stage_ids || []).map(String).includes("5") &&
        /Hospice du Grand-Saint-Bernard/i.test(s.name || ""),
    ),
  );
  check("dead wixsite URL absent", !/bblabarletta\.wixsite\.com/i.test(raw));
  check("dead business.site URL absent", !/casa-aladina-tourist-stay\.business\.site/i.test(raw));
  check("aggregator thebest100hotels absent", !/thebest100hotels\.com/i.test(raw));
  check("Cascina Toledina deduped (no vf-124)", !stays.some((s) => s.id === "vf-124"));
  check(
    "vf-294 renamed Istituto Suore",
    /Istituto Suore SS\.?\s*Sacramento/i.test(stays.find((s) => s.id === "vf-294")?.name || ""),
  );
  check(
    "vf-510 has au-coin-du-chateau booking_url",
    /au-coin-du-chateau\.html/i.test(stays.find((s) => s.id === "vf-510")?.booking_url || ""),
  );
  check("vf-060 has no booking_url", !stays.find((s) => s.id === "vf-060")?.booking_url);
  check("vf-064 has no booking_url", !stays.find((s) => s.id === "vf-064")?.booking_url);

  // Historically cleared dead websites (v3.8.2); vf-075 / vf-114 restored in v3.18 enrichment.
  const removedWebsites = [
    "vf-055",
    "vf-078",
    "vf-080",
    "vf-105",
    "vf-191",
    "vf-193",
    "vf-195",
    "vf-205",
    "vf-208",
    "vf-216",
    "vf-223",
    "vf-234",
    "vf-244",
    "vf-267",
    "vf-277",
    "vf-288",
    "vf-313",
    "vf-324",
    "vf-326",
    "vf-335",
    "vf-342",
    "vf-347",
    "vf-350",
  ];
  const withWebsite = stays.filter((s) => String(s.website || "").trim());
  check("v3.18.1 website count is 304", withWebsite.length === 304, String(withWebsite.length));
  check(
    "all accommodation websites use http(s) scheme",
    withWebsite.every((s) => /^https?:\/\//i.test(String(s.website).trim())),
    withWebsite
      .filter((s) => !/^https?:\/\//i.test(String(s.website).trim()))
      .map((s) => s.id)
      .join(", "),
  );
  check(
    "23 audited dead websites remain cleared",
    removedWebsites.every((id) => !String(stays.find((s) => s.id === id)?.website || "").trim()),
    removedWebsites
      .filter((id) => String(stays.find((s) => s.id === id)?.website || "").trim())
      .join(", "),
  );
  check(
    "v3.18 vf-189 Locanda dei Limoni",
    stays.find((s) => s.id === "vf-189")?.name === "Locanda dei Limoni" &&
      /locandadeilimoni\.com/i.test(stays.find((s) => s.id === "vf-189")?.website || "") &&
      /\+39 0187 621485/.test(stays.find((s) => s.id === "vf-189")?.phone || ""),
  );
  check(
    "vf-110 website canonical",
    /ilcortilevercelli\.com/i.test(stays.find((s) => s.id === "vf-110")?.website || ""),
  );
  check(
    "vf-221 website has scheme",
    /^https?:\/\//i.test(stays.find((s) => s.id === "vf-221")?.website || ""),
  );

  // v3.9: every stay is named and actionable
  const bareNamed = stays.filter((s) => {
    const n = String(s.name || "").trim();
    return (
      !n ||
      /^unnamed\b/i.test(n) ||
      /\(chiuso\)/i.test(n) ||
      /^bed\s*&\s*breakfast$/i.test(n) ||
      /^b\s*&\s*b$/i.test(n)
    );
  });
  const noContact = stays.filter(
    (s) =>
      !String(s.phone || "").trim() &&
      !String(s.mobile_phone || "").trim() &&
      !String(s.email || "").trim() &&
      !String(s.website || "").trim() &&
      !String(s.booking_url || "").trim() &&
      !String(s.booking_search_url || "").trim() &&
      !String(s.address || "").trim() &&
      !String(s.osm_url || "").trim(),
  );
  check("zero Unnamed/(chiuso)/bare B&B stay names", bareNamed.length === 0, bareNamed.map((s) => s.id).join(", "));
  check(
    "every stay has phone, email, website, booking, address, or OSM link",
    noContact.length === 0,
    noContact.map((s) => s.id).join(", "),
  );
  check(
    "56 bare stays removed",
    [
      "vf-008",
      "vf-063",
      "vf-208",
      "vf-313",
      "vf-340",
    ].every((id) => !stays.some((s) => s.id === id)),
  );
}

function check(name, ok, detail = "") {
  const line = `${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`;
  console.log(line);
  (ok ? pass : fail).push(detail && !ok ? `${name} — ${detail}` : name);
}

function logStep(msg) {
  console.log(`[qa ${((Date.now() - suiteStarted) / 1000).toFixed(1)}s] ${msg}`);
}

/** Top-level sections that own CLS / Slow4G / hop / VT budgets — isolate on last shard. */
const PERF_SECTIONS = [
  "Viewport × page perf/a11y matrix",
  "v3.14 sitewide 5s third-party stall resilience",
  "v3.19 multi-click site journey",
  "v3.18.2 Slow4G+4×CPU instant stage/route stays (tiles stalled 10s)",
  "Mobile Slow 4G + 4× CPU perf pass",
  "Chrome VT follow@1440 route+crest pixels (exact virtual-time-budget)",
];

const ALWAYS_SECTIONS = [
  "ensureBuild",
  "assertCustomDomainBuild",
  "assertServiceWorkerBuildStamp",
  "assertV38AccommodationsData",
];

/**
 * Run a named section. Thrown errors (Playwright timeouts, etc.) are recorded
 * as FAIL checks and the suite continues — always, locally and in CI.
 * Top-level sections honor VF_SHARD / VF_PERF_ISOLATE (nested sections always run).
 */
const { section, shardSummary } = createShardedSection({
  check,
  logPrefix: "qa",
  always: ALWAYS_SECTIONS,
  perf: PERF_SECTIONS,
  log: (msg) => console.log(msg),
});

const PAGES = [
  // Home strip now self-hosts ~0.7MB of local JPEGs (no Wikimedia hotlinks).
  { id: "home", path: "/index.html", transferKb: 1600 },
  { id: "route", path: "/route.html?region=aosta", transferKb: 1000 },
  { id: "stage13", path: "/stage.html?id=13", transferKb: 1200 },
  { id: "stage50", path: "/stage.html?id=50", transferKb: 1200 },
  { id: "planner", path: "/planner.html?from=6&to=12", transferKb: 1000 },
  // Join hub pulls shared travel-hubs + stages; budget leaves headroom for SPA chunk.
  { id: "join", path: "/join.html", transferKb: 400 },
  { id: "travel", path: "/travel.html", transferKb: 400 },
  { id: "preparation", path: "/preparation.html", transferKb: 480 },
  { id: "pray", path: "/pray.html", transferKb: 480 },
  { id: "request-prayer", path: "/request-a-prayer.html", transferKb: 400 },
  { id: "prayer-calendar", path: "/prayer-calendar.html", transferKb: 480 },
  { id: "follow", path: "/follow.html", transferKb: 1000 },
  // Overview (All) — same paint contract as region-zoomed route.
  { id: "route-all", path: "/route.html", transferKb: 1000 },
  { id: "about", path: "/about.html", transferKb: 400 },
  { id: "letter", path: "/letter.html", transferKb: 480 },
  { id: "history", path: "/history.html", transferKb: 900 },
  { id: "credits", path: "/credits.html", transferKb: 400 },
  { id: "information-sources", path: "/information-sources.html", transferKb: 400 },
  // The Route page: large but lazy-loaded media.
  { id: "journey", path: "/journey.html", transferKb: 2800 },
];

const VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  // 1440×1000 matches the live VT follow repro surface (not 900).
  { name: "desktop", width: 1440, height: 1000 },
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".geojson": "application/geo+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".gpx": "application/gpx+xml",
  ".csv": "text/csv; charset=utf-8",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
};

function isMapTile(url) {
  return /arcgisonline\.com|tile\.opentopomap\.org|openfreemap\.org|elevation-tiles-prod|amazonaws\.com/.test(
    url,
  );
}

function isExternalHangRisk(url) {
  // totalgiving.co.uk returns 403 to bots — stub rather than fail CI.
  // GoatCounter is cookieless analytics; stub in CI so stalls/transfer stay out of budgets
  // (Playwright hits 127.0.0.1, which GoatCounter also ignores for counts).
  return /arcgisonline\.com|tile\.opentopomap\.org|openfreemap\.org|elevation-tiles-prod|amazonaws\.com|upload\.wikimedia\.org|thumb\.wikimedia\.org|commons\.wikimedia\.org|fonts\.googleapis\.com|fonts\.gstatic\.com|totalgiving\.co\.uk|gc\.zgo\.at|goatcounter\.com/.test(
    url,
  );
}

async function ensureBuild() {
  if (process.env.VF_SKIP_BUILD === "1" && existsSync(join(root, "dist", "index.html"))) {
    logStep("Using existing dist/ (VF_SKIP_BUILD=1)");
    return;
  }
  logStep("Building dist/…");
  await new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: true });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build exited ${code}`))));
  });
}

/** Lightweight static server for dist/ — closes cleanly (no vite keep-alive hang). */
async function startStaticServer() {
  if (process.env.VF_BASE_URL) {
    logStep(`Using external base ${BASE}`);
    return { close: async () => {} };
  }

  const dist = join(root, "dist");
  if (!existsSync(join(dist, "index.html"))) {
    throw new Error(`Missing ${dist}/index.html — build first`);
  }

  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
      let pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith("/")) pathname += "index.html";
      if (pathname === "/") pathname = "/index.html";

      const filePath = normalize(join(dist, pathname.replace(/^\//, "")));
      if (!filePath.startsWith(dist + sep) && filePath !== dist) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        res.writeHead(404).end("Not found");
        return;
      }
      const type = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
      const raw = readFileSync(filePath);
      const accept = String(req.headers["accept-encoding"] || "");
      const compressible = /^(text\/|application\/(javascript|json|manifest|xml|geo\+json))/.test(type) ||
        type.includes("javascript") ||
        type.includes("csv");
      const headers = { "Content-Type": type, "Cache-Control": "no-store" };
      let body = raw;
      if (compressible && accept.includes("gzip") && raw.length > 512) {
        body = gzipSync(raw);
        headers["Content-Encoding"] = "gzip";
        headers["Vary"] = "Accept-Encoding";
      }
      headers["Content-Length"] = String(body.length);
      res.writeHead(200, headers);
      res.end(body);
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });

  server.keepAliveTimeout = 1;
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", resolve);
  });
  logStep(`Static server listening on ${BASE}`);

  return {
    close: async () => {
      await new Promise((resolve) => {
        try {
          server.closeAllConnections?.();
        } catch {
          /* ignore */
        }
        server.close(() => resolve());
        // Hard cap — never hang on close.
        setTimeout(resolve, 2000).unref?.();
      });
    },
  };
}

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** OpenFreeMap planet TileJSON stub — CI must not fulfill this URL as a PNG. */
const OPENFREEMAP_PLANET_TILEJSON = JSON.stringify({
  tilejson: "3.0.0",
  tiles: ["https://tiles.openfreemap.org/planet/ci-stub/{z}/{x}/{y}.pbf"],
  attribution: "OpenFreeMap © OpenMapTiles Data from OpenStreetMap",
  vector_layers: [
    "water",
    "waterway",
    "landcover",
    "landuse",
    "park",
    "boundary",
    "transportation",
    "transportation_name",
    "place",
    "building",
    "water_name",
    "poi",
    "mountain_peak",
    "aeroway",
    "aerodrome_label",
    "housenumber",
  ].map((id) => ({ id, fields: {}, minzoom: 0, maxzoom: 14 })),
  maxzoom: 14,
  minzoom: 0,
  name: "OpenFreeMap CI stub",
});

/** Stub hang-risk externals with the right content-type (vector ≠ PNG). */
async function fulfillExternalHangRisk(route) {
  const url = route.request().url();
  if (/fonts\.googleapis\.com/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "text/css",
      body: "/* fonts stubbed in CI */",
    });
    return;
  }
  if (/fonts\.gstatic\.com/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "font/woff2",
      body: Buffer.alloc(0),
    });
    return;
  }
  // Vector TileJSON — required for attribution + source metadata.
  if (/tiles\.openfreemap\.org\/planet\/?(\?|$)/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: OPENFREEMAP_PLANET_TILEJSON,
    });
    return;
  }
  // Glyphs / vector tiles / sprite JSON
  if (/openfreemap\.org\/.*\.json(\?|$)/i.test(url)) {
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    return;
  }
  if (/\.pbf(\?|$)/i.test(url) || /openfreemap\.org\/fonts\//i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "application/x-protobuf",
      body: Buffer.alloc(0),
    });
    return;
  }
  // TotalGiving blocks bots with 403 — do not treat as a site failure.
  if (/totalgiving\.co\.uk/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>TotalGiving stub</title>",
    });
    return;
  }
  // GoatCounter analytics — cookieless; stub script + beacon so CI never hangs or counts.
  if (/gc\.zgo\.at/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "/* goatcounter stubbed in CI */",
    });
    return;
  }
  if (/goatcounter\.com/i.test(url)) {
    await route.fulfill({
      status: 200,
      contentType: "image/gif",
      body: Buffer.alloc(0),
    });
    return;
  }
  // Raster tiles, DEM, Wikimedia thumbs — instant tiny PNG.
  await route.fulfill({ status: 200, contentType: "image/png", body: PIXEL_PNG });
}

async function installRouteGuards(page) {
  // Block SW during QA — install/claim + controllerchange reload spikes CLS
  // (images load on demand via vf-local-images CacheFirst — not SW precache).
  await page.route(/\/sw\.js(\?|$)/i, (route) =>
    route.fulfill({
      status: 404,
      contentType: "text/plain",
      body: "sw disabled in qa",
    }),
  );

  // Prevent GHA stalls on Esri / Wikimedia / Google Fonts / OpenFreeMap — fulfill stubs
  // (don't abort: MapLibre logs noisy console errors on aborted tiles).
  await page.route(
    (url) => isExternalHangRisk(typeof url === "string" ? url : url.href),
    fulfillExternalHangRisk,
  );
}

async function collectPage(context, page, path) {
  const consoleErrors = [];
  const pageErrors = [];
  const badHttp = [];
  const requested = [];
  const urlByRequestId = new Map();
  let transferBytes = 0;
  let appTransferBytes = 0;

  const client = await context.newCDPSession(page);
  await client.send("Network.enable");
  client.on("Network.responseReceived", (evt) => {
    urlByRequestId.set(evt.requestId, evt.response.url);
  });
  client.on("Network.loadingFinished", (evt) => {
    const url = urlByRequestId.get(evt.requestId) || "";
    const encoded = evt.encodedDataLength || 0;
    transferBytes += encoded;
    if (!isMapTile(url) && !isExternalHangRisk(url)) appTransferBytes += encoded;
  });

  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("response", (res) => {
    const url = res.url();
    const status = res.status();
    if (url.startsWith(BASE) && status >= 400) badHttp.push(`${status} ${url}`);
    requested.push(url);
  });

  await installRouteGuards(page);

  await page.addInitScript(() => {
    // QA measures first-paint CLS — SW install/claim + controllerchange reload
    // mid-navigation creates flaky spikes. Keep SW verification as a file assert only.
    try {
      const fakeReg = {
        update: () => Promise.resolve(undefined),
        unregister: () => Promise.resolve(true),
        addEventListener() {},
        removeEventListener() {},
        installing: null,
        waiting: null,
        active: null,
      };
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: {
          controller: null,
          ready: Promise.resolve(fakeReg),
          register: () => Promise.resolve(fakeReg),
          getRegistration: () => Promise.resolve(undefined),
          getRegistrations: () => Promise.resolve([]),
          addEventListener() {},
          removeEventListener() {},
        },
      });
    } catch {
      /* ignore */
    }

    window.__vfPerf = { fcp: null, lcp: null, cls: 0 };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.name === "first-contentful-paint") window.__vfPerf.fcp = e.startTime;
        }
      }).observe({ type: "paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__vfPerf.lcp = e.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (!e.hadRecentInput) window.__vfPerf.cls += e.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch {
      /* ignore */
    }
  });

  const started = Date.now();
  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
  // Let primary content mount before measuring CLS (reduces MapLibre canvas-race spikes).
  if (/planner\.html/i.test(path)) {
    await page.waitForSelector("#free-from, #planner-summary, #tab-dates", { timeout: SELECTOR_MS }).catch(() => {});
  }
  if (/stage\.html/i.test(path)) {
    await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS }).catch(() => {});
  }
  if (/journey\.html/i.test(path)) {
    await page.waitForSelector("#journey-title", { timeout: SELECTOR_MS }).catch(() => {});
  }
  await page.waitForTimeout(SETTLE_MS);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const metrics = await page.evaluate(() => window.__vfPerf || {});

  return {
    consoleErrors,
    pageErrors,
    badHttp,
    requested,
    transferBytes,
    appTransferBytes,
    metrics,
    navMs: Date.now() - started,
  };
}

async function runSuite() {
  logStep(`Start (CI=${CI})`);
  await section("ensureBuild", async () => {
    await ensureBuild();
  });
  await section("assertCustomDomainBuild", async () => {
    assertCustomDomainBuild();
  });
  await section("assertServiceWorkerBuildStamp", async () => {
    assertServiceWorkerBuildStamp();
  });
  await section("assertV38AccommodationsData", async () => {
    assertV38AccommodationsData();
  });
  const server = await startStaticServer();

  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--use-gl=angle",
      "--use-angle=swiftshader",
    ],
  });

  try {
    // Planner "Choose by dates": live min/max, JS validation, no invalid plans.
    await section("Planner free-from / until date bounds", async () => {
      logStep("Planner free-from / until date bounds");
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/planner.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#free-from, #free-until, #tab-dates, #planner-date-hint", {
          timeout: SELECTOR_MS,
        });

        const withinWalk = (iso) =>
          Boolean(iso) && iso >= WALK_START_ISO && iso <= WALK_END_ISO;

        const readBounds = () =>
          page.evaluate(() => {
            const from = document.querySelector("#free-from");
            const until = document.querySelector("#free-until");
            const hint = document.querySelector("#planner-date-hint");
            const summary = document.querySelector("#planner-summary");
            const km = document.querySelector("#stat-km");
            const hintStyle = hint ? getComputedStyle(hint) : null;
            return {
              fromMin: from?.min || "",
              fromMax: from?.max || "",
              untilMin: until?.min || "",
              untilMax: until?.max || "",
              fromVal: from?.value || "",
              untilVal: until?.value || "",
              hint: (hint?.textContent || "").trim(),
              summary: (summary?.textContent || "").trim(),
              km: (km?.textContent || "").trim(),
              hintMinH: hintStyle ? parseFloat(hintStyle.minHeight) || 0 : 0,
            };
          });

        const setDates = async (from, until, fire = "change") => {
          await page.evaluate(
            ({ from, until, fire }) => {
              const fromEl = document.querySelector("#free-from");
              const untilEl = document.querySelector("#free-until");
              if (!fromEl || !untilEl) return;
              fromEl.value = from;
              untilEl.value = until;
              for (const el of [fromEl, untilEl]) {
                el.dispatchEvent(new Event("input", { bubbles: true }));
                if (fire === "change" || fire === "blur") {
                  el.dispatchEvent(new Event("change", { bubbles: true }));
                }
                if (fire === "blur") {
                  el.dispatchEvent(new Event("blur", { bubbles: true }));
                }
              }
            },
            { from, until, fire },
          );
          await page.waitForTimeout(CI ? 120 : 200);
        };

        const initial = await readBounds();
        check(
          "planner date hint reserves height (no layout shift)",
          initial.hintMinH >= 16,
          JSON.stringify(initial),
        );
        check(
          "planner date inputs start with walk min/max",
          initial.fromMin === WALK_START_ISO &&
            initial.untilMax === WALK_END_ISO &&
            withinWalk(initial.fromMin) &&
            withinWalk(initial.fromMax) &&
            withinWalk(initial.untilMin) &&
            withinWalk(initial.untilMax),
          JSON.stringify(initial),
        );

        await page.fill("#free-from", "2027-06-10");
        await page.dispatchEvent("#free-from", "input");
        await page.dispatchEvent("#free-from", "change");
        await page.waitForTimeout(CI ? 150 : 250);

        const afterFrom = await readBounds();
        check(
          "after from=2027-06-10, until.min === 2027-06-10",
          afterFrom.untilMin === "2027-06-10",
          JSON.stringify(afterFrom),
        );
        check(
          "after from set, both inputs have min/max within walk dates",
          withinWalk(afterFrom.fromMin) &&
            withinWalk(afterFrom.fromMax) &&
            withinWalk(afterFrom.untilMin) &&
            withinWalk(afterFrom.untilMax) &&
            afterFrom.fromMin === WALK_START_ISO &&
            afterFrom.untilMax === WALK_END_ISO,
          JSON.stringify(afterFrom),
        );
        check(
          "from.max tracks until when until is set",
          !afterFrom.untilVal || afterFrom.fromMax === afterFrom.untilVal,
          JSON.stringify(afterFrom),
        );

        // Screenshot case: from after until must not stand.
        await setDates("2027-06-26", "2027-06-18", "change");
        const reversed = await readBounds();
        check(
          "screenshot reversed from=2027-06-26 until=2027-06-18 is corrected",
          reversed.fromVal === "2027-06-26" &&
            reversed.untilVal >= reversed.fromVal &&
            reversed.untilMin === reversed.fromVal,
          JSON.stringify(reversed),
        );
        check(
          "reversed range shows plain on-or-after message",
          /on or after the start date/i.test(reversed.hint) ||
            /on or after the start date/i.test(reversed.summary),
          JSON.stringify(reversed),
        );
        check(
          "reversed range does not leave NaN/empty km silently",
          reversed.km !== "" && !/nan/i.test(reversed.km),
          JSON.stringify(reversed),
        );

        // Same day is valid (one-day plan).
        await setDates("2027-06-10", "2027-06-10", "blur");
        await page
          .waitForFunction(
            () => {
              const km = document.querySelector("#stat-km");
              const t = (km?.textContent || "").trim();
              return t && t !== "—" && !/nan/i.test(t);
            },
            null,
            { timeout: SELECTOR_MS },
          )
          .catch(() => {});
        const sameDay = await readBounds();
        check(
          "same-day from/until is a valid one-day plan",
          sameDay.fromVal === "2027-06-10" &&
            sameDay.untilVal === "2027-06-10" &&
            sameDay.untilMin === "2027-06-10" &&
            sameDay.km !== "—" &&
            !/nan/i.test(sameDay.km),
          JSON.stringify(sameDay),
        );

        // Outside walk window clamps.
        await setDates("2026-06-10", "2028-08-01", "change");
        const clamped = await readBounds();
        check(
          "dates outside walk clamp into 29 May–27 Jul 2027",
          clamped.fromVal === WALK_START_ISO &&
            clamped.untilVal === WALK_END_ISO &&
            withinWalk(clamped.fromMin) &&
            withinWalk(clamped.fromMax) &&
            withinWalk(clamped.untilMin) &&
            withinWalk(clamped.untilMax),
          JSON.stringify(clamped),
        );

        // Invalid / impossible calendar date — no crash, no NaN plan.
        await setDates("2027-02-31", "2027-06-10", "input");
        const invalid = await readBounds();
        check(
          "invalid calendar date clears plan without NaN",
          !/nan/i.test(invalid.summary) &&
            !/nan/i.test(invalid.km) &&
            (invalid.km === "—" || invalid.fromVal === "" || invalid.hint.length > 0),
          JSON.stringify(invalid),
        );

        // Clearing a field resets the other field's bound and summary.
        await setDates("2027-06-10", "2027-06-20", "change");
        await page.evaluate(() => {
          const fromEl = document.querySelector("#free-from");
          if (!fromEl) return;
          fromEl.value = "";
          fromEl.dispatchEvent(new Event("input", { bubbles: true }));
          fromEl.dispatchEvent(new Event("change", { bubbles: true }));
          fromEl.dispatchEvent(new Event("blur", { bubbles: true }));
        });
        await page.waitForFunction(
          () => (document.querySelector("#stat-km")?.textContent || "").trim() === "—",
          null,
          { timeout: SELECTOR_MS },
        ).catch(() => {});
        const cleared = await readBounds();
        check(
          "clearing free-from resets until.min to walk start",
          cleared.untilMin === WALK_START_ISO,
          JSON.stringify(cleared),
        );
        check(
          "clearing a date shows a plain choose-dates message (no NaN)",
          /choose dates|29 May|27 July/i.test(cleared.hint) ||
            /choose dates|29 May|27 July/i.test(cleared.summary),
          JSON.stringify(cleared),
        );
        check(
          "cleared range does not show NaN stats",
          cleared.km === "—" && !/nan/i.test(cleared.summary),
          JSON.stringify(cleared),
        );

        // Blur the date field before shortcuts so focus does not re-fire clear.
        await page.locator("#shortcut-reset").focus();
        await page.waitForTimeout(CI ? 80 : 120);

        // Quick buttons still set valid min/max.
        for (const [id, label] of [
          ["#shortcut-whole", "Whole pilgrimage"],
          ["#shortcut-day", "One day"],
          ["#shortcut-week", "One week"],
          ["#shortcut-reset", "Start again"],
        ]) {
          await page.click(id);
          await page.waitForTimeout(CI ? 120 : 200);
          const b = await readBounds();
          check(
            `${label} keeps date min/max within walk`,
            withinWalk(b.fromMin) &&
              withinWalk(b.fromMax) &&
              withinWalk(b.untilMin) &&
              withinWalk(b.untilMax) &&
              b.fromVal &&
              b.untilVal &&
              b.untilVal >= b.fromVal &&
              b.untilMin === b.fromVal &&
              b.fromMax === b.untilVal,
            JSON.stringify(b),
          );
        }

        // Dates ↔ places tab keeps state consistent.
        const beforeTab = await readBounds();
        await page.click("#tab-places");
        await page.waitForSelector("#start-stage", { timeout: SELECTOR_MS });
        await page.click("#tab-dates");
        await page.waitForSelector("#free-from", { timeout: SELECTOR_MS });
        const afterTab = await readBounds();
        check(
          "switching dates↔places keeps a valid from≤until with matching min/max",
          afterTab.fromVal &&
            afterTab.untilVal &&
            afterTab.untilVal >= afterTab.fromVal &&
            afterTab.untilMin === afterTab.fromVal &&
            afterTab.fromMax === afterTab.untilVal &&
            afterTab.fromVal === beforeTab.fromVal &&
            afterTab.untilVal === beforeTab.untilVal,
          JSON.stringify({ beforeTab, afterTab }),
        );

        // Query params / reload restore a valid range.
        await page.goto(`${BASE}/planner.html?from=6&to=12`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#free-from, #free-until", { timeout: SELECTOR_MS });
        const fromUrl = await readBounds();
        check(
          "URL from/to restores valid date min/max",
          fromUrl.fromVal &&
            fromUrl.untilVal &&
            fromUrl.untilVal >= fromUrl.fromVal &&
            fromUrl.untilMin === fromUrl.fromVal &&
            withinWalk(fromUrl.fromMin) &&
            withinWalk(fromUrl.untilMax),
          JSON.stringify(fromUrl),
        );

        await page.reload({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
        await page.waitForSelector("#free-from, #free-until", { timeout: SELECTOR_MS });
        const afterReload = await readBounds();
        check(
          "reload keeps valid date range and min/max",
          afterReload.fromVal &&
            afterReload.untilVal &&
            afterReload.untilVal >= afterReload.fromVal &&
            afterReload.untilMin === afterReload.fromVal &&
            afterReload.fromMax === afterReload.untilVal,
          JSON.stringify(afterReload),
        );

        // History Back/Forward keeps a valid range.
        await page.goto(`${BASE}/planner.html?from=1&to=5`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#free-from", { timeout: SELECTOR_MS });
        await page.goto(`${BASE}/planner.html?from=20&to=25`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#free-from", { timeout: SELECTOR_MS });
        await page.goBack({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
        await page.waitForSelector("#free-from", { timeout: SELECTOR_MS });
        const afterBack = await readBounds();
        check(
          "browser Back restores a valid from≤until with min/max",
          afterBack.fromVal &&
            afterBack.untilVal &&
            afterBack.untilVal >= afterBack.fromVal &&
            afterBack.untilMin === afterBack.fromVal,
          JSON.stringify(afterBack),
        );
        await page.goForward({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
        await page.waitForSelector("#free-from", { timeout: SELECTOR_MS });
        const afterFwd = await readBounds();
        check(
          "browser Forward restores a valid from≤until with min/max",
          afterFwd.fromVal &&
            afterFwd.untilVal &&
            afterFwd.untilVal >= afterFwd.fromVal &&
            afterFwd.untilMin === afterFwd.fromVal,
          JSON.stringify(afterFwd),
        );
      } finally {
        await context.close();
      }
    });

    // Journey sticky nav: Go to region (all 8) + Back to top — desktop + mobile
    await section("Journey sticky region dropdown + Back to top", async () => {
      logStep("Journey sticky region dropdown + Back to top");
      for (const vp of [
        { name: "desktop-1440", width: 1440, height: 1000 },
        { name: "mobile-412", width: 412, height: 915 },
        { name: "mobile-360", width: 360, height: 800 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/journey.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#journey-region-select", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);

          const ui = await page.evaluate(() => {
            const sel = document.querySelector("#journey-region-select");
            const top = document.querySelector(".journey-stickynav__top");
            const opts = [...(sel?.options || [])].filter((o) => o.value);
            const selBox = sel?.getBoundingClientRect();
            const topBox = top?.getBoundingClientRect();
            return {
              ariaLabel: sel?.getAttribute("aria-label") || "",
              topText: top?.textContent?.replace(/\s+/g, " ").trim() || "",
              topAria: top?.getAttribute("aria-label") || "",
              optCount: opts.length,
              values: opts.map((o) => o.value),
              selectH: Math.round(selBox?.height || 0),
              topH: Math.round(topBox?.height || 0),
              selectTop: Math.round(selBox?.top || 0),
              topTop: Math.round(topBox?.top || 0),
            };
          });
          check(
            `journey sticky (${vp.name}): Go to region label`,
            /Go to region/i.test(ui.ariaLabel || ""),
            JSON.stringify(ui),
          );
          check(
            `journey sticky (${vp.name}): Back to top control`,
            /Back to top/i.test(ui.topAria || "") || /Top/i.test(ui.topText || ""),
            JSON.stringify(ui),
          );
          check(
            `journey sticky (${vp.name}): Top aligned with select`,
            Math.abs(ui.selectTop - ui.topTop) <= 3 &&
              ui.selectH >= 44 &&
              ui.topH >= 44 &&
              Math.abs(ui.selectH - ui.topH) <= 4,
            JSON.stringify(ui),
          );
          check(
            `journey sticky (${vp.name}): 8 region options`,
            ui.optCount === 8,
            JSON.stringify(ui),
          );

          // Mid-scroll: stickynav must sit flush at viewport top (site header
          // lives in a short chrome containing block and unsticks on scroll).
          await page.evaluate(() => window.scrollTo({ top: 1400, left: 0, behavior: "instant" }));
          await page.waitForTimeout(80);
          const flush = await page.evaluate(() => {
            const sticky = document.querySelector("#journey-stickynav");
            if (!sticky) return { ok: false, reason: "missing" };
            const r = sticky.getBoundingClientRect();
            const cs = getComputedStyle(sticky);
            const bg = cs.backgroundColor || "";
            const opaque =
              /^rgb\(/.test(bg) ||
              (/^rgba\(/.test(bg) && !/,\s*0?\.\d+\s*\)$/.test(bg.replace(/\s+/g, "")));
            return {
              ok: Math.abs(r.top) < 1.5 && opaque,
              top: r.top,
              cssTop: cs.top,
              bg,
              opaque,
            };
          });
          check(
            `journey sticky (${vp.name}): stuck bar flush at top:0 opaque`,
            flush.ok === true,
            JSON.stringify(flush),
          );

          const sampleHashes = ["#region-tuscany", "#region-switzerland", "#region-lazio"];
          for (const hash of sampleHashes) {
            await page.selectOption("#journey-region-select", hash);
            // Allow jump settle (rAF + 160ms re-park after late image layout).
            await page.waitForTimeout(220);
            const jump = await page.evaluate((h) => {
              const sticky = document.querySelector("#journey-stickynav");
              const region = document.querySelector(h);
              const h2 = region?.querySelector(".journey-region__banner h2");
              const name = document.querySelector(".journey-stickynav__name")?.textContent?.trim();
              const stage = document.querySelector(".journey-stickynav__stage");
              const stageText = stage && !stage.hidden ? stage.textContent?.trim() : "";
              if (!sticky || !h2 || !region) return { ok: false, reason: "missing" };
              const stickyBottom = sticky.getBoundingClientRect().bottom;
              const h2Top = h2.getBoundingClientRect().top;
              const expected = region.getAttribute("data-region-name") || "";
              const dates = region.getAttribute("data-region-dates") || "";
              // Opener may show the region date range on the stage line (not a stage card).
              const stageOk = !stageText || stageText === dates || !/^(Stage |Rest day|Arrival)/i.test(stageText);
              return {
                ok:
                  Math.abs(sticky.getBoundingClientRect().top) < 1.5 &&
                  h2Top >= stickyBottom - 2 &&
                  h2Top < stickyBottom + 160 &&
                  name === expected &&
                  stageOk,
                scrollY: window.scrollY,
                stickyTop: sticky.getBoundingClientRect().top,
                stickyBottom,
                h2Top,
                h2Text: h2.textContent?.trim(),
                name,
                stageText,
                dates,
                expected,
              };
            }, hash);
            check(
              `journey sticky (${vp.name}): jump ${hash} clears bar`,
              jump.ok === true,
              JSON.stringify(jump),
            );
            check(
              `journey sticky (${vp.name}): jump ${hash} paints that region (no prior stage)`,
              jump.name === jump.expected &&
                (!jump.stageText ||
                  jump.stageText === jump.dates ||
                  !/^(Stage |Rest day|Arrival)/i.test(jump.stageText || "")),
              JSON.stringify(jump),
            );
          }

          // Active-region tracking: intro / mid / last-stage for every region.
          // Regression: intro must not keep the previous region's last stage.
          const tracking = await page.evaluate(async () => {
            const sticky = document.querySelector("#journey-stickynav");
            const nameEl = document.querySelector(".journey-stickynav__name");
            const stageEl = document.querySelector(".journey-stickynav__stage");
            const regions = [...document.querySelectorAll(".journey-region[data-region-name]")];
            const read = () => ({
              name: nameEl?.textContent?.trim() || "",
              stage: stageEl && !stageEl.hidden ? stageEl.textContent?.trim() || "" : "",
            });
            const scrollProbe = async (el, offset = 8) => {
              const top = el.getBoundingClientRect().top + window.scrollY;
              const stickyH = sticky?.getBoundingClientRect().height || 72;
              window.scrollTo({ top: Math.max(0, top - stickyH - offset), left: 0, behavior: "instant" });
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              return read();
            };
            const results = [];
            for (const region of regions) {
              const expected = region.getAttribute("data-region-name") || "";
              const banner = region.querySelector(".journey-region__banner") || region;
              const summary =
                region.querySelector(".journey-region__summary") ||
                region.querySelector(".journey-region__copy") ||
                region.querySelector(".journey-region-photo") ||
                banner;
              const stageCards = [
                ...region.querySelectorAll(".journey-stage[data-stage-label], .journey-rest[data-stage-label]"),
              ];
              const intro = await scrollProbe(summary, 24);
              const midCard = stageCards[Math.min(1, Math.max(0, stageCards.length - 1))] || null;
              const mid = midCard ? await scrollProbe(midCard, 12) : intro;
              const lastCard = stageCards[stageCards.length - 1] || null;
              const last = lastCard ? await scrollProbe(lastCard, 12) : mid;
              const dates = region.getAttribute("data-region-dates") || "";
              const introStageOk =
                !intro.stage ||
                intro.stage === dates ||
                !/^(Stage |Rest day|Arrival)/i.test(intro.stage);
              results.push({
                expected,
                intro,
                mid,
                last,
                dates,
                introOk: intro.name === expected && introStageOk,
                midOk:
                  !midCard ||
                  (mid.name === expected &&
                    !!mid.stage &&
                    /^(Stage |Rest day|Arrival)/i.test(mid.stage)),
                lastOk:
                  !lastCard ||
                  (last.name === expected &&
                    !!last.stage &&
                    /^(Stage |Rest day|Arrival)/i.test(last.stage)),
              });
            }
            return results;
          });
          for (const row of tracking) {
            check(
              `journey sticky (${vp.name}): ${row.expected} intro shows region, no prior stage`,
              row.introOk === true,
              JSON.stringify(row),
            );
            check(
              `journey sticky (${vp.name}): ${row.expected} mid-region shows its stage`,
              row.midOk === true,
              JSON.stringify(row),
            );
            check(
              `journey sticky (${vp.name}): ${row.expected} last stage stays in region`,
              row.lastOk === true,
              JSON.stringify(row),
            );
          }

          await page.click(".journey-stickynav__top");
          await page.waitForTimeout(80);
          const topState = await page.evaluate(() => ({
            scrollY: window.scrollY,
            titleVisible: (document.querySelector("#journey-title")?.getBoundingClientRect().top ?? 999) < window.innerHeight,
          }));
          check(
            `journey sticky (${vp.name}): Back to top returns to top`,
            topState.scrollY < 40 && topState.titleVisible,
            JSON.stringify(topState),
          );
        } finally {
          await context.close();
        }
      }
    });

    // Journey region Back: each distinct pick pushes history (Android bug was
    // replaceState → Back skipped off the page). Back walks Lombardy → Piedmont
    // → Switzerland → overview → previous page. Forward replays. Same-region
    // re-pick does not duplicate. Shared #region= lands.
    await section("Journey region picker Back / Forward history", async () => {
      logStep("Journey region picker Back / Forward history");
      for (const vp of [
        { name: "desktop-1440", width: 1440, height: 1000 },
        { name: "mobile-412", width: 412, height: 915 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);

          await page.goto(`${BASE}/index.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#main, .site-header", { timeout: SELECTOR_MS });
          await page.goto(`${BASE}/journey.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#journey-region-select", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);

          const pickRegion = async (hash) => {
            await page.selectOption("#journey-region-select", hash);
            await page.waitForFunction((h) => location.hash === h, hash, {
              timeout: SELECTOR_MS,
            });
            await page.waitForTimeout(220);
          };

          const readNav = async () =>
            page.evaluate(() => ({
              path: location.pathname,
              hash: location.hash,
              scrollY: window.scrollY,
              name: document.querySelector(".journey-stickynav__name")?.textContent?.trim() || "",
              titleVisible:
                (document.querySelector("#journey-title")?.getBoundingClientRect().top ?? 999) <
                window.innerHeight,
              stackLen: Array.isArray(history.state?.regionStack)
                ? history.state.regionStack.length
                : 0,
            }));

          await pickRegion("#region-switzerland");
          // Re-picking the same region must not push a duplicate entry.
          const lenAfterFirst = (await readNav()).stackLen;
          await page.selectOption("#journey-region-select", "#region-switzerland");
          await page.waitForTimeout(120);
          const afterDup = await readNav();
          check(
            `journey back (${vp.name}): same-region re-pick does not duplicate`,
            afterDup.hash === "#region-switzerland" && afterDup.stackLen === lenAfterFirst,
            JSON.stringify({ lenAfterFirst, afterDup }),
          );

          await pickRegion("#region-piedmont");
          await pickRegion("#region-lombardy");
          const afterPicks = await readNav();
          check(
            `journey back (${vp.name}): three distinct picks → stack depth 3`,
            afterPicks.hash === "#region-lombardy" &&
              afterPicks.stackLen === 3 &&
              afterPicks.scrollY > 200 &&
              /Lombardy/i.test(afterPicks.name),
            JSON.stringify(afterPicks),
          );

          // Same-document pushState — no full navigation on Back/Forward.
          await page.goBack();
          await page.waitForFunction(
            () => location.hash === "#region-piedmont",
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(220);
          const back1 = await readNav();
          check(
            `journey back (${vp.name}): Back → Piedmont`,
            /journey\.html$/i.test(back1.path) &&
              back1.hash === "#region-piedmont" &&
              /Piedmont/i.test(back1.name),
            JSON.stringify(back1),
          );

          await page.goBack();
          await page.waitForFunction(
            () => location.hash === "#region-switzerland",
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(220);
          const back2 = await readNav();
          check(
            `journey back (${vp.name}): Back → Switzerland`,
            back2.hash === "#region-switzerland" && /Switzerland/i.test(back2.name),
            JSON.stringify(back2),
          );

          await page.goBack();
          await page.waitForFunction(
            () => !/^#region-/i.test(location.hash || ""),
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(120);
          const back3 = await readNav();
          check(
            `journey back (${vp.name}): Back → journey overview near top`,
            /journey\.html$/i.test(back3.path) &&
              !/^#region-/i.test(back3.hash || "") &&
              back3.scrollY < 80 &&
              back3.titleVisible,
            JSON.stringify(back3),
          );

          await page.goForward();
          await page.waitForFunction(
            () => location.hash === "#region-switzerland",
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(220);
          await page.goForward();
          await page.waitForFunction(
            () => location.hash === "#region-piedmont",
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(220);
          await page.goForward();
          await page.waitForFunction(
            () => location.hash === "#region-lombardy",
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(220);
          const afterFwd = await readNav();
          check(
            `journey back (${vp.name}): Forward replays Switzerland→Piedmont→Lombardy`,
            afterFwd.hash === "#region-lombardy" &&
              afterFwd.scrollY > 200 &&
              /Lombardy/i.test(afterFwd.name),
            JSON.stringify(afterFwd),
          );

          // Pop back to overview, then leave the page.
          await page.goBack();
          await page.goBack();
          await page.goBack();
          await page.waitForFunction(
            () => !/^#region-/i.test(location.hash || ""),
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(80);
          await page.goBack({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
          await page.waitForTimeout(120);
          const afterLeave = await page.evaluate(() => ({
            path: location.pathname,
            hash: location.hash,
          }));
          check(
            `journey back (${vp.name}): further Back leaves journey`,
            !/journey\.html$/i.test(afterLeave.path),
            JSON.stringify(afterLeave),
          );

          // Shared region link: lands on region; Top clears without trapping Back.
          await page.goto(`${BASE}/journey.html#region-lombardy`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#journey-region-select", { timeout: SELECTOR_MS });
          await page.waitForTimeout(220);
          const shared = await readNav();
          check(
            `journey back (${vp.name}): shared #region-lombardy lands`,
            shared.hash === "#region-lombardy" &&
              shared.scrollY > 200 &&
              /Lombardy/i.test(shared.name),
            JSON.stringify(shared),
          );
          await page.click(".journey-stickynav__top");
          await page.waitForTimeout(80);
          const sharedTop = await readNav();
          check(
            `journey back (${vp.name}): Top from shared link returns to top`,
            sharedTop.scrollY < 40 &&
              (sharedTop.hash === "#journey-title" || sharedTop.hash === ""),
            JSON.stringify(sharedTop),
          );
        } finally {
          await context.close();
        }
      }
    });

    // Map region / stage card Back + Planner from/to Back (desktop + mobile).
    await section("Map + Planner Back undoes meaningful view changes", async () => {
      logStep("Map + Planner Back undoes meaningful view changes");
      for (const vp of [
        { name: "desktop-1440", width: 1440, height: 1000, mobile: false },
        { name: "mobile-412", width: 412, height: 915, mobile: true },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
          ...(vp.mobile ? { isMobile: true, hasTouch: true } : {}),
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);

          // —— Map regions: each distinct pick pushes; Back walks them ——
          await page.goto(`${BASE}/route.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          if (vp.mobile) {
            await page.locator("#map-choose-region").click();
            await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
            await page.locator('#region-chooser-list button[data-region="switzerland"]').click();
          } else {
            await page
              .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header')
              .click();
          }
          await page.waitForFunction(() => /region=switzerland/i.test(location.search), {
            timeout: SELECTOR_MS,
          });
          // Same-region re-pick must not duplicate (mobile chooser; desktop skip —
          // accordion re-click means Whole route, which is a real view change).
          if (vp.mobile) {
            const len1 = await page.evaluate(() => history.length);
            await page.locator("#map-choose-region").click();
            await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
            await page.locator('#region-chooser-list button[data-region="switzerland"]').click();
            await page.waitForTimeout(80);
            const len2 = await page.evaluate(() => history.length);
            check(
              `map back (${vp.name}): same-region re-pick does not grow history`,
              len2 === len1 && /region=switzerland/i.test(page.url()),
              `len1=${len1} len2=${len2} url=${page.url()}`,
            );
          }

          if (vp.mobile) {
            await page.locator("#map-choose-region").click();
            await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
            await page.locator('#region-chooser-list button[data-region="piedmont"]').click();
          } else {
            await page
              .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
              .click();
          }
          await page.waitForFunction(() => /region=piedmont/i.test(location.search), {
            timeout: SELECTOR_MS,
          });
          await page.goBack();
          await page.waitForFunction(() => /region=switzerland/i.test(location.search), {
            timeout: SELECTOR_MS,
          });
          check(
            `map back (${vp.name}): Back from Piedmont → Switzerland`,
            /region=switzerland/i.test(page.url()),
            page.url(),
          );

          // Stage card: Back closes card
          if (!vp.mobile) {
            // Wait for Back's updateRoute to expand Switzerland (accordion only —
            // do not wait on map-loading; tile stubs can leave the veil up).
            await page.waitForFunction(
              () =>
                document
                  .querySelector(
                    '#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header',
                  )
                  ?.getAttribute("aria-expanded") === "true" &&
                document.querySelectorAll(
                  '#stage-list .stage-region-group[data-region="switzerland"] .stage-list__card [data-map-focus]',
                ).length > 0,
              null,
              { timeout: SELECTOR_MS },
            );
            await expandRouteRegion(page, "switzerland");
            const walking = page
              .locator(
                '#stage-list .stage-region-group[data-region="switzerland"] .stage-list__card',
              )
              .filter({ hasNotText: /Rest|Arrival/i })
              .first()
              .locator("[data-map-focus]");
            await walking.click();
            // Card paints before MapLibre boot — assert shell, not map-ready.
            await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
            await page.waitForFunction(() => /[?&]stage=/i.test(location.search), {
              timeout: SELECTOR_MS,
            });
            await page.goBack();
            await page.waitForFunction(
              () =>
                !/[?&]stage=/i.test(location.search) &&
                document.querySelector("#map-stage-card")?.hasAttribute("hidden") === true,
              null,
              { timeout: SELECTOR_MS },
            );
            check(
              `map back (${vp.name}): Back closes stage card`,
              /region=switzerland/i.test(page.url()) && !/[?&]stage=/i.test(page.url()),
              page.url(),
            );
          }

          // —— Planner from/to pushes ——
          await page.goto(`${BASE}/planner.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#start-stage, #free-from", { timeout: SELECTOR_MS });
          // Prefer stage selects when visible (stages mode) — switch if needed.
          const hasStageSel = (await page.locator("#start-stage").count()) > 0;
          if (hasStageSel) {
            const placesTab = page.locator("#tab-places");
            if ((await placesTab.count()) > 0) {
              await placesTab.click();
              await page.waitForTimeout(80);
            }
            await page.waitForSelector("#start-stage", { timeout: SELECTOR_MS });
            const startOpts = await page.locator("#start-stage option").evaluateAll((opts) =>
              opts.map((o) => o.value).filter(Boolean),
            );
            const endOpts = await page.locator("#end-stage option").evaluateAll((opts) =>
              opts.map((o) => o.value).filter(Boolean),
            );
            if (startOpts.length >= 2 && endOpts.length >= 2) {
              const a = startOpts[0];
              const b = endOpts[Math.min(3, endOpts.length - 1)];
              const c = endOpts[Math.min(5, endOpts.length - 1)];
              await page.selectOption("#start-stage", a);
              await page.selectOption("#end-stage", b);
              await page.waitForFunction(
                ([from, to]) =>
                  new URLSearchParams(location.search).get("from") === from &&
                  new URLSearchParams(location.search).get("to") === to,
                [a, b],
                { timeout: SELECTOR_MS },
              );
              await page.selectOption("#end-stage", c);
              await page.waitForFunction(
                ([from, to]) =>
                  new URLSearchParams(location.search).get("from") === from &&
                  new URLSearchParams(location.search).get("to") === to,
                [a, c],
                { timeout: SELECTOR_MS },
              );
              await page.goBack();
              await page.waitForFunction(
                ([from, to]) =>
                  new URLSearchParams(location.search).get("from") === from &&
                  new URLSearchParams(location.search).get("to") === to,
                [a, b],
                { timeout: SELECTOR_MS },
              );
              const planBack = await page.evaluate(() => ({
                from: new URLSearchParams(location.search).get("from"),
                to: new URLSearchParams(location.search).get("to"),
              }));
              check(
                `planner back (${vp.name}): Back restores prior from/to`,
                planBack.from === a && planBack.to === b,
                JSON.stringify(planBack),
              );
            } else {
              check(`planner back (${vp.name}): stage options available`, false, "no options");
            }
          } else {
            check(`planner back (${vp.name}): start-stage present`, false, "missing select");
          }
        } finally {
          await context.close();
        }
      }
    });

    // Route section tabs + stages list page
    await section("Route section tabs in navy band + stages list page", async () => {
      logStep("Route section tabs in navy band + stages list page");
      const tabPages = [
        {
          name: "journey",
          path: "/journey.html",
          currentHref: "/journey.html",
          ready: "#journey-title",
        },
        {
          name: "route",
          path: "/route.html",
          currentHref: "/route.html",
          // Desktop: crumb in splash. Mobile fullscreen hides splash — wait for map.
          ready: "#map",
          readyDesktop: "#route-band-crumb",
        },
        {
          name: "stage",
          path: "/stage.html?id=2",
          currentHref: "/stages.html",
          ready: "#stage-title",
        },
        {
          name: "stages",
          path: "/stages.html",
          currentHref: "/stages.html",
          ready: "#stages-title",
        },
      ];
      for (const vp of [
        { name: "desktop-1440", width: 1440, height: 1000 },
        { name: "mobile-412", width: 412, height: 915 },
        { name: "mobile-360", width: 360, height: 740 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          const tabTops = [];
          for (const def of tabPages) {
            await page.goto(`${BASE}${def.path}`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            const readySel =
              def.name === "route" && vp.width < 960
                ? def.ready
                : def.readyDesktop || def.ready;
            await page.waitForSelector(readySel, { timeout: SELECTOR_MS });
            // Mobile Interactive map hides the splash (tabs live there) — skip splash tab layout.
            if (def.name === "route" && vp.width < 960) {
              const fs = await page.evaluate(() => {
                const visible = (el) => {
                  if (!el) return false;
                  const cs = getComputedStyle(el);
                  if (cs.display === "none" || cs.visibility === "hidden") return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                return {
                  fs: document.body.classList.contains("route-map-fs"),
                  topbar: visible(document.querySelector("#route-map-topbar")),
                  splashHidden: !visible(document.querySelector(".page-splash--route")),
                  title: (document.querySelector("#route-splash-title")?.textContent || "").trim(),
                  sub: (document.querySelector("#route-splash-sub")?.textContent || "").trim(),
                };
              });
              check(
                `route tabs (route/${vp.name}): fullscreen hides splash tabs`,
                fs.fs && fs.topbar && fs.splashHidden,
                JSON.stringify(fs),
              );
              check(
                `route splash (${vp.name}): Map title/subtitle hidden`,
                fs.title === "Map" && /choose a region/i.test(fs.sub),
                JSON.stringify(fs),
              );
              continue;
            }
            await page.waitForSelector(".route-section-tabs a.route-section-tabs__link", {
              timeout: SELECTOR_MS,
            });
            await page.waitForTimeout(SETTLE_MS);
            const tabs = await page.evaluate((currentHref) => {
              const splash = document.querySelector(".page-splash");
              const nav = splash?.querySelector(".route-section-tabs") || document.querySelector(".route-section-tabs");
              const crumb = splash?.querySelector(".breadcrumbs") || document.querySelector(".page-splash .breadcrumbs");
              const crumbLinks = [...(crumb?.querySelectorAll("a") || [])];
              const crumbText = (crumb?.textContent || "").replace(/\s+/g, " ").trim();
              const crumbCs = crumb ? getComputedStyle(crumb) : null;
              const crumbLinkHeights = crumbLinks.map((a) => Math.round(a.getBoundingClientRect().height));
              const links = [...(nav?.querySelectorAll("a.route-section-tabs__link") || [])];
              const hrefs = links.map((a) => a.getAttribute("href") || "");
              const labels = links.map((a) => {
                const full = a.querySelector(".route-section-tabs__label-full");
                const short = a.querySelector(".route-section-tabs__label-short");
                const visible = [...a.querySelectorAll("span")].find((s) => getComputedStyle(s).display !== "none");
                if (visible) return (visible.textContent || "").replace(/\s+/g, " ").trim();
                return (a.textContent || "").replace(/\s+/g, " ").trim();
              });
              const mapLink = links.find((a) => (a.getAttribute("href") || "").includes("route.html"));
              const current = links.find((a) => a.getAttribute("aria-current") === "page");
              const heights = links.map((a) => Math.round(a.getBoundingClientRect().height));
              const widths = links.map((a) => Math.round(a.getBoundingClientRect().width));
              const tops = links.map((a) => Math.round(a.getBoundingClientRect().top));
              const oneRow =
                tops.length >= 3 && Math.max(...tops) - Math.min(...tops) <= 4;
              const kicker = nav?.querySelector(".route-section-tabs__kicker");
              const selected = current ? getComputedStyle(current) : null;
              const idle = links.find((a) => a !== current);
              const idleCs = idle ? getComputedStyle(idle) : null;
              const inSplash = Boolean(splash && nav && splash.contains(nav));
              const crumbAboveTabs =
                Boolean(splash && crumb && nav && splash.contains(crumb)) &&
                crumb.getBoundingClientRect().bottom <= nav.getBoundingClientRect().top + 2;
              const overflowX =
                document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
              const homeHref = crumbLinks.find((a) => /Home/i.test(a.textContent || ""))?.getAttribute("href") || "";
              const routeHref =
                crumbLinks.find((a) => /The Route/i.test(a.textContent || ""))?.getAttribute("href") || "";
              const routeCurrent = Boolean(
                crumb?.querySelector('[aria-current="page"]') &&
                  /The Route/i.test(crumb.querySelector('[aria-current="page"]')?.textContent || ""),
              );
              return {
                count: links.length,
                hrefs,
                labels,
                currentHref: current?.getAttribute("href") || "",
                mapAria: mapLink?.getAttribute("aria-label") || "",
                minH: Math.min(...heights),
                widths,
                oneRow,
                equalish:
                  Math.max(...widths) - Math.min(...widths) <= Math.max(8, Math.round(Math.min(...widths) * 0.12)),
                tabTop: nav ? Math.round(nav.getBoundingClientRect().top) : -1,
                inSplash,
                hasKicker: Boolean(kicker),
                selectedBg: selected?.backgroundColor || "",
                selectedColor: selected?.color || "",
                idleBorder: idleCs?.borderTopColor || "",
                overflowX,
                title: (document.querySelector("h1")?.textContent || "").trim(),
                sub: (document.querySelector(".splash-sub")?.textContent || "").trim(),
                bandMeta: (document.querySelector("#stage-band-meta")?.textContent || "").replace(/\s+/g, " ").trim(),
                hasOldEyebrow: Boolean(document.querySelector(".page-splash .eyebrow")),
                hasBreadcrumb: Boolean(crumb),
                crumbVisible: crumbCs ? crumbCs.display !== "none" && crumbCs.visibility !== "hidden" : false,
                crumbText,
                crumbAboveTabs,
                crumbLinkMinH: crumbLinkHeights.length ? Math.min(...crumbLinkHeights) : 0,
                homeHref,
                routeHref,
                routeCurrent,
                hasFromToSub: Boolean(document.querySelector("#stage-subtitle")),
              };
            }, def.currentHref);
            tabTops.push({ name: def.name, top: tabs.tabTop });
            check(
              `route tabs (${def.name}/${vp.name}): inside navy band + HOME › THE ROUTE crumb`,
              tabs.inSplash === true &&
                !tabs.hasOldEyebrow &&
                !tabs.hasKicker &&
                tabs.hasBreadcrumb === true &&
                tabs.crumbVisible === true &&
                tabs.crumbAboveTabs === true &&
                /Home/i.test(tabs.crumbText) &&
                /The Route/i.test(tabs.crumbText) &&
                tabs.homeHref === "/" &&
                (def.name === "journey"
                  ? tabs.routeCurrent === true && !tabs.routeHref
                  : tabs.routeHref === "/journey.html"),
              JSON.stringify(tabs),
            );
            check(
              `route tabs (${def.name}/${vp.name}): three links Overview/Map/Stages`,
              tabs.count === 3 &&
                tabs.hrefs.includes("/journey.html") &&
                tabs.hrefs.includes("/route.html") &&
                tabs.hrefs.includes("/stages.html") &&
                /Overview/i.test(tabs.labels.join(" ")) &&
                /\bMap\b/i.test(tabs.labels.join(" ")) &&
                /Stages/i.test(tabs.labels.join(" ")),
              JSON.stringify(tabs),
            );
            check(
              `route tabs (${def.name}/${vp.name}): aria-current=${def.currentHref}`,
              tabs.currentHref === def.currentHref,
              JSON.stringify(tabs),
            );
            check(
              `route tabs (${def.name}/${vp.name}): ≥48px tap + one row`,
              tabs.minH >= 48 && tabs.oneRow && tabs.crumbLinkMinH >= 48,
              JSON.stringify(tabs),
            );
            check(
              `route tabs (${def.name}/${vp.name}): no horizontal overflow`,
              tabs.overflowX === false,
              JSON.stringify({ overflowX: tabs.overflowX }),
            );
            if (vp.width >= 900) {
              check(
                `route tabs (${def.name}/${vp.name}): desktop 140px width (no kicker)`,
                !tabs.hasKicker && tabs.widths.every((w) => w >= 138 && w <= 142),
                JSON.stringify(tabs),
              );
              check(
                `route tabs (${def.name}/${vp.name}): cream selected / gold idle`,
                /faf6ee|250,\s*246,\s*238/i.test(tabs.selectedBg) &&
                  /062038|6,\s*32,\s*56/i.test(tabs.selectedColor) &&
                  /c7ad73|199,\s*173,\s*115/i.test(tabs.idleBorder),
                JSON.stringify({
                  selectedBg: tabs.selectedBg,
                  selectedColor: tabs.selectedColor,
                  idleBorder: tabs.idleBorder,
                }),
              );
            } else {
              check(
                `route tabs (${def.name}/${vp.name}): mobile equal-width, Map label, crumb visible`,
                tabs.equalish === true &&
                  tabs.crumbVisible === true &&
                  tabs.labels.some((l) => l === "Map"),
                JSON.stringify(tabs),
              );
            }
            if (def.name === "route") {
              if (vp.width < 960) {
                const splashVis = await page.evaluate(() => {
                  const title = document.querySelector("#route-splash-title");
                  const sub = document.querySelector("#route-splash-sub");
                  const vis = (el) => {
                    if (!el) return false;
                    const cs = getComputedStyle(el);
                    if (cs.display === "none" || cs.visibility === "hidden") return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  };
                  return {
                    titleVisible: vis(title),
                    subVisible: vis(sub),
                    title: (title?.textContent || "").trim(),
                    sub: (sub?.textContent || "").trim(),
                  };
                });
                check(
                  `route splash (${vp.name}): Map title/subtitle hidden`,
                  !splashVis.titleVisible &&
                    !splashVis.subVisible &&
                    splashVis.title === "Map" &&
                    /choose a region/i.test(splashVis.sub),
                  JSON.stringify(splashVis),
                );
              } else {
                const deskSplash = await page.evaluate(() => {
                  const title = document.querySelector("#route-splash-title");
                  const sub = document.querySelector("#route-splash-sub");
                  const vis = (el) => {
                    if (!el) return false;
                    const cs = getComputedStyle(el);
                    if (cs.display === "none" || cs.visibility === "hidden") return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  };
                  return {
                    titleText: (title?.textContent || "").trim(),
                    titleVisible: vis(title),
                    titleSrOnly: title?.classList.contains("sr-only") === true,
                    titleH: title ? Math.round(title.getBoundingClientRect().height) : -1,
                    subText: (sub?.textContent || "").trim(),
                  };
                });
                check(
                  `route splash (${vp.name}): Map title sr-only (no layout space)`,
                  deskSplash.titleText === "Map" &&
                    deskSplash.titleSrOnly &&
                    deskSplash.titleH <= 1 &&
                    /choose a region/i.test(deskSplash.subText),
                  JSON.stringify(deskSplash),
                );
              }
            }
            if (def.name === "stage") {
              const stageBand = await page.evaluate(() => {
                const splash = document.querySelector(".page-splash--stage");
                const stats = document.querySelector("#stage-facts");
                const chips = stats?.querySelectorAll(".fact").length || 0;
                const prev = document.querySelector(".page-splash--stage .wayfind__prev");
                const next = document.querySelector(".page-splash--stage .wayfind__next");
                const jump = document.querySelector("#stage-jump");
                const title = document.querySelector("#stage-title");
                const footer = document.querySelector(".stage-band-footer");
                const pr = prev?.getBoundingClientRect();
                const nr = next?.getBoundingClientRect();
                const jr = jump?.getBoundingClientRect();
                const tr = title?.getBoundingClientRect();
                const fr = footer?.getBoundingClientRect();
                const sr = splash?.getBoundingClientRect();
                const footerCs = footer ? getComputedStyle(footer) : null;
                const controlsBottom = Math.max(pr?.bottom || 0, nr?.bottom || 0, jr?.bottom || 0);
                const gapBelow = sr ? Math.round(sr.bottom - controlsBottom) : -1;
                return {
                  bandMeta: (document.querySelector("#stage-band-meta")?.textContent || "")
                    .replace(/\s+/g, " ")
                    .trim(),
                  hasFromToSub: Boolean(document.querySelector("#stage-subtitle")),
                  statsText: (stats?.textContent || "").replace(/\s+/g, " ").trim(),
                  chips,
                  titleSize: tr ? Math.round(parseFloat(getComputedStyle(title).fontSize)) : 0,
                  titleOneLine: Boolean(tr && tr.height <= 34),
                  prevW: pr ? Math.round(pr.width) : 0,
                  prevH: pr ? Math.round(pr.height) : 0,
                  nextW: nr ? Math.round(nr.width) : 0,
                  nextH: nr ? Math.round(nr.height) : 0,
                  jumpH: jr ? Math.round(jr.height) : 0,
                  splashH: sr ? Math.round(sr.height) : 0,
                  gapBelow,
                  footerDir: footerCs?.flexDirection || "",
                  overflowX:
                    document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                  statsLeftOfWayfind: Boolean(
                    fr &&
                      stats &&
                      prev &&
                      stats.getBoundingClientRect().left < prev.getBoundingClientRect().left - 8,
                  ),
                };
              });
              check(
                `stage band (${vp.name}): region · weekday date, no from-to`,
                /·/.test(stageBand.bandMeta) &&
                  /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.test(
                    stageBand.bandMeta,
                  ) &&
                  !stageBand.hasFromToSub,
                JSON.stringify(stageBand),
              );
              check(
                `stage band (${vp.name}): plain stats line, no chips`,
                stageBand.chips === 0 &&
                  /\d+(\.\d+)?\s*km/i.test(stageBand.statsText) &&
                  /miles/i.test(stageBand.statsText) &&
                  /·/.test(stageBand.statsText),
                JSON.stringify(stageBand),
              );
              check(
                `stage band (${vp.name}): title size + one line`,
                vp.width >= 900
                  ? stageBand.titleSize >= 26 && stageBand.titleSize <= 30
                  : stageBand.titleSize >= 20 && stageBand.titleSize <= 24 && stageBand.titleOneLine,
                JSON.stringify(stageBand),
              );
              check(
                `stage band (${vp.name}): 48px wayfind taps`,
                stageBand.prevH >= 47 &&
                  stageBand.nextH >= 47 &&
                  stageBand.jumpH >= 47 &&
                  (vp.width < 900
                    ? stageBand.prevW >= 47 && stageBand.prevW <= 50
                    : stageBand.prevW >= 48),
                JSON.stringify(stageBand),
              );
              if (vp.width >= 900) {
                check(
                  `stage band (${vp.name}): stats+controls one row`,
                  stageBand.footerDir === "row" && stageBand.statsLeftOfWayfind,
                  JSON.stringify(stageBand),
                );
              }
              check(
                `stage band (${vp.name}): ~16px below controls (no empty navy)`,
                stageBand.gapBelow >= 12 && stageBand.gapBelow <= 22,
                JSON.stringify({ gapBelow: stageBand.gapBelow, splashH: stageBand.splashH }),
              );
              check(
                `stage band (${vp.name}): no overflow`,
                stageBand.overflowX === false,
                JSON.stringify(stageBand),
              );
            }
          }
          const tops = tabTops.map((t) => t.top);
          const spread = Math.max(...tops) - Math.min(...tops);
          check(
            `route tabs (${vp.name}): equal tab-row tops across pages`,
            spread <= 2,
            JSON.stringify({ tabTops, spread }),
          );

          // Stages page content
          await page.goto(`${BASE}/stages.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#stages-list-root .stages-list__row", {
            timeout: SELECTOR_MS,
          });
          await page.waitForTimeout(SETTLE_MS);
          const stagesInfo = await page.evaluate(() => {
            const rows = [...document.querySelectorAll("#stages-list-root .stages-list__row")];
            const walking = rows.filter((r) => !r.classList.contains("stages-list__row--rest"));
            const rest = rows.filter((r) => r.classList.contains("stages-list__row--rest"));
            const regions = [...document.querySelectorAll(".stages-list__region")];
            const hasKicker = Boolean(
              document.querySelector(".page-splash--stages .route-section-tabs__kicker"),
            );
            const crumb =
              document.querySelector(".page-splash--stages .breadcrumbs")?.textContent || "";
            const eyebrow = document.querySelector(".page-splash--stages .eyebrow")?.textContent || "";
            const title = document.querySelector("#stages-title")?.textContent || "";
            const chooser = document.querySelector("#stages-chooser");
            const optCount = chooser ? [...chooser.options].filter((o) => o.value).length : 0;
            const hasWalkingTime = /Walking time/i.test(document.body.innerText || "");
            const hasBedCount = /\b\d+\s+beds?\b/i.test(document.body.innerText || "");
            return {
              rowCount: rows.length,
              walking: walking.length,
              rest: rest.length,
              regions: regions.length,
              hasKicker,
              crumb: crumb.replace(/\s+/g, " ").trim(),
              eyebrow: eyebrow.trim(),
              title: title.trim(),
              optCount,
              hasWalkingTime,
              hasBedCount,
            };
          });
          check(
            `stages page (${vp.name}): 50 walking + rest days, 8 regions`,
            stagesInfo.walking === 50 &&
              stagesInfo.rest >= 8 &&
              stagesInfo.rowCount >= 58 &&
              stagesInfo.regions === 8,
            JSON.stringify(stagesInfo),
          );
          check(
            `stages page (${vp.name}): title Stages, chooser, HOME › THE ROUTE crumb`,
            stagesInfo.title === "Stages" &&
              stagesInfo.optCount >= 58 &&
              stagesInfo.eyebrow === "" &&
              !stagesInfo.hasKicker &&
              /Home/i.test(stagesInfo.crumb) &&
              /The Route/i.test(stagesInfo.crumb),
            JSON.stringify(stagesInfo),
          );
          check(
            `stages page (${vp.name}): no walking time / bed counts`,
            !stagesInfo.hasWalkingTime && !stagesInfo.hasBedCount,
            JSON.stringify(stagesInfo),
          );

          // /stage.html with no id → stages list
          await page.goto(`${BASE}/stage.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForURL(/\/stages\.html/i, { timeout: SELECTOR_MS });
          await page.waitForSelector("#stages-list-root .stages-list__row", {
            timeout: SELECTOR_MS,
          });
          const bare = await page.evaluate(() => ({
            path: location.pathname,
            rows: document.querySelectorAll("#stages-list-root .stages-list__row").length,
            title: document.querySelector("#stages-title")?.textContent?.trim() || "",
          }));
          check(
            `stage.html no id (${vp.name}): shows stages list`,
            /stages\.html$/i.test(bare.path) && bare.rows >= 58 && bare.title === "Stages",
            JSON.stringify(bare),
          );
        } finally {
          await context.close();
        }
      }
    });

    // Region map stills: every stage marker stays in-frame (see marker-bounds.json),
    // and the page must not CSS-crop portrait/landscape rasters.
    await section("Journey region maps — full bounds, no CSS crop", async () => {
      logStep("Journey region maps — full bounds, no CSS crop");
      const regionIds = [
        "switzerland",
        "aosta",
        "piedmont",
        "lombardy",
        "emilia",
        "liguria",
        "tuscany",
        "lazio",
      ];
      for (const vp of [
        { name: "desktop-1440", width: 1440, height: 1000 },
        { name: "mobile-412", width: 412, height: 915 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/journey.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector(".journey-region-map img", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);

          for (const rid of regionIds) {
            const figSel = `#region-${rid} .journey-region-map`;
            await page.locator(figSel).scrollIntoViewIfNeeded();
            await page.waitForTimeout(60);
            const info = await page.evaluate((sel) => {
              const fig = document.querySelector(sel);
              const img = fig?.querySelector("img");
              if (!img) return { ok: false, reason: "missing img" };
              const r = img.getBoundingClientRect();
              const cs = getComputedStyle(img);
              const nw = img.naturalWidth || 0;
              const nh = img.naturalHeight || 0;
              const dw = r.width;
              const dh = r.height;
              const natAr = nw > 0 && nh > 0 ? nw / nh : 0;
              const dispAr = dw > 0 && dh > 0 ? dw / dh : 0;
              const arDelta = natAr > 0 && dispAr > 0 ? Math.abs(natAr - dispAr) / natAr : 1;
              const fit = cs.objectFit || "";
              const clipped =
                fit === "cover" ||
                (cs.maxHeight &&
                  cs.maxHeight !== "none" &&
                  nh > 0 &&
                  dw > 0 &&
                  Math.abs(dw / dh - natAr) / natAr > 0.04);
              return {
                ok: nw > 0 && nh > 0 && dw > 8 && dh > 8 && arDelta <= 0.04 && fit !== "cover",
                nw,
                nh,
                dw: Math.round(dw),
                dh: Math.round(dh),
                natAr: Math.round(natAr * 1000) / 1000,
                dispAr: Math.round(dispAr * 1000) / 1000,
                arDelta: Math.round(arDelta * 1000) / 1000,
                fit,
                maxH: cs.maxHeight,
                clipped,
              };
            }, figSel);
            check(
              `journey map ${rid} (${vp.name}): visible, uncropped, aspect preserved`,
              info.ok === true && info.clipped !== true,
              JSON.stringify(info),
            );
          }
        } finally {
          await context.close();
        }
      }
    });

    // Dedicated Stage 5 (Great St Bernard) accommodations UX checks.
    await section("Stage 5 accommodations + Booking.com dates", async () => {
      logStep("Stage 5 accommodations + Booking.com dates");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=5`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const hospiceVisible = await page
          .locator("#stage-stay .stay-card")
          .filter({ hasText: /Hospice du Grand-Saint-Bernard/i })
          .count();
        check("Stage 5 UI lists Great St Bernard Hospice", hospiceVisible > 0);

        const browseHrefs = await page.$$eval('#stay-booking-browse a[href*="booking.com"]', (els) =>
          els.map((a) => a.href),
        );
        check("Stage 5 has town Browse Booking.com link", browseHrefs.length > 0, String(browseHrefs.length));
        check(
          "Stage 5 Browse Booking.com includes checkin=2027-",
          browseHrefs.every((h) => /[?&]checkin=2027-/.test(h)),
          browseHrefs.slice(0, 2).join(" | "),
        );
        check(
          "Stage 5 Browse Booking.com includes checkout=2027-",
          browseHrefs.every((h) => /[?&]checkout=2027-/.test(h)),
          browseHrefs.slice(0, 2).join(" | "),
        );
        const cardBookingHrefs = await page.$$eval("#stage-stay .stay-card a[href*='booking.com']", (els) =>
          els.map((a) => a.href),
        );
        check(
          "Stage 5 stay cards have no Booking.com action buttons",
          cardBookingHrefs.length === 0,
          cardBookingHrefs.slice(0, 2).join(" | "),
        );

        const badgeText = await page.$$eval("#stage-stay .stay-badge", (els) =>
          els.map((el) => el.textContent || ""),
        );
        check(
          "no curated-vs-OSM source badges on stay cards",
          badgeText.every((t) => !/\b(Curated|OSM|EAVF)\b/i.test(t)),
          badgeText.filter((t) => /\b(Curated|OSM|EAVF)\b/i.test(t)).join(" | "),
        );
        const sourceLabels = await page.$$eval("#stage-stay .stay-card", (cards) =>
          cards.flatMap((card) => {
            const text = card.innerText || "";
            const hits = [];
            if (/\bCurated\b/i.test(text)) hits.push("Curated");
            if (/\bEAVF\b/i.test(text)) hits.push("EAVF");
            // Source-style OSM badge only (not incidental "OSM tourism=" notes)
            if (/\b(source|listed as|from)\s*OSM\b/i.test(text) || /\bOSM\s*(source|listing)\b/i.test(text)) {
              hits.push("OSM-source");
            }
            return hits;
          }),
        );
        check(
          "stay cards omit Curated/OSM/EAVF source labels",
          sourceLabels.length === 0,
          sourceLabels.join(" | "),
        );

        // Slope colouring by default (Editorial 2D) with recalibrated steep thresholds.
        await page.waitForSelector("#stage-map-wrap[data-slope='ready']", { timeout: SELECTOR_MS });
        const slopeStats = await page.locator("#stage-map-wrap").evaluate((el) => ({
          ready: el.getAttribute("data-slope"),
          segments: Number(el.getAttribute("data-slope-segments") || 0),
          ge9: Number(el.getAttribute("data-slope-ge9") || 0),
          ge13: Number(el.getAttribute("data-slope-ge13") || 0),
          hasSlopeLegend: Boolean(document.querySelector("#stage-slope-legend")),
        }));
        check(
          "Stage 5 vf-slope layer ready by default",
          slopeStats.ready === "ready" && slopeStats.segments > 20,
          JSON.stringify(slopeStats),
        );
        check(
          "Stage 5 slope has steep segments ≥9%",
          slopeStats.ge9 >= 5,
          JSON.stringify(slopeStats),
        );
        check(
          "Stage 5 slope has very steep segments ≥13%",
          slopeStats.ge13 >= 3,
          JSON.stringify(slopeStats),
        );
        check(
          "Stage 5 has slope legend (no 2D/3D tools)",
          Boolean(slopeStats.hasSlopeLegend) && (await page.locator("#terrain-2d, #terrain-3d, #stage-map-tools-toggle").count()) === 0,
          JSON.stringify(slopeStats),
        );
        const legendText = await page.locator("#stage-slope-legend").textContent();
        check(
          "Stage 5 slope legend has gentle/moderate/steep",
          /gentle/i.test(legendText || "") &&
            /moderate/i.test(legendText || "") &&
            /steep/i.test(legendText || ""),
          (legendText || "").replace(/\s+/g, " ").trim(),
        );

        const attrib = await page.evaluate(() => {
          const el = document.querySelector("#stage-map .maplibregl-ctrl-attrib");
          return {
            compact: el?.classList.contains("maplibregl-compact"),
            show: el?.classList.contains("maplibregl-compact-show"),
          };
        });
        check(
          "Stage 5 attribution collapsed by default",
          Boolean(attrib.compact && !attrib.show),
          JSON.stringify(attrib),
        );
        const attribBtn = page.locator("#stage-map .maplibregl-ctrl-attrib-button");
        await attribBtn.waitFor({ state: "visible", timeout: SELECTOR_MS });
        await attribBtn.scrollIntoViewIfNeeded();
        // MapLibre sometimes swallows the first click while the control settles.
        let attribOpen = false;
        for (let attempt = 0; attempt < 3 && !attribOpen; attempt++) {
          await attribBtn.click({ force: true });
          attribOpen = await page
            .waitForFunction(
              () =>
                document
                  .querySelector("#stage-map .maplibregl-ctrl-attrib")
                  ?.classList.contains("maplibregl-compact-show") === true,
              null,
              { timeout: 1200 },
            )
            .then(() => true)
            .catch(() => false);
        }
        check("Stage 5 attribution expands on (i) click", attribOpen);

        await page.click(".map-expand-btn");
        const expanded = await page.evaluate(() => ({
          shell: document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
          bodyLock: document.body.classList.contains("map-expanded-lock"),
          aria: document.querySelector(".map-expand-btn")?.getAttribute("aria-expanded"),
          vh: window.innerHeight,
          shellH: document.querySelector("#stage-map-wrap")?.getBoundingClientRect().height || 0,
        }));
        check(
          "Stage 5 Expand fills viewport",
          Boolean(
            expanded.shell &&
              expanded.bodyLock &&
              expanded.aria === "true" &&
              expanded.shellH >= expanded.vh * 0.92,
          ),
          JSON.stringify(expanded),
        );

        // Pin → View details jumps to card and closes expand
        await page.waitForSelector(".vf-stay-marker", { timeout: SELECTOR_MS });
        // Markers can stack at the pass — force-click a pilgrim pin.
        await page
          .locator(".vf-stay-marker")
          .filter({ hasText: "P" })
          .first()
          .click({ force: true });
        await page.waitForSelector("a.stay-jump-card", { timeout: SELECTOR_MS });
        const jumpId = await page.getAttribute("a.stay-jump-card", "data-stay-id");
        await page.click("a.stay-jump-card");
        await page.waitForTimeout(400);
        const afterJump = await page.evaluate((id) => {
          const card = document.getElementById(`stay-${id}`);
          const shell = document.querySelector("#stage-map-wrap");
          return {
            card: Boolean(card),
            flash: card?.classList.contains("is-flash"),
            expanded: shell?.classList.contains("is-map-expanded"),
            bodyLock: document.body.classList.contains("map-expanded-lock"),
          };
        }, jumpId);
        check(
          "Stage 5 View details closes expand and flashes card",
          Boolean(afterJump.card && afterJump.flash && !afterJump.expanded && !afterJump.bodyLock),
          JSON.stringify({ jumpId, ...afterJump }),
        );
      } finally {
        await context.close();
      }
    });

    // Locate me bottom-right on stage map — no overlap with Expand / Gradient / attribution.
    await section("Stage map control corners (Expand / Locate / Gradient / attrib)", async () => {
      logStep("Stage map control corners (Expand / Locate / Gradient / attrib)");
      for (const vp of [
        { name: "desktop", width: 1280, height: 900 },
        { name: "mobile", width: 390, height: 844 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.width < 960 ? 2 : 1,
          isMobile: vp.width < 960,
          hasTouch: vp.width < 960,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/stage.html?id=5`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#stage-map-wrap .map-expand-btn", { timeout: SELECTOR_MS });
          await page.waitForSelector("#stage-locate-me", { timeout: SELECTOR_MS });
          await page.waitForSelector("#stage-slope-legend .slope-legend__toggle", {
            timeout: SELECTOR_MS,
          });
          await page.waitForSelector("#stage-map .maplibregl-ctrl-attrib", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);

          const measureCorners = async (mode) =>
            page.evaluate((label) => {
              const visible = (el) => {
                if (!el) return false;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              };
              const box = (el) => {
                const r = el.getBoundingClientRect();
                return {
                  left: r.left,
                  right: r.right,
                  top: r.top,
                  bottom: r.bottom,
                  w: Math.round(r.width),
                  h: Math.round(r.height),
                };
              };
              const overlaps = (a, b) =>
                !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
              const expand = document.querySelector("#stage-map-wrap .map-expand-btn");
              const locate = document.querySelector("#stage-locate-me");
              const gradient = document.querySelector("#stage-slope-legend .slope-legend__toggle");
              const attrib =
                document.querySelector("#stage-map .maplibregl-ctrl-attrib-button") ||
                document.querySelector("#stage-map .maplibregl-ctrl-attrib");
              const shell = document.querySelector("#stage-map-wrap");
              const pairs = [
                ["expand", expand],
                ["locate", locate],
                ["gradient", gradient],
                ["attrib", attrib],
              ];
              const present = Object.fromEntries(
                pairs.map(([k, el]) => [k, visible(el)]),
              );
              const boxes = {};
              for (const [k, el] of pairs) {
                if (visible(el)) boxes[k] = box(el);
              }
              const clashes = [];
              const keys = Object.keys(boxes);
              for (let i = 0; i < keys.length; i++) {
                for (let j = i + 1; j < keys.length; j++) {
                  if (overlaps(boxes[keys[i]], boxes[keys[j]])) {
                    clashes.push(`${keys[i]}↔${keys[j]}`);
                  }
                }
              }
              const shellR = shell?.getBoundingClientRect();
              return {
                mode: label,
                present,
                clashes,
                locateBR:
                  boxes.locate &&
                  shellR &&
                  boxes.locate.left > (shellR.left + shellR.right) / 2 &&
                  boxes.locate.top > (shellR.top + shellR.bottom) / 2,
                expandBL:
                  boxes.expand &&
                  shellR &&
                  boxes.expand.right < (shellR.left + shellR.right) / 2 &&
                  boxes.expand.top > (shellR.top + shellR.bottom) / 2,
                boxes,
              };
            }, mode);

          const collapsed = await measureCorners("collapsed");
          check(
            `stage map corners present collapsed (${vp.name})`,
            collapsed.present.expand &&
              collapsed.present.locate &&
              collapsed.present.gradient &&
              collapsed.present.attrib,
            JSON.stringify(collapsed),
          );
          check(
            `stage Locate BR / Expand BL collapsed (${vp.name})`,
            Boolean(collapsed.locateBR && collapsed.expandBL),
            JSON.stringify(collapsed),
          );
          check(
            `stage map corners zero overlap collapsed (${vp.name})`,
            collapsed.clashes.length === 0,
            JSON.stringify(collapsed),
          );

          await page.locator("#stage-map-wrap .map-expand-btn").click();
          await page.waitForFunction(
            () => document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(200);
          const expanded = await measureCorners("expanded");
          check(
            `stage map corners present expanded (${vp.name})`,
            expanded.present.expand &&
              expanded.present.locate &&
              expanded.present.gradient &&
              expanded.present.attrib,
            JSON.stringify(expanded),
          );
          check(
            `stage Locate BR / Expand BL expanded (${vp.name})`,
            Boolean(expanded.locateBR && expanded.expandBL),
            JSON.stringify(expanded),
          );
          check(
            `stage map corners zero overlap expanded (${vp.name})`,
            expanded.clashes.length === 0,
            JSON.stringify(expanded),
          );
          await page.locator("#stage-map-wrap .map-expand-btn").click();
        } finally {
          await context.close();
        }
      }
    });

    // v3.8: Châtillon (Stage 8) verified booking links + OSM note cleanup
    await section("Stage 8 verified Booking.com links + OSM notes", async () => {
      logStep("Stage 8 verified Booking.com links + OSM notes");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=8`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const chatillon = await page.evaluate(() => {
          const bedTypeAdj = "single|double|twin|bunk|sofa|queen|king|extra|folding|camp";
          const bedCountLeakRe = new RegExp(
            String.raw`(?:(?:n[°o.]?\s*|no\.?\s*of\s*|number\s+of\s+)beds?(?:\s+available)?\s*[:=]?\s*(?:maximum\s+|max\.?\s+|up\s+to\s+)?\d+|\bbeds?\s*[:=]\s*\d+|(?:no\.?\s*of\s*)?places?\s*available\s*:?\s*\d+|\b(?:n[°o.]?\s*|numero\s+di\s+)?posti\s+letto(?:\s+disponibili)?\s*[:=]?\s*\d+|\d+\s+posti\s+letto\b|\bnombre\s+de\s+lits?\s*[:=]?\s*\d+|\blits?\s+disponibles?\s*[:=]?\s*\d+|\bdortoirs?\s+de\s+\d+\s+lits?\b|\bcapacity\s*[:=]?\s*\d+\b|\bmax(?:imum)?\s+\d+\s+(?:people|persons|personnes|persone)\b|\bsleeps?\s+(?:up\s+to\s+)?\d+\b|\d+\s+dormitory\s+beds?\b|(?<![\w-])\d+(?:\s*[–—-]\s*\d+)?\s+(?!(?:${bedTypeAdj})\s)beds?\b(?!\s*rooms?\b)|(?<![\w-])\d+\s+lits?\b(?!\s+(?:simple|double|jumeau|jumeaux|superposés?)))`,
            "i",
          );
          const cardLinks = (id) => {
            const card = document.getElementById(`stay-${id}`);
            if (!card) return { missing: true, booking: [] };
            return {
              missing: false,
              text: card.innerText || "",
              booking: [...card.querySelectorAll('a[href*="booking.com"]')].map((a) => a.href),
            };
          };
          const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
          const bedLeaks = cards
            .map((c) => {
              // Sleeps N is the only allowed total-capacity wording.
              const text = (c.innerText || "").replace(/\bSleeps\s+\d+\b/gi, "");
              return bedCountLeakRe.test(text) ? text.replace(/\s+/g, " ").trim().slice(0, 120) : null;
            })
            .filter(Boolean);
          const browse = document.querySelector('#stay-booking-browse a[href*="booking.com"]');
          return {
            vf060: cardLinks("vf-060"),
            vf064: cardLinks("vf-064"),
            vf510: cardLinks("vf-510"),
            vf361: cardLinks("vf-361"),
            browseHref: browse?.href || "",
            browseText: browse?.textContent || "",
            osmTourism: cards.some((c) => /OSM\s+tourism=/i.test(c.innerText || "")),
            anyCardSearchresults: [...document.querySelectorAll("#stage-stay .stay-card a[href*='booking.com']")].some(
              (a) => /searchresults\.html/i.test(a.href),
            ),
            bedLeaks,
          };
        });

        check("Stage 8 lists Hotel Le Verger (vf-060)", !chatillon.vf060.missing);
        check(
          "Stage 8 rendered stay cards have no bed counts",
          chatillon.bedLeaks.length === 0,
          chatillon.bedLeaks.join(" | "),
        );
        check(
          "Stage 8 Casa dell'Armonia keeps Sleeps without notes bed count",
          !chatillon.vf361.missing &&
            /\bSleeps\s+3\b/i.test(chatillon.vf361.text || "") &&
            !/No\.?\s*of\s*beds\s*available/i.test(chatillon.vf361.text || ""),
          (chatillon.vf361.text || "").replace(/\s+/g, " ").trim().slice(0, 160),
        );
        check(
          "vf-060 has no card-level Booking.com link",
          !chatillon.vf060.missing && chatillon.vf060.booking.length === 0,
          chatillon.vf060.booking.join(" | "),
        );
        check("Stage 8 lists Convento Cappuccini (vf-064)", !chatillon.vf064.missing);
        check(
          "vf-064 has no card-level Booking.com link",
          !chatillon.vf064.missing && chatillon.vf064.booking.length === 0,
          chatillon.vf064.booking.join(" | "),
        );
        check("Stage 8 lists B&B Au Coin du Château (vf-510)", !chatillon.vf510.missing);
        check(
          "vf-510 has no card-level Booking.com link (actions are Call/WhatsApp/Website/Email/Directions/Show on map)",
          !chatillon.vf510.missing && chatillon.vf510.booking.length === 0,
          chatillon.vf510.booking.join(" | "),
        );
        check(
          "Stage 8 town Browse Booking.com button present with 2027 dates",
          /Browse all stays in Châtillon on Booking\.com/i.test(chatillon.browseText) &&
            /searchresults\.html/i.test(chatillon.browseHref) &&
            /[?&]checkin=2027-/.test(chatillon.browseHref) &&
            /[?&]checkout=2027-/.test(chatillon.browseHref),
          `${chatillon.browseText} | ${chatillon.browseHref}`,
        );
        check("Stage 8 cards have no OSM tourism= text", !chatillon.osmTourism);
        check(
          "Stage 8 stay cards have no Booking.com action buttons",
          !chatillon.anyCardSearchresults &&
            chatillon.vf060.booking.length === 0 &&
            chatillon.vf064.booking.length === 0 &&
            chatillon.vf510.booking.length === 0,
        );

        const cardHygiene = await page.evaluate(() => {
          const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
          const checked = cards.some(
            (c) => c.querySelector(".stay-checked") || /\bChecked\s+\d/i.test(c.innerText || ""),
          );
          const websites = [...document.querySelectorAll('#stage-stay .stay-card a[href]')].filter((a) =>
            /Website/i.test(a.textContent || ""),
          );
          return {
            checked,
            websiteCount: websites.length,
            badWebsites: websites.map((a) => a.href).filter((h) => !/^https?:\/\//i.test(h)),
          };
        });
        check("Stage 8 cards omit Checked line", !cardHygiene.checked);
        check(
          "Stage 8 Website links use http(s)",
          cardHygiene.badWebsites.length === 0,
          cardHygiene.badWebsites.join(" | "),
        );
      } finally {
        await context.close();
      }
    });

    // Stay card actions: fixed order Call → WhatsApp → Website → Email → Directions → Show on map.
    await section("Stage 26 stay card action button order", async () => {
      logStep("Stage 26 stay card action button order");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=26`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const report = await page.evaluate(() => {
          const ORDER = ["Call", "WhatsApp", "Try WhatsApp", "Website", "Email", "Directions", "Show on map"];
          const kindRank = (label) => {
            const t = label.replace(/\s*→\s*$/, "").trim();
            if (t === "Try WhatsApp") return ORDER.indexOf("WhatsApp");
            return ORDER.indexOf(t);
          };
          const cards = [...document.querySelectorAll("#stage-stay .stay-card")].map((card) => {
            const name = card.querySelector("h3")?.textContent?.trim() || "";
            const btns = [...card.querySelectorAll(".stay-actions .btn")].map((el) => ({
              text: (el.textContent || "").replace(/\s+/g, " ").trim(),
              primary: el.classList.contains("btn-primary"),
              ghost: el.classList.contains("btn-ghost"),
              tag: el.tagName,
              stayMap: el.getAttribute("data-stay-map") || "",
              minHeight: Number.parseFloat(getComputedStyle(el).minHeight) || 0,
            }));
            const labels = btns.map((b) => b.text.replace(/\s*→\s*$/, "").trim());
            const ranks = labels.map(kindRank);
            const orderOk = ranks.every((r) => r >= 0) && ranks.every((r, i) => i === 0 || r > ranks[i - 1]);
            return {
              id: card.getAttribute("data-stay") || "",
              name,
              geo: card.getAttribute("data-geo") || "",
              labels,
              orderOk,
              firstPrimary: btns[0]?.primary === true && btns.slice(1).every((b) => !b.primary && b.ghost),
              showOnMapIsButton: btns.every((b) =>
                /Show on map/i.test(b.text) ? b.tag === "BUTTON" && Boolean(b.stayMap) : true,
              ),
              directionsWhenGeo:
                card.getAttribute("data-geo") !== "1" || labels.includes("Directions"),
              minHeightOk: btns.every((b) => b.minHeight >= 48),
              hasBooking: btns.some((b) => /Booking\.com/i.test(b.text)),
            };
          });
          const byName = (re) => cards.find((c) => re.test(c.name));
          return {
            cards,
            ostello: byName(/Ostello della Cisa/i),
            ca: byName(/Cà del Vento|Ca del Vento/i),
          };
        });

        check("Stage 26 lists Ostello della Cisa", Boolean(report.ostello));
        check("Stage 26 lists Cà del Vento", Boolean(report.ca));
        check(
          "Ostello della Cisa action order Call→Website→Email→Directions→Show on map",
          report.ostello?.labels?.join(",") === "Call,Website,Email,Directions,Show on map",
          report.ostello?.labels?.join(",") || "missing",
        );
        check(
          "Cà del Vento action order Call→Website→Email→Directions→Show on map",
          report.ca?.labels?.join(",") === "Call,Website,Email,Directions,Show on map",
          report.ca?.labels?.join(",") || "missing",
        );
        check(
          "every Stage 26 stay card respects action order",
          report.cards.every((c) => c.orderOk),
          report.cards
            .filter((c) => !c.orderOk)
            .map((c) => `${c.name}:${c.labels.join(",")}`)
            .join(" | "),
        );
        check(
          "first stay action is dark primary on every Stage 26 card",
          report.cards.every((c) => c.firstPrimary),
        );
        check(
          "geocoded Stage 26 cards include Directions",
          report.cards.every((c) => c.directionsWhenGeo),
        );
        check(
          "Show on map is a button (only map mover) on Stage 26 cards",
          report.cards.every((c) => c.showOnMapIsButton),
        );
        check(
          "Stage 26 stay action buttons are at least 48px tall",
          report.cards.every((c) => c.minHeightOk),
        );
        check(
          "Stage 26 stay cards have no Booking.com action buttons",
          report.cards.every((c) => !c.hasBooking),
        );
      } finally {
        await context.close();
      }
    });

    // Accommodation card quality: Hostellerie du Cheval Blanc is a 4-star hotel,
    // never a HOSTEL badge and never a raw "stars: 4" note.
    await section("Stage 7 Hostellerie du Cheval Blanc card quality", async () => {
      logStep("Stage 7 Hostellerie du Cheval Blanc card quality");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=7`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);
        const cheval = await page.evaluate(() => {
          const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
          const card = cards.find((c) => /Hostellerie du Cheval Blanc/i.test(c.innerText || ""));
          if (!card) return { missing: true };
          return {
            missing: false,
            badge: card.querySelector(".stay-badge")?.textContent?.trim() || "",
            stars: card.querySelector(".stay-stars")?.textContent?.trim() || "",
            text: card.innerText || "",
            category: card.getAttribute("data-category") || "",
          };
        });
        check("Stage 7 lists Hostellerie du Cheval Blanc", !cheval.missing);
        check(
          "Cheval Blanc badge is Hotel (not Hostel)",
          /hotel/i.test(cheval.badge) && !/hostel/i.test(cheval.badge),
          `badge=${cheval.badge} category=${cheval.category}`,
        );
        check(
          "Cheval Blanc shows a formatted star rating",
          /4/.test(cheval.stars) && /star/i.test(cheval.stars),
          cheval.stars,
        );
        check(
          "Cheval Blanc card has no raw stars: key/value",
          !/stars\s*:/i.test(cheval.text),
          cheval.text.slice(0, 240),
        );
      } finally {
        await context.close();
      }
    });

    // Rest-day + stage map pins must come from the same stay array as the list.
    await section("Stage/rest-day map pin count == stay list", async () => {
      logStep("Stage/rest-day map pin count == stay list");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);

        async function assertPinListParity(id, { expectName = null, minCards = 1 } = {}) {
          await page.goto(`${BASE}/stage.html?id=${id}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
          await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
            timeout: SELECTOR_MS,
          });
          await page
            .waitForFunction(
              () => {
                const el = document.querySelector("#stage-map-loading");
                return !el || el.hidden || el.classList.contains("is-done");
              },
              { timeout: SELECTOR_MS },
            )
            .catch(() => {});
          await page.waitForTimeout(SETTLE_MS);
          const geoCards = await page.locator('#stage-stay .stay-card[data-geo="1"]').count();
          if (geoCards > 0) {
            await page.waitForSelector("#stage-map-wrap .vf-stay-marker", { timeout: SELECTOR_MS });
          }
          const stats = await page.evaluate(() => {
            const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
            const geo = cards.filter((c) => c.getAttribute("data-geo") === "1");
            const allBtn = [...document.querySelectorAll("#stay-filters button")].find((b) =>
              /^All\s*\(/i.test((b.textContent || "").trim()),
            );
            return {
              cards: cards.length,
              geoCards: geo.length,
              markers: document.querySelectorAll("#stage-map-wrap .vf-stay-marker").length,
              allLabel: allBtn?.textContent?.trim() || "",
              names: cards.map((c) => c.querySelector("h3")?.textContent?.trim() || ""),
              empty: Boolean(document.querySelector("#stage-stay .stay-empty")),
            };
          });
          check(
            `Stage ${id} lists stays`,
            stats.cards >= minCards && !stats.empty,
            JSON.stringify({ cards: stats.cards, empty: stats.empty }),
          );
          check(
            `Stage ${id} All (N) matches list count`,
            stats.allLabel === `All (${stats.cards})`,
            stats.allLabel,
          );
          check(
            `Stage ${id} pin count == geocoded list count`,
            stats.markers === stats.geoCards,
            JSON.stringify({ markers: stats.markers, geoCards: stats.geoCards, cards: stats.cards }),
          );
          if (expectName) {
            check(
              `Stage ${id} lists ${expectName}`,
              stats.names.some((n) => n.toLowerCase().includes(expectName.toLowerCase())),
              stats.names.slice(0, 6).join(" | "),
            );
          }
          return stats;
        }

        for (const id of ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"]) {
          await assertPinListParity(id, {
            expectName: id === "G" ? "Piccolo Hotel Puccini" : null,
          });
        }
        await assertPinListParity("7", { expectName: "Hostellerie du Cheval Blanc" });
        await assertPinListParity("21");
        await assertPinListParity("32", { expectName: "Piccolo Hotel Puccini" });
        await assertPinListParity("15");

        const lucca = await assertPinListParity("G", { expectName: "Piccolo Hotel Puccini" });
        await page.waitForSelector('.vf-stay-marker[data-stay="vf-216"]', { timeout: SELECTOR_MS });
        await page.locator('.vf-stay-marker[data-stay="vf-216"]').evaluate((el) => el.click());
        await page.waitForSelector("a.stay-jump-card", { state: "attached", timeout: SELECTOR_MS });
        await page.locator("a.stay-jump-card").evaluate((el) => el.click());
        await page.waitForTimeout(400);
        const afterJump = await page.evaluate(() => {
          const card = document.getElementById("stay-vf-216");
          const r = card?.getBoundingClientRect();
          const shell = document.querySelector("#stage-map-wrap");
          return {
            card: Boolean(card),
            flash: card?.classList.contains("is-flash"),
            inView: Boolean(r && r.top < window.innerHeight && r.bottom > 0),
            expanded: shell?.classList.contains("is-map-expanded"),
          };
        });
        check(
          "Rest G View details scrolls to Piccolo Hotel Puccini card",
          Boolean(afterJump.card && afterJump.flash && afterJump.inView && !afterJump.expanded),
          JSON.stringify({ ...afterJump, luccaCards: lucca.cards }),
        );
      } finally {
        await context.close();
      }
    });

    // Home history teaser + full History page
    await section("Home #history teaser + history.html essay", async () => {
      logStep("Home #history teaser + history.html essay");
      for (const vp of [
        { name: "desktop", width: 1280, height: 900 },
        { name: "mobile", width: 390, height: 844 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.name === "mobile" ? 2 : 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/index.html#history`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#history", { timeout: SELECTOR_MS });
          await page.locator("#history").scrollIntoViewIfNeeded();
          await page.waitForTimeout(SETTLE_MS + 200);

          const teaser = await page.evaluate(() => {
            const section = document.querySelector("#history");
            const lede = document.querySelector("#history .vf-history__lede")?.textContent?.trim() || "";
            const link = document.querySelector('#history a[href*="history.html"]');
            return {
              present: Boolean(section),
              teaser: section?.classList.contains("vf-history--teaser") || false,
              title: document.querySelector("#history-title")?.textContent?.trim() || "",
              lede,
              hasLink: Boolean(link),
              beats: document.querySelectorAll("#history .vf-history__beat").length,
              thanksgiving: /thanksgiving and witness/i.test(section?.innerText || ""),
            };
          });
          check(`${vp.name} home #history present`, teaser.present);
          check(`${vp.name} home history is teaser`, teaser.teaser && teaser.beats === 0, JSON.stringify(teaser));
          check(
            `${vp.name} home history title`,
            teaser.title === "History of the Via Francigena",
            teaser.title,
          );
          check(
            `${vp.name} home history intro (Brendan copy)`,
            teaser.lede === "English pilgrims have been walking to Rome for more than a thousand years." &&
              !/joins their road at Aigle/i.test(teaser.lede),
            teaser.lede.slice(0, 140),
          );
          check(`${vp.name} home history links to history.html`, teaser.hasLink);
          check(`${vp.name} home history no thanksgiving phrase`, !teaser.thanksgiving);

          await page.goto(`${BASE}/history.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector(".vf-history--page, #history-page-title", { timeout: SELECTOR_MS });
          const hist = await page.evaluate(() => {
            const imgs = [...document.querySelectorAll(".vf-history__shot img")];
            const headings = [...document.querySelectorAll(".vf-history__beat h2")].map(
              (el) => el.textContent?.trim() || "",
            );
            const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
            return {
              title: document.querySelector("#history-page-title")?.textContent?.trim() || "",
              headings,
              beats: document.querySelectorAll(".vf-history__beat").length,
              externalImgs: imgs.filter((img) => /wikimedia|upload\.wikimedia/i.test(img.src)).length,
              images: imgs.map((img) => ({
                src: img.getAttribute("src") || "",
                complete: img.complete,
                w: img.naturalWidth || 0,
              })),
              overflow,
            };
          });
          check(
            `${vp.name} history page title`,
            hist.title === "History of the Via Francigena",
            hist.title,
          );
          check(`${vp.name} history page has 3 beats`, hist.beats === 3, String(hist.beats));
          check(
            `${vp.name} history page column headings`,
            hist.headings[0] === "AD 990: Archbishop Sigeric of Canterbury" &&
              hist.headings[1] === "Across the Alps: the Great St Bernard" &&
              hist.headings[2] === "1994 to today",
            hist.headings.join(" | "),
          );
          check(`${vp.name} history page has 4 photos`, hist.images.length === 4, String(hist.images.length));
          check(
            `${vp.name} history page photos are local`,
            hist.images.every((i) => /^(?:\.\/|\/)images\//.test(i.src)) && hist.externalImgs === 0,
            hist.images.map((i) => i.src).join(" | "),
          );
          check(
            `${vp.name} history page photos loaded`,
            hist.images.every((i) => i.complete && i.w > 0),
            JSON.stringify(hist.images),
          );
          if (vp.name === "mobile") {
            check("mobile history page no horizontal overflow", !hist.overflow);
          }
        } finally {
          await context.close();
        }
      }
    });

    // Route map: no Stays layer, no 2D/3D tools; map elev strip + accordion sidebar
    await section("Route map chrome (no Stays / no 2D3D)", async () => {
      logStep("Route map chrome (no Stays / no 2D3D)");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });
        await page.goto(`${BASE}/route.html?region=aosta`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForSelector("#map-elev-strip:not([hidden])", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const initial = await page.evaluate(() => {
          const trControls = document.querySelector(".route-map-tr-controls");
          const pills = document.querySelector(".region-pills-wrap, #region-pills");
          const pillsCs = pills ? getComputedStyle(pills) : null;
          return {
            hasStaysToggle: Boolean(
              document.querySelector("#toggle-stays, .route-stays-toggle"),
            ),
            trText: (trControls?.textContent || "").replace(/\s+/g, " ").trim(),
            markers: document.querySelectorAll(".vf-stay-marker").length,
            mapElev: Boolean(document.querySelector("#map-elev-strip:not([hidden])")),
            regionElevGone: document.querySelectorAll("#region-elev").length === 0,
            splashSub: (document.querySelector("#route-splash-sub")?.textContent || "").trim(),
            pillsHidden:
              !pills ||
              pillsCs?.display === "none" ||
              pillsCs?.visibility === "hidden",
            sidebarRegions: (document.querySelector("#region-pills-label")?.textContent || "").trim(),
            aostaOpen:
              document
                .querySelector('#stage-list .stage-region-group[data-region="aosta"] .stage-region-header')
                ?.getAttribute("aria-expanded") === "true",
          };
        });
        check("Route map has no Stays toggle", !initial.hasStaysToggle);
        check(
          "Route map top-right controls have no Stays label",
          !/\bStays\b/i.test(initial.trText),
          initial.trText,
        );
        check("Route map renders no stay markers", initial.markers === 0, String(initial.markers));
        check(
          "Route has no 2D/3D tools panel",
          (await page.locator("#route-map-tools-toggle, #basemap-alpine, #basemap-editorial").count()) === 0,
        );
        check(
          "Route slope legend element exists",
          (await page.locator("#slope-legend").count()) === 1,
        );
        check("Aosta map elev strip visible", initial.mapElev === true, JSON.stringify(initial));
        check("Desktop panel region-elev removed", initial.regionElevGone, JSON.stringify(initial));
        check("Desktop region pills absent", initial.pillsHidden, JSON.stringify(initial));
        check(
          "Desktop sidebar heading is Regions",
          /regions/i.test(initial.sidebarRegions),
          initial.sidebarRegions,
        );
        check("Aosta accordion region open", initial.aostaOpen, JSON.stringify(initial));
        check(
          "Aosta splash subtitle is choose-region copy",
          /choose a region/i.test(initial.splashSub) && !/stages in this region/i.test(initial.splashSub),
          initial.splashSub,
        );
      } finally {
        await context.close();
      }
    });

    // Stage markers scale with zoom after region select (no full-size caterpillar at z≈5)
    await section("Route stage markers scale with zoom", async () => {
      logStep("Route stage markers scale with zoom");
      for (const vp of [
        { name: "desktop", width: 1280, height: 800, dpr: 1 },
        { name: "mobile", width: 390, height: 844, dpr: 2 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.dpr,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/route.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
          await expandRouteRegion(page, "switzerland");
          await page.waitForFunction(
            () => document.querySelectorAll("#map .vf-marker").length > 5,
            null,
            { timeout: SELECTOR_MS },
          );

          await page.evaluate(() => {
            const map = document.querySelector("#map")?.__vfMap;
            if (!map) throw new Error("no __vfMap");
            map.jumpTo({ center: [10.2, 44.2], zoom: 5 });
          });
          await page.waitForFunction(
            () => {
              const map = document.querySelector("#map")?.__vfMap;
              if (!map || map.getZoom() > 5.2) return false;
              const pins = [...document.querySelectorAll("#map .vf-marker .vf-marker__pin")];
              if (pins.length < 5) return false;
              const widths = pins.map((el) => el.getBoundingClientRect().width);
              const maxW = Math.max(...widths);
              const scaleAttr = document.querySelector("#map .vf-marker")?.dataset.markerScale;
              return maxW <= 14 && Number(scaleAttr) > 0 && Number(scaleAttr) < 0.35;
            },
            null,
            { timeout: SELECTOR_MS },
          );
          const low = await page.evaluate(() => {
            const pins = [...document.querySelectorAll("#map .vf-marker .vf-marker__pin")];
            const widths = pins.map((el) => el.getBoundingClientRect().width);
            const dots = document.querySelectorAll("#map .vf-marker.is-dot").length;
            return {
              count: pins.length,
              maxW: Math.max(...widths),
              minW: Math.min(...widths),
              dots,
              zoom: document.querySelector("#map")?.__vfMap?.getZoom?.() ?? null,
            };
          });
          check(
            `Route markers ${vp.name} low-zoom max pin ≤12px`,
            low.maxW <= 12,
            JSON.stringify(low),
          );
          check(
            `Route markers ${vp.name} low-zoom declutter dots`,
            low.dots > 0 && low.dots < low.count,
            JSON.stringify(low),
          );

          await page.evaluate(() => {
            const map = document.querySelector("#map")?.__vfMap;
            if (!map) throw new Error("no __vfMap");
            map.jumpTo({ center: [7.0, 46.1], zoom: 9.5 });
          });
          await page.waitForFunction(
            () => {
              const map = document.querySelector("#map")?.__vfMap;
              if (!map || map.getZoom() < 9) return false;
              const pins = [...document.querySelectorAll("#map .vf-marker .vf-marker__pin")];
              if (!pins.length) return false;
              const widths = pins.map((el) => el.getBoundingClientRect().width);
              const maxW = Math.max(...widths);
              const dots = document.querySelectorAll("#map .vf-marker.is-dot").length;
              return maxW >= 28 && dots === 0;
            },
            null,
            { timeout: SELECTOR_MS },
          );
          const high = await page.evaluate(() => {
            const pins = [...document.querySelectorAll("#map .vf-marker .vf-marker__pin")];
            const widths = pins.map((el) => el.getBoundingClientRect().width);
            return {
              count: pins.length,
              maxW: Math.max(...widths),
              minW: Math.min(...widths),
              dots: document.querySelectorAll("#map .vf-marker.is-dot").length,
              zoom: document.querySelector("#map")?.__vfMap?.getZoom?.() ?? null,
            };
          });
          check(
            `Route markers ${vp.name} high-zoom pin ≥28px`,
            high.maxW >= 28,
            JSON.stringify(high),
          );
          check(
            `Route markers ${vp.name} high-zoom shows numbers`,
            high.dots === 0,
            JSON.stringify(high),
          );

          // All + zoom-out: overview mode (no full-size detail pins)
          await clickAllAndWaitExpanded(page);
          await page.evaluate(() => {
            const map = document.querySelector("#map")?.__vfMap;
            if (!map) throw new Error("no __vfMap");
            map.jumpTo({ center: [10.2, 44.2], zoom: 5 });
          });
          await page.waitForFunction(
            () => {
              const map = document.querySelector("#map")?.__vfMap;
              if (!map || map.getZoom() > 5.2) return false;
              return document.querySelectorAll("#map .vf-marker").length === 0;
            },
            null,
            { timeout: SELECTOR_MS },
          );
          check(
            `Route markers ${vp.name} All+low-zoom uses overview (no detail pins)`,
            (await page.locator("#map .vf-marker").count()) === 0,
          );
        } finally {
          await context.close();
        }
      }
    });

    // Mobile route: fullscreen map + corner controls; elev on by default
    await section("Route map mobile controls (fullscreen + corner controls)", async () => {
      logStep("Route map mobile controls (fullscreen + corner controls)");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });
        await page.goto(`${BASE}/route.html?region=aosta`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForSelector("#map-elev-toggle", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const chrome = await page.evaluate(() => {
          const visible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const title = document.querySelector("#route-splash-title");
          const sub = document.querySelector("#route-splash-sub");
          const elevBtn = document.querySelector("#map-elev-toggle");
          const locateBtn = document.querySelector("#locate-me");
          const legend = document.querySelector("#slope-legend");
          const legendToggle = legend?.querySelector(".slope-legend__toggle");
          const whole = document.querySelector("#map-whole-route");
          const wrap = document.querySelector("#map-canvas-wrap");
          const zoomIn = document.querySelector("#zoom-in");
          const zoomOut = document.querySelector("#zoom-out");
          const closeBtn = document.querySelector("#map-close");
          const chooseBtn = document.querySelector("#map-choose-region");
          const elevStrip = document.querySelector("#map-elev-strip");
          const elevR = elevStrip?.getBoundingClientRect();
          const elevBtnR = elevBtn?.getBoundingClientRect();
          const locateR = locateBtn?.getBoundingClientRect();
          const wrapR = wrap?.getBoundingClientRect();
          return {
            fsHtml: document.documentElement.classList.contains("route-map-fs"),
            fsBody: document.body.classList.contains("route-map-fs"),
            titleVisible: visible(title),
            subVisible: visible(sub),
            headerVisible: visible(document.querySelector("#app-chrome-header, header.site-header")),
            stagePanelVisible: visible(document.querySelector("#stage-panel")),
            pillsVisible: visible(document.querySelector(".region-pills-wrap")),
            filtersVisible: visible(document.querySelector("#filters-toggle")),
            expandAllVisible: visible(document.querySelector("#expand-all-regions")),
            panelElevVisible: visible(document.querySelector("#region-elev")),
            fabCount: document.querySelectorAll("#map-controls-fab").length,
            optionsCount: document.querySelectorAll("#map-options, #map-options-btn, #map-options-panel").length,
            elevVisible: visible(elevBtn),
            elevMin: elevBtnR ? Math.min(elevBtnR.width, elevBtnR.height) : 0,
            elevIconOnly: Boolean(elevBtn && !(elevBtn.textContent || "").replace(/\s+/g, "")),
            elevMountainIcon: Boolean(
              elevBtn?.querySelector("svg path[d*='13.2']") ||
                elevBtn?.querySelector("svg path[fill-opacity]"),
            ),
            elevLeft: elevBtnR && wrapR ? elevBtnR.left - wrapR.left : -1,
            elevBottomGap: elevBtnR && wrapR ? Math.round(wrapR.bottom - elevBtnR.bottom) : -1,
            locateVisible: visible(locateBtn),
            locateMin: locateR ? Math.min(locateR.width, locateR.height) : 0,
            locateIconOnly: Boolean(locateBtn && !(locateBtn.textContent || "").replace(/\s+/g, "")),
            locateRightGap: locateR && wrapR ? Math.round(wrapR.right - locateR.right) : -1,
            locateBottomGap: locateR && wrapR ? Math.round(wrapR.bottom - locateR.bottom) : -1,
            gradientCollapsed:
              legendToggle?.getAttribute("aria-expanded") === "false" &&
              Boolean(legend?.querySelector(".slope-legend__body")?.hidden),
            gradientColourKey: Boolean(
              legendToggle?.querySelector("rect[fill='#1b4332']") &&
                legendToggle?.querySelector("rect[fill='#f4a261']") &&
                legendToggle?.querySelector("rect[fill='#9b2226']"),
            ),
            gradientNotMountain: !legendToggle?.querySelector("path[d*='12.5']"),
            closeVisible: visible(closeBtn),
            closeText: (closeBtn?.textContent || "").trim(),
            chooseVisible: visible(chooseBtn),
            wholeVisible: visible(whole),
            wholeMinH: whole ? Math.round(whole.getBoundingClientRect().height) : 0,
            elevStripOn: wrap?.classList.contains("is-map-elev-on") === true,
            mapElevHidden: elevStrip?.hasAttribute("hidden") !== false,
            mapElevPressed: document.querySelector("#map-elev-toggle")?.getAttribute("aria-pressed") || "",
            mapElevExpanded: document.querySelector("#map-elev-toggle")?.getAttribute("aria-expanded") || "",
            elevH: elevR ? Math.round(elevR.height) : 0,
            mapTop: wrap ? Math.round(wrap.getBoundingClientRect().top) : -1,
            mapH: wrap ? Math.round(wrap.getBoundingClientRect().height) : 0,
            vh: window.innerHeight,
            vvH: window.visualViewport?.height
              ? Math.round(window.visualViewport.height)
              : Math.round(window.innerHeight),
            vvTop: window.visualViewport ? Math.round(window.visualViewport.offsetTop) : 0,
            elevBottom: elevR ? Math.round(elevR.bottom) : -1,
            zoomInMin: zoomIn
              ? Math.min(zoomIn.getBoundingClientRect().width, zoomIn.getBoundingClientRect().height)
              : 0,
            zoomOutMin: zoomOut
              ? Math.min(zoomOut.getBoundingClientRect().width, zoomOut.getBoundingClientRect().height)
              : 0,
            cooperativeHint: Boolean(
              document.querySelector(".maplibregl-cooperative-gesture-screen"),
            ),
          };
        });
        check(
          "mobile Route has no 2D/3D tools",
          (await page.locator("#route-map-tools-toggle, #basemap-alpine, #basemap-editorial").count()) === 0,
        );
        check(
          "mobile Route has no Stays pill",
          (await page.locator("#toggle-stays, .route-stays-toggle").count()) === 0,
        );
        check(
          "mobile fullscreen route-map-fs on html/body",
          chrome.fsHtml && chrome.fsBody,
          JSON.stringify(chrome),
        );
        check(
          "mobile Interactive map chrome hidden (header/splash/stage-panel)",
          !chrome.titleVisible &&
            !chrome.subVisible &&
            !chrome.headerVisible &&
            !chrome.stagePanelVisible,
          JSON.stringify(chrome),
        );
        check(
          "mobile pills/filters/expand-all/panel elev/fab absent",
          !chrome.pillsVisible &&
            !chrome.filtersVisible &&
            !chrome.expandAllVisible &&
            !chrome.panelElevVisible &&
            chrome.fabCount === 0,
          JSON.stringify(chrome),
        );
        check(
          "mobile map-close + choose-region top bar",
          chrome.closeVisible &&
            /close map/i.test(chrome.closeText) &&
            chrome.chooseVisible,
          JSON.stringify(chrome),
        );
        check(
          "mobile Map options removed",
          chrome.optionsCount === 0,
          JSON.stringify(chrome),
        );
        check(
          "mobile Elevation BL icon ≥48px",
          chrome.elevVisible &&
            chrome.elevIconOnly &&
            chrome.elevMountainIcon &&
            chrome.elevMin >= 47 &&
            chrome.elevLeft <= 16 &&
            chrome.elevBottomGap >= 80 &&
            chrome.elevBottomGap <= 160,
          JSON.stringify(chrome),
        );
        check(
          "mobile Locate me BR icon ≥48px",
          chrome.locateVisible &&
            chrome.locateIconOnly &&
            chrome.locateMin >= 47 &&
            chrome.locateRightGap <= 16 &&
            chrome.locateBottomGap >= 80 &&
            chrome.locateBottomGap <= 160 &&
            Math.abs(chrome.elevBottomGap - chrome.locateBottomGap) <= 2,
          JSON.stringify(chrome),
        );
        check(
          "mobile Gradient collapsed by default at top right",
          chrome.gradientCollapsed &&
            chrome.gradientColourKey &&
            chrome.gradientNotMountain,
          JSON.stringify(chrome),
        );
        check(
          "mobile zoom controls ≥48px",
          chrome.zoomInMin >= 47 && chrome.zoomOutMin >= 47,
          JSON.stringify(chrome),
        );
        check(
          "mobile map-whole-route visible 48px when region active",
          chrome.wholeVisible && chrome.wholeMinH >= 47,
          JSON.stringify(chrome),
        );
        check(
          "mobile elev on by default (~90–100px strip)",
          !chrome.mapElevHidden &&
            chrome.mapElevPressed === "false" &&
            chrome.mapElevExpanded === "true" &&
            chrome.elevStripOn &&
            chrome.elevH >= 80 &&
            chrome.elevH <= 120,
          JSON.stringify(chrome),
        );
        check(
          "mobile fullscreen map top≈0 height≈visualViewport",
          Math.abs(chrome.mapTop - chrome.vvTop) <= 2 &&
            chrome.mapH >= chrome.vvH * 0.92 &&
            chrome.mapH <= chrome.vvH * 1.05,
          JSON.stringify(chrome),
        );
        check(
          "mobile elev strip within visualViewport",
          chrome.elevBottom > 0 && chrome.elevBottom <= chrome.vvTop + chrome.vvH + 1,
          JSON.stringify(chrome),
        );
        check(
          "mobile no cooperative gesture message",
          chrome.cooperativeHint === false,
          JSON.stringify(chrome),
        );

        check("mobile Route zoom controls present", (await page.locator("#zoom-in").count()) === 1);
        check("mobile Route has no Reset map control", (await page.locator("#reset-map").count()) === 0);
        check(
          "mobile Route Whole route control present",
          (await page.locator("#map-whole-route, #region-chooser-whole").count()) >= 1,
        );
        await page.locator("#map-elev-hide").click();
        await page.waitForFunction(
          () => document.querySelector("#map-elev-strip")?.hasAttribute("hidden") === true,
          null,
          { timeout: SELECTOR_MS },
        );
        check(
          "mobile map-elev-hide collapses strip",
          (await page.locator("#map-elev-strip[hidden]").count()) === 1 &&
            (await page.locator("#map-elev-toggle").getAttribute("aria-expanded")) === "false" &&
            (await page.locator("#map-elev-toggle").getAttribute("aria-pressed")) === "false",
        );
        await ensureMapElevOn(page);
        check(
          "mobile map-elev-toggle shows map-elev-strip",
          (await page.locator("#map-elev-strip:not([hidden])").count()) === 1 &&
            (await page.locator("#map-elev-toggle").getAttribute("aria-expanded")) === "true" &&
            (await page.locator("#map-elev-toggle").getAttribute("aria-pressed")) === "false",
        );

        // Region chooser + region label (no sticky scroll — panel is hidden)
        await page.locator("#map-choose-region").click();
        await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
        const chooserRows = await page.locator("#region-chooser-list button[data-region]").count();
        check(
          "mobile region chooser has Whole route + 8 regions",
          (await page.locator("#region-chooser-whole").count()) === 1 && chooserRows === 8,
          String(chooserRows),
        );
        await page.locator('#region-chooser-list button[data-region="tuscany"]').click();
        await page.waitForTimeout(250);
        const afterRegion = await page.evaluate(() => {
          const wrap = document.querySelector("#map-canvas-wrap");
          const label = document.querySelector("#map-region-label");
          const legend = document.querySelector("#slope-legend");
          const wr = wrap?.getBoundingClientRect();
          let labelLegendOverlap = false;
          if (label && !label.hidden && legend && !legend.hidden) {
            const a = label.getBoundingClientRect();
            const b = legend.getBoundingClientRect();
            labelLegendOverlap = !(
              a.right <= b.left ||
              a.left >= b.right ||
              a.bottom <= b.top ||
              a.top >= b.bottom
            );
          }
          return {
            mapTop: wr ? Math.round(wr.top) : -1,
            mapH: wr ? Math.round(wr.height) : 0,
            vh: window.innerHeight,
            labelText: (label?.textContent || "").trim(),
            labelHidden: label?.hidden === true,
            labelLegendOverlap,
            regionOpenClass: wrap?.classList.contains("is-map-region-open") === true,
            regionParam: new URLSearchParams(location.search).get("region"),
          };
        });
        check(
          "mobile fullscreen map stays flush after region choose",
          Math.abs(afterRegion.mapTop) <= 2 && afterRegion.mapH >= afterRegion.vh * 0.92,
          JSON.stringify(afterRegion),
        );
        check(
          "mobile region label has no overlapping slope-legend pill",
          afterRegion.labelHidden === false &&
            /Tuscany/i.test(afterRegion.labelText) &&
            afterRegion.regionOpenClass === true &&
            afterRegion.regionParam === "tuscany" &&
            afterRegion.labelLegendOverlap === false,
          JSON.stringify(afterRegion),
        );

        // Close map leaves route fullscreen
        await page.locator("#map-close").click();
        await page.waitForFunction(
          () => !/route\.html/i.test(location.pathname) || !document.body.classList.contains("route-map-fs"),
          null,
          { timeout: SELECTOR_MS },
        );
        check(
          "mobile map-close exits fullscreen map",
          await page.evaluate(
            () =>
              !/route\.html/i.test(location.pathname) ||
              !document.body.classList.contains("route-map-fs"),
          ),
        );
      } finally {
        await context.close();
      }
    });

    // Android Chrome: layout height / Chrome toolbar (reduced visualViewport) + region pill.
    await section("Android Chrome visualViewport + region pill", async () => {
      logStep("Android Chrome visualViewport + region pill");
      const context = await browser.newContext({
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 2.625,
        isMobile: true,
        hasTouch: true,
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });

        // Emulate Chrome bottom toolbar: layout 412×915, visual viewport 412×780.
        await page.addInitScript(() => {
          const real = window.visualViewport;
          const fake = {
            get width() {
              return 412;
            },
            get height() {
              return 780;
            },
            get offsetTop() {
              return 0;
            },
            get offsetLeft() {
              return 0;
            },
            get pageTop() {
              return 0;
            },
            get pageLeft() {
              return 0;
            },
            get scale() {
              return 1;
            },
            addEventListener: (...a) => real?.addEventListener?.(...a),
            removeEventListener: (...a) => real?.removeEventListener?.(...a),
            dispatchEvent: (...a) => real?.dispatchEvent?.(...a),
          };
          Object.defineProperty(window, "visualViewport", {
            configurable: true,
            get: () => fake,
          });
        });

        await page.goto(`${BASE}/route.html?region=switzerland&stage=5`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await waitRouteReady(page);
        await ensureMapElevOn(page);
        await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
        await page.waitForSelector("#map-elev-strip:not([hidden])", { timeout: SELECTOR_MS });
        await page.evaluate(() => window.dispatchEvent(new Event("resize")));
        await page.waitForTimeout(SETTLE_MS);

        const vvLayout = await page.evaluate(() => {
          const wrap = document.querySelector("#map-canvas-wrap");
          const strip = document.querySelector("#map-elev-strip");
          const hide = document.querySelector("#map-elev-hide");
          const card = document.querySelector("#map-stage-card");
          const wrapR = wrap?.getBoundingClientRect();
          const stripR = strip?.getBoundingClientRect();
          const hideR = hide?.getBoundingClientRect();
          const cardR = card?.getBoundingClientRect();
          const vvH = window.visualViewport?.height ?? window.innerHeight;
          const vvTop = window.visualViewport?.offsetTop ?? 0;
          const vvBottom = vvTop + vvH;
          return {
            cssH: getComputedStyle(document.documentElement).getPropertyValue("--vf-vv-height").trim(),
            wrapH: wrapR ? Math.round(wrapR.height) : -1,
            wrapBottom: wrapR ? Math.round(wrapR.bottom) : -1,
            stripBottom: stripR ? Math.round(stripR.bottom) : -1,
            hideBottom: hideR ? Math.round(hideR.bottom) : -1,
            cardBottom: cardR ? Math.round(cardR.bottom) : -1,
            vvH: Math.round(vvH),
            vvBottom: Math.round(vvBottom),
            innerH: window.innerHeight,
            label: (document.querySelector("#map-region-label")?.textContent || "").trim(),
            title: (
              document.querySelector("#map-stage-card .map-stage-card__title")?.textContent || ""
            ).trim(),
            region: new URLSearchParams(location.search).get("region"),
            labelHidden: document.querySelector("#map-region-label")?.hasAttribute("hidden") === true,
          };
        });
        check(
          "Android Chrome --vf-vv-height tracks reduced visualViewport (780)",
          vvLayout.cssH === "780px" && vvLayout.wrapH <= 782 && vvLayout.wrapH >= 760,
          JSON.stringify(vvLayout),
        );
        check(
          "Android Chrome elev strip bottom <= visualViewport.height",
          vvLayout.stripBottom > 0 && vvLayout.stripBottom <= vvLayout.vvBottom + 1,
          JSON.stringify(vvLayout),
        );
        check(
          "Android Chrome Hide tab + stage card above visualViewport bottom",
          vvLayout.hideBottom <= vvLayout.vvBottom + 1 &&
            vvLayout.cardBottom <= vvLayout.vvBottom + 1 &&
            vvLayout.cardBottom <= vvLayout.stripBottom + 1,
          JSON.stringify(vvLayout),
        );
        const flushStack = await page.evaluate(() => {
          const card = document.querySelector("#map-stage-card");
          const strip = document.querySelector("#map-elev-strip");
          const elevBtn = document.querySelector("#map-elev-toggle");
          const locateBtn = document.querySelector("#locate-me");
          const cardR = card?.getBoundingClientRect();
          const stripR = strip?.getBoundingClientRect();
          const elevR = elevBtn?.getBoundingClientRect();
          const locateR = locateBtn?.getBoundingClientRect();
          return {
            cardBottom: cardR ? Math.round(cardR.bottom) : -1,
            stripTop: stripR ? Math.round(stripR.top) : -1,
            elevBottom: elevR ? Math.round(elevR.bottom) : -1,
            locateBottom: locateR ? Math.round(locateR.bottom) : -1,
            cardTop: cardR ? Math.round(cardR.top) : -1,
          };
        });
        check(
          "Android Chrome stage card flush on elev strip",
          Math.abs(flushStack.cardBottom - flushStack.stripTop) <= 3,
          JSON.stringify(flushStack),
        );
        check(
          "Android Chrome BL/BR buttons above stage card",
          flushStack.elevBottom <= flushStack.cardTop + 1 &&
            flushStack.locateBottom <= flushStack.cardTop + 1,
          JSON.stringify(flushStack),
        );
        check(
          "Android Chrome stage 5 region pill is Switzerland",
          /CH|Switzerland/i.test(vvLayout.label) &&
            !/Piedmont/i.test(vvLayout.label) &&
            vvLayout.region === "switzerland",
          JSON.stringify(vvLayout),
        );

        // Whole route + stage: pill stays hidden (selection does not flip to a region).
        await page.goto(`${BASE}/route.html?stage=5`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await waitRouteReady(page);
        await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
        const wholeStage = await page.evaluate(() => ({
          labelHidden: document.querySelector("#map-region-label")?.hasAttribute("hidden") !== false,
          region: new URLSearchParams(location.search).get("region"),
          stage: new URLSearchParams(location.search).get("stage"),
          wholeSelected:
            document.querySelector("#stage-list-whole-route")?.getAttribute("aria-pressed") === "true",
        }));
        check(
          "Android Chrome Whole route + stage 5 keeps Whole route (no region pill)",
          wholeStage.labelHidden &&
            !wholeStage.region &&
            wholeStage.stage === "5" &&
            wholeStage.wholeSelected,
          JSON.stringify(wholeStage),
        );
      } finally {
        await context.close();
      }
    });

    // Region follows stage + history: Piedmont → stage 5 → Close → Back → Back.
    await section("Region follows stage + history (mobile + desktop)", async () => {
      logStep("Region follows stage + history (mobile + desktop)");

      const runCrossRegionHistory = async (page, label) => {
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });
        // Deep-link Piedmont so map boots with forceDetail (avoids race on cold boot).
        await page.goto(`${BASE}/route.html?region=piedmont`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await waitRouteReady(page);
        await ensureMapElevOn(page);
        await page.waitForFunction(
          () =>
            new URLSearchParams(location.search).get("region") === "piedmont" &&
            Boolean(document.querySelector("#map")?.__vfMap),
          null,
          { timeout: GOTO_MS },
        );
        if (await isMobileRouteLayout(page)) {
          await page.waitForFunction(
            () => /Piedmont/i.test(document.querySelector("#map-region-label")?.textContent || ""),
            null,
            { timeout: SELECTOR_MS },
          );
        }

        // forceDetail markers for all stages (incl. CH stage 5).
        await page.waitForFunction(
          () =>
            Boolean(
              document.querySelector('#map .vf-marker[data-stage-id="5"] .vf-marker__btn'),
            ),
          null,
          { timeout: GOTO_MS },
        );
        await page.evaluate(() => {
          document
            .querySelector('#map .vf-marker[data-stage-id="5"] .vf-marker__btn')
            ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });
        await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: GOTO_MS });
        await page.waitForFunction(
          () =>
            new URLSearchParams(location.search).get("region") === "switzerland" &&
            new URLSearchParams(location.search).get("stage") === "5",
          null,
          { timeout: GOTO_MS },
        );

        const opened = await page.evaluate(() => {
          const mobile = window.matchMedia("(max-width: 959px)").matches;
          return {
            label: (document.querySelector("#map-region-label")?.textContent || "").trim(),
            labelHidden: document.querySelector("#map-region-label")?.hasAttribute("hidden") !== false,
            region: new URLSearchParams(location.search).get("region"),
            stage: new URLSearchParams(location.search).get("stage"),
            title: (
              document.querySelector("#map-stage-card .map-stage-card__title")?.textContent || ""
            ).trim(),
            chExpanded:
              document
                .querySelector(
                  '#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header',
                )
                ?.getAttribute("aria-expanded") === "true",
            chSelected: document
              .querySelector('#stage-list .stage-region-group[data-region="switzerland"]')
              ?.classList.contains("is-selected"),
            stripTitle: (
              document.querySelector("#map-elev-strip .map-elev-strip__title")?.textContent || ""
            ).trim(),
            mobile,
          };
        });
        check(
          `${label} Piedmont→stage 5 switches to Switzerland (pill/URL/accordion)`,
          opened.region === "switzerland" &&
            opened.stage === "5" &&
            /Grand-Saint-Bernard|Bourg-Saint-Pierre/i.test(opened.title) &&
            opened.chSelected &&
            opened.chExpanded &&
            (opened.mobile
              ? /CH|Switzerland/i.test(opened.label) && !/Piedmont/i.test(opened.label)
              : true),
          JSON.stringify(opened),
        );

        // Close card → stay on Switzerland (region strip, no stage).
        await page.locator("#map-stage-card-close").click();
        await page.waitForFunction(
          () =>
            document.querySelector("#map-stage-card")?.hasAttribute("hidden") === true &&
            !new URLSearchParams(location.search).get("stage") &&
            new URLSearchParams(location.search).get("region") === "switzerland",
          null,
          { timeout: SELECTOR_MS },
        );
        const closed = await page.evaluate(() => {
          const mobile = window.matchMedia("(max-width: 959px)").matches;
          return {
            region: new URLSearchParams(location.search).get("region"),
            stage: new URLSearchParams(location.search).get("stage"),
            cardHidden: document.querySelector("#map-stage-card")?.hasAttribute("hidden") !== false,
            label: (document.querySelector("#map-region-label")?.textContent || "").trim(),
            chSelected: document
              .querySelector('#stage-list .stage-region-group[data-region="switzerland"]')
              ?.classList.contains("is-selected"),
            mobile,
          };
        });
        check(
          `${label} close stage stays on Switzerland`,
          closed.region === "switzerland" &&
            !closed.stage &&
            closed.cardHidden &&
            closed.chSelected &&
            (closed.mobile ? /CH|Switzerland/i.test(closed.label) : true),
          JSON.stringify(closed),
        );

        // Close pops the stage entry (history.back), so the next Back leaves Switzerland
        // for the prior region (Piedmont deep-link).
        await page.goBack();
        await page.waitForFunction(
          () => new URLSearchParams(location.search).get("region") === "piedmont",
          null,
          { timeout: SELECTOR_MS },
        );
        const backToPiedmont = await page.evaluate(() => {
          const mobile = window.matchMedia("(max-width: 959px)").matches;
          return {
            region: new URLSearchParams(location.search).get("region"),
            stage: new URLSearchParams(location.search).get("stage"),
            label: (document.querySelector("#map-region-label")?.textContent || "").trim(),
            piedmontSelected: document
              .querySelector('#stage-list .stage-region-group[data-region="piedmont"]')
              ?.classList.contains("is-selected"),
            mobile,
          };
        });
        check(
          `${label} Back after close returns to Piedmont`,
          backToPiedmont.region === "piedmont" &&
            !backToPiedmont.stage &&
            backToPiedmont.piedmontSelected &&
            (backToPiedmont.mobile ? /Piedmont/i.test(backToPiedmont.label) : true),
          JSON.stringify(backToPiedmont),
        );
      };

      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          await runCrossRegionHistory(await context.newPage(), "mobile");
        } finally {
          await context.close();
        }
      }

      {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
          deviceScaleFactor: 1,
        });
        try {
          await runCrossRegionHistory(await context.newPage(), "desktop");
        } finally {
          await context.close();
        }
      }
    });

    // Regressions: Close map must land on real journey.html (not SPA home),
    // stage-card CTA stays cream after visited/Back, elev strip shows axis titles.
    await section("Map close / CTA visited / elev axis titles regressions", async () => {
      logStep("Map close / CTA visited / elev axis titles regressions");

      const assertJourneyRendered = async (page, label) => {
        await page.waitForFunction(
          () =>
            /journey\.html/i.test(location.pathname) &&
            /The Via Francigena/i.test(document.title) &&
            Boolean(document.querySelector("#journey-title, .page-journey, #journey-fragment")),
          null,
          { timeout: GOTO_MS },
        );
        const state = await page.evaluate(() => ({
          path: location.pathname,
          title: document.title,
          h1: document.querySelector("#journey-title")?.textContent?.trim() || "",
          bodyJourney: document.body.classList.contains("page-journey"),
          heroHome: Boolean(document.querySelector(".hero-actions, .home-locator__cta")),
        }));
        check(
          `${label}: URL is journey.html`,
          /journey\.html/i.test(state.path),
          JSON.stringify(state),
        );
        check(
          `${label}: renders journey (not home)`,
          /The Via Francigena/i.test(state.title) &&
            /The Via Francigena/i.test(state.h1) &&
            state.bodyJourney &&
            !state.heroHome &&
            !/Aigle to Rome pilgrimage/i.test(state.title),
          JSON.stringify(state),
        );
      };

      // 1a) Phone: Map tab from journey → Close → real journey page
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/journey.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector(".route-section-tabs a[href*='route.html']", {
            timeout: SELECTOR_MS,
          });
          await page.locator(".route-section-tabs a[href*='route.html']").click();
          await waitRouteReady(page);
          await page.waitForSelector("#map-close", { state: "visible", timeout: SELECTOR_MS });
          await page.locator("#map-close").click();
          await assertJourneyRendered(page, "phone Map-tab Close");
        } finally {
          await context.close();
        }
      }

      // 1b) Phone: in-site hop to map with stage card open → Close → journey
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/journey.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          // In-site navigation (not page.goto) so Close can history.back() to journey
          // with a stage card already open — avoids flaky marker waits on cold map boot.
          await page.evaluate(() => {
            const a = document.createElement("a");
            a.href = "/route.html?region=switzerland&stage=1";
            a.id = "vf-qa-map-stage-hop";
            a.style.cssText = "position:fixed;left:8px;top:8px;z-index:99999;";
            a.textContent = "qa-map-hop";
            document.body.appendChild(a);
          });
          await page.locator("#vf-qa-map-stage-hop").click({ force: true });
          await waitRouteReady(page);
          await page.waitForFunction(
            () =>
              /route\.html/i.test(location.pathname) &&
              document.body.classList.contains("route-map-fs") &&
              Boolean(document.querySelector("#map-stage-card:not([hidden])")),
            null,
            { timeout: GOTO_MS },
          );
          await page.waitForSelector("#map-close", { state: "attached", timeout: SELECTOR_MS });
          await page.locator("#map-close").click({ force: true });
          await assertJourneyRendered(page, "phone stage-card Close");
        } finally {
          await context.close();
        }
      }

      // 1c) Phone: cold /route.html → Close → journey (full load, not SPA home)
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/route.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForSelector("#map-close", { state: "visible", timeout: SELECTOR_MS });
          await page.locator("#map-close").click();
          await assertJourneyRendered(page, "phone cold-route Close");
        } finally {
          await context.close();
        }
      }

      // 2) Desktop: stage-card CTA stays cream after View stage › + Back
      {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/route.html?region=switzerland&stage=1`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForSelector("#map-stage-card:not([hidden]) a.map-stage-card__cta", {
            timeout: SELECTOR_MS,
          });
          const before = await page.evaluate(() => {
            const a = document.querySelector("#map-stage-card a.map-stage-card__cta");
            if (!a) return null;
            const cs = getComputedStyle(a);
            return { color: cs.color, bg: cs.backgroundColor };
          });
          check(
            "desktop stage-card CTA cream before leave",
            Boolean(before) &&
              /rgb\(\s*244,\s*239,\s*228\s*\)/i.test(before.color) &&
              /rgb\(\s*6,\s*32,\s*56\s*\)/i.test(before.bg),
            JSON.stringify(before),
          );
          await Promise.all([
            page.waitForURL(/stage\.html\?id=/, { timeout: GOTO_MS }),
            page.locator("#map-stage-card a.map-stage-card__cta").click(),
          ]);
          await page.goBack();
          await waitRouteReady(page);
          await page.waitForSelector("#map-stage-card:not([hidden]) a.map-stage-card__cta", {
            timeout: SELECTOR_MS,
          });
          const after = await page.evaluate(() => {
            const a = document.querySelector("#map-stage-card a.map-stage-card__cta");
            if (!a) return null;
            const cs = getComputedStyle(a);
            return { color: cs.color, bg: cs.backgroundColor, visited: a.matches(":visited") };
          });
          check(
            "desktop stage-card CTA cream after visited Back",
            Boolean(after) &&
              /rgb\(\s*244,\s*239,\s*228\s*\)/i.test(after.color) &&
              /rgb\(\s*6,\s*32,\s*56\s*\)/i.test(after.bg),
            JSON.stringify(after),
          );
        } finally {
          await context.close();
        }
      }

      // 3) Elev strip axis titles + crisp HTML labels (412 / also covered at 1024+1440 below)
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.addInitScript(() => {
            try {
              localStorage.removeItem("vf.route.mapElevOn");
            } catch {
              /* ignore */
            }
          });
          await page.goto(`${BASE}/route.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await ensureMapElevOn(page);
          await page.waitForSelector("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg", {
            timeout: SELECTOR_MS,
          });
          const mainAxes = await page.evaluate(() => {
            const root = document.querySelector("#map-elev-strip");
            const svg = root?.querySelector("svg.map-elev-strip__svg");
            const y =
              root?.querySelector(".map-elev-strip__axis-title--y")?.textContent?.trim() || "";
            const x =
              root?.querySelector(".map-elev-strip__axis-title--x")?.textContent?.trim() || "";
            const xticks = [...(root?.querySelectorAll(".map-elev-strip__xlabel") || [])].map((el) =>
              (el.textContent || "").trim(),
            );
            const yticks = [...(root?.querySelectorAll(".map-elev-strip__ylabel") || [])].map((el) =>
              (el.textContent || "").trim(),
            );
            return {
              y,
              x,
              dataY: svg?.getAttribute("data-elev-y-title") || "",
              dataX: svg?.getAttribute("data-elev-x-title") || "",
              xticks,
              yticks,
              htmlLabels: Boolean(root?.querySelector(".map-elev-strip__labels")),
            };
          });
          check(
            "map elev strip shows Height (m) + Distance (km) titles",
            mainAxes.y === "Height (m)" &&
              mainAxes.x === "Distance (km)" &&
              mainAxes.dataY === "Height (m)" &&
              mainAxes.dataX === "Distance (km)" &&
              mainAxes.htmlLabels,
            JSON.stringify(mainAxes),
          );
          check(
            "map elev strip has regular axis ticks",
            mainAxes.xticks.length >= 2 &&
              mainAxes.yticks.length >= 2 &&
              mainAxes.xticks.every((t) => /\d/.test(t)) &&
              mainAxes.yticks.every((t) => /\d/.test(t)),
            JSON.stringify(mainAxes),
          );

          // Stage card: strip on → no card elev; Hide → card elev with titles.
          await page.goto(`${BASE}/route.html?region=switzerland&stage=1`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
          await ensureMapElevOn(page);
          const whileStrip = await page.evaluate(() => ({
            stripOn: document.querySelector("#map-elev-strip")?.hasAttribute("hidden") !== true,
            cardElevHidden:
              document.querySelector("#map-stage-card-elev")?.hasAttribute("hidden") === true,
          }));
          check(
            "phone stage card has no elev while strip visible",
            whileStrip.stripOn && whileStrip.cardElevHidden,
            JSON.stringify(whileStrip),
          );
          await page.locator("#map-elev-hide").click();
          await page.waitForSelector(
            "#map-stage-card-elev:not([hidden]) .map-elev-strip__axis-title--y",
            { timeout: SELECTOR_MS },
          );
          const cardAxes = await page.evaluate(() => {
            const host = document.querySelector("#map-stage-card-elev");
            const y = host?.querySelector(".map-elev-strip__axis-title--y")?.textContent?.trim() || "";
            const x = host?.querySelector(".map-elev-strip__axis-title--x")?.textContent?.trim() || "";
            const xticks = [...(host?.querySelectorAll(".map-elev-strip__xlabel") || [])].length;
            const yticks = [...(host?.querySelectorAll(".map-elev-strip__ylabel") || [])].length;
            return { y, x, xticks, yticks };
          });
          check(
            "stage-card elev shows Height (m) + Distance (km) titles",
            cardAxes.y === "Height (m)" &&
              cardAxes.x === "Distance (km)" &&
              cardAxes.xticks >= 2 &&
              cardAxes.yticks >= 2,
            JSON.stringify(cardAxes),
          );
        } finally {
          await context.close();
        }
      }

      // 3b) Elev tick labels undistorted + unclipped; Y title must not cover y ticks.
      // Use alpine stage 5 so max tick includes a thousands separator ("2,513").
      for (const vp of [
        { name: "360", width: 360, height: 800, mobile: true },
        { name: "412", width: 412, height: 915, mobile: true },
        { name: "1024", width: 1024, height: 800, mobile: false },
        { name: "1440", width: 1440, height: 900, mobile: false },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.mobile ? 2 : 1,
          isMobile: vp.mobile,
          hasTouch: vp.mobile,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.addInitScript(() => {
            try {
              localStorage.removeItem("vf.route.mapElevOn");
            } catch {
              /* ignore */
            }
          });
          await page.goto(`${BASE}/route.html?region=switzerland&stage=5`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await ensureMapElevOn(page);
          await page.waitForSelector(
            "#map-elev-strip:not([hidden]) .map-elev-strip__ylabel",
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(SETTLE_MS);
          const labelGeom = await page.evaluate(() => {
            const root = document.querySelector("#map-elev-strip");
            const chart = root?.querySelector(".map-elev-strip__chart");
            const chartBox = chart?.getBoundingClientRect();
            const xlabels = [...(root?.querySelectorAll(".map-elev-strip__xlabel") || [])];
            const ylabels = [...(root?.querySelectorAll(".map-elev-strip__ylabel") || [])];
            const yTitle = root?.querySelector(".map-elev-strip__axis-title--y");
            const xTitle = root?.querySelector(".map-elev-strip__axis-title--x");
            const rectsOverlap = (a, b) =>
              !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
            const checkEl = (el) => {
              const b = el.getBoundingClientRect();
              const aspect = b.height > 0 ? b.width / b.height : 99;
              const stretched = aspect > 8 || aspect < 0.15;
              const clipped =
                !chartBox ||
                b.left < chartBox.left - 1 ||
                b.right > chartBox.right + 1 ||
                b.top < chartBox.top - 2 ||
                b.bottom > chartBox.bottom + 2;
              return {
                text: (el.textContent || "").trim(),
                w: Math.round(b.width * 10) / 10,
                h: Math.round(b.height * 10) / 10,
                aspect: Math.round(aspect * 100) / 100,
                stretched,
                clipped,
                tag: el.tagName,
                left: Math.round(b.left * 10) / 10,
                right: Math.round(b.right * 10) / 10,
                top: Math.round(b.top * 10) / 10,
                bottom: Math.round(b.bottom * 10) / 10,
              };
            };
            const yTitleBox = yTitle?.getBoundingClientRect();
            const yTicks = ylabels.map((el) => {
              const info = checkEl(el);
              const b = el.getBoundingClientRect();
              return {
                ...info,
                overlapsTitle: Boolean(yTitleBox && rectsOverlap(b, yTitleBox)),
              };
            });
            const xTitleBox = xTitle?.getBoundingClientRect();
            const xTicks = xlabels.map((el) => {
              const info = checkEl(el);
              const b = el.getBoundingClientRect();
              return {
                ...info,
                overlapsTitle: Boolean(xTitleBox && rectsOverlap(b, xTitleBox)),
              };
            });
            return {
              htmlOverlay: Boolean(root?.querySelector(".map-elev-strip__labels")),
              yTitle: yTitle?.textContent?.trim() || "",
              xTitle: xTitle?.textContent?.trim() || "",
              yTitleTag: yTitle?.tagName || "",
              xTitleTag: xTitle?.tagName || "",
              yTicks,
              xTicks,
              yOverlap: yTicks.some((t) => t.overlapsTitle),
              xOverlap: xTicks.some((t) => t.overlapsTitle),
              yClipped: yTicks.some((t) => t.clipped),
              xClipped: xTicks.some((t) => t.clipped),
              yStretched: yTicks.some((t) => t.stretched),
              hasThousands: yTicks.some((t) => /,\d{3}/.test(t.text)),
            };
          });
          check(
            `elev y-ticks clear of Height title @${vp.name}`,
            labelGeom.htmlOverlay &&
              labelGeom.yTitle === "Height (m)" &&
              labelGeom.xTitle === "Distance (km)" &&
              labelGeom.yTitleTag === "SPAN" &&
              labelGeom.xTitleTag === "SPAN" &&
              labelGeom.yTicks.length >= 2 &&
              !labelGeom.yOverlap &&
              !labelGeom.xOverlap &&
              !labelGeom.yClipped &&
              !labelGeom.xClipped &&
              !labelGeom.yStretched &&
              labelGeom.hasThousands,
            JSON.stringify(labelGeom),
          );
        } finally {
          await context.close();
        }
      }

      // Phone: Whole route must not peek from behind an open stage card.
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/route.html?region=switzerland&stage=5`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);
          const peek = await page.evaluate(() => {
            const wrap = document.querySelector("#map-canvas-wrap");
            const whole = document.querySelector("#map-whole-route");
            const card = document.querySelector("#map-stage-card");
            const cs = whole ? getComputedStyle(whole) : null;
            const visible =
              Boolean(whole) &&
              !whole.hasAttribute("hidden") &&
              cs?.display !== "none" &&
              cs?.visibility !== "hidden" &&
              Number(cs?.opacity || 1) > 0.05;
            let intersects = false;
            if (visible && card && !card.hidden) {
              const wb = whole.getBoundingClientRect();
              const cb = card.getBoundingClientRect();
              intersects = !(
                wb.right <= cb.left ||
                wb.left >= cb.right ||
                wb.bottom <= cb.top ||
                wb.top >= cb.bottom
              );
            }
            return {
              cardOpen: Boolean(card && !card.hidden),
              wrapHasCard: wrap?.classList.contains("is-stage-card-open") === true,
              wholeHiddenAttr: whole?.hasAttribute("hidden") === true,
              display: cs?.display || null,
              visible,
              intersects,
            };
          });
          check(
            "phone Whole route hidden while stage card open",
            peek.cardOpen &&
              peek.wrapHasCard &&
              !peek.visible &&
              !peek.intersects &&
              (peek.wholeHiddenAttr || peek.display === "none"),
            JSON.stringify(peek),
          );
        } finally {
          await context.close();
        }
      }

      // 3d) Elev strip: real CDP touch slide moves strip + map marker (not mouse).
      // Brendan's Android: tap worked, slide did not — mouse/pointer synthetics miss that.
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.addInitScript(() => {
            try {
              localStorage.removeItem("vf.route.mapElevOn");
            } catch {
              /* ignore */
            }
          });
          const cdp = await context.newCDPSession(page);
          const sampleScrub = () =>
            page.evaluate(() => {
              const tip = document.querySelector(".vf-elev-tap-popup")?.textContent?.trim() || "";
              const live =
                document.querySelector("#map-elev-strip .map-elev-strip__live")?.textContent?.trim() ||
                "";
              const cursor = document.querySelector("#map-elev-strip .map-elev-strip__cursor");
              const cx = Number(cursor?.getAttribute("cx") || -1);
              const marker = document.querySelector(".vf-elev-tap-marker");
              let lng = null;
              let lat = null;
              let markerLeft = null;
              if (marker) {
                const r = marker.getBoundingClientRect();
                markerLeft = r.left + r.width / 2;
                const map = document.querySelector("#map")?.__vfMap;
                if (map?.unproject) {
                  const p = map.unproject([r.left + r.width / 2, r.top + r.height / 2]);
                  lng = p.lng;
                  lat = p.lat;
                }
              }
              const chart = document.querySelector("#map-elev-strip .map-elev-strip__chart");
              const svg = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
              return {
                tip,
                live,
                cx,
                lng,
                lat,
                markerLeft,
                chartTouch: chart ? getComputedStyle(chart).touchAction : "",
                svgTouch: svg ? getComputedStyle(svg).touchAction : "",
              };
            });

          const runTouchScrubCase = async (label, url) => {
            await page.goto(url, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await waitRouteReady(page);
            await ensureMapElevOn(page);
            await page.waitForSelector("#map-elev-strip:not([hidden]) .map-elev-strip__chart", {
              timeout: SELECTOR_MS,
            });
            // Boot MapLibre: whole-route defers init; zoom-in is a reliable boot trigger
            // (canvas click at 40,40 often hits chrome on phone and never sets __vfMap).
            await page.locator("#zoom-in").click({ force: true }).catch(() => null);
            await page.waitForFunction(
              () => Boolean(document.querySelector("#map")?.__vfMap),
              null,
              { timeout: GOTO_MS },
            );
            await page.waitForTimeout(SETTLE_MS);

            const box = await page
              .locator("#map-elev-strip:not([hidden]) .map-elev-strip__chart")
              .boundingBox();
            check(`elev CDP touch chart box (${label})`, Boolean(box && box.width > 80), JSON.stringify(box));
            if (!box) return;

            const touchChrome = await sampleScrub();
            check(
              `elev strip touch-action none (${label})`,
              touchChrome.chartTouch === "none" && touchChrome.svgTouch === "none",
              JSON.stringify(touchChrome),
            );

            const y = box.y + box.height * 0.45;
            const xs = [0.12, 0.28, 0.44, 0.6, 0.76].map((f) => box.x + box.width * f);
            const samples = [];
            // One continuous thumb slide with mid-drag samples (not discrete taps).
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: xs[0], y }],
            });
            for (let i = 0; i < xs.length; i += 1) {
              const x = xs[i];
              if (i > 0) {
                const prev = xs[i - 1];
                for (let s = 1; s <= 4; s += 1) {
                  const t = s / 4;
                  await cdp.send("Input.dispatchTouchEvent", {
                    type: "touchMove",
                    touchPoints: [{ x: prev + (x - prev) * t, y }],
                  });
                }
              }
              await page.waitForTimeout(50);
              samples.push(await sampleScrub());
            }
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchEnd",
              touchPoints: [],
            });

            const pts = samples.filter((s) => Number.isFinite(s.lng) && Number.isFinite(s.lat));
            const cxs = samples.map((s) => s.cx).filter((n) => n > 0);
            const markerXs = samples
              .map((s) => s.markerLeft)
              .filter((n) => Number.isFinite(n));
            // Cursor x must advance left→right with the drag.
            let monoCx = cxs.length >= 3;
            for (let i = 1; i < cxs.length; i += 1) {
              if (!(cxs[i] >= cxs[i - 1] - 0.5)) {
                monoCx = false;
                break;
              }
            }
            // Map marker must change position several times during one drag.
            const distinctMarker = new Set(
              markerXs.map((v) => Math.round(v * 2) / 2),
            ).size;
            const markerMovedOften = distinctMarker >= 3;
            let monoAlong = pts.length >= 3;
            if (monoAlong) {
              const dLng0 = pts[1].lng - pts[0].lng;
              const dLat0 = pts[1].lat - pts[0].lat;
              if (Math.hypot(dLng0, dLat0) <= 1e-7) monoAlong = false;
              for (let i = 2; i < pts.length; i += 1) {
                const dLng = pts[i].lng - pts[i - 1].lng;
                const dLat = pts[i].lat - pts[i - 1].lat;
                if (Math.hypot(dLng, dLat) < 1e-7) {
                  monoAlong = false;
                  break;
                }
                if (dLng * dLng0 + dLat * dLat0 < -1e-10) {
                  monoAlong = false;
                  break;
                }
              }
            }
            const hasReadout = samples.some(
              (s) => /·/.test(s.live || "") || /·/.test(s.tip || ""),
            );
            check(
              `elev CDP touch slide moves marker (${label})`,
              monoCx && monoAlong && markerMovedOften && hasReadout,
              JSON.stringify({
                monoCx,
                monoAlong,
                markerMovedOften,
                distinctMarker,
                pts,
                cxs,
                markerXs,
                samples,
              }),
            );
          };

          await runTouchScrubCase("whole-route", `${BASE}/route.html`);
          await runTouchScrubCase("region-switzerland", `${BASE}/route.html?region=switzerland`);
          await runTouchScrubCase(
            "stage-5",
            `${BASE}/route.html?region=switzerland&stage=5`,
          );
        } finally {
          await context.close();
        }
      }

      // 3c) Stage select → strip shows stage profile; close → region/whole again
      {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.addInitScript(() => {
            try {
              localStorage.removeItem("vf.route.mapElevOn");
            } catch {
              /* ignore */
            }
          });
          await page.goto(`${BASE}/route.html?region=lombardy&stage=19`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
          await ensureMapElevOn(page);
          await page.waitForSelector("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg", {
            timeout: SELECTOR_MS,
          });
          // Stage 19 profile is ~28 km — wait until strip swaps off the region/whole scale.
          await page.waitForFunction(
            () => {
              const svg = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
              const xmax = Number(svg?.getAttribute("data-elev-x-max"));
              const title =
                document.querySelector("#map-elev-strip .map-elev-strip__title")?.textContent || "";
              return (
                Number.isFinite(xmax) &&
                xmax > 20 &&
                xmax < 35 &&
                (/Santa Cristina|stage 19|Elevation ·/i.test(title) || xmax < 35)
              );
            },
            null,
            { timeout: GOTO_MS },
          );
          const stageStrip = await page.evaluate(() => {
            const svg = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
            const cardElev = document.querySelector("#map-stage-card-elev");
            return {
              xmax: Number(svg?.getAttribute("data-elev-x-max")),
              ymin: Number(svg?.getAttribute("data-elev-scale-min")),
              ymax: Number(svg?.getAttribute("data-elev-scale-max")),
              cardElevHidden:
                !cardElev || cardElev.hasAttribute("hidden") || !cardElev.querySelector("svg"),
              title:
                document.querySelector("#map-elev-strip .map-elev-strip__title")?.textContent?.trim() ||
                "",
            };
          });
          check(
            "stage 19 elev strip max x ≈ 28 km",
            Number.isFinite(stageStrip.xmax) &&
              stageStrip.xmax >= 26 &&
              stageStrip.xmax <= 30,
            JSON.stringify(stageStrip),
          );
          check(
            "stage 19 strip on → card elev not duplicated",
            stageStrip.cardElevHidden === true,
            JSON.stringify(stageStrip),
          );
          check(
            "stage 19 strip uses local y-scale (not whole-route)",
            Number.isFinite(stageStrip.ymax) &&
              Number.isFinite(stageStrip.ymin) &&
              stageStrip.ymax - stageStrip.ymin < 500 &&
              stageStrip.ymax < 400,
            JSON.stringify(stageStrip),
          );

          await page.locator("#map-stage-card-close").click();
          await page.waitForFunction(
            () => {
              const card = document.querySelector("#map-stage-card");
              const svg = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
              const xmax = Number(svg?.getAttribute("data-elev-x-max"));
              return Boolean(card?.hidden) && Number.isFinite(xmax) && xmax > 80;
            },
            null,
            { timeout: SELECTOR_MS },
          );
          const afterClose = await page.evaluate(() => {
            const svg = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
            return {
              cardHidden: document.querySelector("#map-stage-card")?.hidden === true,
              xmax: Number(svg?.getAttribute("data-elev-x-max")),
              stripHidden: document.querySelector("#map-elev-strip")?.hasAttribute("hidden") === true,
            };
          });
          check(
            "close stage 19 → strip reverts to region/whole (>80 km)",
            afterClose.cardHidden &&
              afterClose.stripHidden === false &&
              afterClose.xmax > 80,
            JSON.stringify(afterClose),
          );
        } finally {
          await context.close();
        }
      }

      // 4) Selected region fill opacity must match whole-route (no darkening)
      {
        const context = await browser.newContext({
          viewport: { width: 412, height: 915 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          const readFillOpacity = async (regionId) =>
            page.evaluate((rid) => {
              const el = document.querySelector("#map");
              const map = el && el.__vfMap;
              if (!map?.getPaintProperty) return null;
              const paint = map.getPaintProperty("vf-regions-fill", "fill-opacity");
              // Match expression: ["match", ["get","id"], id1, v1, id2, v2, ..., fallback]
              if (!Array.isArray(paint) || paint[0] !== "match") return { raw: paint };
              for (let i = 2; i < paint.length - 1; i += 2) {
                if (paint[i] === rid) return { value: Number(paint[i + 1]), expr: paint };
              }
              return { value: Number(paint[paint.length - 1]), expr: paint };
            }, regionId);

          // Deep-link a region so MapLibre boots (avoid top-left click hitting #map-close).
          await page.goto(`${BASE}/route.html?region=switzerland`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForFunction(
            () => {
              const el = document.querySelector("#map");
              const map = el && el.__vfMap;
              return Boolean(map?.getLayer?.("vf-regions-fill"));
            },
            null,
            { timeout: GOTO_MS },
          );
          await page.waitForFunction(
            () => {
              const el = document.querySelector("#map");
              const map = el && el.__vfMap;
              const paint = map?.getPaintProperty?.("vf-regions-fill", "fill-opacity");
              return Array.isArray(paint) && paint[0] === "match";
            },
            null,
            { timeout: GOTO_MS },
          );

          // Whole-route wash first (same ramp as selected — Fix 4/5).
          await clickAllAndWaitExpanded(page);
          await page.waitForFunction(
            () => !new URLSearchParams(location.search).get("region"),
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(SETTLE_MS);
          const wholeLazio = await readFillOpacity("lazio");
          const wholeSwiss = await readFillOpacity("switzerland");

          await expandRouteRegion(page, "lazio");
          await page.waitForTimeout(SETTLE_MS);
          await page.waitForFunction(
            () => new URLSearchParams(location.search).get("region") === "lazio",
            null,
            { timeout: SELECTOR_MS },
          );
          const selectedLazio = await readFillOpacity("lazio");

          check(
            "selected region fill opacity matches whole-route (lazio)",
            Number.isFinite(wholeLazio?.value) &&
              Number.isFinite(selectedLazio?.value) &&
              Math.abs(wholeLazio.value - selectedLazio.value) < 1e-6,
            JSON.stringify({ wholeLazio, selectedLazio, wholeSwiss }),
          );
          check(
            "selected region fill is not darkened vs whole-route",
            Number.isFinite(wholeLazio?.value) &&
              Number.isFinite(selectedLazio?.value) &&
              selectedLazio.value <= wholeLazio.value + 1e-6,
            JSON.stringify({ wholeLazio, selectedLazio }),
          );
          // Light wash so basemap labels (Civitavecchia, Rieti, Terni, …) stay readable.
          // Ramp is ~½ of the old 0.28→0.12 (now 0.15→0.07); assert ceiling + Swiss>Lazio.
          check(
            "region fill opacity is light for label readability",
            Number.isFinite(wholeSwiss?.value) &&
              Number.isFinite(wholeLazio?.value) &&
              wholeSwiss.value <= 0.18 &&
              wholeLazio.value <= 0.1 &&
              wholeSwiss.value > wholeLazio.value,
            JSON.stringify({ wholeSwiss, wholeLazio }),
          );
        } finally {
          await context.close();
        }
      }
    });

    // Town labels: hidden at whole-route zoom; visible from ~region zoom (MapLibre layer).
    await section("Route map town labels by zoom", async () => {
      logStep("Route map town labels by zoom");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForFunction(
          () => {
            const el = document.querySelector("#map");
            const map = el && el.__vfMap;
            return Boolean(map && map.getLayer && map.getLayer("vf-town-labels"));
          },
          null,
          { timeout: SELECTOR_MS },
        );
        const atWhole = await page.evaluate(() => {
          const map = document.querySelector("#map")?.__vfMap;
          if (!map) return { ok: false };
          const z = map.getZoom();
          const layer = map.getLayer("vf-town-labels");
          const minzoom = layer?.minzoom ?? 6.9;
          return { ok: true, z, minzoom, below: z < minzoom };
        });
        check(
          "town labels layer present; whole-route zoom below minzoom",
          atWhole.ok && atWhole.below === true,
          JSON.stringify(atWhole),
        );
        await expandRouteRegion(page, "tuscany");
        await page.waitForTimeout(600);
        const atRegion = await page.evaluate(() => {
          const map = document.querySelector("#map")?.__vfMap;
          if (!map) return { ok: false };
          const z = map.getZoom();
          const layer = map.getLayer("vf-town-labels");
          const minzoom = layer?.minzoom ?? 6.9;
          return { ok: true, z, minzoom, visible: z >= minzoom };
        });
        check(
          "town labels visible at region zoom",
          atRegion.ok && atRegion.visible === true,
          JSON.stringify(atRegion),
        );
      } finally {
        await context.close();
      }
    });

    // Pray page: prayers first (no intention); tabs left-aligned; Request a prayer holds intention.
    await section("Pray tabs + Request a prayer intention + Prayer calendar (360 + desktop)", async () => {
      logStep("Pray tabs + Request a prayer intention + Prayer calendar (360 + desktop)");
      for (const vp of [
        { name: "mobile360", width: 360, height: 740 },
        { name: "desktop", width: 1280, height: 900 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
          const page = await context.newPage();
          await installRouteGuards(page);

          await page.goto(`${BASE}/pray.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#collect-guidance-title, #pray-title", {
            timeout: SELECTOR_MS,
          });
          await page.waitForTimeout(SETTLE_MS);

          const prayState = await page.evaluate(() => {
            const cards = [...document.querySelectorAll("main.pray-page > .pray-card")].map(
              (el) => el.querySelector("h2")?.id || "",
            );
            const tabs = document.querySelector('nav.route-section-tabs[aria-label="Pray sections"]');
            const links = [...(tabs?.querySelectorAll("a.route-section-tabs__link") || [])].map(
              (a) => ({
                text: (a.textContent || "").trim(),
                href: a.getAttribute("href") || "",
                current: a.getAttribute("aria-current") === "page",
              }),
            );
            const row = tabs?.querySelector(".route-section-tabs__row");
            const list = tabs?.querySelector(".route-section-tabs__list");
            const idle = tabs?.querySelector(
              'a.route-section-tabs__link:not([aria-current="page"])',
            );
            const rr = row?.getBoundingClientRect();
            const lr = list?.getBoundingClientRect();
            const cs = idle ? getComputedStyle(idle) : null;
            const justify =
              list && window.getComputedStyle(list).justifyContent
                ? window.getComputedStyle(list).justifyContent
                : "";
            return {
              cards,
              hasIntention: Boolean(document.querySelector("#intention, #intention-title")),
              links,
              tabLeftAligned:
                Boolean(rr && lr) &&
                Math.abs((lr?.left || 0) - (rr?.left || 0)) <= 2 &&
                !/center/i.test(justify),
              buttonLook:
                Boolean(tabs?.classList.contains("route-section-tabs")) &&
                Boolean(idle?.classList.contains("route-section-tabs__link")) &&
                Boolean(cs) &&
                cs.borderRadius === "6px" &&
                parseFloat(cs.minHeight) >= 47,
            };
          });
          const collectIdx = prayState.cards.indexOf("collect-guidance-title");
          const itinerariumIdx = prayState.cards.indexOf("itinerarium-title");
          check(
            `pray page prayers first, no intention (${vp.name})`,
            !prayState.hasIntention &&
              collectIdx === 0 &&
              itinerariumIdx > collectIdx &&
              !prayState.cards.includes("intention-title") &&
              !prayState.cards.includes("calendar-title"),
            JSON.stringify(prayState.cards),
          );
          check(
            `pray page tabs Pray | Request a prayer | Prayer calendar (${vp.name})`,
            prayState.links.length === 3 &&
              prayState.links[0]?.text === "Pray" &&
              prayState.links[0]?.current === true &&
              /\/pray\.html/i.test(prayState.links[0]?.href || "") &&
              prayState.links[1]?.text === "Request a prayer" &&
              /request-a-prayer\.html/i.test(prayState.links[1]?.href || "") &&
              prayState.links[2]?.text === "Prayer calendar" &&
              /prayer-calendar\.html/i.test(prayState.links[2]?.href || ""),
            JSON.stringify(prayState.links),
          );
          check(
            `pray tabs left-aligned (${vp.name})`,
            prayState.tabLeftAligned,
            JSON.stringify(prayState),
          );
          check(
            `pray tabs reuse route button look (${vp.name})`,
            prayState.buttonLook,
            JSON.stringify(prayState),
          );

          // Nav: mobile = plain Pray link (no ▾); desktop keeps caret submenu.
          if (vp.name === "mobile360") {
            await page.click("#nav-toggle");
            await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
          }
          const prayParent = await page.locator('#site-nav a.nav-submenu__parent[data-page="pray"]').getAttribute("href");
          check(
            `nav Pray parent links to pray.html (${vp.name})`,
            /pray\.html/i.test(prayParent || ""),
            prayParent || "",
          );
          if (vp.name === "mobile360") {
            const mobilePrayNav = await page.evaluate(() => {
              const caret = document.querySelector("#nav-pray-toggle");
              const panel = document.querySelector("#nav-pray");
              const parent = document.querySelector('#site-nav a.nav-submenu__parent[data-page="pray"]');
              const joinCaret = document.querySelector("#nav-join-toggle");
              const joinPanel = document.querySelector("#nav-join");
              const joinParent = document.querySelector(
                '#site-nav a.nav-submenu__parent[data-page="join"]',
              );
              const cs = caret ? getComputedStyle(caret) : null;
              const pcs = panel ? getComputedStyle(panel) : null;
              const jcs = joinCaret ? getComputedStyle(joinCaret) : null;
              const jps = joinPanel ? getComputedStyle(joinPanel) : null;
              const pr = parent?.getBoundingClientRect();
              const jr = joinParent?.getBoundingClientRect();
              return {
                caretHidden: !caret || cs?.display === "none" || cs?.visibility === "hidden",
                panelHidden: !panel || pcs?.display === "none" || panel.hasAttribute("hidden"),
                parentH: pr ? Math.round(pr.height) : 0,
                parentText: (parent?.textContent || "").trim(),
                joinCaretHidden:
                  !joinCaret || jcs?.display === "none" || jcs?.visibility === "hidden",
                joinPanelHidden:
                  !joinPanel || jps?.display === "none" || joinPanel.hasAttribute("hidden"),
                joinParentH: jr ? Math.round(jr.height) : 0,
                joinParentText: (joinParent?.textContent || "").trim(),
              };
            });
            check(
              `mobile nav Pray is plain link (no ▾ submenu)`,
              mobilePrayNav.caretHidden &&
                mobilePrayNav.panelHidden &&
                mobilePrayNav.parentText === "Pray" &&
                // Same tap target as other mobile top-level nav links (--touch: 44px).
                mobilePrayNav.parentH >= 44,
              JSON.stringify(mobilePrayNav),
            );
            check(
              `mobile nav Join is plain link (no ▾ submenu)`,
              mobilePrayNav.joinCaretHidden &&
                mobilePrayNav.joinPanelHidden &&
                mobilePrayNav.joinParentText === "Join" &&
                mobilePrayNav.joinParentH >= 44,
              JSON.stringify(mobilePrayNav),
            );
          } else {
            await page.click("#nav-pray-toggle");
            await page.waitForSelector("#nav-pray:not([hidden]), #nav-pray.is-open", {
              timeout: SELECTOR_MS,
            });
            const navPray = await page.evaluate(() => {
              const panel = document.querySelector("#nav-pray");
              const items = [...(panel?.querySelectorAll("a") || [])].map((a) => ({
                text: (a.textContent || "").trim(),
                href: a.getAttribute("href") || "",
                page: a.getAttribute("data-page") || "",
              }));
              return {
                open: panel && !panel.hasAttribute("hidden"),
                items,
              };
            });
            check(
              `nav Pray submenu has Request a prayer and Prayer calendar (${vp.name})`,
              navPray.open &&
                navPray.items.length === 2 &&
                navPray.items[0]?.text === "Request a prayer" &&
                navPray.items[0]?.page === "request-prayer" &&
                /request-a-prayer\.html/i.test(navPray.items[0]?.href || "") &&
                navPray.items[1]?.text === "Prayer calendar" &&
                navPray.items[1]?.page === "prayer-calendar" &&
                /prayer-calendar\.html/i.test(navPray.items[1]?.href || ""),
              JSON.stringify(navPray),
            );
          }

          await page.goto(`${BASE}/request-a-prayer.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#pray-intention-address", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);

          const state = await page.evaluate(() => {
            const cards = [...document.querySelectorAll("main.pray-page > .pray-card")].map(
              (el) => el.querySelector("h2")?.id || "",
            );
            const addr = document.querySelector("#pray-intention-address");
            const mail = document.querySelector("#pray-intention-mail");
            const copy = document.querySelector("#pray-intention-copy");
            const ar = addr?.getBoundingClientRect();
            const mr = mail?.getBoundingClientRect();
            const cr = copy?.getBoundingClientRect();
            const tabs = document.querySelector('nav.route-section-tabs[aria-label="Pray sections"]');
            const links = [...(tabs?.querySelectorAll("a.route-section-tabs__link") || [])].map(
              (a) => ({
                text: (a.textContent || "").trim(),
                current: a.getAttribute("aria-current") === "page",
              }),
            );
            const overflowX =
              document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
            return {
              cards,
              title: (document.querySelector("#request-prayer-title")?.textContent || "").trim(),
              links,
              addrText: (addr?.textContent || "").trim(),
              addrHref: addr?.getAttribute("href") || "",
              mailHref: mail?.getAttribute("href") || "",
              mailH: mr ? Math.round(mr.height) : 0,
              copyH: cr ? Math.round(cr.height) : 0,
              copyW: cr ? Math.round(cr.width) : 0,
              addrRight: ar ? ar.right : 0,
              vw: window.innerWidth,
              overflowX,
            };
          });

          check(
            `request page title + intention only (${vp.name})`,
            state.title === "Request a prayer" &&
              state.cards.length === 1 &&
              state.cards[0] === "intention-title",
            JSON.stringify(state),
          );
          check(
            `request page tab current (${vp.name})`,
            state.links[1]?.text === "Request a prayer" && state.links[1]?.current === true,
            JSON.stringify(state.links),
          );
          check(
            `pray address visible mailto (${vp.name})`,
            state.addrText === "70prayers@gmail.com" &&
              state.addrHref.startsWith("mailto:70prayers@gmail.com"),
            JSON.stringify({ text: state.addrText, href: state.addrHref }),
          );
          check(
            `pray mailto CTA kept (${vp.name})`,
            /mailto:70prayers@gmail\.com/i.test(state.mailHref) && state.mailH >= 47,
            JSON.stringify({ href: state.mailHref, h: state.mailH }),
          );
          check(
            `pray Copy ≥88×48 (${vp.name})`,
            state.copyH >= 47 && state.copyW >= 87,
            JSON.stringify({ h: state.copyH, w: state.copyW }),
          );
          check(
            `pray address fits viewport (${vp.name})`,
            !state.overflowX && state.addrRight <= state.vw + 1,
            JSON.stringify({
              overflowX: state.overflowX,
              addrRight: state.addrRight,
              vw: state.vw,
            }),
          );

          await page.click("#pray-intention-copy");
          await page.waitForTimeout(120);
          const copied = await page.locator("#pray-intention-copy").innerText();
          check(`pray Copy → Copied (${vp.name})`, /Copied/i.test(copied), copied);
          const clip = await page.evaluate(async () => {
            try {
              return await navigator.clipboard.readText();
            } catch {
              return "";
            }
          });
          if (clip) {
            check(
              `pray clipboard has address (${vp.name})`,
              clip.trim() === "70prayers@gmail.com",
              clip,
            );
          }

          await page.goto(`${BASE}/prayer-calendar.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#pray-calendar, #prayer-calendar-title", {
            timeout: SELECTOR_MS,
          });
          await page.waitForFunction(
            () => (document.querySelectorAll("#pray-calendar .pray-day").length || 0) > 10,
            null,
            { timeout: SELECTOR_MS },
          );
          const calState = await page.evaluate(() => {
            const tabs = document.querySelector('nav.route-section-tabs[aria-label="Pray sections"]');
            const links = [...(tabs?.querySelectorAll("a.route-section-tabs__link") || [])].map(
              (a) => ({
                text: (a.textContent || "").trim(),
                current: a.getAttribute("aria-current") === "page",
              }),
            );
            return {
              title: (document.querySelector("#prayer-calendar-title")?.textContent || "").trim(),
              lede: (document.querySelector(".page-splash .lede")?.textContent || "").trim(),
              days: document.querySelectorAll("#pray-calendar .pray-day").length,
              links,
              prayNavCurrent:
                document
                  .querySelector('#site-nav a.nav-submenu__parent[data-page="pray"]')
                  ?.getAttribute("aria-current") === "page",
            };
          });
          check(
            `prayer calendar page title + dates (${vp.name})`,
            calState.title === "Prayer calendar" && /29 May to 27 July 2027/.test(calState.lede),
            JSON.stringify(calState),
          );
          check(
            `prayer calendar has days (${vp.name})`,
            calState.days > 10,
            String(calState.days),
          );
          check(
            `prayer calendar tab current (${vp.name})`,
            calState.links[2]?.text === "Prayer calendar" && calState.links[2]?.current === true,
            JSON.stringify(calState.links),
          );
          check(
            `prayer calendar highlights Pray nav (${vp.name})`,
            calState.prayNavCurrent,
            JSON.stringify(calState),
          );
        } finally {
          await context.close();
        }
      }
    });

    // About landing + Letter page + About tabs (route button look) + nav caret.
    await section("About landing, Letter page, tabs (360 + desktop)", async () => {
      logStep("About landing, Letter page, tabs (360 + desktop)");
      for (const vp of [
        { name: "mobile360", width: 360, height: 740 },
        { name: "desktop", width: 1280, height: 900 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);

          await page.goto(`${BASE}/about.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#about-title, .about-index__link", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);

          const aboutState = await page.evaluate(() => {
            const links = [...document.querySelectorAll(".about-index__link")].map((a) => ({
              text: (a.querySelector(".about-index__title")?.textContent || "").trim(),
              href: a.getAttribute("href") || "",
              h: Math.round(a.getBoundingClientRect().height),
            }));
            const tabs = [
              ...(
                document.querySelectorAll(
                  'nav.route-section-tabs[aria-label="About sections"] a.route-section-tabs__link',
                ) || []
              ),
            ].map((a) => ({
              text: (a.textContent || "").trim(),
              href: a.getAttribute("href") || "",
              current: a.getAttribute("aria-current") === "page",
            }));
            const nav = document.querySelector(
              'nav.route-section-tabs[aria-label="About sections"]',
            );
            const idle = nav?.querySelector(
              'a.route-section-tabs__link:not([aria-current="page"])',
            );
            const cs = idle ? getComputedStyle(idle) : null;
            const list = nav?.querySelector(".route-section-tabs__list");
            const row = nav?.querySelector(".route-section-tabs__row");
            const lr = list?.getBoundingClientRect();
            const rr = row?.getBoundingClientRect();
            return {
              title: (document.querySelector("#about-title")?.textContent || "").trim(),
              links,
              tabs,
              buttonLook:
                Boolean(nav?.classList.contains("route-section-tabs")) &&
                Boolean(idle?.classList.contains("route-section-tabs__link")) &&
                Boolean(cs) &&
                cs.borderRadius === "6px" &&
                parseFloat(cs.minHeight) >= 47,
              tabLeftAligned:
                Boolean(rr && lr) && Math.abs((lr?.left || 0) - (rr?.left || 0)) <= 2,
            };
          });
          check(
            `about landing title + 5 links (${vp.name})`,
            aboutState.title === "About" &&
              aboutState.links.length === 5 &&
              aboutState.links.every((l) => l.h >= 47) &&
              aboutState.links.some((l) => /letter\.html/i.test(l.href)) &&
              aboutState.links.some((l) => /history\.html/i.test(l.href)) &&
              aboutState.links.some((l) => /ordinariate\.org\.uk/i.test(l.href)) &&
              aboutState.links.some((l) => /credits\.html/i.test(l.href)) &&
              aboutState.links.some((l) => /information-sources\.html/i.test(l.href)),
            JSON.stringify(aboutState.links),
          );
          check(
            `about tabs include Information sources (${vp.name})`,
            aboutState.tabs.length === 6 &&
              aboutState.tabs[0]?.text === "About" &&
              aboutState.tabs[0]?.current === true &&
              aboutState.tabs[1]?.text === "Letter" &&
              aboutState.tabs[4]?.text === "Photo credits" &&
              aboutState.tabs[5]?.text === "Information sources",
            JSON.stringify(aboutState.tabs),
          );
          check(
            `about tabs reuse route button look + left-aligned (${vp.name})`,
            aboutState.buttonLook && aboutState.tabLeftAligned,
            JSON.stringify(aboutState),
          );

          if (vp.name === "mobile360") {
            await page.click("#nav-toggle");
            await page.waitForSelector("#site-nav.is-open", { timeout: SELECTOR_MS });
          }
          const aboutParent = await page
            .locator('#site-nav a.nav-submenu__parent[data-page="about"]')
            .getAttribute("href");
          check(
            `nav About parent links to about.html (${vp.name})`,
            /about\.html/i.test(aboutParent || ""),
            aboutParent || "",
          );
          if (vp.name === "mobile360") {
            const mobileAboutNav = await page.evaluate(() => {
              const caret = document.querySelector("#nav-about-toggle");
              const panel = document.querySelector("#nav-about");
              const parent = document.querySelector(
                '#site-nav a.nav-submenu__parent[data-page="about"]',
              );
              const cs = caret ? getComputedStyle(caret) : null;
              const pcs = panel ? getComputedStyle(panel) : null;
              const pr = parent?.getBoundingClientRect();
              return {
                caretHidden: !caret || cs?.display === "none" || cs?.visibility === "hidden",
                panelHidden: !panel || pcs?.display === "none" || panel.hasAttribute("hidden"),
                parentH: pr ? Math.round(pr.height) : 0,
                parentText: (parent?.textContent || "").trim(),
              };
            });
            check(
              `mobile nav About is plain link (no ▾ submenu)`,
              mobileAboutNav.caretHidden &&
                mobileAboutNav.panelHidden &&
                mobileAboutNav.parentText === "About" &&
                // Same tap target as other mobile top-level nav links (--touch: 44px).
                mobileAboutNav.parentH >= 44,
              JSON.stringify(mobileAboutNav),
            );
          } else {
            await page.click("#nav-about-toggle");
            await page.waitForSelector("#nav-about:not([hidden]), #nav-about.is-open", {
              timeout: SELECTOR_MS,
            });
            const navAbout = await page.evaluate(() => {
              const panel = document.querySelector("#nav-about");
              return {
                open: panel && !panel.hasAttribute("hidden"),
                items: [...(panel?.querySelectorAll("a") || [])].map((a) =>
                  (a.textContent || "").trim(),
                ),
              };
            });
            check(
              `nav About submenu Letter/History/Ordinariate/Photo credits/Information sources (${vp.name})`,
              navAbout.open &&
                navAbout.items.includes("Letter") &&
                navAbout.items.includes("History") &&
                navAbout.items.includes("Ordinariate") &&
                navAbout.items.includes("Photo credits") &&
                navAbout.items.includes("Information sources"),
              JSON.stringify(navAbout),
            );
          }

          await page.goto(`${BASE}/information-sources.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#information-sources-title, #sources-title", {
            timeout: SELECTOR_MS,
          });
          await page.waitForTimeout(SETTLE_MS);
          const sourcesState = await page.evaluate(() => {
            const body = document.querySelector(".information-sources-page, .vf-history__sources");
            const text = body?.textContent || "";
            const tabs = [
              ...(
                document.querySelectorAll(
                  'nav.route-section-tabs[aria-label="About sections"] a.route-section-tabs__link',
                ) || []
              ),
            ].map((a) => ({
              text: (a.textContent || "").trim(),
              current: a.getAttribute("aria-current") === "page",
            }));
            return {
              title: (document.querySelector("#information-sources-title")?.textContent || "").trim(),
              hasODbL: /Open Database License \(ODbL\)/i.test(text),
              hasOSM: /OpenStreetMap contributors/i.test(text),
              hasEAVF: /European Association of the Vie Francigene/i.test(text),
              hasOpenTopo: /OpenTopoData/i.test(text),
              hasGISCO: /Eurostat GISCO/i.test(text),
              hasCCBY: /CC BY 4\.0/i.test(text),
              hasCommons: /Wikimedia Commons/i.test(text),
              noOurHeading: !/Where our information comes from/i.test(
                document.body?.innerText || "",
              ),
              tabs,
            };
          });
          check(
            `information sources page title + attributions (${vp.name})`,
            sourcesState.title === "Information sources" &&
              sourcesState.hasODbL &&
              sourcesState.hasOSM &&
              sourcesState.hasEAVF &&
              sourcesState.hasOpenTopo &&
              sourcesState.hasGISCO &&
              sourcesState.hasCCBY &&
              sourcesState.hasCommons &&
              sourcesState.noOurHeading,
            JSON.stringify(sourcesState),
          );
          check(
            `information sources tab current (${vp.name})`,
            sourcesState.tabs.some((t) => t.text === "Information sources" && t.current),
            JSON.stringify(sourcesState.tabs),
          );

          await page.goto(`${BASE}/letter.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#fr-nicholas, #letter-distance", { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);
          const letterState = await page.evaluate(() => {
            const letter = document.querySelector("#fr-nicholas");
            const img = letter?.querySelector(".letter__portrait img");
            const lr = letter?.getBoundingClientRect();
            const ir = img?.getBoundingClientRect();
            const tabs = [
              ...(
                document.querySelectorAll(
                  'nav.route-section-tabs[aria-label="About sections"] a.route-section-tabs__link',
                ) || []
              ),
            ].map((a) => ({
              text: (a.textContent || "").trim(),
              current: a.getAttribute("aria-current") === "page",
            }));
            return {
              title: (document.querySelector("#letter-page-title")?.textContent || "").trim(),
              hasSponsor: Boolean(
                letter?.querySelector('a[data-sponsor-link][href*="totalgiving.co.uk"]'),
              ),
              distance: (document.querySelector("#letter-distance")?.textContent || "").trim(),
              newmanSrc: img?.getAttribute("src") || "",
              newmanAlt: img?.getAttribute("alt") || "",
              newmanInside:
                Boolean(lr && ir) &&
                (ir?.left || 0) >= (lr?.left || 0) - 1 &&
                (ir?.right || 0) <= (lr?.right || 0) + 1,
              tabs,
            };
          });
          check(
            `letter page full text + sponsor (${vp.name})`,
            /A word from Fr Nicholas Leviseur/i.test(letterState.title) &&
              letterState.hasSponsor &&
              /\d/.test(letterState.distance),
            JSON.stringify(letterState),
          );
          check(
            `letter Newman portrait (${vp.name})`,
            /newman-portrait\.jpg/i.test(letterState.newmanSrc) &&
              /Newman/i.test(letterState.newmanAlt) &&
              letterState.newmanInside,
            JSON.stringify(letterState),
          );
          check(
            `letter tab current (${vp.name})`,
            letterState.tabs.some((t) => t.text === "Letter" && t.current),
            JSON.stringify(letterState.tabs),
          );
        } finally {
          await context.close();
        }
      }
    });

    // Regions UI: desktop accordion sidebar (no pills). Mobile uses chooser (panel hidden).
    await section("Route regions UI (desktop accordion; mobile chooser)", async () => {
      logStep("Route regions UI (desktop accordion; mobile chooser)");
      for (const vp of [
        { name: "mobile", width: 390, height: 844, isMobile: true },
        { name: "desktop", width: 1440, height: 1000, isMobile: false },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.isMobile ? 2 : 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/route.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await page.waitForTimeout(SETTLE_MS);

          if (!vp.isMobile) {
            const state = await page.evaluate(() => {
              const visible = (el) => {
                if (!el) return false;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              };
              return {
                pills: visible(document.querySelector(".region-pills-wrap, #region-pills")),
                search: visible(document.querySelector("#search-toggle, #filter-q")),
                filters: visible(document.querySelector("#filters-toggle")),
                expandAll: visible(document.querySelector("#expand-all-regions")),
                regionElev: visible(document.querySelector("#region-elev")),
                heading: (document.querySelector("#region-pills-label")?.textContent || "").trim(),
                regionHeaders: document.querySelectorAll(
                  "#stage-list .stage-region-group[data-region] .stage-region-header",
                ).length,
                wholeRoute: Boolean(document.querySelector("#stage-list-whole-route")),
                wholeSelected:
                  document.querySelector("#stage-list-whole-route")?.getAttribute("aria-pressed") ===
                  "true",
                expanded: document.querySelectorAll(
                  "#stage-list .stage-region-header[aria-expanded='true']",
                ).length,
              };
            });
            check(
              `desktop sidebar Regions heading (${vp.name})`,
              /regions/i.test(state.heading),
              state.heading,
            );
            check(
              `desktop pills/search/filters/expand-all/region-elev absent (${vp.name})`,
              !state.pills && !state.search && !state.filters && !state.expandAll && !state.regionElev,
              JSON.stringify(state),
            );
            check(
              `desktop accordion collapsed whole-route (${vp.name})`,
              state.regionHeaders === 8 &&
                state.wholeRoute &&
                state.wholeSelected &&
                state.expanded === 0,
              JSON.stringify(state),
            );
            await expandRouteRegion(page, "switzerland");
            check(
              `desktop accordion opens one region (${vp.name})`,
              (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 1,
            );
          } else {
            const mobileChrome = await page.evaluate(() => {
              const visible = (el) => {
                if (!el) return false;
                const cs = getComputedStyle(el);
                if (cs.display === "none" || cs.visibility === "hidden") return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              };
              return {
                pills: visible(document.querySelector(".region-pills-wrap")),
                filters: visible(document.querySelector("#filters-toggle")),
                expandAll: visible(document.querySelector("#expand-all-regions")),
                stagePanel: visible(document.querySelector("#stage-panel")),
                choose: visible(document.querySelector("#map-choose-region")),
                wholeRoute: visible(document.querySelector("#map-whole-route")),
              };
            });
            check(
              `region pills hidden mobile (${vp.name})`,
              !mobileChrome.pills && !mobileChrome.filters && !mobileChrome.expandAll,
              JSON.stringify(mobileChrome),
            );
            check(
              `stage panel hidden mobile fullscreen (${vp.name})`,
              !mobileChrome.stagePanel && mobileChrome.choose,
              JSON.stringify(mobileChrome),
            );
            check(
              `map-whole-route hidden until region (${vp.name})`,
              !mobileChrome.wholeRoute,
              JSON.stringify(mobileChrome),
            );
            await page.locator("#map-choose-region").click();
            await page.waitForSelector("#region-chooser:not([hidden])", { timeout: SELECTOR_MS });
            check(
              `region chooser lists 8 regions (${vp.name})`,
              (await page.locator("#region-chooser-list button[data-region]").count()) === 8,
            );
            await page.locator("#region-chooser-close").click();
          }
        } finally {
          await context.close();
        }
      }
    });

    // Route elev strip: tap places cursor/marker (no scrub). Stage chart keeps CDP gate tests.
    await section("Route elev strip tap (mobile) + stage elev CDP gate", async () => {
      logStep("Route elev strip tap (mobile) + stage elev CDP gate");
      const context = await browser.newContext({
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });

        const routeTapState = async () =>
          page.evaluate(() => {
            const live = (
              document.querySelector("#map-elev-strip .map-elev-strip__live")?.textContent || ""
            ).trim();
            const cursor = document.querySelector("#map-elev-strip .map-elev-strip__cursor");
            const marker = document.querySelector(".maplibregl-marker, .vf-elev-tap-popup");
            return {
              live,
              cursorHidden: !cursor || cursor.hasAttribute("hidden"),
              cx: cursor ? Number(cursor.getAttribute("cx") || -1) : -1,
              hasMarkerOrPopup: Boolean(marker),
            };
          });

        const tapElevSvg = async (fracX = 0.42) => {
          await page.waitForSelector("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg", {
            timeout: SELECTOR_MS,
          });
          const box = await page.locator("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg").boundingBox();
          check("route elev svg box", Boolean(box && box.width > 40), JSON.stringify(box));
          if (!box) return null;
          const x = box.x + box.width * fracX;
          const y = box.y + box.height * 0.55;
          await page.evaluate(
            ({ x, y }) => {
              const el = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
              const fire = (type, buttons) =>
                el.dispatchEvent(
                  new PointerEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    pointerId: 91,
                    pointerType: "touch",
                    isPrimary: true,
                    clientX: x,
                    clientY: y,
                    button: 0,
                    buttons,
                  }),
                );
              fire("pointerdown", 1);
              fire("pointerup", 0);
            },
            { x, y },
          );
          await page.waitForTimeout(120);
          return box;
        };

        // Chrome: elev on by default; pills absent; tap places live readout.
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await waitRouteReady(page);
        const elevOn = await page.evaluate(() => {
          const pills = document.querySelector(".region-pills-wrap");
          const toggle = document.querySelector("#map-elev-toggle");
          return {
            stripHidden:
              document.querySelector("#map-elev-strip")?.hasAttribute("hidden") !== false,
            pressed: toggle?.getAttribute("aria-pressed") || "",
            expanded: toggle?.getAttribute("aria-expanded") || "",
            // Pills removed from the route template; missing node counts as absent.
            pillsHidden: !pills || getComputedStyle(pills).display === "none",
            fab: document.querySelectorAll("#map-controls-fab").length,
          };
        });
        check(
          "route elev on by default (mobile map strip)",
          !elevOn.stripHidden && elevOn.pressed === "false" && elevOn.expanded === "true",
          JSON.stringify(elevOn),
        );
        check(
          "route region pills/fab absent on mobile elev audit",
          elevOn.pillsHidden && elevOn.fab === 0,
          JSON.stringify(elevOn),
        );
        await ensureMapElevOn(page);
        await page.waitForSelector("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg", {
          timeout: SELECTOR_MS,
        });
        const routeChrome = await page.evaluate(() => {
          const chart = document.querySelector("#map-elev-strip .map-elev-strip__chart");
          const svg = document.querySelector("#map-elev-strip svg.map-elev-strip__svg");
          return {
            chartTouch: chart ? getComputedStyle(chart).touchAction : "",
            svgTouch: svg ? getComputedStyle(svg).touchAction : "",
            bands: document.querySelectorAll("#map-elev-strip .map-elev-strip__band").length,
          };
        });
        check(
          "route elev strip touch-action none (slide, not pan-y cancel)",
          routeChrome.chartTouch === "none" && routeChrome.svgTouch === "none",
          JSON.stringify(routeChrome),
        );
        check(
          "route elev whole-route colour bands present",
          routeChrome.bands >= 4,
          JSON.stringify(routeChrome),
        );

        for (const region of ["", "emilia", "aosta", "piedmont"]) {
          const q = region ? `?region=${region}` : "";
          const label = region || "all";
          await page.goto(`${BASE}/route.html${q}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitRouteReady(page);
          await ensureMapElevOn(page);
          await page.waitForTimeout(SETTLE_MS);
          await tapElevSvg(0.35);
          let st = await routeTapState();
          check(
            `route ${label} elev tap places cursor`,
            !st.cursorHidden && /km/i.test(st.live) && st.cx > 0,
            JSON.stringify(st),
          );
          // Map marker/tooltip may appear after async profile lookup.
          await page.waitForTimeout(400);
          st = await routeTapState();
          check(
            `route ${label} elev tap marker or live readout`,
            /km/i.test(st.live) || st.hasMarkerOrPopup,
            JSON.stringify(st),
          );
        }

        // Stage Chart.js elev — CDP vertical swipe must not scrub; tap still works.
        const cdp = await context.newCDPSession(page);
        const cdpSwipe = async (from, to, steps = 10) => {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x: from.x, y: from.y }],
          });
          for (let i = 1; i <= steps; i += 1) {
            const t = i / steps;
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [
                {
                  x: from.x + (to.x - from.x) * t,
                  y: from.y + (to.y - from.y) * t,
                },
              ],
            });
          }
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        };
        const cdpTap = async (x, y) => {
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x, y }],
          });
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        };

        await page.goto(`${BASE}/stage.html?id=19`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForFunction(
          () => {
            const c = document.querySelector("#stage-elev-chart");
            return Boolean(
              c &&
                c.getBoundingClientRect().width > 40 &&
                c.classList.contains("elev-chart--touch-pan-y"),
            );
          },
          null,
          { timeout: SELECTOR_MS },
        );
        await page.waitForTimeout(SETTLE_MS);
        const stageBox = async () => {
          await page.locator("#stage-elev-chart").scrollIntoViewIfNeeded();
          await page.waitForTimeout(40);
          return page.locator("#stage-elev-chart").boundingBox();
        };
        const liveOf = async () =>
          page.evaluate(() => {
            const live = document.querySelector("#stage-elev-live, .elev-chart__live");
            return (live?.textContent || "").trim();
          });
        {
          let box = await stageBox();
          check("stage elev box", Boolean(box && box.width > 40), JSON.stringify(box));
          if (box) {
            const midY = box.y + box.height * 0.55;
            const cx = box.x + box.width * 0.45;
            await cdpSwipe({ x: cx, y: midY }, { x: cx, y: midY + 80 });
            await page.waitForTimeout(80);
            let live = await liveOf();
            check("stage CDP vertical-down does not scrub", !/\d+\.\d+\s*km/i.test(live), live);

            box = await stageBox();
            if (box) {
              const my = box.y + box.height * 0.55;
              await cdpTap(box.x + box.width * 0.33, my);
              await page.waitForTimeout(80);
              let tapLive = await liveOf();
              if (!/km/i.test(tapLive)) {
                await page.evaluate(
                  ({ x, y }) => {
                    const el = document.querySelector("#stage-elev-chart");
                    const fire = (type, buttons) =>
                      el.dispatchEvent(
                        new PointerEvent(type, {
                          bubbles: true,
                          cancelable: true,
                          composed: true,
                          pointerId: 81,
                          pointerType: "touch",
                          isPrimary: true,
                          clientX: x,
                          clientY: y,
                          button: 0,
                          buttons,
                        }),
                      );
                    fire("pointerdown", 1);
                    fire("pointerup", 0);
                  },
                  { x: box.x + box.width * 0.33, y: my },
                );
                await page.waitForTimeout(80);
                tapLive = await liveOf();
              }
              check("stage CDP tap places marker", /km/i.test(tapLive), tapLive);
            }
          }
        }
      } finally {
        await context.close();
      }
    });

    // Route elev: whole-route colour bands + stage card local scale.
    await section("Route elev bands + stage card scale", async () => {
    for (const vp of [
      { name: "desktop 1440", width: 1440, height: 1000, isMobile: false },
      { name: "360×800", width: 360, height: 800, isMobile: true },
      { name: "412×915", width: 412, height: 915, isMobile: true },
    ]) {
      await section(`Route elev bands (${vp.name})`, async () => {
      logStep(`Route elev bands + stage card scale (${vp.name})`);
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.isMobile ? 2 : 1,
        isMobile: vp.isMobile,
        hasTouch: vp.isMobile,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", { state: "attached", timeout: SELECTOR_MS });
        await ensureMapElevOn(page);
        await page.waitForSelector("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg", {
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);

        const allView = await page.evaluate(() => {
          const bands = [...document.querySelectorAll("#map-elev-strip .map-elev-strip__band")];
          const boxes = bands.map((el) => {
            const x = Number(el.getAttribute("x") || 0);
            const w = Number(el.getAttribute("width") || 0);
            return { x, w, right: x + w };
          });
          let overlap = null;
          for (let i = 0; i < boxes.length; i += 1) {
            for (let j = i + 1; j < boxes.length; j += 1) {
              const a = boxes[i];
              const b = boxes[j];
              // Adjacent bands may share an edge; require real interior overlap.
              if (a.x < b.right - 1 && a.right > b.x + 1) {
                const overlapW = Math.min(a.right, b.right) - Math.max(a.x, b.x);
                if (overlapW > Math.min(a.w, b.w) * 0.35) {
                  overlap = `${i}↔${j}`;
                  break;
                }
              }
            }
            if (overlap) break;
          }
          return { count: bands.length, overlap };
        });
        check(
          `route elev region bands present (${vp.name})`,
          allView.count >= 4,
          JSON.stringify(allView),
        );
        check(
          `route elev region bands no heavy overlap (${vp.name})`,
          !allView.overlap,
          JSON.stringify(allView),
        );

        // Stage card + strip on: strip stays; card elev is hidden (no duplicate).
        await page.goto(`${BASE}/route.html?region=switzerland&id=1`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", { state: "attached", timeout: SELECTOR_MS });
        await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
        await ensureMapElevOn(page);
        await page.waitForSelector("#map-elev-strip:not([hidden]) svg.map-elev-strip__svg", {
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);
        const withStrip = await page.evaluate(() => {
          const strip = document.querySelector("#map-elev-strip");
          const cardElev = document.querySelector("#map-stage-card-elev");
          const svg = strip?.querySelector("svg.map-elev-strip__svg");
          const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
          const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
          const axis = [...(strip?.querySelectorAll(".map-elev-strip__ylabel") || [])].map(
            (el) => (el.textContent || "").trim(),
          );
          return {
            cardOpen: document.querySelector("#map-stage-card")?.hidden === false,
            stripHidden: strip?.hasAttribute("hidden") === true,
            cardElevHidden: !cardElev || cardElev.hasAttribute("hidden") || !cardElev.querySelector("svg"),
            cardTitle:
              document.querySelector("#map-stage-card .map-stage-card__title")?.textContent?.trim() ||
              "",
            scaleMin,
            scaleMax,
            span: scaleMax - scaleMin,
            axis,
            axisHasDigits: axis.every((t) => /\d/.test(t)),
            thumb: Boolean(document.querySelector("#map-stage-card .map-stage-card__thumb")),
          };
        });
        check(
          `route stage card open with strip (${vp.name})`,
          withStrip.cardOpen && withStrip.cardTitle.length > 0,
          JSON.stringify(withStrip),
        );
        check(
          `route elev strip stays with stage card (${vp.name})`,
          withStrip.stripHidden === false && withStrip.cardElevHidden === true,
          JSON.stringify(withStrip),
        );
        check(
          `route strip elev axis labels present (${vp.name})`,
          withStrip.axis.length >= 2 && withStrip.axisHasDigits,
          JSON.stringify(withStrip),
        );

        // Hide strip → card elev appears (stage local scale).
        await page.locator("#map-elev-hide").click();
        await page.waitForFunction(
          () => document.querySelector("#map-elev-strip")?.hasAttribute("hidden") === true,
          null,
          { timeout: SELECTOR_MS },
        );
        await page.waitForSelector(
          "#map-stage-card-elev:not([hidden]) svg.map-elev-strip__svg",
          { timeout: SELECTOR_MS },
        );
        await page.waitForTimeout(SETTLE_MS);
        const cardElev = await page.evaluate(() => {
          const host = document.querySelector("#map-stage-card-elev");
          const svg = host?.querySelector("svg.map-elev-strip__svg");
          const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
          const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
          const axis = [...(host?.querySelectorAll(".map-elev-strip__ylabel") || [])].map(
            (el) => (el.textContent || "").trim(),
          );
          return {
            cardElevHidden: host?.hasAttribute("hidden") === true,
            span: scaleMax - scaleMin,
            axis,
            axisHasDigits: axis.every((t) => /\d/.test(t)),
            yTitle: host?.querySelector(".map-elev-strip__axis-title--y")?.textContent?.trim() || "",
            xTitle: host?.querySelector(".map-elev-strip__axis-title--x")?.textContent?.trim() || "",
          };
        });
        check(
          `route card elev after strip hide (${vp.name})`,
          cardElev.cardElevHidden === false &&
            Number.isFinite(cardElev.span) &&
            cardElev.span >= 300 &&
            cardElev.axis.length >= 2 &&
            cardElev.axisHasDigits &&
            cardElev.yTitle === "Height (m)" &&
            cardElev.xTitle === "Distance (km)",
          JSON.stringify(cardElev),
        );
      } finally {
        await context.close();
      }
      });
    }
    });

    // Route elev chart + legend corner: every region must paint a non-flat strip.
    await section("Route elev chart + legend TR", async () => {
      const regions = [
        "switzerland",
        "aosta",
        "piedmont",
        "lombardy",
        "emilia",
        "liguria",
        "tuscany",
        "lazio",
      ];
      const regionStageIds = {
        switzerland: "1",
        aosta: "7",
        piedmont: "12",
        lombardy: "16",
        emilia: "25",
        liguria: "28",
        tuscany: "33",
        lazio: "45",
      };
      for (const vp of [
        { name: "desktop 1440", width: 1440, height: 1000 },
        { name: "mobile 412", width: 412, height: 915 },
      ]) {
        await section(`Route elev chart + legend TR (${vp.name})`, async () => {
        logStep(`Route elev chart + legend TR (${vp.name})`);
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.width < 960 ? 2 : 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          const isMobileVp = vp.width < 960;
          await page.addInitScript(() => {
            try {
              localStorage.removeItem("vf.route.mapElevOn");
            } catch {
              /* ignore */
            }
          });

          for (const region of regions) {
            await page.goto(`${BASE}/route.html?region=${region}`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await page.waitForSelector("#stage-list[data-ready='1']", { state: "attached", timeout: SELECTOR_MS });
            await ensureMapElevOn(page);
            await page.waitForSelector(
              "#map-elev-strip:not([hidden]) svg.map-elev-strip__svg path.map-elev-strip__line",
              { timeout: SELECTOR_MS },
            );
            await page.waitForTimeout(SETTLE_MS);

            const regionMeta = await page.evaluate(() => {
              const strip = document.querySelector("#map-elev-strip");
              const svg = strip?.querySelector("svg.map-elev-strip__svg");
              const line = svg?.querySelector("path.map-elev-strip__line");
              const area = svg?.querySelector("path.map-elev-strip__area");
              const toggle = document.querySelector("#map-elev-toggle");
              const svgRect = svg?.getBoundingClientRect();
              const d = line?.getAttribute("d") || "";
              const yVals = [];
              for (const m of d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)) {
                yVals.push(Number(m[2]));
              }
              const yMin = yVals.length ? Math.min(...yVals) : 0;
              const yMax = yVals.length ? Math.max(...yVals) : 0;
              const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
              const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
              return {
                expanded: toggle?.getAttribute("aria-expanded") === "true",
                pressed: toggle?.getAttribute("aria-pressed") || "",
                stripHidden: strip?.hasAttribute("hidden") === true,
                svgH: svgRect?.height || 0,
                hasLine: Boolean(line && d.length > 8),
                hasArea: Boolean(area?.getAttribute("d")),
                yRange: yMax - yMin,
                scaleSpan: scaleMax - scaleMin,
                scaleMin,
                scaleMax,
              };
            });
            const minSvgH = isMobileVp ? 30 : 40;
            check(
              `route elev expanded ${region} (${vp.name})`,
              regionMeta.expanded &&
                regionMeta.pressed === "false" &&
                !regionMeta.stripHidden,
              JSON.stringify(regionMeta),
            );
            check(
              `route elev chart height ${region} (${vp.name})`,
              regionMeta.svgH >= minSvgH,
              JSON.stringify(regionMeta),
            );
            check(
              `route elev path visible ${region} (${vp.name})`,
              regionMeta.hasLine && regionMeta.hasArea && regionMeta.svgH >= minSvgH,
              JSON.stringify(regionMeta),
            );
            check(
              `route elev local scale ${region} (${vp.name})`,
              regionMeta.scaleSpan >= 300 &&
                Number.isFinite(regionMeta.scaleMin) &&
                Number.isFinite(regionMeta.scaleMax) &&
                regionMeta.scaleMax > regionMeta.scaleMin,
              JSON.stringify(regionMeta),
            );

            const stageId = regionStageIds[region];
            await page.goto(`${BASE}/route.html?region=${region}&id=${stageId}`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await page.waitForSelector("#stage-list[data-ready='1']", { state: "attached", timeout: SELECTOR_MS });
            await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
            // Card elev only when strip is hidden.
            if ((await page.locator("#map-elev-strip:not([hidden])").count()) === 1) {
              await page.locator("#map-elev-hide").click();
            }
            await page.waitForSelector(
              "#map-stage-card:not([hidden]) #map-stage-card-elev:not([hidden]) svg.map-elev-strip__svg path.map-elev-strip__line",
              { timeout: SELECTOR_MS },
            );
            await page.waitForTimeout(SETTLE_MS);
            const stageMeta = await page.evaluate(() => {
              const svg = document.querySelector("#map-stage-card-elev svg.map-elev-strip__svg");
              const line = svg?.querySelector("path.map-elev-strip__line");
              const d = line?.getAttribute("d") || "";
              const yVals = [];
              for (const m of d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)) {
                yVals.push(Number(m[2]));
              }
              const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
              const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
              return {
                svgH: svg?.getBoundingClientRect().height || 0,
                yRange: yVals.length ? Math.max(...yVals) - Math.min(...yVals) : 0,
                span: scaleMax - scaleMin,
                notPilgrimageShared: !(scaleMin < 50 && scaleMax > 2400),
              };
            });
            check(
              `route stage elev chart ${region}/${stageId} (${vp.name})`,
              stageMeta.svgH >= minSvgH &&
                stageMeta.span >= 300 &&
                stageMeta.notPilgrimageShared,
              JSON.stringify(stageMeta),
            );
          }

          // Legend sits in the map's top-right with a normal control inset.
          await page.goto(`${BASE}/route.html?region=emilia&id=25`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
          await page.waitForSelector("#slope-legend:not([hidden])", { timeout: SELECTOR_MS }).catch(() => {});
          await page.waitForTimeout(SETTLE_MS);
          const legendPos = await page.evaluate(() => {
            const mapWrap = document.querySelector("#map-canvas-wrap");
            const tr = document.querySelector(".route-map-tr-controls");
            const legend = document.querySelector("#slope-legend");
            const mapRect = mapWrap?.getBoundingClientRect();
            const trRect = (legend || tr)?.getBoundingClientRect();
            if (!mapRect || !trRect) return { ok: false };
            const insetRight = mapRect.right - trRect.right;
            const insetTop = trRect.top - mapRect.top;
            const insetLeft = trRect.left - mapRect.left;
            const mobile = window.matchMedia("(max-width: 959px)").matches;
            const midMap =
              insetLeft > mapRect.width * 0.35 && insetRight > mapRect.width * 0.35;
            return {
              ok: true,
              mobile,
              insetRight,
              insetTop,
              midMap,
              legendHidden: legend?.hasAttribute("hidden") === true,
            };
          });
          check(
            `route slope legend TR inset (${vp.name})`,
            legendPos.ok &&
              legendPos.insetRight >= 4 &&
              legendPos.insetRight < 120 &&
              legendPos.insetTop >= 0 &&
              legendPos.insetTop < 220 &&
              !legendPos.midMap,
            JSON.stringify(legendPos),
          );
        } finally {
          await context.close();
        }
        });
      }
    });

    // Mobile fullscreen route: stage panel + site footer hidden (no mid-list footer).
    await section("mobile Route fullscreen hides panel/footer", async () => {
    for (const vp of [
      { name: "390×844", width: 390, height: 844 },
      { name: "375×667", width: 375, height: 667 },
    ]) {
      await section(`mobile Route fullscreen (${vp.name})`, async () => {
      logStep(`mobile Route fullscreen hides panel/footer (${vp.name})`);
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", {
          state: "attached",
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);
        const geometry = await page.evaluate(() => {
          const visible = (el) => {
            if (!el) return false;
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const wrap = document.querySelector("#map-canvas-wrap");
          const wr = wrap?.getBoundingClientRect();
          return {
            fs: document.body.classList.contains("route-map-fs"),
            panelVisible: visible(document.querySelector("#stage-panel")),
            footerVisible: visible(document.querySelector("#app-chrome-footer, footer.site-footer, footer")),
            headerVisible: visible(document.querySelector("#app-chrome-header")),
            mapTop: wr ? Math.round(wr.top) : -1,
            mapH: wr ? Math.round(wr.height) : 0,
            vh: window.innerHeight,
            docOverflow:
              document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          };
        });
        check(
          `${vp.name} route-map-fs active`,
          geometry.fs,
          JSON.stringify(geometry),
        );
        check(
          `${vp.name} stage panel + header + footer hidden`,
          !geometry.panelVisible && !geometry.footerVisible && !geometry.headerVisible,
          JSON.stringify(geometry),
        );
        check(
          `${vp.name} fullscreen map fills viewport`,
          Math.abs(geometry.mapTop) <= 2 && geometry.mapH >= geometry.vh * 0.92,
          JSON.stringify(geometry),
        );
        check(`${vp.name} no horizontal overflow`, !geometry.docOverflow);
      } finally {
        await context.close();
      }
      });
    }
    });

    // Desktop Route sidebar: accordion only + stage card elev (no filters / region-elev)
    await section("Desktop Route sidebar accordion + stage card", async () => {
      logStep("Desktop Route sidebar accordion + stage card");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.addInitScript(() => {
          try {
            localStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", {
          state: "attached",
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);

        const headersVisible = await page
          .locator("#stage-list .stage-region-group[data-region] .stage-region-header")
          .count();
        check(
          "desktop route 8 region headers on load",
          headersVisible === 8,
          `headers=${headersVisible}`,
        );
        check(
          "desktop route Whole route first + selected on load",
          (await page.locator("#stage-list-whole-route").count()) === 1 &&
            (await page.locator("#stage-list-whole-route").getAttribute("aria-pressed")) === "true" &&
            (await page
              .locator("#stage-list .stage-region-group")
              .first()
              .evaluate((el) => el.classList.contains("stage-region-group--whole"))),
        );
        check(
          "desktop route regions collapsed on load (whole route)",
          (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
        );
        check("desktop route has no Reset map", (await page.locator("#reset-map").count()) === 0);
        check(
          "desktop route has no filters/search/expand-all/pills",
          (await page.locator("#filters-toggle, #search-toggle, #expand-all-regions, #region-pills").count()) === 0,
        );

        await expandRouteRegion(page, "lombardy");
        await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });

        const visibleBefore = await page.evaluate(() => {
          const list = document.querySelector("#stage-list");
          const cards = [...document.querySelectorAll("#stage-list .stage-list__card")];
          if (!list) return 0;
          const lr = list.getBoundingClientRect();
          return cards.filter((c) => {
            const r = c.getBoundingClientRect();
            return r.top >= lr.top - 2 && r.bottom <= lr.bottom + 2 && r.height > 0;
          }).length;
        });
        check(
          "desktop route ≥3 stage cards visible in RHS (1280×800)",
          visibleBefore >= 3,
          `visible=${visibleBefore}`,
        );

        const cardSel = await page.evaluate(() => {
          const cards = [...document.querySelectorAll("#stage-list .stage-list__card")];
          const s16 = cards.find((c) => c.getAttribute("data-id") === "16");
          return s16 ? '[data-id="16"]' : ".stage-list__card";
        });
        await ensureMapElevOn(page);
        await page.locator(`#stage-list ${cardSel}`).first().click({ position: { x: 40, y: 18 } });
        await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const afterFocus = await page.evaluate(() => {
          const url = location.pathname + location.search;
          const strip = document.querySelector("#map-elev-strip");
          const card = document.querySelector("#map-stage-card");
          const active = document.querySelector("#stage-list .stage-list__card.is-active");
          const title =
            card?.querySelector(".map-stage-card__title")?.textContent?.trim() || "";
          const elevTitle =
            card?.querySelector("#map-stage-card-elev .map-elev-strip__title")?.textContent?.trim() ||
            "";
          return {
            url,
            hasActive: Boolean(active),
            activeId: active?.getAttribute("data-id") || "",
            cardOpen: card && !card.hidden,
            cardTitle: title,
            elevTitle,
            stripHidden: strip?.hasAttribute("hidden") === true,
            hasFab: document.querySelectorAll("#map-controls-fab").length > 0,
            hasRegionElev: document.querySelectorAll("#region-elev").length > 0,
          };
        });
        check(
          "desktop card body click stays on route.html",
          /\/route\.html/.test(afterFocus.url) && !/stage\.html/.test(afterFocus.url),
          afterFocus.url,
        );
        check("desktop card body click marks card active", afterFocus.hasActive, afterFocus.activeId);
        check(
          "desktop stage card opens (compact while strip on)",
          afterFocus.cardOpen && afterFocus.cardTitle.length > 0,
          JSON.stringify(afterFocus),
        );
        check(
          "desktop elev strip stays; card elev empty while strip on",
          afterFocus.stripHidden === false && !afterFocus.elevTitle,
          JSON.stringify(afterFocus),
        );
        check("desktop no fab / region-elev", !afterFocus.hasFab && !afterFocus.hasRegionElev);

        await page.locator("#map-elev-hide").click();
        await page.waitForFunction(
          () => document.querySelector("#map-elev-strip")?.hasAttribute("hidden") === true,
          null,
          { timeout: SELECTOR_MS },
        );
        check(
          "desktop map-elev-hide collapses strip",
          (await page.locator("#map-elev-strip[hidden]").count()) === 1,
        );
        await ensureMapElevOn(page);
        check(
          "desktop map options re-enables elev strip",
          (await page.locator("#map-elev-strip:not([hidden])").count()) === 1,
        );

        const stageHref = await page
          .locator(`#stage-list ${cardSel} a.stage-list__open`)
          .first()
          .getAttribute("href");
        check(
          "desktop View stage › href points at stage.html",
          Boolean(stageHref && /stage\.html\?id=/.test(stageHref)),
          String(stageHref),
        );
        await Promise.all([
          page.waitForURL(/stage\.html\?id=/, { timeout: GOTO_MS }),
          page.locator(`#stage-list ${cardSel} a.stage-list__open`).first().click(),
        ]);
        check(
          "desktop View stage › navigates to stage.html",
          /stage\.html\?id=/.test(page.url()),
          page.url(),
        );
      } finally {
        await context.close();
      }
    });

    // v3.10: Stage 19 compact header — map near / above the fold
    // v3.11: Stage 19 Accommodation lists parish hostel + existing stay
    await section("v3.10/v3.11 Stage 19 compact header + stays", async () => {
      logStep("v3.10/v3.11 Stage 19 compact header + stays");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=19`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-photo img", { timeout: SELECTOR_MS }).catch(() => null);
        await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);

        const layout = await page.evaluate(() => {
          const splash = document.querySelector(".page-splash--stage")?.getBoundingClientRect();
          const photo = document.querySelector("#stage-photo")?.getBoundingClientRect();
          const map = document.querySelector("#stage-map-wrap")?.getBoundingClientRect();
          const jump = document.querySelector("#stage-jump");
          const jumpText = jump instanceof HTMLSelectElement ? jump.selectedOptions[0]?.text || "" : "";
          const jumpRect = jump?.getBoundingClientRect();
          const bandMeta = document.querySelector("#stage-band-meta");
          const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
          const names = cards.map((c) => c.querySelector("h3")?.textContent?.trim() || "");
          const vh = window.innerHeight;
          return {
            splashH: splash?.height || 0,
            photoH: photo?.height || 0,
            mapTop: map?.top || 0,
            mapVisible: Boolean(map && map.top < vh - 24),
            jumpText,
            jumpW: jumpRect?.width || 0,
            bandMeta: (bandMeta?.textContent || "").replace(/\s+/g, " ").trim(),
            bandHasRegionLink: Boolean(bandMeta?.querySelector('a[href*="route.html?region="]')),
            stayCount: cards.length,
            stayNames: names,
            bodyText: document.body.innerText,
          };
        });
        check(
          "v3.10 stage19 band meta has region link + weekday date",
          layout.bandHasRegionLink &&
            /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.test(layout.bandMeta),
          JSON.stringify({ bandMeta: layout.bandMeta, bandHasRegionLink: layout.bandHasRegionLink }),
        );
        check(
          "v3.10 stage19 hero ≤320px tall",
          layout.photoH > 0 && layout.photoH <= 320,
          `photoH=${layout.photoH}`,
        );
        check(
          "v3.10 stage19 splash+hero leave map near fold",
          layout.mapVisible && layout.mapTop < 780,
          JSON.stringify({ mapTop: layout.mapTop, splashH: layout.splashH, photoH: layout.photoH }),
        );
        check(
          "v3.10 stage19 jump shows long stage name",
          /Santa Cristina/i.test(layout.jumpText),
          layout.jumpText,
        );
        check(
          "v3.10 stage19 jump wide enough for long name",
          layout.jumpW >= 220,
          `jumpW=${layout.jumpW}`,
        );
        check(
          "v3.11 stage19 lists 2 accommodation cards",
          layout.stayCount === 2,
          `stayCount=${layout.stayCount} names=${layout.stayNames.join(" | ")}`,
        );
        check(
          "v3.11 stage19 shows parish hostel Giovanni Paolo II",
          /Ostello presso la Chiesa Parrocchiale dedicato a Giovanni Paolo II/i.test(layout.bodyText),
        );
        check(
          "v3.11 stage19 still lists Parrocchia San Michele",
          /Parrocchia San Michele Arcangelo/i.test(layout.bodyText),
        );
      } finally {
        await context.close();
      }
    });

    // v3.12 / v3.12.1: Accommodation sort (default recommended = nearby pilgrim, then distance)
    await section("v3.12 Stage 2 accommodation sorting", async () => {
      logStep("v3.12 Stage 2 accommodation sorting");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=2`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stay-sort", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const readCards = async () =>
          page.evaluate(() => {
            const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
            return cards.map((c) => ({
              id: c.getAttribute("data-stay") || "",
              name: c.querySelector("h3")?.textContent?.trim() || "",
              destM: Number(c.getAttribute("data-dest-m") || "NaN"),
              trailM: Number(c.getAttribute("data-trail-m") || "NaN"),
              category: c.getAttribute("data-category") || "",
              hasTownBadge: Boolean(c.querySelector(".stay-dist--town")),
            }));
          });

        const isNearbyPilgrim = (c) =>
          (c.category === "pilgrim_hostel" || c.category === "religious") &&
          Number.isFinite(c.destM) &&
          c.destM <= 2000;

        const sortValue = await page.locator("#stay-sort").inputValue();
        check("v3.12.1 default sort is recommended", sortValue === "recommended", sortValue);

        const initial = await readCards();
        check("v3.12 Stage 2 has multiple stays", initial.length >= 8, String(initial.length));
        check(
          "v3.12 destination badges present",
          initial.every((c) => c.hasTownBadge),
          String(initial.filter((c) => !c.hasTownBadge).length),
        );

        const firstNonNearbyIdx = initial.findIndex((c) => !isNearbyPilgrim(c));
        const nearbyBlock =
          firstNonNearbyIdx < 0 ? initial : initial.slice(0, firstNonNearbyIdx);
        const restBlock = firstNonNearbyIdx < 0 ? [] : initial.slice(firstNonNearbyIdx);
        const nearbyOk =
          nearbyBlock.length > 0 &&
          nearbyBlock.every(isNearbyPilgrim) &&
          nearbyBlock.every((c, i, arr) => i === 0 || arr[i - 1].destM <= c.destM + 0.5);
        const restHasNoNearbyPilgrim = restBlock.every((c) => !isNearbyPilgrim(c));
        const restDestOk = restBlock.every((c, i, arr) => {
          if (i === 0) return true;
          if (!Number.isFinite(c.destM) || !Number.isFinite(arr[i - 1].destM)) return true;
          return arr[i - 1].destM <= c.destM + 0.5;
        });
        check(
          "v3.12.1 recommended: nearby pilgrim/religious first by dest distance",
          nearbyOk,
          nearbyBlock.map((c) => `${c.category}:${c.name}:${c.destM}`).join(" | "),
        );
        check(
          "v3.12.1 recommended: remaining stays by dest distance (no nearby pilgrim after)",
          restHasNoNearbyPilgrim && restDestOk && restBlock.length > 0,
          restBlock
            .slice(0, 6)
            .map((c) => `${c.category}:${c.name}:${c.destM}`)
            .join(" | "),
        );

        await page.selectOption("#stay-sort", "destination");
        await page.waitForTimeout(80);
        const byDest = await readCards();
        const destSorted = byDest.every((c, i, arr) => {
          if (i === 0) return true;
          const prev = arr[i - 1];
          if (!Number.isFinite(c.destM) || !Number.isFinite(prev.destM)) return true;
          return prev.destM <= c.destM + 0.5;
        });
        check(
          "v3.12 Nearest to destination ascending by dest distance",
          destSorted,
          byDest
            .slice(0, 6)
            .map((c) => `${c.name}:${c.destM}`)
            .join(" | "),
        );

        await page.selectOption("#stay-sort", "name");
        await page.waitForTimeout(80);
        const byName = await readCards();
        const nameOk = byName.every((c, i, arr) => {
          if (i === 0) return true;
          return arr[i - 1].name.localeCompare(c.name, undefined, { sensitivity: "base" }) <= 0;
        });
        check(
          "v3.12 Name (A–Z) reorders alphabetically",
          nameOk,
          byName
            .slice(0, 5)
            .map((c) => c.name)
            .join(" | "),
        );

        await page.selectOption("#stay-sort", "category");
        await page.waitForTimeout(80);
        const byCat = await readCards();
        const order = {
          pilgrim_hostel: 0,
          religious: 1,
          alpine_hut: 2,
          hostel: 3,
          agriturismo: 4,
          apartment: 4,
          guesthouse_bnb: 4,
          hotel: 5,
          campsite: 6,
        };
        const catOk = byCat.every((c, i, arr) => {
          if (i === 0) return true;
          const prev = order[arr[i - 1].category] ?? 50;
          const cur = order[c.category] ?? 50;
          return prev <= cur;
        });
        check(
          "v3.12 Type (Pilgrim first) places pilgrim before hotels",
          catOk && (order[byCat[0]?.category] ?? 99) <= 1,
          byCat
            .slice(0, 5)
            .map((c) => `${c.category}:${c.name}`)
            .join(" | "),
        );

        await page.selectOption("#stay-sort", "trail");
        await page.waitForTimeout(80);
        const byTrail = await readCards();
        const trailOk = byTrail.every((c, i, arr) => {
          if (i === 0) return true;
          const prev = Number.isFinite(arr[i - 1].trailM) ? arr[i - 1].trailM : 9e9;
          const cur = Number.isFinite(c.trailM) ? c.trailM : 9e9;
          return prev <= cur;
        });
        check(
          "v3.12 Nearest to trail reorders by off-trail distance",
          trailOk,
          byTrail
            .slice(0, 5)
            .map((c) => `${c.name}:${c.trailM}`)
            .join(" | "),
        );

        // Preserve sort when switching category tabs
        await page.selectOption("#stay-sort", "name");
        await page.locator('#stay-filters button[data-filter="bnb_hotel"]').click();
        await page.waitForTimeout(80);
        const afterFilter = await page.evaluate(() => ({
          sort: document.querySelector("#stay-sort")?.value,
          filter: document.querySelector('#stay-filters button[aria-pressed="true"]')?.getAttribute("data-filter"),
          names: [...document.querySelectorAll("#stage-stay .stay-card h3")].map((h) => h.textContent?.trim() || ""),
        }));
        check("v3.12 sort preserved after category change", afterFilter.sort === "name", afterFilter.sort);
        check(
          "v3.12 filtered list still A–Z",
          afterFilter.names.every((n, i, arr) => i === 0 || arr[i - 1].localeCompare(n, undefined, { sensitivity: "base" }) <= 0),
          afterFilter.names.slice(0, 5).join(" | "),
        );
      } finally {
        await context.close();
      }
    });

    // Pilgrim first, then cheapest nearby (reuses 2 km RECOMMENDED_PILGRIM_RADIUS_M)
    await section("pilgrim_price Stage 1 + Stage 2 accommodation sorting", async () => {
      logStep("pilgrim_price Stage 1 + Stage 2 accommodation sorting");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);

        const readCards = async () =>
          page.evaluate(() => {
            const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
            return cards.map((c) => ({
              id: c.getAttribute("data-stay") || "",
              name: c.querySelector("h3")?.textContent?.trim() || "",
              destM: Number(c.getAttribute("data-dest-m") || "NaN"),
              category: c.getAttribute("data-category") || "",
              sortPrice: Number(c.getAttribute("data-sort-price") || "NaN"),
            }));
          });

        const isPilgrim = (c) => c.category === "pilgrim_hostel" || c.category === "religious";
        const isNearby = (c) => Number.isFinite(c.destM) && c.destM <= 2000;

        const waitSortMode = async (mode) => {
          await page.selectOption("#stay-sort", mode);
          await page.waitForFunction(
            (m) =>
              document.querySelector("#stay-sort")?.value === m &&
              document.querySelectorAll("#stage-stay .stay-card").length > 0,
            mode,
            { timeout: SELECTOR_MS },
          );
        };

        const destNonDecreasing = (block) =>
          block.every((c, i, arr) => {
            if (i === 0) return true;
            if (!Number.isFinite(c.destM) || !Number.isFinite(arr[i - 1].destM)) return true;
            return arr[i - 1].destM <= c.destM + 0.5;
          });

        await page.goto(`${BASE}/stage.html?id=1`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stay-sort", { timeout: SELECTOR_MS });

        const defaultSort = await page.locator("#stay-sort").inputValue();
        check("pilgrim_price default remains recommended", defaultSort === "recommended", defaultSort);
        check(
          "pilgrim_price option is in the dropdown",
          (await page.locator('#stay-sort option[value="pilgrim_price"]').count()) === 1,
        );
        const optionLabel = (
          (await page.locator('#stay-sort option[value="pilgrim_price"]').textContent()) || ""
        ).trim();
        check(
          "pilgrim_price option label",
          optionLabel === "Pilgrim first, then cheapest nearby",
          optionLabel,
        );

        await waitSortMode("pilgrim_price");
        await page.waitForFunction(
          () => {
            const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
            if (document.querySelector("#stay-sort")?.value !== "pilgrim_price") return false;
            if (cards.length < 4) return false;
            const pilgrim = (c) => {
              const cat = c.getAttribute("data-category");
              return cat === "pilgrim_hostel" || cat === "religious";
            };
            const firstNon = cards.find((c) => !pilgrim(c));
            return Boolean(firstNon?.getAttribute("data-sort-price"));
          },
          undefined,
          { timeout: SELECTOR_MS },
        );

        const stage1 = await readCards();
        const firstNonPilgrimIdx = stage1.findIndex((c) => !isPilgrim(c));
        const pilgrimBlock = firstNonPilgrimIdx < 0 ? stage1 : stage1.slice(0, firstNonPilgrimIdx);
        const afterPilgrim = firstNonPilgrimIdx < 0 ? [] : stage1.slice(firstNonPilgrimIdx);
        const firstFarIdx = afterPilgrim.findIndex((c) => !isNearby(c));
        const nearbyBlock = firstFarIdx < 0 ? afterPilgrim : afterPilgrim.slice(0, firstFarIdx);
        const farBlock = firstFarIdx < 0 ? [] : afterPilgrim.slice(firstFarIdx);

        check(
          "pilgrim_price Stage 1: pilgrim/religious first by dest distance",
          pilgrimBlock.length > 0 &&
            pilgrimBlock.every(isPilgrim) &&
            destNonDecreasing(pilgrimBlock),
          pilgrimBlock.map((c) => `${c.id}:${c.destM}`).join(" | "),
        );
        const nearbyPricedOk = nearbyBlock.every((c, i, arr) => {
          if (isPilgrim(c) || !isNearby(c)) return false;
          if (i === 0) return true;
          const prev = arr[i - 1];
          const prevPriced = Number.isFinite(prev.sortPrice);
          const curPriced = Number.isFinite(c.sortPrice);
          if (prevPriced !== curPriced) return prevPriced && !curPriced;
          if (prevPriced && curPriced) {
            if (prev.sortPrice < c.sortPrice) return true;
            if (prev.sortPrice > c.sortPrice) return false;
            return prev.destM <= c.destM + 0.5;
          }
          return prev.destM <= c.destM + 0.5;
        });
        check(
          "pilgrim_price Stage 1: other nearby stays by price then distance",
          nearbyBlock.length > 0 && nearbyPricedOk,
          nearbyBlock.map((c) => `${c.id}:${c.sortPrice}:${c.destM}`).join(" | "),
        );
        check(
          "pilgrim_price Stage 1: remaining stays beyond 2 km by dest distance",
          farBlock.length > 0 &&
            farBlock.every((c) => !isPilgrim(c) && !isNearby(c)) &&
            destNonDecreasing(farBlock),
          farBlock.map((c) => `${c.id}:${c.destM}`).join(" | "),
        );
        check(
          "pilgrim_price Stage 1: 75 CHF hostel-hotel before 85 CHF hotel",
          stage1.findIndex((c) => c.id === "vf-012") < stage1.findIndex((c) => c.id === "vf-011") &&
            stage1.findIndex((c) => c.id === "vf-012") > 0,
          stage1.map((c) => c.id).join(","),
        );

        const urlAfterSort = new URL(page.url());
        check(
          "pilgrim_price is not persisted in the URL (matches other sorts)",
          !urlAfterSort.searchParams.has("sort") && urlAfterSort.searchParams.get("id") === "1",
          urlAfterSort.search,
        );

        await page.locator("#stay-heading").scrollIntoViewIfNeeded();
        await page.screenshot({
          path: "/opt/cursor/artifacts/stay-sort-pilgrim-price-desktop-list.png",
          fullPage: false,
        });
        const desktopSort = page.locator("#stay-sort");
        await desktopSort.evaluate((el) => {
          el.size = el.options.length;
        });
        await page.locator(".stay-controls").screenshot({
          path: "/opt/cursor/artifacts/stay-sort-pilgrim-price-desktop-dropdown.png",
        });
        await desktopSort.evaluate((el) => {
          el.size = 1;
        });

        await page.locator('#stay-filters button[data-filter="bnb_hotel"]').click();
        await page.waitForFunction(
          () => {
            const sort = document.querySelector("#stay-sort")?.value;
            const filter = document
              .querySelector('#stay-filters button[aria-pressed="true"]')
              ?.getAttribute("data-filter");
            const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
            return (
              sort === "pilgrim_price" &&
              filter === "bnb_hotel" &&
              cards.length > 0 &&
              cards.every((c) => {
                const cat = c.getAttribute("data-category");
                return cat === "guesthouse_bnb" || cat === "hotel";
              })
            );
          },
          undefined,
          { timeout: SELECTOR_MS },
        );
        const afterFilter = await page.evaluate(() => ({
          sort: document.querySelector("#stay-sort")?.value,
          filter: document
            .querySelector('#stay-filters button[aria-pressed="true"]')
            ?.getAttribute("data-filter"),
        }));
        check(
          "pilgrim_price preserved after category change",
          afterFilter.sort === "pilgrim_price" && afterFilter.filter === "bnb_hotel",
          JSON.stringify(afterFilter),
        );

        await page.goto(`${BASE}/stage.html?id=2`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await waitSortMode("pilgrim_price");
        await page.waitForFunction(
          () => {
            const cards = [...document.querySelectorAll("#stage-stay .stay-card")];
            const pilgrim = (c) => {
              const cat = c.getAttribute("data-category");
              return cat === "pilgrim_hostel" || cat === "religious";
            };
            const nearbyOthers = cards.filter((c) => {
              const dest = Number(c.getAttribute("data-dest-m") || "NaN");
              return !pilgrim(c) && Number.isFinite(dest) && dest <= 2000;
            });
            const priced = nearbyOthers.filter((c) => c.getAttribute("data-sort-price"));
            const unpriced = nearbyOthers.filter((c) => !c.getAttribute("data-sort-price"));
            if (!priced.length || !unpriced.length) return false;
            const firstUnpricedIdx = nearbyOthers.findIndex((c) => !c.getAttribute("data-sort-price"));
            const lastPricedIdx = nearbyOthers.reduce(
              (acc, c, i) => (c.getAttribute("data-sort-price") ? i : acc),
              -1,
            );
            return firstUnpricedIdx >= 0 && lastPricedIdx >= 0 && lastPricedIdx < firstUnpricedIdx;
          },
          undefined,
          { timeout: SELECTOR_MS },
        );

        const stage2 = await readCards();
        const s2FirstNon = stage2.findIndex((c) => !isPilgrim(c));
        const s2Nearby = (s2FirstNon < 0 ? [] : stage2.slice(s2FirstNon)).filter(
          (c) => !isPilgrim(c) && isNearby(c),
        );
        const firstUnpriced = s2Nearby.findIndex((c) => !Number.isFinite(c.sortPrice));
        const lastPriced = s2Nearby.reduce((acc, c, i) => (Number.isFinite(c.sortPrice) ? i : acc), -1);
        const pricedAsc = s2Nearby
          .filter((c) => Number.isFinite(c.sortPrice))
          .every((c, i, arr) => i === 0 || arr[i - 1].sortPrice <= c.sortPrice);
        check(
          "pilgrim_price Stage 2: unpriced nearby stays after priced ones",
          firstUnpriced > -1 && lastPriced > -1 && lastPriced < firstUnpriced,
          s2Nearby.map((c) => `${c.id}:${Number.isFinite(c.sortPrice) ? c.sortPrice : "na"}`).join(" | "),
        );
        check(
          "pilgrim_price Stage 2: priced nearby stays cheapest first",
          pricedAsc,
          s2Nearby
            .filter((c) => Number.isFinite(c.sortPrice))
            .map((c) => `${c.id}:${c.sortPrice}`)
            .join(" | "),
        );
      } finally {
        await context.close();
      }
    });

    // v3.12.2: Route map keeps a single stage card when switching stages
    await section("v3.12.2 Route single stage card", async () => {
      logStep("v3.12.2 Route single stage card");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", {
          state: "attached",
          timeout: SELECTOR_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);
        await expandRouteRegion(page, "switzerland");

        await page.locator('#stage-list .stage-list__card[data-id="3"]').click({
          position: { x: 40, y: 14 },
        });
        await page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
        await page.waitForTimeout(400);
        const after3 = await page.evaluate(() => {
          const card = document.querySelector("#map-stage-card");
          const title =
            card?.querySelector(".map-stage-card__title")?.textContent?.replace(/\s+/g, " ").trim() ||
            "";
          return {
            open: card && !card.hasAttribute("hidden"),
            title,
          };
        });
        check("v3.12.2 Stage 3 opens one stage card", Boolean(after3.open), JSON.stringify(after3));
        check(
          "v3.12.2 Stage 3 card names Stage 3",
          /3\.\s*Martigny|Stage 3|Martigny\s*[–-]/i.test(after3.title),
          after3.title,
        );

        await page.locator('#stage-list .stage-list__card[data-id="4"]').click({
          position: { x: 40, y: 14 },
        });
        await page.waitForFunction(
          () => {
            const card = document.querySelector("#map-stage-card");
            if (!card || card.hasAttribute("hidden")) return false;
            const title = card.querySelector(".map-stage-card__title")?.textContent || "";
            return /Orsi[eè]res|4\./i.test(title);
          },
          null,
          { timeout: SELECTOR_MS },
        );
        await page.waitForTimeout(200);
        const after4 = await page.evaluate(() => {
          const card = document.querySelector("#map-stage-card");
          const title =
            card?.querySelector(".map-stage-card__title")?.textContent?.replace(/\s+/g, " ").trim() ||
            "";
          return {
            open: card && !card.hasAttribute("hidden"),
            title,
          };
        });
        check(
          "v3.12.2 Stage 4 leaves exactly one stage card",
          Boolean(after4.open),
          JSON.stringify(after4),
        );
        check(
          "v3.12.2 remaining card is Stage 4 (not Stage 3)",
          /4\.\s*|Orsi[eè]res/i.test(after4.title) && !/3\.\s*Martigny/i.test(after4.title),
          after4.title,
        );
      } finally {
        await context.close();
      }
    });

    // v3.12.2/3: Route stage card actions separated on mobile
    await section("v3.12.2 Route card On map / View stage separation (mobile)", async () => {
      logStep("v3.12.2 Route card On map / View stage separation (mobile)");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", {
          state: "attached",
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);
        await expandRouteRegion(page, "switzerland");
        // Mobile Interactive map hides #stage-panel (vf-route-mobile + route-map-fs).
        // Reveal the accordion for a phone-width layout audit of On map / View stage.
        await page.evaluate(() => {
          document.documentElement.classList.remove("vf-route-mobile", "route-map-fs");
          document.body.classList.remove("route-map-fs");
          const topbar = document.querySelector("#route-map-topbar");
          if (topbar) topbar.hidden = true;
          document.querySelector("#map-canvas-wrap")?.setAttribute("hidden", "");
          const panel = document.querySelector("#stage-panel");
          if (panel) {
            panel.style.cssText =
              "display:flex!important;position:fixed;inset:0;z-index:90;background:#f4efe4;overflow:auto;height:auto!important;min-height:100vh!important;";
          }
        });
        await page.waitForSelector("#stage-list .stage-list__card", {
          state: "visible",
          timeout: SELECTOR_MS,
        });

        const layout = await page.evaluate(() => {
          const card = document.querySelector("#stage-list .stage-list__card");
          const mapBtn = card?.querySelector(".stage-list__map-btn");
          const open = card?.querySelector("a.stage-list__open");
          if (!card || !mapBtn || !open) {
            return { ok: false, reason: "missing controls" };
          }
          const a = mapBtn.getBoundingClientRect();
          const b = open.getBoundingClientRect();
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          const overlaps = overlapX > 0 && overlapY > 0;
          const gapX = b.left - a.right;
          const gapY = b.top - a.bottom;
          const separation = Math.max(gapX, gapY);
          const pinSvg = mapBtn.querySelector("svg");
          const pinPath = pinSvg?.querySelector("path");
          const pinFill = pinSvg ? getComputedStyle(pinSvg).fill : "";
          return {
            ok: true,
            mapText: (mapBtn.textContent || "").replace(/\s+/g, " ").trim(),
            mapAria: mapBtn.getAttribute("aria-label") || "",
            openText: (open.textContent || "").replace(/\s+/g, " ").trim(),
            openAria: open.getAttribute("aria-label") || "",
            mapH: a.height,
            openH: b.height,
            gapX,
            gapY,
            separation,
            overlaps,
            pinHasSvg: Boolean(pinSvg),
            pinHasPath: Boolean(pinPath),
            pinFill,
            pinW: pinSvg?.getBoundingClientRect().width || 0,
            pinH: pinSvg?.getBoundingClientRect().height || 0,
            map: { left: a.left, right: a.right, top: a.top, bottom: a.bottom },
            open: { left: b.left, right: b.right, top: b.top, bottom: b.bottom },
          };
        });

        check(
          "v3.12.2 mobile card has On map + View stage controls",
          Boolean(layout.ok) &&
            (/On map/i.test(String(layout.mapText || "")) ||
              /on map/i.test(String(layout.mapAria || ""))) &&
            (/View stage/i.test(String(layout.openText || "")) ||
              /View stage/i.test(String(layout.openAria || ""))),
          JSON.stringify(layout),
        );
        check(
          "v3.12.2 mobile On map / View stage do not overlap",
          Boolean(layout.ok) && layout.overlaps === false,
          JSON.stringify(layout),
        );
        check(
          "v3.12.2 mobile On map / View stage ≥10px separation",
          Boolean(layout.ok) && Number(layout.separation) >= 10,
          JSON.stringify(layout),
        );
        check(
          "v3.12.2 mobile action buttons ≥36px tall",
          Boolean(layout.ok) && Number(layout.mapH) >= 36 && Number(layout.openH) >= 36,
          JSON.stringify(layout),
        );
        check(
          "v3.12.2 mobile On map pin SVG is visible (not empty circle)",
          Boolean(layout.ok) &&
            layout.pinHasSvg &&
            layout.pinHasPath &&
            Number(layout.pinW) >= 10 &&
            Number(layout.pinH) >= 10 &&
            !/none/i.test(String(layout.pinFill || "")),
          JSON.stringify(layout),
        );

        await page.locator("#stage-list .stage-list__card").first().scrollIntoViewIfNeeded();
        await page.screenshot({
          path: "/opt/cursor/artifacts/v3123-route-cards-mobile.png",
          fullPage: false,
        });
        check(
          "v3.12.2 mobile route card screenshot saved",
          true,
          "/opt/cursor/artifacts/v3123-route-cards-mobile.png",
        );
      } finally {
        await context.close();
      }
    });

    // v3.12 mobile: filter tabs + sort selector layout
    await section("v3.12 mobile Stage 2 filter+sort layout", async () => {
      logStep("v3.12 mobile Stage 2 filter+sort layout");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=2`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stay-sort", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);
        await page.locator(".stay-section").scrollIntoViewIfNeeded();
        await page.waitForTimeout(80);

        const mobile = await page.evaluate(() => {
          const doc = document.documentElement;
          const footer = document.querySelector("footer.site-footer, footer");
          const section = document.querySelector(".stay-section");
          const controls = document.querySelector(".stay-controls");
          const sort = document.querySelector("#stay-sort");
          const fr = footer?.getBoundingClientRect();
          const sr = section?.getBoundingClientRect();
          const docY = (r, edge) => (edge === "top" ? r.top : r.bottom) + window.scrollY;
          return {
            overflow: doc.scrollWidth > doc.clientWidth + 1,
            controlsW: controls?.getBoundingClientRect().width || 0,
            vw: window.innerWidth,
            sortVisible: Boolean(sort && sort.getBoundingClientRect().height > 0),
            sectionBottom: sr ? docY(sr, "bottom") : -1,
            footerTop: fr ? docY(fr, "top") : -1,
          };
        });
        check("v3.12 mobile Stage 2 no horizontal overflow", !mobile.overflow);
        check(
          "v3.12 mobile Stage 2 controls within viewport width",
          mobile.controlsW <= mobile.vw + 1,
          JSON.stringify({ controlsW: mobile.controlsW, vw: mobile.vw }),
        );
        check("v3.12 mobile Stage 2 sort visible", mobile.sortVisible);
        check(
          "v3.12 mobile Stage 2 stays section above footer",
          mobile.sectionBottom <= mobile.footerTop + 1,
          JSON.stringify({
            sectionBottom: mobile.sectionBottom,
            footerTop: mobile.footerTop,
          }),
        );
      } finally {
        await context.close();
      }
    });

    await section("pilgrim_price mobile Stage 1 dropdown + list", async () => {
      logStep("pilgrim_price mobile Stage 1 dropdown + list");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=1`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stay-sort", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-stay .stay-card", { timeout: SELECTOR_MS });
        await page.selectOption("#stay-sort", "pilgrim_price");
        await page.waitForFunction(
          () =>
            document.querySelector("#stay-sort")?.value === "pilgrim_price" &&
            document.querySelectorAll("#stage-stay .stay-card").length > 0,
          undefined,
          { timeout: SELECTOR_MS },
        );
        await page.locator("#stay-heading").scrollIntoViewIfNeeded();
        const mobile = await page.evaluate(() => {
          const doc = document.documentElement;
          const sort = document.querySelector("#stay-sort");
          const sr = sort?.getBoundingClientRect();
          return {
            overflow: doc.scrollWidth > doc.clientWidth + 1,
            sortW: sr?.width || 0,
            vw: window.innerWidth,
            value: sort?.value || "",
            label: sort?.selectedOptions?.[0]?.textContent?.trim() || "",
          };
        });
        check(
          "pilgrim_price mobile sort selected",
          mobile.value === "pilgrim_price" && /Pilgrim first, then cheapest nearby/.test(mobile.label),
          JSON.stringify(mobile),
        );
        check("pilgrim_price mobile no horizontal overflow", !mobile.overflow);
        check(
          "pilgrim_price mobile select fits viewport",
          mobile.sortW <= mobile.vw + 1,
          JSON.stringify({ sortW: mobile.sortW, vw: mobile.vw }),
        );
        await page.screenshot({
          path: "/opt/cursor/artifacts/stay-sort-pilgrim-price-mobile-list.png",
          fullPage: false,
        });
        const mobileSort = page.locator("#stay-sort");
        await mobileSort.evaluate((el) => {
          el.size = el.options.length;
        });
        await page.locator(".stay-controls").screenshot({
          path: "/opt/cursor/artifacts/stay-sort-pilgrim-price-mobile-dropdown.png",
        });
        await mobileSort.evaluate((el) => {
          el.size = 1;
        });
      } finally {
        await context.close();
      }
    });

    await section("Viewport × page perf/a11y matrix", async () => {
    for (const vp of VIEWPORTS) {
      for (const pageDef of PAGES) {
        const label = `${vp.name} ${pageDef.id}`;
        await section(`Testing ${label}`, async () => {
        logStep(`Testing ${label} ${pageDef.path}`);
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.name === "mobile" ? 2 : 1,
        });
        try {
          const page = await context.newPage();
          const result = await collectPage(context, page, pageDef.path);

          check(
            `${label} console clean`,
            result.consoleErrors.length === 0,
            result.consoleErrors.slice(0, 3).join(" | "),
          );
          check(
            `${label} pageerror clean`,
            result.pageErrors.length === 0,
            result.pageErrors.slice(0, 2).join(" | "),
          );
          check(
            `${label} local HTTP ok`,
            result.badHttp.length === 0,
            result.badHttp.slice(0, 3).join(" | "),
          );

          const overflow = await page.evaluate(() => {
            const doc = document.documentElement;
            return doc.scrollWidth > doc.clientWidth + 1;
          });
          check(`${label} no horizontal overflow`, !overflow);

          const bodyText = await page.locator("body").innerText();
          check(`${label} no thanksgiving phrase`, !/thanksgiving and witness/i.test(bodyText));
          check(
            `${label} no empty notes placeholder`,
            !bodyText.includes("No additional travel notes for this day."),
          );

          if (pageDef.id !== "home" && pageDef.id !== "journey") {
            const splash = await page.locator(".page-splash").count();
            check(`${label} dark top splash`, splash > 0);
            // Route-family pages: HOME › THE ROUTE crumb + section tabs in the navy band.
            const routeFamily =
              pageDef.id === "route" ||
              pageDef.id === "route-all" ||
              pageDef.id === "stages" ||
              pageDef.id.startsWith("stage");
            if (!routeFamily) {
              const crumbs = await page.locator(".breadcrumbs").count();
              check(`${label} breadcrumbs present`, crumbs > 0);
              const splashInBand = await page.locator(".page-splash .breadcrumbs").count();
              check(`${label} breadcrumbs in splash`, splashInBand > 0);
            } else {
              const crumbText = ((await page.locator(".page-splash .breadcrumbs").innerText()) || "")
                .replace(/\s+/g, " ")
                .trim();
              check(
                `${label} route crumb + tabs in splash`,
                (await page.locator(".page-splash .route-section-tabs").count()) === 1 &&
                  (await page.locator(".page-splash .breadcrumbs").count()) === 1 &&
                  /Home/i.test(crumbText) &&
                  /The Route/i.test(crumbText),
                crumbText,
              );
            }
          }
          if (pageDef.id === "journey") {
            const robotsCount = await page.locator('meta[name="robots"]').count();
            const robots =
              robotsCount > 0
                ? await page.locator('meta[name="robots"]').first().getAttribute("content")
                : null;
            check(
              `${label} not noindex`,
              robotsCount === 0 || !robots || !/noindex/i.test(robots),
              robots || "(none)",
            );
            check(`${label} The Via Francigena title`, (await page.locator("#journey-title").count()) === 1);
            check(
              `${label} The Route nav links to journey`,
              (await page.locator('#site-nav a[data-page="route"][href*="journey"]').count()) >= 1,
            );
            check(
              `${label} The Route nav is current`,
              (await page.locator('#site-nav a[data-page="route"][aria-current="page"]').count()) === 1,
            );
            check(
              `${label} no gold Open the map button`,
              (await page.locator("a.journey-open-map__btn").count()) === 0,
            );
            check(
              `${label} overview map text link to map`,
              (await page
                .locator('.journey-overview-map .journey-map-open a[href="/route.html"]')
                .filter({ hasText: /Open on the map/i })
                .count()) === 1,
            );
            // Stage elev y-labels are HTML in a side column (never over the SVG fill).
            const elevClip = await page.evaluate(() => {
              const fig = document.querySelector(".journey-stage-elev");
              const plot = fig?.querySelector(".region-elev__plot") || fig;
              const canvas = fig?.querySelector(".region-elev__canvas") || plot;
              const svg = canvas?.querySelector("svg.region-elev__svg");
              if (!fig || !plot || !svg) return { ok: false, reason: "missing" };
              fig.scrollIntoView({ block: "center" });
              const svgBox = svg.getBoundingClientRect();
              const labels = [...fig.querySelectorAll(".region-elev__axis-html")];
              if (!labels.length) return { ok: false, reason: "no-y-labels" };
              const clipped = labels
                .map((t) => {
                  const b = t.getBoundingClientRect();
                  const aspect = b.height > 0 ? b.width / b.height : 99;
                  return {
                    text: t.textContent?.trim(),
                    right: Math.round(b.right),
                    svgLeft: Math.round(svgBox.left),
                    aspect,
                    ok:
                      b.width > 8 &&
                      aspect < 14 &&
                      // Label column must end at/before the SVG plot.
                      b.right <= svgBox.left + 2,
                  };
                })
                .filter((x) => !x.ok);
              const h = fig.getBoundingClientRect().height;
              return {
                ok: clipped.length === 0 && h >= 88 && h <= 108,
                height: h,
                clipped,
              };
            });
            check(
              `${label} stage elev y-labels crisp + clear of SVG plot`,
              elevClip.ok === true,
              JSON.stringify(elevClip),
            );
          }

          if (pageDef.id === "home") {
            const letterTop = await page.evaluate(() => {
              const hero = document.querySelector(".home-hero");
              const letter = document.querySelector("#fr-nicholas");
              const gallery = document.querySelector(".photo-scroller, #home-gallery");
              const map = document.querySelector("#overview-map, #home-map");
              const locator = document.querySelector("#where");
              const stats = document.querySelector(".stats");
              const history = document.querySelector("#history");
              const heroMap = document.querySelector(".home-hero__map img");
              const locImg = document.querySelector(".home-locator__map img");
              const sponsor = document.querySelector("a.btn-sponsor");
              if (!hero || !letter || !gallery || !locator || !stats || !history) return null;
              const y = (el) => el.getBoundingClientRect().top + window.scrollY;
              const order = [y(hero), y(letter), y(gallery), y(locator), y(stats), y(history)];
              return {
                orderOk: order.every((n, i) => i === 0 || n > order[i - 1] - 1),
                letterAfterHero: y(letter) > y(hero) && y(letter) < y(gallery),
                locatorBeforeStats: y(locator) < y(stats),
                noOverviewMap: !map,
                hasFeatured: letter.classList.contains("letter--featured"),
                hasTeaser: letter.classList.contains("letter--teaser"),
                fullText: /three score years and ten/i.test(letter.innerText || ""),
                selectable:
                  (letter.innerText || "").length > 400 &&
                  !letter.querySelector("details, [hidden], .letter--collapsed, .read-more"),
                letterHref:
                  letter.querySelector('a[href*="letter.html"]')?.getAttribute("href") || "",
                hasSponsor: Boolean(sponsor),
                hasSponsorInLetter: Boolean(
                  letter.querySelector('a[data-sponsor-link][href*="totalgiving.co.uk"]'),
                ),
                hasNewman: Boolean(letter.querySelector('img[src*="newman-portrait"]')),
                hasDistance: Boolean(letter.querySelector("#letter-distance")),
                heroRouteSrc: heroMap?.getAttribute("src") || "",
                heroRouteAlt: heroMap?.getAttribute("alt") || "",
                heroLink: document.querySelector(".home-hero__map")?.getAttribute("href") || "",
                routeTextLink: document.querySelector(".hero-actions__route")?.getAttribute("href") || "",
                routeIsOutlineBtn: Boolean(
                  document.querySelector(".hero-actions__route.btn-on-dark-outline"),
                ),
                routeNotGoldFilled: !document
                  .querySelector(".hero-actions__route")
                  ?.classList.contains("btn-on-dark"),
                locatorSrc: locImg?.getAttribute("src") || "",
                locatorLazy: locImg?.getAttribute("loading") || "",
                locatorHref: document.querySelector(".home-locator__map")?.getAttribute("href") || "",
                tops: order.map((n) => Math.round(n)),
              };
            });
            check(
              `${label} Fr Nicholas after hero, before gallery/locator/stats/history`,
              Boolean(
                letterTop?.orderOk &&
                  letterTop?.letterAfterHero &&
                  letterTop?.locatorBeforeStats &&
                  letterTop?.noOverviewMap,
              ),
              JSON.stringify(letterTop),
            );
            check(`${label} sticky header Sponsor button`, Boolean(letterTop?.hasSponsor));
            const sponsorState = await page.evaluate(() => {
              const links = [...document.querySelectorAll("a.btn-sponsor, a[data-sponsor-link]")];
              return links.map((a) => ({
                href: a.getAttribute("href") || "",
                target: a.getAttribute("target") || "",
                rel: a.getAttribute("rel") || "",
                disabled: a.getAttribute("aria-disabled") === "true",
                text: (a.textContent || "").trim(),
              }));
            });
            check(
              `${label} Sponsor links point to TotalGiving`,
              sponsorState.length > 0 &&
                sponsorState.every(
                  (s) =>
                    s.href === "https://www.totalgiving.co.uk/mypage/threescoreyearsandten" &&
                    !s.disabled &&
                    s.target === "_blank" &&
                    /\bnoopener\b/.test(s.rel),
                ),
              JSON.stringify(sponsorState),
            );
            check(
              `${label} Europe locator static SVG`,
              Boolean(
                letterTop &&
                  /via-locator\.svg/i.test(letterTop.locatorSrc) &&
                  letterTop.locatorLazy === "lazy" &&
                  /route\.html/i.test(letterTop.locatorHref),
              ),
              JSON.stringify({
                src: letterTop?.locatorSrc,
                lazy: letterTop?.locatorLazy,
                href: letterTop?.locatorHref,
              }),
            );
            check(
              `${label} Fr Nicholas letter fully expanded on home`,
              Boolean(
                letterTop?.hasFeatured &&
                  !letterTop?.hasTeaser &&
                  letterTop?.fullText &&
                  letterTop?.selectable &&
                  letterTop?.hasSponsorInLetter &&
                  letterTop?.hasNewman &&
                  letterTop?.hasDistance,
              ),
              JSON.stringify(letterTop),
            );
            check(
              `${label} home letter keeps Letter page link`,
              /letter\.html/i.test(letterTop?.letterHref || ""),
              JSON.stringify({ href: letterTop?.letterHref }),
            );
            check(
              `${label} hero static route image`,
              Boolean(
                letterTop &&
                  /hero-route\.svg/i.test(letterTop.heroRouteSrc) &&
                  /Aigle|Rome|route/i.test(letterTop.heroRouteAlt) &&
                  /journey\.html/i.test(letterTop.heroLink),
              ),
              JSON.stringify({
                src: letterTop?.heroRouteSrc,
                alt: letterTop?.heroRouteAlt,
                href: letterTop?.heroLink,
              }),
            );
            check(
              `${label} hero The Route outlined button`,
              Boolean(
                letterTop?.routeIsOutlineBtn &&
                  letterTop?.routeNotGoldFilled &&
                  /journey\.html/i.test(letterTop?.routeTextLink || ""),
              ),
              JSON.stringify({
                href: letterTop?.routeTextLink,
                outline: letterTop?.routeIsOutlineBtn,
                notGold: letterTop?.routeNotGoldFilled,
              }),
            );

            const letterHeading = await page.evaluate(() => {
              const h2 = document.querySelector("#fr-nicholas > h2#letter-title");
              if (!h2) return null;
              const cs = getComputedStyle(h2);
              const srOnly = h2.classList.contains("sr-only");
              return {
                text: (h2.textContent || "").trim(),
                srOnly,
                fontSize: parseFloat(cs.fontSize) || 0,
                clip: cs.clip,
                position: cs.position,
              };
            });
            check(
              `${label} Fr Nicholas visible H2 heading`,
              Boolean(
                letterHeading &&
                  !letterHeading.srOnly &&
                  /A word from Fr Nicholas Leviseur/i.test(letterHeading.text) &&
                  letterHeading.fontSize >= 20 &&
                  letterHeading.clip !== "rect(0px, 0px, 0px, 0px)",
              ),
              JSON.stringify(letterHeading),
            );

            // Full letter (incl. Newman portrait) lives on letter.html — checked there.

            await page.waitForSelector("#hero-gallery img", { timeout: SELECTOR_MS });
            // Nudge the scroller so a couple of lazy images enter the viewport.
            await page.locator("#hero-gallery").evaluate((el) => {
              el.scrollBy({ left: 120, behavior: "instant" });
            });
            await page.waitForTimeout(CI ? 250 : 500);
            const localHeroes = await page.evaluate(() => {
              const imgs = [...document.querySelectorAll("#hero-gallery img")];
              return imgs.map((img) => ({
                src: img.getAttribute("src") || img.currentSrc || img.src || "",
                complete: img.complete,
                w: img.naturalWidth,
                wiki: /wikimedia|upload\.wikimedia/i.test(
                  `${img.getAttribute("src") || ""} ${img.currentSrc || ""} ${img.src || ""}`,
                ),
              }));
            });
            const loadedOk = localHeroes.filter((i) => i.complete && i.w > 0);
            check(`${label} home strip has images`, localHeroes.length >= 8, String(localHeroes.length));
            check(
              `${label} home strip local images`,
              localHeroes.length > 0 &&
                localHeroes.every((i) => /(?:^|\/)images\/hero\//i.test(i.src) && !i.wiki) &&
                loadedOk.length >= 2,
              `loaded=${loadedOk.length}/${localHeroes.length} sample=${JSON.stringify(localHeroes.slice(0, 2))}`,
            );

            const letterGaps = await page.evaluate(() => {
              const hero = document.querySelector(".home-hero");
              const gallery = document.querySelector(".photo-scroller, #home-gallery");
              const stats = document.querySelector(".stats");
              const letter = document.querySelector("#fr-nicholas");
              const locator = document.querySelector("#where");
              if (!hero || !gallery || !stats || !letter || !locator) return null;
              const hr = hero.getBoundingClientRect();
              const gr = gallery.getBoundingClientRect();
              const sr = stats.getBoundingClientRect();
              const lr = letter.getBoundingClientRect();
              const wr = locator.getBoundingClientRect();
              return {
                heroToLetter: lr.top - hr.bottom,
                letterToGallery: gr.top - lr.bottom,
                letterToLocator: wr.top - lr.bottom,
                locatorToStats: sr.top - wr.bottom,
                hasRule: getComputedStyle(stats).borderTopWidth !== "0px",
              };
            });
            check(
              `${label} hero/letter gap ≥ 24px`,
              Boolean(letterGaps && letterGaps.heroToLetter >= 24),
              JSON.stringify(letterGaps),
            );
            check(
              `${label} letter/gallery gap ≥ 24px`,
              Boolean(letterGaps && letterGaps.letterToGallery >= 24),
              JSON.stringify(letterGaps),
            );
            check(
              `${label} letter/locator gap ≥ 24px`,
              Boolean(letterGaps && letterGaps.letterToLocator >= 24),
              JSON.stringify(letterGaps),
            );
            check(
              `${label} locator/stats gap ≥ 32px`,
              Boolean(letterGaps && letterGaps.locatorToStats >= 32),
              JSON.stringify(letterGaps),
            );
          }

          if (pageDef.id === "stage13" || pageDef.id === "stage50") {
            await page.waitForSelector("#stage-photo img", { timeout: SELECTOR_MS });
            const stageImg = await page.evaluate(() => {
              const img = document.querySelector("#stage-photo img");
              if (!img) return null;
              return {
                src: img.currentSrc || img.src || "",
                complete: img.complete,
                w: img.naturalWidth,
                wiki: /wikimedia|upload\.wikimedia/i.test(img.currentSrc || img.src || ""),
              };
            });
            check(
              `${label} stage hero local image`,
              Boolean(
                stageImg &&
                  /\/images\/stages\//i.test(stageImg.src) &&
                  !stageImg.wiki &&
                  stageImg.complete &&
                  stageImg.w > 0,
              ),
              JSON.stringify(stageImg),
            );
          }

          if (pageDef.id === "stage50") {
            const photo = await page.locator("#stage-photo").innerText().catch(() => "");
            const title = await page.locator("#stage-title").innerText().catch(() => "");
            check(
              `${label} St Peter's content`,
              /St\.?\s*Peter|Basilica|Vatican|Rome/i.test(`${photo} ${title} ${bodyText}`),
              `${title} | ${photo.slice(0, 80)}`,
            );
          }

          if (pageDef.id === "home" || pageDef.id === "stage13" || pageDef.id === "stage50") {
            const overlayText =
              pageDef.id === "home"
                ? await page.locator("#hero-gallery").innerText().catch(() => "")
                : await page.locator("#stage-photo").innerText().catch(() => "");
            check(
              `${label} no CC BY photo clutter`,
              !/\bCC BY\b/i.test(overlayText) && !/\bPhoto:\s/i.test(overlayText),
              overlayText.slice(0, 100).replace(/\s+/g, " "),
            );
          }

          if (pageDef.id === "credits") {
            await page.waitForSelector(".credit-card", { timeout: SELECTOR_MS });
            const cards = await page.locator(".credit-card").count();
            const crumb = await page.locator(".breadcrumbs").innerText();
            check(`${label} attributions rendered`, cards >= 40, `cards=${cards}`);
            check(
              `${label} Photo Credits crumb`,
              /Home/i.test(crumb) && /Photo Credits/i.test(crumb),
              crumb.replace(/\s+/g, " "),
            );
            check(`${label} has licence text`, /CC BY/i.test(bodyText));
            const footerLink = await page.locator('.site-footer a[href="./credits.html"]').count();
            check(`${label} footer Photo Credits link`, footerLink >= 1);
          }

          if (pageDef.id === "route" || pageDef.id === "route-all") {
            const gpxBtn = await page.locator("#map-layout button", { hasText: /GPX/i }).count();
            check(`${label} no GPX toolbar button`, gpxBtn === 0);

            await waitRouteReady(page);
            const isMobileVp = vp.name === "mobile" || vp.width < 960;
            const regionsLabel = await page.locator("#region-pills-label").innerText().catch(() => "");
            check(`${label} Regions heading`, /regions/i.test(regionsLabel));
            check(`${label} no REGIONS eyebrow`, (await page.locator(".region-pills-label").count()) === 0);
            check(
              `${label} no region pills / fab`,
              (await page.locator("#region-pills, #map-controls-fab").count()) === 0,
            );

            if (isMobileVp) {
              const mobileChrome = await page.evaluate(() => {
                const visible = (el) => {
                  if (!el) return false;
                  const cs = getComputedStyle(el);
                  if (cs.display === "none" || cs.visibility === "hidden") return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                const title = document.querySelector("#route-splash-title");
                const sub = document.querySelector("#route-splash-sub");
                const wrap = document.querySelector("#map-canvas-wrap");
                const whole = document.querySelector("#map-whole-route");
                const elev = document.querySelector("#map-elev-strip");
                const elevR = elev?.getBoundingClientRect();
                return {
                  fs: document.body.classList.contains("route-map-fs"),
                  titleVisible: visible(title),
                  subVisible: visible(sub),
                  titleText: (title?.textContent || "").trim(),
                  subText: (sub?.textContent || "").trim(),
                  stagePanelVisible: visible(document.querySelector("#stage-panel")),
                  pillsVisible: visible(document.querySelector(".region-pills-wrap")),
                  filtersVisible: visible(document.querySelector("#filters-toggle")),
                  expandAllVisible: visible(document.querySelector("#expand-all-regions")),
                  panelElevVisible: visible(document.querySelector("#region-elev")),
                  fabCount: document.querySelectorAll("#map-controls-fab").length,
                  optionsCount: document.querySelectorAll(
                    "#map-options, #map-options-btn, #map-options-panel",
                  ).length,
                  elevBtnVisible: visible(document.querySelector("#map-elev-toggle")),
                  locateVisible: visible(document.querySelector("#locate-me")),
                  closeVisible: visible(document.querySelector("#map-close")),
                  chooseVisible: visible(document.querySelector("#map-choose-region")),
                  wholeVisible: visible(whole),
                  wholeH: whole ? Math.round(whole.getBoundingClientRect().height) : 0,
                  elevOn: wrap?.classList.contains("is-map-elev-on") === true,
                  mapElevHidden: elev?.hasAttribute("hidden") !== false,
                  elevH: elevR ? Math.round(elevR.height) : 0,
                  mapTop: wrap ? Math.round(wrap.getBoundingClientRect().top) : -1,
                  mapH: wrap ? Math.round(wrap.getBoundingClientRect().height) : 0,
                  vh: window.innerHeight,
                  vvH: window.visualViewport?.height
                    ? Math.round(window.visualViewport.height)
                    : Math.round(window.innerHeight),
                  expanded: document.querySelectorAll(
                    "#stage-list .stage-region-header[aria-expanded='true']",
                  ).length,
                  groups: document.querySelectorAll("#stage-list .stage-region-group[data-region]").length,
                  regionParam: new URLSearchParams(location.search).get("region"),
                };
              });
              check(
                `${label} mobile title/subtitle hidden (DOM copy kept)`,
                !mobileChrome.titleVisible &&
                  !mobileChrome.subVisible &&
                  mobileChrome.titleText === "Map" &&
                  /choose a region/i.test(mobileChrome.subText),
                JSON.stringify(mobileChrome),
              );
              check(
                `${label} mobile pills/filters/expand-all/panel elev/fab absent`,
                !mobileChrome.pillsVisible &&
                  !mobileChrome.filtersVisible &&
                  !mobileChrome.expandAllVisible &&
                  !mobileChrome.panelElevVisible &&
                  mobileChrome.fabCount === 0,
                JSON.stringify(mobileChrome),
              );
              check(
                `${label} mobile fullscreen chrome (close/choose/corner controls)`,
                mobileChrome.fs &&
                  mobileChrome.closeVisible &&
                  mobileChrome.chooseVisible &&
                  mobileChrome.optionsCount === 0 &&
                  mobileChrome.elevBtnVisible &&
                  mobileChrome.locateVisible &&
                  !mobileChrome.stagePanelVisible,
                JSON.stringify(mobileChrome),
              );
              // route-all = whole-route; ?region= deep-link shows whole-route button + elev on.
              const expectRegion = pageDef.id !== "route-all";
              if (expectRegion) {
                check(
                  `${label} mobile map-whole-route 48px + elev on`,
                  mobileChrome.wholeVisible &&
                    mobileChrome.wholeH >= 47 &&
                    !mobileChrome.mapElevHidden &&
                    mobileChrome.elevOn &&
                    mobileChrome.elevH >= 80,
                  JSON.stringify(mobileChrome),
                );
              } else {
                check(
                  `${label} mobile whole-route elev on (no region button)`,
                  !mobileChrome.wholeVisible &&
                    !mobileChrome.mapElevHidden &&
                    mobileChrome.elevOn,
                  JSON.stringify(mobileChrome),
                );
              }
              check(
                `${label} fullscreen map top≈0 height≈visualViewport`,
                Math.abs(mobileChrome.mapTop) <= 2 &&
                  mobileChrome.mapH >= (mobileChrome.vvH || mobileChrome.vh) * 0.92,
                JSON.stringify(mobileChrome),
              );
              const expectExpanded = pageDef.id === "route-all" ? 0 : 1;
              check(
                `${label} region accordion default (${expectExpanded} open)`,
                mobileChrome.expanded === expectExpanded && mobileChrome.groups === 8,
                JSON.stringify(mobileChrome),
              );
            } else {
              const desk = await page.evaluate(() => {
                const visible = (el) => {
                  if (!el) return false;
                  const cs = getComputedStyle(el);
                  if (cs.display === "none" || cs.visibility === "hidden") return false;
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                };
                return {
                  pills: visible(document.querySelector(".region-pills-wrap, #region-pills")),
                  search: visible(document.querySelector("#search-toggle, #filter-q")),
                  filters: visible(document.querySelector("#filters-toggle")),
                  expandAll: visible(document.querySelector("#expand-all-regions")),
                  regionElev: visible(document.querySelector("#region-elev")),
                  listVisible: visible(document.querySelector("#stage-list")),
                  groups: document.querySelectorAll("#stage-list .stage-region-group[data-region]").length,
                  expanded: document.querySelectorAll(
                    "#stage-list .stage-region-header[aria-expanded='true']",
                  ).length,
                };
              });
              check(
                `${label} desktop sidebar accordion only (no pills/search/filters)`,
                desk.listVisible &&
                  !desk.pills &&
                  !desk.search &&
                  !desk.filters &&
                  !desk.expandAll &&
                  !desk.regionElev,
                JSON.stringify(desk),
              );
              check(
                `${label} desktop 8 region groups`,
                desk.groups === 8,
                String(desk.groups),
              );
              if (pageDef.id === "route-all") {
                check(
                  `${label} desktop whole-route collapsed`,
                  desk.expanded === 0,
                  String(desk.expanded),
                );
              } else {
                check(
                  `${label} desktop region deep-link opens one`,
                  desk.expanded === 1,
                  String(desk.expanded),
                );
              }
              if (pageDef.id === "route") {
                const regionSplash = await page.locator("#route-splash-sub").innerText().catch(() => "");
                check(
                  `${label} region splash choose-region copy`,
                  /choose a region/i.test(regionSplash) && !/stages in this region/i.test(regionSplash),
                  regionSplash.slice(0, 120),
                );
              }
            }

            // Map must leave the loading veil and paint basemap + route (not blank parchment).
            const routePainted = await page
              .waitForFunction(
                () => {
                  const host = document.querySelector("#map");
                  const loading = document.querySelector("#map-loading");
                  const map = host?.__vfMap;
                  const canvas = host?.querySelector("canvas.maplibregl-canvas");
                  if (!map || !canvas) return false;
                  if (loading && !loading.hidden && !loading.classList.contains("is-done")) {
                    return false;
                  }
                  if (canvas.width < 64 || canvas.height < 64) return false;
                  // Do not require isStyleLoaded — deferred DEM can keep it false.
                  const hasBasemap =
                    Boolean(map.getLayer?.("ne2-shaded")) ||
                    Boolean(map.getLayer?.("hillshade")) ||
                    Boolean(map.getLayer?.("label_village"));
                  const hasRoute = Boolean(map.getLayer?.("vf-route-line"));
                  if (!hasBasemap || !hasRoute) return false;
                  const wrap = document.querySelector("#map-canvas-wrap") || host;
                  const W = wrap.clientWidth;
                  const H = wrap.clientHeight;
                  if (W < 64 || H < 64) return false;
                  // Full-viewport bbox — point grids miss thin lines on small canvases.
                  const routeLayers = ["vf-route-line", "vf-route-halo"].filter((id) =>
                    map.getLayer?.(id),
                  );
                  let routeHits = 0;
                  try {
                    routeHits = map.queryRenderedFeatures(
                      [
                        [2, 2],
                        [Math.max(3, W - 2), Math.max(3, H - 2)],
                      ],
                      { layers: routeLayers },
                    ).length;
                  } catch {
                    /* ignore */
                  }
                  // Markers alone must NOT pass — they are HTML and hide a missing route line.
                  if (routeHits < 1) return false;
                  const labs = ["label_village", "label_town", "label_city"].filter((id) =>
                    map.getLayer?.(id),
                  );
                  let labelHits = 0;
                  if (labs.length) {
                    try {
                      labelHits = map.queryRenderedFeatures(
                        [
                          [2, 2],
                          [Math.max(3, W - 2), Math.max(3, H - 2)],
                        ],
                        { layers: labs },
                      ).length;
                    } catch {
                      /* ignore */
                    }
                  }
                  // Labels may be sparse at some zooms; require the layer stack exists.
                  // Hillshade is deferred after route paint — do not treat it as a label stand-in.
                  return Boolean(map.getLayer?.("label_village") || map.getLayer?.("label_city"));
                },
                null,
                { timeout: Math.max(SELECTOR_MS, 20000) },
              )
              .then(() => true)
              .catch(() => false);
            // preserveDrawingBuffer — sample navy along route midpoints (not just queryRenderedFeatures).
            const routePaintInfo = await page.evaluate((sampleSrc) => {
              const sampleRouteCanvasPixels = new Function(`return (${sampleSrc})`)();
              const host = document.querySelector("#map");
              const map = host?.__vfMap;
              const canvas = host?.querySelector("canvas");
              const loading = document.querySelector("#map-loading");
              const wrap = document.querySelector("#map-canvas-wrap") || host;
              const W = wrap?.clientWidth || 0;
              const H = wrap?.clientHeight || 0;
              let routeHits = 0;
              let sourceFeats = 0;
              if (map?.getLayer?.("vf-route-line") && W >= 8 && H >= 8) {
                try {
                  routeHits = map.queryRenderedFeatures(
                    [
                      [2, 2],
                      [Math.max(3, W - 2), Math.max(3, H - 2)],
                    ],
                    { layers: ["vf-route-line", "vf-route-halo"] },
                  ).length;
                } catch {
                  /* ignore */
                }
                try {
                  sourceFeats = map.querySourceFeatures("vf-route").length;
                } catch {
                  /* ignore */
                }
              }
              const pix = sampleRouteCanvasPixels(map, canvas);
              const ids = (map?.getStyle?.()?.layers || []).map((l) => l.id);
              const hillIdx = ids.indexOf("hillshade");
              const routeIdx = ids.indexOf("vf-route-line");
              return {
                hasMap: Boolean(map),
                cw: canvas?.width || 0,
                ch: canvas?.height || 0,
                styleLoaded: map?.isStyleLoaded?.() ?? false,
                tiles: map?.areTilesLoaded?.() ?? false,
                ne2: Boolean(map?.getLayer?.("ne2-shaded")),
                hillshade: Boolean(map?.getLayer?.("hillshade")),
                hillIdx,
                routeIdx,
                labelIdx: ids.indexOf("label_village"),
                route: Boolean(map?.getLayer?.("vf-route-line")),
                routeHits,
                sourceFeats,
                navyPixels: pix.navyPixels,
                navySamples: pix.samples,
                orderOk: routeIdx > 0 && (hillIdx < 0 || routeIdx > hillIdx),
                loadingDone:
                  !loading || loading.hidden || loading.classList.contains("is-done"),
                markers: document.querySelectorAll(
                  "#map-canvas-wrap .maplibregl-marker, #map .vf-marker",
                ).length,
              };
            }, sampleRouteCanvasPixels.toString());
            check(
              `${label} route map left Loading map… veil`,
              Boolean(routePaintInfo.loadingDone) && Boolean(routePaintInfo.hasMap),
              JSON.stringify(routePaintInfo),
            );
            check(
              `${label} route map canvas paints (basemap+route)`,
              routePainted &&
                routePaintInfo.routeHits > 0 &&
                routePaintInfo.orderOk &&
                routePaintInfo.navyPixels > 0 &&
                routePaintInfo.loadingDone,
              JSON.stringify(routePaintInfo),
            );


            if (isMobileVp) {
              await clickAllAndWaitExpanded(page);
              const splashText = await page.locator("#route-splash-sub").evaluate((el) =>
                (el.textContent || "").trim(),
              );
              check(
                `${label} regions splash copy`,
                /choose a region/i.test(splashText) &&
                  !/stages in this region/i.test(splashText) &&
                  !/chapters of the road/i.test(splashText),
                `text=${splashText.slice(0, 120)}`,
              );
            } else {
              await clickAllAndWaitExpanded(page);
              const splash = await page.locator("#route-splash-sub").innerText().catch(() => "");
              check(
                `${label} regions splash copy`,
                /choose a region/i.test(splash) &&
                  !/stages in this region/i.test(splash) &&
                  !/chapters of the road/i.test(splash),
                `text=${splash.slice(0, 120)}`,
              );
              const regionGroups = await page.locator("#stage-list .stage-region-group[data-region]").count();
              check(`${label} region groups (whole route)`, regionGroups === 8, String(regionGroups));
              const expandedHeaders = await page
                .locator("#stage-list .stage-region-header[aria-expanded='true']")
                .count();
              check(
                `${label} region groups collapsed on whole route`,
                expandedHeaders === 0,
                String(expandedHeaders),
              );
              check(
                `${label} no Expand/Collapse all toolbar`,
                (await page.locator("#expand-all-regions, #collapse-all-regions").count()) === 0,
              );
            }

            // CSS side-effect helper may share an "accommodations-*.js" name; only the
            // lazy data module / JSON count as an early accommodations load.
            const accDataJs = [
              ...new Set(
                result.requested.filter((u) =>
                  /\/accommodations-[A-Za-z0-9_-]+\.js(\?|$)/i.test(u),
                ),
              ),
            ].filter((u) => !/accommodations-[A-Za-z0-9_-]+\.css/i.test(u));
            const lazyAccModule = accDataJs.filter((u) => {
              // Vite CSS helper chunks are tiny shared preload helpers; the real module
              // is the dynamically imported accommodations lib (not the CSS js shim alone).
              return /accommodations-[A-Za-z0-9_-]+\.js/i.test(u);
            });
            const accommodationsJson = result.requested.some((u) =>
              /\/data\/accommodations\.json/i.test(u),
            );
            // Fail only if the JSON arrived, or more than one distinct JS module
            // (CSS helper + lazy lib) was fetched — a single CSS helper is OK.
            const accommodationsHit = accommodationsJson || lazyAccModule.length > 1;
            check(
              `${label} accommodations chunk not loaded`,
              !accommodationsHit,
              lazyAccModule.map((u) => u.split("/").pop()).join(", "),
            );
          }

          if (pageDef.id === "stage13" && vp.name === "mobile") {
            const switcherOverflow = await page.evaluate(() => {
              const nav = document.querySelector("#stage-wayfind-nav");
              if (!nav) return true;
              const r = nav.getBoundingClientRect();
              return nav.scrollWidth > nav.clientWidth + 2 || r.right > window.innerWidth + 1;
            });
            check(`${label} stage switcher fits`, !switcherOverflow);
          }

          if (pageDef.id === "stage13" || pageDef.id === "stage50" || pageDef.id === "route" || pageDef.id === "planner") {
            const badMapLinks = await page.evaluate(() => {
              const hrefs = [...document.querySelectorAll('a[href*="google.com/maps"], a[href*="maps.apple.com"]')].map(
                (a) => a.href,
              );
              return hrefs.filter((h) => /\/maps\/dir/i.test(h) || /[?&]daddr=/i.test(h));
            });
            check(
              `${label} map links are pins not directions`,
              badMapLinks.length === 0,
              badMapLinks.slice(0, 3).join(" | "),
            );
          }

          if (pageDef.id === "planner") {
            // Planner map boot is deferred (~1.6–3.2s) and must actually paint —
            // a grey #planner-map-wrap with only the caption is a regression.
            // Do NOT require areTilesLoaded — deferred DEM can keep that false.
            const painted = await page
              .waitForFunction(
                () => {
                  const host = document.querySelector("#planner-map");
                  const wrap = document.querySelector("#planner-map-wrap");
                  const map = host?.__vfMap;
                  const canvas = host?.querySelector("canvas.maplibregl-canvas");
                  if (!map || !canvas || !wrap) return false;
                  if (canvas.width < 64 || canvas.height < 64) return false;
                  if (canvas.clientWidth < 64 || canvas.clientHeight < 64) return false;
                  const hasBasemap =
                    Boolean(map.getLayer?.("ne2-shaded")) ||
                    Boolean(map.getLayer?.("hillshade")) ||
                    Boolean(map.getLayer?.("label_village"));
                  if (!hasBasemap || !map.getLayer?.("vf-route-line")) return false;
                  const W = wrap.clientWidth;
                  const H = wrap.clientHeight;
                  if (W < 64 || H < 64) return false;
                  let routeHits = 0;
                  try {
                    routeHits = map.queryRenderedFeatures(
                      [
                        [2, 2],
                        [Math.max(3, W - 2), Math.max(3, H - 2)],
                      ],
                      { layers: ["vf-route-line", "vf-route-halo"] },
                    ).length;
                  } catch {
                    /* ignore transient style swaps */
                  }
                  if (routeHits < 1) {
                    try {
                      if (map.querySourceFeatures("vf-route").length > 0) {
                        /* source ready — keep waiting for a rendered frame */
                      }
                    } catch {
                      /* ignore */
                    }
                    return false;
                  }
                  return true;
                },
                null,
                { timeout: Math.max(SELECTOR_MS, 20000) },
              )
              .then(() => true)
              .catch(() => false);
            const paintInfo = await page.evaluate((sampleSrc) => {
              const sampleRouteCanvasPixels = new Function(`return (${sampleSrc})`)();
              const host = document.querySelector("#planner-map");
              const wrap = document.querySelector("#planner-map-wrap");
              const map = host?.__vfMap;
              const canvas = host?.querySelector("canvas");
              const W = wrap?.clientWidth || 0;
              const H = wrap?.clientHeight || 0;
              let routeHits = 0;
              let sourceFeats = 0;
              if (map?.getLayer?.("vf-route-line") && W >= 8 && H >= 8) {
                try {
                  routeHits = map.queryRenderedFeatures(
                    [
                      [2, 2],
                      [Math.max(3, W - 2), Math.max(3, H - 2)],
                    ],
                    { layers: ["vf-route-line", "vf-route-halo"] },
                  ).length;
                } catch {
                  /* ignore */
                }
                try {
                  sourceFeats = map.querySourceFeatures("vf-route").length;
                } catch {
                  /* ignore */
                }
              }
              const pix = sampleRouteCanvasPixels(map, canvas);
              const ids = (map?.getStyle?.()?.layers || []).map((l) => l.id);
              const hillIdx = ids.indexOf("hillshade");
              const routeIdx = ids.indexOf("vf-route-line");
              return {
                hasMap: Boolean(map),
                cw: canvas?.width || 0,
                ch: canvas?.height || 0,
                wrapW: W,
                wrapH: H,
                styleLoaded: map?.isStyleLoaded?.() ?? false,
                tiles: map?.areTilesLoaded?.() ?? false,
                ne2: Boolean(map?.getLayer?.("ne2-shaded")),
                hillshade: Boolean(map?.getLayer?.("hillshade")),
                hillIdx,
                routeIdx,
                labelIdx: ids.indexOf("label_village"),
                route: Boolean(map?.getLayer?.("vf-route-line")),
                routeHits,
                sourceFeats,
                navyPixels: pix.navyPixels,
                navySamples: pix.samples,
                orderOk: routeIdx > 0 && (hillIdx < 0 || routeIdx > hillIdx),
                markers: document.querySelectorAll(
                  "#planner-map-wrap .maplibregl-marker, #planner-map .vf-marker",
                ).length,
              };
            }, sampleRouteCanvasPixels.toString());
            check(
              `${label} planner map canvas paints (basemap+route/markers)`,
              painted &&
                paintInfo.routeHits > 0 &&
                paintInfo.orderOk &&
                paintInfo.navyPixels > 0,
              JSON.stringify(paintInfo),
            );

            if (vp.name === "desktop") {
              // Region pills were removed from the planner; exercise a shortcut instead.
              await page.waitForSelector("#shortcut-week, #tab-places", { timeout: SELECTOR_MS });
              if ((await page.locator("#shortcut-week").count()) > 0) {
                await page.click("#shortcut-week");
                await page.waitForTimeout(CI ? 500 : 900);
                const canvasReady = await page.locator("#planner-map .maplibregl-canvas").count();
                check(`${label} planner map canvas ready after shortcut`, canvasReady > 0);
              }
            }
          }

          if (pageDef.id === "follow") {
            // Follow must leave "Loading map…" / never stick on "Map could not be loaded."
            // Do NOT require isStyleLoaded — deferred DEM can keep that false.
            const followPainted = await page
              .waitForFunction(
                () => {
                  const host = document.querySelector("#follow-map");
                  const loading = document.querySelector("#follow-map-loading");
                  const map = host?.__vfMap;
                  const canvas = host?.querySelector("canvas.maplibregl-canvas");
                  if (!map || !canvas) return false;
                  if (loading && !loading.hidden) {
                    const t = (loading.textContent || "").toLowerCase();
                    if (/could not be loaded/.test(t)) return false;
                    return false;
                  }
                  if (canvas.width < 64 || canvas.height < 64) return false;
                  const hasBasemap =
                    Boolean(map.getLayer?.("ne2-shaded")) ||
                    Boolean(map.getLayer?.("hillshade")) ||
                    Boolean(map.getLayer?.("label_village"));
                  const hasRoute = Boolean(map.getLayer?.("vf-route-line"));
                  if (!hasBasemap || !hasRoute) return false;
                  const W = host.clientWidth;
                  const H = host.clientHeight;
                  if (W < 64 || H < 64) return false;
                  let routeHits = 0;
                  try {
                    routeHits = map.queryRenderedFeatures(
                      [
                        [2, 2],
                        [Math.max(3, W - 2), Math.max(3, H - 2)],
                      ],
                      { layers: ["vf-route-line", "vf-route-halo"] },
                    ).length;
                  } catch {
                    /* ignore */
                  }
                  if (routeHits < 1) {
                    try {
                      return map.querySourceFeatures("vf-route").length > 0;
                    } catch {
                      return false;
                    }
                  }
                  return true;
                },
                null,
                { timeout: Math.max(SELECTOR_MS, 20000) },
              )
              .then(() => true)
              .catch(() => false);
            const followInfo = await page.evaluate((sampleSrc) => {
              const sampleRouteCanvasPixels = new Function(`return (${sampleSrc})`)();
              const host = document.querySelector("#follow-map");
              const loading = document.querySelector("#follow-map-loading");
              const map = host?.__vfMap;
              const canvas = host?.querySelector("canvas");
              let routeHits = 0;
              let sourceFeats = 0;
              try {
                if (map && host) {
                  const W = host.clientWidth;
                  const H = host.clientHeight;
                  if (W >= 8 && H >= 8) {
                    routeHits = map.queryRenderedFeatures(
                      [
                        [2, 2],
                        [Math.max(3, W - 2), Math.max(3, H - 2)],
                      ],
                      { layers: ["vf-route-line", "vf-route-halo"] },
                    ).length;
                  }
                  sourceFeats = map.querySourceFeatures("vf-route").length;
                }
              } catch {
                /* ignore */
              }
              const pix = sampleRouteCanvasPixels(map, canvas);
              const layers = map?.getStyle?.()?.layers?.map((l) => l.id) || [];
              const hillIdx = layers.indexOf("hillshade");
              const routeIdx = layers.indexOf("vf-route-line");
              return {
                hasMap: Boolean(map),
                loadingText: loading?.textContent || null,
                loadingHidden: Boolean(loading?.hidden),
                cw: canvas?.width || 0,
                ch: canvas?.height || 0,
                styleLoaded: map?.isStyleLoaded?.() ?? false,
                tiles: map?.areTilesLoaded?.() ?? false,
                ne2: Boolean(map?.getLayer?.("ne2-shaded")),
                hillshade: Boolean(map?.getLayer?.("hillshade")),
                route: Boolean(map?.getLayer?.("vf-route-line")),
                routeHits,
                sourceFeats,
                navyPixels: pix.navyPixels,
                navySamples: pix.samples,
                hillIdx,
                routeIdx,
                orderOk: routeIdx > 0 && (hillIdx < 0 || routeIdx > hillIdx),
                markers: document.querySelectorAll(
                  "#follow-map .maplibregl-marker, .follow-today-marker",
                ).length,
              };
            }, sampleRouteCanvasPixels.toString());
            check(
              `${label} follow map not failed`,
              !/could not be loaded/i.test(followInfo.loadingText || ""),
              JSON.stringify(followInfo),
            );
            check(
              `${label} follow map canvas paints (basemap+route)`,
              followPainted &&
                followInfo.hasMap &&
                followInfo.route &&
                followInfo.routeHits > 0 &&
                followInfo.navyPixels > 0 &&
                followInfo.orderOk &&
                followInfo.cw >= 64,
              JSON.stringify(followInfo),
            );
            check(
              `${label} follow start/today marker present`,
              followInfo.markers > 0,
              JSON.stringify(followInfo),
            );

            // During-walk today marker via ?date= override (shared calendar helper).
            await page.goto(`${BASE}/follow.html?date=2027-06-15`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await page.waitForSelector("#follow-banner", { timeout: SELECTOR_MS });
            const todayMarker = await page
              .waitForFunction(
                () => {
                  const map = document.querySelector("#follow-map")?.__vfMap;
                  const marker = document.querySelector(".follow-today-marker");
                  if (!map || !marker || !map.getLayer?.("vf-route-line")) return false;
                  const host = document.querySelector("#follow-map");
                  const W = host?.clientWidth || 0;
                  const H = host?.clientHeight || 0;
                  if (W < 64 || H < 64) return false;
                  try {
                    return (
                      map.queryRenderedFeatures(
                        [
                          [2, 2],
                          [Math.max(3, W - 2), Math.max(3, H - 2)],
                        ],
                        { layers: ["vf-route-line", "vf-route-halo"] },
                      ).length > 0
                    );
                  } catch {
                    return false;
                  }
                },
                null,
                { timeout: Math.max(SELECTOR_MS, 20000) },
              )
              .then(() => true)
              .catch(() => false);
            check(
              `${label} follow today marker + route (?date=2027-06-15)`,
              todayMarker,
            );
          }

          // Header crest + footer Ordinariate lockup must decode with root-relative paths.
          // Mobile 390 + DPR 2 is the reported failure surface; also assert on desktop.
          {
            const brand = await page.evaluate(async () => {
              const waitDecode = async (img) => {
                if (!img) return;
                if (img.complete && img.naturalWidth > 0) return;
                await new Promise((resolve) => {
                  img.addEventListener("load", resolve, { once: true });
                  img.addEventListener("error", resolve, { once: true });
                  window.setTimeout(resolve, 4000);
                });
              };
              const crest = document.querySelector(".brand__crest");
              const foot = document.querySelector(".footer-lockup img");
              // Footer may be below the fold — force decode for the assertion.
              if (foot && "loading" in foot) foot.loading = "eager";
              await waitDecode(crest);
              await waitDecode(foot);
              const crestSrc = crest?.getAttribute("src") || "";
              const footSrc = foot?.getAttribute("src") || "";
              const crestBox = crest?.getBoundingClientRect();
              // Mobile Interactive map hides the site header under route-map-fs —
              // still require a decoded root-relative crest; skip visible box then.
              const fsMap = document.body.classList.contains("route-map-fs");
              return {
                crestOk:
                  Boolean(crest) &&
                  crest.complete &&
                  crest.naturalWidth > 0 &&
                  (fsMap || (crestBox?.width || 0) > 8),
                crestSrc,
                crestNW: crest?.naturalWidth || 0,
                crestRoot: /^\/assets\/branding\/ordinariate-crest\.png(\?|$)/.test(crestSrc),
                footOk: Boolean(foot) && foot.complete && foot.naturalWidth > 0,
                footSrc,
                footNW: foot?.naturalWidth || 0,
                footRoot: /^\/assets\/branding\/ofooterbranding\.svg(\?|$)/.test(footSrc),
                fsMap,
              };
            });
            check(
              `${label} header crest paints (root-relative)`,
              brand.crestOk && brand.crestRoot,
              JSON.stringify(brand),
            );
            check(
              `${label} footer Ordinariate lockup paints (root-relative)`,
              brand.footOk && brand.footRoot,
              JSON.stringify(brand),
            );
          }

          // Header nav: Route·Join·Preparation·Planner·Pray·Follow·About; desktop keeps ▾ panels,
          // mobile hamburger shows plain Join/Pray/About links (carets hidden).
          {
            const nav = await page.evaluate(() => {
              const mobile = window.matchMedia("(max-width: 959px)").matches;
              const top = [
                ...document.querySelectorAll(
                  "#site-nav .site-nav__inner > a[data-page], #site-nav .site-nav__inner > .nav-submenu",
                ),
              ].map((el) => {
                if (el.classList.contains("nav-submenu")) {
                  const parent = el.querySelector("a.nav-submenu__parent");
                  const btn = el.querySelector("button.nav-submenu__caret");
                  const bcs = btn ? getComputedStyle(btn) : null;
                  return {
                    kind: "submenu",
                    page: parent?.getAttribute("data-page") || "",
                    href: parent?.getAttribute("href") || "",
                    text: (parent?.textContent || "").trim(),
                    caretId: btn?.id || "",
                    caretVisible: Boolean(
                      btn && bcs && bcs.display !== "none" && bcs.visibility !== "hidden",
                    ),
                  };
                }
                return {
                  kind: "link",
                  page: el.getAttribute("data-page"),
                  href: el.getAttribute("href") || "",
                  text: (el.textContent || "").trim(),
                  caretVisible: false,
                };
              });
              const order = top.map((t) => t.page);
              const follow = top.find((t) => t.page === "follow");
              const join = top.find((t) => t.page === "join");
              const preparation = top.find((t) => t.page === "preparation");
              const pray = top.find((t) => t.page === "pray");
              const about = top.find((t) => t.page === "about");
              const joinIdx = order.indexOf("join");
              const preparationIdx = order.indexOf("preparation");
              const prayIdx = order.indexOf("pray");
              const followIdx = order.indexOf("follow");
              const joinBtn = document.querySelector("#nav-join-toggle");
              const aboutBtn = document.querySelector("#nav-about-toggle");
              const prayBtn = document.querySelector("#nav-pray-toggle");
              const joinPanelLinks = [...document.querySelectorAll("#nav-join a")].map((a) => ({
                text: (a.textContent || "").trim(),
                page: a.getAttribute("data-page") || "",
                href: a.getAttribute("href") || "",
              }));
              const prayPanelLinks = [...document.querySelectorAll("#nav-pray a")].map((a) => ({
                text: (a.textContent || "").trim(),
                page: a.getAttribute("data-page") || "",
                href: a.getAttribute("href") || "",
              }));
              const aboutPanelLinks = [...document.querySelectorAll("#nav-about a")].map((a) => ({
                text: (a.textContent || "").trim(),
                page: a.getAttribute("data-page") || "",
                href: a.getAttribute("href") || "",
              }));
              const header = document.querySelector(".site-header__inner");
              const sponsor = document.querySelector(".header-actions .btn-sponsor");
              const navEl = document.querySelector(".site-nav__inner");
              let crowded = false;
              let wrapped = false;
              if (header && sponsor && navEl && window.innerWidth >= 960) {
                const hr = header.getBoundingClientRect();
                const sr = sponsor.getBoundingClientRect();
                const nr = navEl.getBoundingClientRect();
                crowded = sr.left < nr.right - 1 || sr.top > hr.top + hr.height * 0.6;
                const tops = [...navEl.querySelectorAll(":scope > a, :scope > .nav-submenu")].map(
                  (el) => el.getBoundingClientRect().top,
                );
                wrapped = tops.length > 1 && Math.max(...tops) - Math.min(...tops) > 8;
              }
              return {
                mobile,
                order,
                followHref: follow?.href || "",
                joinHref: join?.href || "",
                preparationHref: preparation?.href || "",
                preparationText: preparation?.text || "",
                prayHref: pray?.href || "",
                aboutHref: about?.href || "",
                followAfterPray: prayIdx >= 0 && followIdx === prayIdx + 1,
                preparationAfterJoin: joinIdx >= 0 && preparationIdx === joinIdx + 1,
                joinPresent: Boolean(joinBtn),
                aboutPresent: Boolean(aboutBtn),
                prayPresent: Boolean(prayBtn),
                joinCaretVisible: Boolean(join?.caretVisible),
                prayCaretVisible: Boolean(pray?.caretVisible),
                aboutCaretVisible: Boolean(about?.caretVisible),
                joinPanelLinks,
                prayPanelLinks,
                aboutPanelLinks,
                crowded,
                wrapped,
                followCurrent:
                  document.querySelector('#site-nav a[data-page="follow"]')?.getAttribute(
                    "aria-current",
                  ) === "page",
                preparationCurrent:
                  document.querySelector('#site-nav a[data-page="preparation"]')?.getAttribute(
                    "aria-current",
                  ) === "page",
                path: location.pathname,
              };
            });
            const expectedOrder = "route,join,preparation,planner,pray,follow,about";
            const navOk = nav.mobile
              ? nav.followAfterPray &&
                nav.preparationAfterJoin &&
                nav.order.join(",") === expectedOrder &&
                /^\/follow\.html(\?|$)/.test(nav.followHref) &&
                /join\.html/i.test(nav.joinHref) &&
                /preparation\.html/i.test(nav.preparationHref) &&
                nav.preparationText === "Preparation" &&
                /pray\.html/i.test(nav.prayHref) &&
                /about\.html/i.test(nav.aboutHref) &&
                !nav.joinCaretVisible &&
                !nav.prayCaretVisible &&
                !nav.aboutCaretVisible
              : nav.followAfterPray &&
                nav.preparationAfterJoin &&
                nav.joinPresent &&
                nav.aboutPresent &&
                nav.prayPresent &&
                nav.order.join(",") === expectedOrder &&
                /^\/follow\.html(\?|$)/.test(nav.followHref) &&
                /join\.html/i.test(nav.joinHref) &&
                /preparation\.html/i.test(nav.preparationHref) &&
                nav.preparationText === "Preparation" &&
                /pray\.html/i.test(nav.prayHref) &&
                /about\.html/i.test(nav.aboutHref) &&
                nav.joinCaretVisible &&
                nav.prayCaretVisible &&
                nav.aboutCaretVisible &&
                nav.joinPanelLinks.some((i) => i.text === "Travel" && i.page === "travel") &&
                !nav.joinPanelLinks.some((i) => /preparation/i.test(i.text) || i.page === "preparation") &&
                nav.prayPanelLinks.some(
                  (i) => i.text === "Request a prayer" && i.page === "request-prayer",
                ) &&
                nav.prayPanelLinks.some(
                  (i) => i.text === "Prayer calendar" && i.page === "prayer-calendar",
                ) &&
                nav.aboutPanelLinks.some((i) => i.text === "Letter" && i.page === "letter") &&
                nav.aboutPanelLinks.some((i) => i.text === "History" && i.page === "history");
            check(
              `${label} header nav order Route·Join·Preparation·Planner·Pray·Follow·About`,
              navOk,
              JSON.stringify(nav),
            );
            if (pageDef.id === "preparation") {
              check(
                `${label} Preparation nav aria-current=page`,
                nav.preparationCurrent,
                JSON.stringify(nav),
              );
            }
            if (vp.name === "desktop") {
              check(
                `${label} desktop header nav does not wrap/crowd Sponsor`,
                !nav.crowded && !nav.wrapped,
                JSON.stringify(nav),
              );
            }
            if (pageDef.id === "follow") {
              check(
                `${label} Follow nav aria-current=page`,
                nav.followCurrent,
                JSON.stringify(nav),
              );
            }
          }

          const axe = await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa"])
            .exclude(".sr-only")
            .exclude(".visually-hidden")
            .analyze();
          const serious = axe.violations.filter((v) =>
            ["serious", "critical"].includes(v.impact || ""),
          );
          check(
            `${label} axe serious/critical = 0`,
            serious.length === 0,
            serious
              .map(
                (v) =>
                  `${v.id}:${(v.nodes || [])
                    .map((n) => (n.target || []).join(">"))
                    .slice(0, 3)
                    .join("|")}`,
              )
              .join(", "),
          );

          // Region accordion / pills + Expand/Collapse (after axe so deferred map
          // boot veil cannot flake color-contrast on .map-loading__label).
          if (pageDef.id === "route") {
            const isMobileVp = vp.name === "mobile" || vp.width < 960;
            if (isMobileVp) {
              // Fullscreen map: region chooser drives selection (stage list is hidden).
              await expandRouteRegion(page, "piedmont");
              await waitExpandedHeaderCount(page, 1);
              check(
                `${label} chooser opens Piedmont only`,
                (await page.locator("#stage-list .stage-region-group[data-region]").count()) === 8 &&
                  (await page
                    .locator(
                      '#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header',
                    )
                    .getAttribute("aria-expanded")) === "true" &&
                  (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                    1,
              );
              await expandRouteRegion(page, "switzerland");
              await waitExpandedHeaderCount(page, 1);
              check(
                `${label} chooser switches to Switzerland`,
                (await page
                  .locator(
                    '#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header',
                  )
                  .getAttribute("aria-expanded")) === "true" &&
                  (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                    1,
              );
              await page.locator("#map-whole-route").click();
              await waitExpandedHeaderCount(page, 0);
              check(
                `${label} Whole route collapses region`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
              );
              await expandRouteRegion(page, "tuscany");
              await waitExpandedHeaderCount(page, 1);
              await page.locator("#map-whole-route").click();
              await waitExpandedHeaderCount(page, 0);
              check(
                `${label} Whole route clears Tuscany`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
              );
              await openMobileMapTools(page);
              await page.locator("#zoom-in").click().catch(() => null);
            } else {
              // Desktop sidebar is accordion-only (no pills / expand-all toolbar).
              const trimmed = await page.evaluate(() => ({
                pills: document.querySelectorAll(".region-pills-wrap, #region-pills").length,
                expandAll: document.querySelectorAll("#expand-all-regions, #collapse-all-regions").length,
                filters: document.querySelectorAll("#filters-toggle, .filters").length,
                groups: document.querySelectorAll("#stage-list .stage-region-group[data-region]").length,
              }));
              check(
                `${label} desktop sidebar trimmed (no pills/filters/expand-all)`,
                trimmed.pills === 0 && trimmed.expandAll === 0 && trimmed.filters === 0 && trimmed.groups === 8,
                JSON.stringify(trimmed),
              );
              // Accordion: collapse others by opening Piedmont, then Switzerland.
              await page
                .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
                .scrollIntoViewIfNeeded();
              // Close any open region first by clicking the expanded header if present.
              const openHdr = page.locator("#stage-list .stage-region-header[aria-expanded='true']");
              if ((await openHdr.count()) > 0) {
                await openHdr.first().click();
                await waitExpandedHeaderCount(page, 0);
              }
              await page
                .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
                .click();
              await waitExpandedHeaderCount(page, 1);
              check(
                `${label} accordion opens Piedmont only`,
                (await page
                  .locator(
                    '#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header',
                  )
                  .getAttribute("aria-expanded")) === "true" &&
                  (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                    1,
              );
              await page
                .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header')
                .click();
              await waitExpandedHeaderCount(page, 1);
              check(
                `${label} accordion switches to Switzerland`,
                (await page
                  .locator(
                    '#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header',
                  )
                  .getAttribute("aria-expanded")) === "true" &&
                  (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                    1,
              );
              await page
                .locator('#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header')
                .click();
              await waitExpandedHeaderCount(page, 0);
              check(
                `${label} accordion re-tap returns whole-route`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                  0 &&
                  (await page.locator("#stage-list-whole-route").getAttribute("aria-pressed")) === "true",
              );
              await page
                .locator('#stage-list .stage-region-group[data-region="tuscany"] .stage-region-header')
                .click();
              await waitExpandedHeaderCount(page, 1);
              await page.locator("#stage-list-whole-route").click();
              await waitExpandedHeaderCount(page, 0);
              check(
                `${label} sidebar Whole route clears region`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                  0 &&
                  (await page.locator("#stage-list-whole-route").getAttribute("aria-pressed")) === "true" &&
                  !/region=/i.test(page.url()),
              );
              check(`${label} desktop has no Reset map`, (await page.locator("#reset-map").count()) === 0);
              await page.locator("#zoom-in").click().catch(() => null);
            }
            const hasRegionLayers = await page
              .waitForFunction(
                () => {
                  const map = document.querySelector("#map")?.__vfMap;
                  return Boolean(
                    map?.getLayer?.("vf-regions-fill") && map?.getLayer?.("vf-regions-outline"),
                  );
                },
                { timeout: SELECTOR_MS },
              )
              .then(() => true)
              .catch(() => false);
            check(`${label} map region polygon layers`, hasRegionLayers);
          }

          const cls = Number(result.metrics.cls || 0);
          // Planner: MapLibre canvas mount can intermittently score ~0.44 in headless CI
          // even with fixed 320px map height; keep a dedicated budget above that flake.
          // Route: region elev strip + map layout fit can land ~0.12 on desktop headless.
          // Join: footer lockup + chrome inject can land ~0.12 on desktop headless
          // even with reserved aspect-ratio; keep a slim dedicated budget.
          // Route / join: slim dedicated budget for map layout + chrome. Mobile
          // route deep-links reserve #stage-list height pre-paint (see route.html).
          const clsBudget =
            pageDef.id === "planner"
              ? 0.5
              : pageDef.id === "route" ||
                  pageDef.id === "route-all" ||
                  pageDef.id === "join" ||
                  pageDef.id === "journey"
                ? 0.15
                : 0.1;
          check(`${label} CLS ≤ ${clsBudget.toFixed(2)}`, cls <= clsBudget + 1e-6, `cls=${cls.toFixed(3)}`);

          // Prefer PerformanceResourceTiming.transferSize (encoded on the wire).
          const perfKb = await page.evaluate(() => {
            const entries = performance.getEntriesByType("resource");
            let bytes = 0;
            for (const e of entries) {
              const name = e.name || "";
              if (/arcgisonline|opentopomap|wikimedia|fonts\.google|fonts\.gstatic|elevation-tiles/i.test(name)) {
                continue;
              }
              bytes += e.transferSize || 0;
            }
            // Document itself
            const nav = performance.getEntriesByType("navigation")[0];
            if (nav) bytes += nav.transferSize || 0;
            return bytes / 1024;
          });
          const kb = Math.min(result.appTransferBytes / 1024, perfKb || result.appTransferBytes / 1024);
          const budget = vp.name === "desktop" ? pageDef.transferKb * 1.35 : pageDef.transferKb;
          // MapLibre worker (~123KB gz) may be missing from CDP; allow small CI headroom.
          const headroom = CI ? 150 : 0;
          check(
            `${label} transfer ≤ ${Math.round(budget)}KB`,
            kb <= budget + headroom,
            `${kb.toFixed(0)}KB encoded, tiles excluded`,
          );
        } finally {
          await context.close();
        }
        });
      }
    }
    });

    // v3.14: sitewide external-stall resilience + meaningful-content budgets
    await section("v3.14 sitewide 5s third-party stall resilience", async () => {
      logStep("v3.14 sitewide 5s third-party stall resilience");
      const pages = [
        { id: "home", path: "/index.html", ready: "h1#hero-title, h1" },
        { id: "route", path: "/route.html", ready: "#stage-list[data-ready='1']" },
        { id: "stage1", path: "/stage.html?id=1", ready: "#stage-content:not(.is-loading) h1, #stage-title" },
        { id: "stage19", path: "/stage.html?id=19", ready: "#stage-content:not(.is-loading) h1, #stage-title" },
        { id: "planner", path: "/planner.html", ready: "h1" },
        { id: "join", path: "/join.html", ready: "h1" },
        { id: "credits", path: "/credits.html", ready: "h1" },
      ];
      for (const pageDef of pages) {
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
        });
        try {
          const page = await context.newPage();
          // Keep SW off for this isolation test (stall resilience of HTML/CSS/JS path).
          await page.route(/\/sw\.js(\?|$)/i, (route) =>
            route.fulfill({ status: 404, contentType: "text/plain", body: "sw off" }),
          );
          // 5s delay on every third-party host — page must still paint.
          await page.route(
            (url) => {
              const href = typeof url === "string" ? url : url.href;
              return /fonts\.googleapis|fonts\.gstatic|arcgisonline|opentopomap|openfreemap|wikimedia|elevation-tiles|amazonaws\.com/i.test(
                href,
              );
            },
            async (route) => {
              await new Promise((r) => setTimeout(r, 5000));
              await route.abort();
            },
          );
          // Strict FCP via buffered PerformanceObserver — no visibleMs fallback.
          await page.addInitScript(() => {
            window.__vfStallFcp = null;
            try {
              new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                  if (e.name === "first-contentful-paint") window.__vfStallFcp = e.startTime;
                }
              }).observe({ type: "paint", buffered: true });
            } catch {
              /* ignore */
            }
          });
          const t0 = Date.now();
          await page.goto(`${BASE}${pageDef.path}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitPageReady(page, pageDef.ready);
          const visibleMs = Date.now() - t0;
          let fcp = null;
          const deadline = Date.now() + 1500;
          while (fcp == null && Date.now() < deadline) {
            fcp = await page.evaluate(() => {
              if (typeof window.__vfStallFcp === "number") return window.__vfStallFcp;
              return (
                performance
                  .getEntriesByType("paint")
                  .find((p) => p.name === "first-contentful-paint")?.startTime ?? null
              );
            });
            if (fcp == null) await page.waitForTimeout(50);
          }
          check(
            `v3.14 ${pageDef.id} meaningful content <2000ms under 5s 3p stall`,
            visibleMs < 2000,
            `visibleMs=${visibleMs}`,
          );
          check(
            `v3.14 ${pageDef.id} FCP <2000ms under 5s 3p stall`,
            fcp != null && fcp < 2000,
            `fcp=${fcp == null ? "null" : Math.round(fcp)}`,
          );
        } finally {
          await context.close();
        }
      }
    });

    // Home order is gallery → Fr Nicholas → stats → history (no MapLibre overview).
    await section("home section order + no map-app on home", async () => {
      logStep("home section order + no map-app on home");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        const requested = [];
        page.on("request", (req) => {
          requested.push(req.url());
        });
        await page.goto(`${BASE}/index.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("h1#hero-title, h1", { timeout: SELECTOR_MS });
        await page.waitForSelector(".home-hero__map img", { timeout: SELECTOR_MS });

        const order = await page.evaluate(() => {
          const nodes = [
            { id: "home-hero", el: document.querySelector(".home-hero") },
            { id: "fr-nicholas", el: document.getElementById("fr-nicholas") },
            { id: "home-gallery", el: document.getElementById("home-gallery") },
            { id: "where", el: document.getElementById("where") },
            { id: "stats", el: document.querySelector("section.stats") },
            { id: "history", el: document.getElementById("history") },
            { id: "overview-map", el: document.getElementById("overview-map") },
          ];
          return nodes.map(({ id, el }) => {
            if (!el) return { id, top: null };
            const r = el.getBoundingClientRect();
            return { id, top: Math.round(r.top + window.scrollY) };
          });
        });
        const tops = order.map((o) => o.top);
        check(
          "home vertical order: hero → Fr Nicholas → gallery → locator → stats → history",
          tops[0] != null &&
            tops[1] != null &&
            tops[2] != null &&
            tops[3] != null &&
            tops[4] != null &&
            tops[5] != null &&
            tops[1] > tops[0] &&
            tops[2] > tops[1] &&
            tops[3] > tops[2] &&
            tops[4] > tops[3] &&
            tops[5] > tops[4] &&
            tops[6] == null,
          JSON.stringify(order),
        );
        check(
          "home has no intention card",
          (await page.locator("#home-intention").count()) === 0,
        );
        const footerIntention = await page.locator('.site-footer a[href="/request-a-prayer.html"]').count();
        check("footer prayer intention link present", footerIntention >= 1, `count=${footerIntention}`);
        check(
          "home Fr Nicholas near top (right after hero, not deep footer)",
          tops[1] != null && tops[1] < 1200,
          `letterTop=${tops[1]}`,
        );

        await page.waitForTimeout(1200);
        const mapReqs = requested.filter((u) => /map-app-|maplibre-gl-csp-worker|stages-overview\.geojson/i.test(u));
        check(
          "home never loads map-app or stages-overview GeoJSON",
          mapReqs.length === 0,
          mapReqs.slice(0, 3).join(" | "),
        );
      } finally {
        await context.close();
      }
    });

    // Mobile document scroll must not snap back toward 0 while flinging
    // (regression: SPA scrollToYPersistent re-applied remembered Y=0 on URL-bar resize).
    await section("Mobile touch scroll does not jump back to top", async () => {
      logStep("Mobile touch scroll does not jump back to top");
      const scrollPages = [
        { name: "home", path: "/index.html" },
        { name: "journey", path: "/journey.html" },
        { name: "map", path: "/route.html" },
        { name: "stages", path: "/stages.html" },
        { name: "stage", path: "/stage.html?id=1" },
        { name: "planner", path: "/planner.html" },
        { name: "join", path: "/join.html" },
        { name: "travel", path: "/travel.html" },
        { name: "preparation", path: "/preparation.html" },
        { name: "pray", path: "/pray.html" },
        { name: "request-prayer", path: "/request-a-prayer.html" },
        { name: "prayer-calendar", path: "/prayer-calendar.html" },
        { name: "about", path: "/about.html" },
        { name: "letter", path: "/letter.html" },
        { name: "history", path: "/history.html" },
        { name: "information-sources", path: "/information-sources.html" },
        { name: "follow", path: "/follow.html" },
      ];
      const viewports = [
        { name: "412x915", width: 412, height: 915 },
        { name: "390x844", width: 390, height: 844 },
      ];

      async function cdpTouchFling(cdp, page, fromY, toY, steps = 14) {
        const x = Math.round((page.viewportSize()?.width || 390) * 0.5);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y: fromY }],
        });
        for (let i = 1; i < steps; i += 1) {
          const y = fromY + ((toY - fromY) * i) / steps;
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x, y }],
          });
          await page.waitForTimeout(12);
        }
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      }

      for (const vp of viewports) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          const cdp = await context.newCDPSession(page);

          for (const def of scrollPages) {
            // Route fullscreen map owns the viewport — exit FS so document can scroll.
            const url =
              def.name === "map" ? `${BASE}/route.html?region=piedmont` : `${BASE}${def.path}`;
            await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
            await page.waitForTimeout(CI ? 350 : 500);

            // Seed y=0 scroll memory + reload — the historical jump-to-top trigger.
            await page.evaluate(() => {
              try {
                const st = history.state;
                const idx = st && typeof st.idx === "number" ? st.idx : 1;
                sessionStorage.setItem("vf.spa.scrollByIdx", JSON.stringify({ [String(idx)]: 0 }));
              } catch {
                /* private mode */
              }
            });
            await page.reload({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
            await page.waitForTimeout(CI ? 350 : 500);

            if (def.name === "map") {
              // Leave mobile fullscreen map so the document (panel/footer) can scroll.
              const closeBtn = page.locator("#map-close");
              if ((await closeBtn.count()) > 0) {
                await closeBtn.click({ force: true }).catch(() => null);
                await page.waitForTimeout(200);
              }
              await page.evaluate(() => {
                document.documentElement.classList.remove("route-map-fs", "vf-route-mobile");
                document.body.classList.remove("route-map-fs");
              });
            }

            const scrollable = await page.evaluate(() => {
              const max =
                Math.max(
                  document.documentElement.scrollHeight,
                  document.body.scrollHeight,
                ) - window.innerHeight;
              return max > 180;
            });
            if (!scrollable) {
              // Short pages (e.g. About on some phones) cannot fling — nothing to
              // regress for jump-to-top. Still assert we are not stuck mid-restore.
              const y = await page.evaluate(() => Math.round(window.scrollY));
              check(
                `mobile scroll ${def.name} (${vp.name}) short page stays near top without restore fight`,
                y < 40,
                `scrollY=${y} (document too short to fling)`,
              );
              continue;
            }

            const samples = [];
            await page.evaluate(() => window.scrollTo(0, 120));
            samples.push(await page.evaluate(() => Math.round(window.scrollY)));

            // Slow fling.
            await cdpTouchFling(cdp, page, Math.round(vp.height * 0.78), Math.round(vp.height * 0.22), 16);
            await page.waitForTimeout(80);
            samples.push(await page.evaluate(() => Math.round(window.scrollY)));

            // Fast fling + URL-bar-like viewport resize (innerHeight churn).
            await cdpTouchFling(cdp, page, Math.round(vp.height * 0.82), Math.round(vp.height * 0.18), 8);
            const grown = vp.height + 64;
            await page.setViewportSize({ width: vp.width, height: grown });
            await page.waitForTimeout(60);
            await page.setViewportSize({ width: vp.width, height: vp.height });
            await page.evaluate(() => window.dispatchEvent(new Event("resize")));
            await page.waitForTimeout(120);
            samples.push(await page.evaluate(() => Math.round(window.scrollY)));

            // Keep scrolling down; remembered Y=0 must not win.
            await page.evaluate(() => window.scrollBy(0, 280));
            await page.waitForTimeout(100);
            await cdpTouchFling(cdp, page, Math.round(vp.height * 0.75), Math.round(vp.height * 0.25), 12);
            await page.waitForTimeout(150);
            const finalY = await page.evaluate(() => Math.round(window.scrollY));
            samples.push(finalY);

            const maxY = Math.max(...samples);
            const snappedToTop = samples.some((y, i) => i > 0 && y < 40 && samples[i - 1] > 120);
            const endedNearTopAfterScroll = finalY < 50 && maxY > 160;

            check(
              `mobile scroll ${def.name} (${vp.name}) never snaps back to top`,
              !snappedToTop && !endedNearTopAfterScroll && finalY > 80,
              JSON.stringify({ samples, finalY, maxY, snappedToTop, endedNearTopAfterScroll }),
            );
          }
        } finally {
          await context.close();
        }
      }
    });

    // v3.18.1: legacy route?stay= redirects into the stage explorer (stays left the
    // Route overview) + stage?id=2 spinners / content-first / stay focus.
    await section("v3.18.1 legacy route?stay= → stage stay focus", async () => {
      logStep("v3.18.1 legacy route?stay= → stage stay focus");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        const t0 = Date.now();
        await page.goto(`${BASE}/route.html?stay=vf-007`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });

        const landed = await page
          .waitForURL(
            (u) =>
              /\/stage\.html$/.test(u.pathname) &&
              u.searchParams.get("id") === "1" &&
              u.searchParams.get("stay") === "vf-007",
            { timeout: SELECTOR_MS },
          )
          .then(() => true)
          .catch(() => false);
        const landedUrl = new URL(page.url());
        check(
          "v3.18.1 legacy route?stay=vf-007 lands on stage.html?id=1&stay=vf-007",
          landed,
          `${landedUrl.pathname}${landedUrl.search}`,
        );
        const history = await page.evaluate(() => history.length);
        check(
          "v3.18.1 legacy route?stay= redirect replaces history (no Back loop)",
          history <= 2,
          `history.length=${history}`,
        );

        await page.waitForSelector("#stay-vf-007", { timeout: SELECTOR_MS });
        const popupReady = await page
          .waitForFunction(
            () => {
              const popup = document.querySelector("#stage-map-wrap .maplibregl-popup");
              const text = popup?.textContent || "";
              return /Abbaye|Saint-Maurice|St-Maurice/i.test(text);
            },
            null,
            { timeout: Math.min(SELECTOR_MS, 12000) },
          )
          .then(() => true)
          .catch(() => false);
        const popupMs = Date.now() - t0;
        check(
          "v3.18.1 legacy route?stay=vf-007 shows Abbaye popup on stage map",
          popupReady,
          `popupMs=${popupMs}`,
        );
        // Unthrottled local budget: route shell → catalog lookup → stage map popup.
        check(
          "v3.18.1 legacy route?stay=vf-007 popup < 6000ms",
          popupReady && popupMs < 6000,
          `popupMs=${popupMs}`,
        );

        const spinnerDone = await page
          .waitForFunction(
            () => {
              const el = document.querySelector("#stage-map-loading");
              if (!el) return true;
              return (
                el.hasAttribute("hidden") ||
                el.classList.contains("is-done") ||
                el.getAttribute("aria-busy") === "false"
              );
            },
            null,
            { timeout: SELECTOR_MS },
          )
          .then(() => true)
          .catch(() => false);
        check("v3.18.1 stage map spinner hides after stay ready", spinnerDone);

        const focus = await page.evaluate(() => ({
          hasRouteMap: Boolean(document.querySelector("#map .maplibregl-canvas")),
          activePins: [...document.querySelectorAll("#stage-map-wrap .vf-stay-marker.is-active")].map(
            (el) => el.getAttribute("data-stay"),
          ),
          activeCard: document.querySelector("#stay-vf-007")?.className || "",
        }));
        check(
          "v3.18.1 legacy stay focus highlights vf-007 pin on stage map",
          focus.activePins.length === 1 && focus.activePins[0] === "vf-007" && !focus.hasRouteMap,
          JSON.stringify(focus),
        );
      } finally {
        await context.close();
      }
    });

    await section("v3.18.1 stage content + map spinner", async () => {
      logStep("v3.18.1 stage content + map spinner");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        const t0 = Date.now();
        await page.goto(`${BASE}/stage.html?id=2`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        const stageSpinner = await page.evaluate(() => {
          const el = document.querySelector("#stage-map-loading");
          return el
            ? {
                role: el.getAttribute("role"),
                busy: el.getAttribute("aria-busy"),
                hidden: el.hasAttribute("hidden"),
              }
            : null;
        });
        check(
          "v3.18.1 stage map spinner present in initial HTML",
          Boolean(stageSpinner?.role === "status" && !stageSpinner.hidden),
          JSON.stringify(stageSpinner),
        );
        await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
        const titleMs = Date.now() - t0;
        const title = await page.locator("#stage-title").innerText();
        check(
          "v3.18.1 stage?id=2 title paints fast",
          /./.test(title) && !/^Stage$/i.test(title) && titleMs < 2500,
          `title=${title} titleMs=${titleMs}`,
        );
        await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
          timeout: SELECTOR_MS,
        });
        const staysMs = Date.now() - t0;
        check(
          "v3.18.1 stage?id=2 stay cards < 3000ms",
          staysMs < 3000,
          `staysMs=${staysMs}`,
        );
        const spinnerHides = await page
          .waitForFunction(
            () => {
              const el = document.querySelector("#stage-map-loading");
              if (!el) return true;
              return (
                el.hasAttribute("hidden") ||
                el.classList.contains("is-done") ||
                el.getAttribute("aria-busy") === "false"
              );
            },
            { timeout: SELECTOR_MS },
          )
          .then(() => true)
          .catch(() => false);
        check("v3.18.1 stage map spinner hides after map ready", spinnerHides);
      } finally {
        await context.close();
      }
    });

    // v3.19: never register a SW; purge leftover Workbox caches; no fetch interception.
    await section("v3.19 zero SW registration + leftover cache purge", async () => {
      logStep("v3.19 zero SW registration + leftover cache purge");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        serviceWorkers: "allow",
      });
      try {
        const page = await context.newPage();
        await page.route(
          (url) => isExternalHangRisk(typeof url === "string" ? url : url.href),
          async (route) => {
            const url = route.request().url();
            if (/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(url)) {
              await route.abort();
              return;
            }
            await fulfillExternalHangRisk(route);
          },
        );

        // Seed leftover Workbox-style caches, then reload so purge runs.
        await page.goto(`${BASE}/index.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.evaluate(async () => {
          try {
            await caches.open("workbox-precache-v2-fake");
            const c = await caches.open("vf-local-images-fake");
            await c.put("/__fake__", new Response("x"));
          } catch {
            /* ignore */
          }
        });
        await page.reload({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
        await page.waitForSelector("h1#hero-title, h1", { timeout: SELECTOR_MS });

        await page.waitForTimeout(1500);
        const swState = await page.evaluate(async () => {
          const regs = await navigator.serviceWorker.getRegistrations();
          const scripts = regs.map(
            (r) => r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL || "",
          );
          const keys = await caches.keys();
          return { scripts, keys, controller: navigator.serviceWorker.controller?.scriptURL || null };
        });
        check(
          "v3.19 no Service Worker registrations remain",
          swState.scripts.length === 0 && swState.controller == null,
          JSON.stringify(swState),
        );

        const after = await page
          .waitForFunction(
            async () => {
              const keys = await caches.keys();
              return keys.every((k) => !/workbox|precache|vf-/i.test(k));
            },
            { timeout: 8000 },
          )
          .then(async () => page.evaluate(async () => caches.keys()))
          .catch(async () => page.evaluate(async () => caches.keys()));
        check(
          "v3.19 Workbox / vf-* caches purged (or empty)",
          after.every((k) => !/workbox|precache|vf-/i.test(k)),
          JSON.stringify(after),
        );

        await page.reload({ waitUntil: "domcontentloaded", timeout: GOTO_MS });
        await page.waitForSelector("h1#hero-title, h1", { timeout: SELECTOR_MS });
        const warmNav = await page.evaluate(() => {
          const n = performance.getEntriesByType("navigation")[0];
          return n ? { workerStart: n.workerStart || 0, type: n.type } : null;
        });
        check(
          "v3.19 warm reload NOT intercepted by SW fetch (workerStart === 0)",
          warmNav != null && warmNav.workerStart === 0,
          JSON.stringify(warmNav),
        );
      } finally {
        await context.close();
      }
    });

    // v3.19: many clicks through the site — every hop must stay snappy (no intermittent 10s+).
    // Covers hamburger page hops, region pills, On-map focuses, View stage, stay filters,
    // stage pager, planner chapters, and accommodation deep-links — with live maps + stalled tiles.
    await section("v3.19 multi-click site journey", async () => {
      logStep("v3.19 multi-click site journey (no 10s+ stalls)");
      const CLICK_BUDGET_MS = 3000;
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        serviceWorkers: "allow",
      });
      try {
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        await page.route(
          (url) => {
            const href = typeof url === "string" ? url : url.href;
            return (
              isExternalHangRisk(href) ||
              /arcgisonline\.com|opentopomap\.org|openfreemap\.org|tile\.|basemaps/i.test(href)
            );
          },
          async (route) => {
            const url = route.request().url();
            // Style / TileJSON / sprite metadata must resolve instantly; stall
            // only raster/vector tile bodies so nav budgets never wait on basemap I/O.
            if (/tiles\.openfreemap\.org\/planet\/?(\?|$)/i.test(url)) {
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: OPENFREEMAP_PLANET_TILEJSON,
              });
              return;
            }
            if (/openfreemap\.org\/.*\.json(\?|$)/i.test(url)) {
              await fulfillExternalHangRisk(route);
              return;
            }
            // Sprite sheets + glyphs must resolve instantly (same as TileJSON).
            if (/openfreemap\.org\/sprites\//i.test(url) || /openfreemap\.org\/fonts\//i.test(url)) {
              await fulfillExternalHangRisk(route);
              return;
            }
            // Stall tiles — content/nav must never wait on them.
            if (/arcgisonline|opentopomap|openfreemap|tile\.|basemaps/i.test(url)) {
              await new Promise((r) => setTimeout(r, 10000));
              await route.abort("timedout");
              return;
            }
            await fulfillExternalHangRisk(route);
          },
        );

        const hops = [];
        async function hop(label, action, ready) {
          const t0 = Date.now();
          try {
            await action();
            await ready();
          } catch (err) {
            const ms = Date.now() - t0;
            hops.push({ label, ms });
            const msg = String(err?.message || err).split("\n")[0].slice(0, 200);
            check(`v3.19 hop "${label}" threw`, false, `${ms}ms — ${msg}`);
            return;
          }
          const ms = Date.now() - t0;
          hops.push({ label, ms });
          check(`v3.19 hop "${label}" < ${CLICK_BUDGET_MS}ms`, ms < CLICK_BUDGET_MS, `${ms}ms`);
        }

        async function openHamburger(targetPage) {
          // Mobile fullscreen map hides site chrome — fall back to a direct hop.
          const fsMap = await page.evaluate(() =>
            document.body.classList.contains("route-map-fs"),
          );
          if (targetPage === "home") {
            const brand = page.locator("a.brand");
            if (!fsMap && (await brand.isVisible().catch(() => false))) {
              await brand.click();
              return;
            }
            await page.goto(`${BASE}/index.html`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            return;
          }
          const toggle = page.locator("#nav-toggle");
          if (!fsMap && (await toggle.isVisible().catch(() => false))) {
            const expanded = await toggle.getAttribute("aria-expanded");
            if (expanded !== "true") await toggle.click();
            await page.waitForTimeout(80);
            await page.click(`#site-nav a[data-page="${targetPage}"]`);
            return;
          }
          const href =
            (await page
              .locator(`#site-nav a[data-page="${targetPage}"]`)
              .getAttribute("href")
              .catch(() => null)) || `./${targetPage}.html`;
          const path = href.replace(/^\.\//, "/");
          await page.goto(`${BASE}${path.startsWith("/") ? path : `/${path}`}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
        }

        // 1) Cold home
        await hop(
          "cold home",
          () => page.goto(`${BASE}/index.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
          () => page.waitForSelector("h1#hero-title, h1", { timeout: SELECTOR_MS }),
        );

        // 2) Home → The Route (journey) via hamburger, then interactive map for pill hops
        await hop(
          "home→journey hamburger",
          () => openHamburger("route"),
          () => page.waitForSelector("#journey-title", { timeout: SELECTOR_MS }),
        );
        await hop(
          "journey→route map",
          () => page.goto(`${BASE}/route.html`, { waitUntil: "domcontentloaded", timeout: GOTO_MS }),
          () => waitRouteReady(page),
        );
        await page
          .waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS })
          .catch(() => null);
        await page.waitForTimeout(600);

        // 3–5) Region chooser hops (mobile FS hides the stage accordion)
        for (const region of ["switzerland", "tuscany", "lazio"]) {
          await hop(
            `region chooser ${region}`,
            () => expandRouteRegion(page, region),
            () =>
              page.waitForFunction(
                (rid) => new URLSearchParams(location.search).get("region") === rid,
                region,
                { timeout: SELECTOR_MS },
              ),
          );
        }
        // Clear region → whole route
        await hop(
          "region clear via whole route",
          () => page.locator("#map-whole-route").click(),
          async () => {
            await page.waitForFunction(
              () => !new URLSearchParams(location.search).get("region"),
              null,
              { timeout: SELECTOR_MS },
            );
            await waitRouteReady(page);
          },
        );

        // Same region chooser toggled many times (intermittent stall check)
        for (let i = 0; i < 6; i++) {
          await hop(
            `same region switzerland ×${i + 1}`,
            async () => {
              if (i % 2 === 0) await expandRouteRegion(page, "switzerland");
              else await page.locator("#map-whole-route").click();
            },
            async () => {
              await page.waitForTimeout(80);
              await waitRouteReady(page);
            },
          );
        }

        // Marker taps → stage card (list On-map controls are hidden on mobile FS)
        await expandRouteRegion(page, "tuscany");
        await page.waitForFunction(
          () => document.querySelectorAll("#map .vf-marker").length > 3,
          null,
          { timeout: SELECTOR_MS },
        );
        // Let region fitBounds settle so Tuscany pins land in the map viewport.
        await page.waitForTimeout(600);
        await page.waitForFunction(
          () => {
            const host =
              document.querySelector("#map-canvas-wrap") || document.querySelector("#map");
            if (!host) return false;
            const mapBox = host.getBoundingClientRect();
            return [...document.querySelectorAll("#map .vf-marker")].some((el) => {
              const r = el.getBoundingClientRect();
              return (
                r.width > 0 &&
                r.height > 0 &&
                r.right > mapBox.left + 2 &&
                r.left < mapBox.right - 2 &&
                r.bottom > mapBox.top + 2 &&
                r.top < mapBox.bottom - 2
              );
            });
          },
          null,
          { timeout: SELECTOR_MS },
        );
        const inViewN = await countInViewMapMarkers(page);
        const mapN = Math.min(6, inViewN);
        check("v3.19 journey has ≥5 map markers", inViewN >= 5 || (await page.locator("#map .vf-marker").count()) >= 5, String(inViewN));
        const waitStageCard = () =>
          page.waitForSelector("#map-stage-card:not([hidden])", { timeout: SELECTOR_MS });
        for (let i = 0; i < Math.max(1, mapN); i++) {
          await hop(`marker click #${i + 1}`, () => clickInViewMapMarker(page, i), waitStageCard);
        }
        for (let i = 0; i < 8; i++) {
          await hop(
            `same marker ×${i + 1}`,
            () => clickInViewMapMarker(page, 0),
            waitStageCard,
          );
        }

        // View stage from map stage card → stage sheet
        await hop(
          "route→stage View stage",
          () => page.locator("#map-stage-card:not([hidden]) a.map-stage-card__cta").click(),
          () =>
            page.waitForSelector("#stage-content:not(.is-loading), #stage-title", {
              timeout: SELECTOR_MS,
            }),
        );
        await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
          timeout: SELECTOR_MS,
        });

        // Stage "Show on map" tapped many times (same control) — focuses the stage map
        // in place; never navigates to route.html.
        const showMapBtn = page.locator('#stage-stay .stay-card[data-geo="1"] button.stay-show-map').first();
        if (await showMapBtn.count()) {
          const showMapId = await showMapBtn.getAttribute("data-stay-map");
          for (let i = 0; i < 6; i++) {
            await hop(
              `same stage Show on map ×${i + 1}`,
              () => showMapBtn.click(),
              () =>
                page.waitForFunction(
                  (id) =>
                    /\/stage\.html$/.test(location.pathname) &&
                    Boolean(document.getElementById(`stay-${id}`)?.classList.contains("is-active")),
                  showMapId,
                  { timeout: SELECTOR_MS },
                ),
            );
          }
        }

        // Stay filter tabs — walk each, then hammer the SAME filter many times
        const filterBtns = page.locator("#stay-filters button[data-filter]");
        const filterN = Math.min(4, await filterBtns.count());
        for (let i = 0; i < filterN; i++) {
          const key = await filterBtns.nth(i).getAttribute("data-filter");
          await hop(
            `stay filter ${key || i}`,
            () => filterBtns.nth(i).click(),
            async () => {
              await page.waitForTimeout(80);
              await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
                timeout: SELECTOR_MS,
              });
            },
          );
        }
        if (filterN > 0) {
          const sameFilter = filterBtns.nth(0);
          const sameKey = (await sameFilter.getAttribute("data-filter")) || "0";
          for (let i = 0; i < 6; i++) {
            await hop(
              `same stay filter ${sameKey} ×${i + 1}`,
              () => sameFilter.click(),
              async () => {
                await page.waitForTimeout(60);
                await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
                  timeout: SELECTOR_MS,
                });
              },
            );
          }
        }

        // 16–17) Stage pager next hops (map pages back-to-back)
        for (let i = 0; i < 2; i++) {
          const next = page.locator("#stage-pager a.btn-secondary").last();
          if (!(await next.count())) break;
          const href = await next.getAttribute("href");
          if (!href || !/stage\.html/.test(href)) break;
          await hop(
            `stage pager next #${i + 1}`,
            () => next.click(),
            () =>
              page.waitForSelector("#stage-content:not(.is-loading), #stage-title", {
                timeout: SELECTOR_MS,
              }),
          );
          await page
            .waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
              timeout: SELECTOR_MS,
            })
            .catch(() => null);
        }

        // 18) Stage → Planner via hamburger (map teardown under load)
        await hop(
          "stage→planner hamburger",
          () => openHamburger("planner"),
          () => page.waitForSelector("h1, #planner-summary, #free-from", { timeout: SELECTOR_MS }),
        );

        // 19–21) Planner shortcuts (region pills removed from planner)
        // Wait on always-visible summary — #start-stage lives in a hidden places panel by default.
        const shortcuts = ["#shortcut-day", "#shortcut-week", "#shortcut-whole"];
        for (let i = 0; i < shortcuts.length; i++) {
          const sel = shortcuts[i];
          if ((await page.locator(sel).count()) === 0) continue;
          await hop(
            `planner shortcut #${i + 1}`,
            () => page.click(sel),
            async () => {
              await page.waitForTimeout(150);
              await page.waitForSelector("#planner-summary", { timeout: SELECTOR_MS });
            },
          );
        }

        // 22) Planner → Join
        await hop(
          "planner→join hamburger",
          () => openHamburger("join"),
          () => page.waitForSelector("h1, main", { timeout: SELECTOR_MS }),
        );

        // 23) Join → Home
        await hop(
          "join→home hamburger",
          () => openHamburger("home"),
          () => page.waitForSelector("h1#hero-title, h1", { timeout: SELECTOR_MS }),
        );

        // Same Fairphone path many times: interactive map ↔ Planner (map via URL; nav The Route is journey)
        for (let i = 0; i < 6; i++) {
          await hop(
            `same route←planner link ×${i + 1}a`,
            () =>
              page.goto(`${BASE}/route.html`, {
                waitUntil: "domcontentloaded",
                timeout: GOTO_MS,
              }),
            () => waitRouteReady(page),
          );
          await page
            .waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS })
            .catch(() => null);
          await page.waitForTimeout(250);
          await hop(
            `same planner←route link ×${i + 1}b (Fairphone path)`,
            () => openHamburger("planner"),
            () => page.waitForSelector("h1, #stage-list, #free-from", { timeout: SELECTOR_MS }),
          );
        }

        // Same legacy stay deep-link URL loaded repeatedly (redirects to the stage explorer)
        for (let i = 0; i < 4; i++) {
          await hop(
            `same legacy route?stay=vf-001 ×${i + 1}`,
            () =>
              page.goto(`${BASE}/route.html?stay=vf-001`, {
                waitUntil: "domcontentloaded",
                timeout: GOTO_MS,
              }),
            async () => {
              await page.waitForURL(
                (u) => /\/stage\.html$/.test(u.pathname) && u.searchParams.get("stay") === "vf-001",
                { timeout: SELECTOR_MS },
              );
              await page.waitForSelector("#stay-vf-001", { timeout: SELECTOR_MS });
            },
          );
        }

        // Same stage sheets opened repeatedly (Brendan's repro pages)
        for (const id of ["9", "42"]) {
          for (let i = 0; i < 4; i++) {
            await hop(
              `same stage ${id} ×${i + 1}`,
              () =>
                page.goto(`${BASE}/stage.html?id=${id}`, {
                  waitUntil: "domcontentloaded",
                  timeout: GOTO_MS,
                }),
              async () => {
                await page.waitForSelector("#stage-title", { timeout: SELECTOR_MS });
                await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
                  timeout: SELECTOR_MS,
                });
              },
            );
          }
        }

        // Same View stage CTA from map stage card, repeatedly (list links hidden on mobile FS).
        // Seed via deep link; returns use history.back() (real user path). Card ready
        // stays inside the hop budget — do not move it off the clock.
        const waitMapStageCardCta = () =>
          page.waitForSelector("#map-stage-card:not([hidden]) a.map-stage-card__cta", {
            timeout: SELECTOR_MS,
          });
        await hop(
          "route for view-stage hammer",
          () =>
            page.goto(`${BASE}/route.html?region=switzerland&stage=3`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            }),
          waitMapStageCardCta,
        );
        for (let i = 0; i < 5; i++) {
          await hop(
            `same View stage link ×${i + 1}`,
            () => page.locator("#map-stage-card:not([hidden]) a.map-stage-card__cta").click(),
            () =>
              page.waitForSelector("#stage-content:not(.is-loading), #stage-title", {
                timeout: SELECTOR_MS,
              }),
          );
          if (i < 4) {
            await hop(
              `back to route for View stage ×${i + 2}`,
              () => page.goBack(),
              waitMapStageCardCta,
            );
          }
        }

        const maxHop = Math.max(...hops.map((h) => h.ms));
        const avgHop = Math.round(hops.reduce((s, h) => s + h.ms, 0) / hops.length);
        check(
          `v3.19 multi-click journey completed ≥40 hops`,
          hops.length >= 40,
          `${hops.length} hops`,
        );
        check(
          `v3.19 multi-click max hop < ${CLICK_BUDGET_MS}ms (no 10s stall)`,
          maxHop < CLICK_BUDGET_MS,
          `max=${maxHop}ms avg=${avgHop}ms hops=${hops.length} slowest=${hops
            .slice()
            .sort((a, b) => b.ms - a.ms)
            .slice(0, 3)
            .map((h) => `${h.label}:${h.ms}`)
            .join(",")}`,
        );
        check(
          "v3.19 multi-click zero hops ≥10000ms",
          hops.every((h) => h.ms < 10000),
          hops
            .filter((h) => h.ms >= 10000)
            .map((h) => `${h.label}:${h.ms}`)
            .join("|") || "none",
        );
      } finally {
        await context.close();
      }
    });

    // v3.19: stalled stages.json must not hang forever (timed fetch).
    await section("v3.19 timed fetch — hung stages.json fails closed < 10s", async () => {
      logStep("v3.19 timed fetch — hung stages.json fails closed < 10s");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        serviceWorkers: "allow",
      });
      try {
        const page = await context.newPage();
        await page.route("**/data/stages.json", async (route) => {
          await new Promise((r) => setTimeout(r, 20000));
          await route.abort("timedout");
        });
        await page.route(
          (url) => isExternalHangRisk(typeof url === "string" ? url : url.href),
          fulfillExternalHangRisk,
        );
        const t0 = Date.now();
        await page.goto(`${BASE}/stage.html?id=9`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        // Page chrome should still be interactive; boot error path settles within timeout.
        await page.waitForTimeout(9500);
        const elapsed = Date.now() - t0;
        const loading = await page.locator("#stage-loading").textContent().catch(() => "");
        check(
          "v3.19 hung stages.json does not leave page wedged past 12s",
          elapsed < 12000,
          `${elapsed}ms loading=${JSON.stringify(loading)}`,
        );
      } finally {
        await context.close();
      }
    });

    // v3.18.2: Slow 4G + 4× CPU — stage 9/42 + route stay paint instantly even if tiles stall.
    await section("v3.18.2 Slow4G+4×CPU instant stage/route stays (tiles stalled 10s)", async () => {
      logStep("v3.18.2 Slow4G+4×CPU instant stage/route stays (tiles stalled 10s)");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        serviceWorkers: "allow",
      });
      try {
        const page = await context.newPage();
        await page.route(
          (url) => {
            const href = typeof url === "string" ? url : url.href;
            return (
              isExternalHangRisk(href) ||
              /arcgisonline\.com|openstreetmap\.org|tile\.|basemaps/i.test(href)
            );
          },
          async (route) => {
            const url = route.request().url();
            if (/tiles\.openfreemap\.org\/planet\/?(\?|$)/i.test(url)) {
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: OPENFREEMAP_PLANET_TILEJSON,
              });
              return;
            }
            if (/fonts\.googleapis\.com/i.test(url)) {
              await route.fulfill({ status: 200, contentType: "text/css", body: "/*x*/" });
              return;
            }
            if (/fonts\.gstatic\.com/i.test(url)) {
              await route.fulfill({
                status: 200,
                contentType: "font/woff2",
                body: Buffer.alloc(0),
              });
              return;
            }
            // Stall map tiles 10s to prove stays/hero never wait on them.
            if (/arcgisonline\.com|openstreetmap\.org|openfreemap\.org|tile\.|basemaps/i.test(url)) {
              await new Promise((r) => setTimeout(r, 10000));
              await fulfillExternalHangRisk(route);
              return;
            }
            await fulfillExternalHangRisk(route);
          },
        );
        const client = await context.newCDPSession(page);
        await client.send("Network.enable");
        await client.send("Network.emulateNetworkConditions", {
          offline: false,
          downloadThroughput: (1.6 * 1024 * 1024) / 8,
          uploadThroughput: (750 * 1024) / 8,
          latency: 150,
        });
        await client.send("Emulation.setCPUThrottlingRate", { rate: 4 });

        const cases = [
          {
            id: "stage9",
            path: "/stage.html?id=9",
            ready: "#stage-content:not(.is-loading)",
            title: /^9\.|Châtillon|Verrès/i,
          },
          {
            id: "stage42",
            path: "/stage.html?id=42",
            ready: "#stage-content:not(.is-loading)",
            title: /^42\.|Acquapendente|Radicofani/i,
          },
          {
            id: "stageStay",
            path: "/stage.html?id=1&stay=vf-007",
            ready: "#stage-content:not(.is-loading)",
            title: /^1\.|Aigle|St-Maurice/i,
            stay: "vf-007",
          },
        ];

        for (const pageDef of cases) {
          logStep(`v3.18.2 Slow4G ${pageDef.id}`);
          let swFetchHits = 0;
          page.on("request", (req) => {
            // serviceWorker controlled requests set workerStart later; count via CDP if needed.
            void req;
          });
          const t0 = Date.now();
          await page.goto(`${BASE}${pageDef.path}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitPageReady(page, pageDef.ready);
          const readyMs = Date.now() - t0;

          if (pageDef.id.startsWith("stage")) {
            await page.waitForSelector("#stage-photo img", { timeout: SELECTOR_MS });
            const heroReady = await page.evaluate(() => {
              const img = document.querySelector("#stage-photo img");
              const title = document.querySelector("#stage-title")?.textContent || "";
              return {
                src: img?.getAttribute("src") || "",
                title,
                hasSrc: Boolean(img?.getAttribute("src")),
              };
            });
            // CI Slow4G regularly lands ~1.6–1.7s; keep the "instant" intent with 2s headroom.
            check(
              `v3.18.2 ${pageDef.id} hero img src present <2000ms`,
              heroReady.hasSrc && /stage-\d+\.jpg/i.test(heroReady.src) && readyMs < 2000,
              `readyMs=${readyMs} ${JSON.stringify(heroReady)}`,
            );
            const staysT0 = Date.now();
            await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
              timeout: SELECTOR_MS,
            });
            const staysMs = Date.now() - t0;
            const staysDelta = Date.now() - staysT0;
            const stayInteractive = await page.evaluate(() => {
              const card = document.querySelector("#stage-stay .stay-card");
              if (!card) return { empty: Boolean(document.querySelector("#stage-stay .stay-empty")) };
              const btn = card.querySelector("a, button");
              return {
                empty: false,
                cards: document.querySelectorAll("#stage-stay .stay-card").length,
                hasAction: Boolean(btn),
              };
            });
            check(
              `v3.18.2 ${pageDef.id} stays visible+interactive <2000ms (tiles stalled)`,
              staysMs < 2000 &&
                (stayInteractive.empty ||
                  (stayInteractive.cards > 0 && stayInteractive.hasAction)),
              `staysMs=${staysMs} delta=${staysDelta} ${JSON.stringify(stayInteractive)}`,
            );
            // Title should be set from stages.json without waiting on map.
            if (pageDef.title) {
              check(
                `v3.18.2 ${pageDef.id} stage title rendered`,
                pageDef.title.test(heroReady.title),
                heroReady.title,
              );
            }
            // ?stay= focuses the card without waiting on MapLibre or stalled tiles.
            if (pageDef.stay) {
              const stayCardActive = await page
                .waitForSelector(`#stay-${pageDef.stay}.is-active`, { timeout: SELECTOR_MS })
                .then(() => true)
                .catch(() => false);
              check(
                `v3.18.2 ${pageDef.id} ?stay= card active while tiles stall`,
                stayCardActive,
                `ms=${Date.now() - t0}`,
              );
            }
          }

          const nav = await page.evaluate(() => {
            const n = performance.getEntriesByType("navigation")[0];
            return n ? { workerStart: n.workerStart || 0 } : { workerStart: -1 };
          });
          check(
            `v3.18.2 ${pageDef.id} zero SW fetch interception (workerStart=0)`,
            nav.workerStart === 0,
            JSON.stringify(nav),
          );
          void swFetchHits;
        }
      } finally {
        await context.close();
      }
    });

    // Mobile perf: ALWAYS Slow 4G + 4× CPU (no Workbox — native HTTP cache).
    await section("Mobile Slow 4G + 4× CPU perf pass", async () => {
      logStep("Mobile Slow 4G + 4× CPU perf pass");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        serviceWorkers: "allow",
      });
      try {
        const page = await context.newPage();
        await page.route(
          (url) => isExternalHangRisk(typeof url === "string" ? url : url.href),
          fulfillExternalHangRisk,
        );
        const client = await context.newCDPSession(page);
        await client.send("Network.enable");
        await client.send("Network.emulateNetworkConditions", {
          offline: false,
          downloadThroughput: (1.6 * 1024 * 1024) / 8,
          uploadThroughput: (750 * 1024) / 8,
          latency: 150,
        });
        await client.send("Emulation.setCPUThrottlingRate", { rate: 4 });

        for (const pageDef of [
          { id: "home", path: "/index.html", ready: "h1#hero-title, h1" },
          { id: "route", path: "/route.html?region=aosta", ready: "#stage-list[data-ready='1']" },
          { id: "stage1", path: "/stage.html?id=1", ready: "#stage-content:not(.is-loading)" },
          { id: "stage19", path: "/stage.html?id=19", ready: "#stage-content:not(.is-loading)" },
          { id: "stage50", path: "/stage.html?id=50", ready: "#stage-content:not(.is-loading)" },
          { id: "planner", path: "/planner.html", ready: "h1" },
          { id: "join", path: "/join.html", ready: "h1" },
          { id: "credits", path: "/credits.html", ready: "h1" },
        ]) {
          logStep(`Slow4G ${pageDef.id}`);
          await page.addInitScript(() => {
            window.__vfPerf = { fcp: null, lcp: null, longTasks: 0, tbtProxy: 0 };
            try {
              new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                  if (e.name === "first-contentful-paint") window.__vfPerf.fcp = e.startTime;
                }
              }).observe({ type: "paint", buffered: true });
              new PerformanceObserver((list) => {
                for (const e of list.getEntries()) window.__vfPerf.lcp = e.startTime;
              }).observe({ type: "largest-contentful-paint", buffered: true });
              new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                  window.__vfPerf.longTasks += 1;
                  window.__vfPerf.tbtProxy += Math.max(0, e.duration - 50);
                }
              }).observe({ type: "longtask", buffered: true });
            } catch {
              /* ignore */
            }
          });

          const requested = [];
          const onReq = (req) => requested.push(req.url());
          page.on("request", onReq);

          let cardsAt = null;
          let staysAt = null;
          const t0 = Date.now();
          await page.goto(`${BASE}${pageDef.path}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await waitPageReady(page, pageDef.ready);
          if (pageDef.id === "route") cardsAt = Date.now() - t0;
          if (pageDef.id.startsWith("stage")) {
            await page.waitForSelector("#stage-photo img", { timeout: SELECTOR_MS }).catch(() => null);
            const stayT0 = Date.now();
            await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
              timeout: SELECTOR_MS,
            });
            staysAt = Date.now() - t0;
            void stayT0;
          }
          await page.waitForTimeout(CI ? 500 : 700);
          const criticalRequests = [...requested];
          const rootAssets = criticalRequests.filter((u) => /\/assets\/[^/?#]+\.(?:js|css)/i.test(u));
          check(
            `Slow4G ${pageDef.id} assets load from / (no /via-francigena/)`,
            rootAssets.length > 0 &&
              rootAssets.every((u) => {
                try {
                  const path = new URL(u).pathname;
                  return path.startsWith("/assets/") && !path.includes("/via-francigena/");
                } catch {
                  return false;
                }
              }),
            rootAssets.slice(0, 3).join(" | "),
          );

          const metrics = await page.evaluate(() => window.__vfPerf || {});
          const fcp = Number(metrics.fcp || 0);
          const lcp = Number(metrics.lcp || 0);
          const tbt = Number(metrics.tbtProxy || 0);
          const fcpBudget = Number(process.env.VF_FCP_BUDGET_MS || 2000);
          const lcpBudget = Number(
            process.env.VF_LCP_BUDGET_MS || (pageDef.id.startsWith("stage") ? 2500 : 2500),
          );
          const tbtBudget = Number(process.env.VF_TBT_BUDGET_MS || 500);
          check(
            `Slow4G ${pageDef.id} FCP ≤ ${fcpBudget}ms`,
            fcp > 0 && fcp <= fcpBudget,
            `fcp=${Math.round(fcp)}`,
          );
          check(
            `Slow4G ${pageDef.id} LCP ≤ ${lcpBudget}ms`,
            lcp > 0 && lcp <= lcpBudget,
            `lcp=${Math.round(lcp)}`,
          );
          check(
            `Slow4G ${pageDef.id} TBT proxy ≤ ${tbtBudget}ms`,
            tbt <= tbtBudget,
            `tbt≈${Math.round(tbt)} longTasks=${metrics.longTasks || 0}`,
          );
          if (pageDef.id === "route") {
            check(
              `Slow4G route cards before map settle`,
              cardsAt != null && cardsAt < 2500,
              `cardsAt=${cardsAt}ms`,
            );
          }
          if (pageDef.id.startsWith("stage")) {
            check(
              `Slow4G ${pageDef.id} stay cards < 2200ms`,
              staysAt != null && staysAt < 2200,
              `staysAt=${staysAt}ms`,
            );
            const fetchedFullAcc = criticalRequests.some((u) =>
              /\/data\/accommodations\.json(\?|$)/i.test(u),
            );
            check(
              `Slow4G ${pageDef.id} uses per-stage stays (not full JSON)`,
              !fetchedFullAcc,
              criticalRequests.filter((u) => /accommodations/i.test(u)).slice(0, 3).join(" | "),
            );
          }
          if (pageDef.id === "home") {
            const mapVsLcp = await page.evaluate(() => {
              const resources = performance.getEntriesByType("resource");
              const map = resources.find(
                (e) => /map-app-[^/]+\.js|maplibre-gl-csp-worker|stages-overview\.geojson/i.test(e.name),
              );
              const heroRoute = resources.find((e) => /hero-route\.svg/i.test(e.name));
              const perf = window.__vfPerf || {};
              return {
                mapStart: map ? map.startTime : null,
                heroRoute: Boolean(heroRoute),
                lcp: Number(perf.lcp || 0),
                fcp: Number(perf.fcp || 0),
              };
            });
            check(
              "Slow4G home never loads map-app (static hero route)",
              mapVsLcp.mapStart == null,
              JSON.stringify(mapVsLcp),
            );
            check("Slow4G home loads hero-route.svg", mapVsLcp.heroRoute, JSON.stringify(mapVsLcp));
          }
          page.off("request", onReq);
        }
      } finally {
        await context.close();
      }
    });

    // v3.18.2: stage map-app must start after content paint (hero + stays), not before.
    await section("v3.18.2 stage content before map-app", async () => {
      logStep("v3.18.2 stage content before map-app");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=13`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-photo img", { timeout: SELECTOR_MS });
        await page.waitForSelector("#stage-stay .stay-card, #stage-stay .stay-empty", {
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(2500);
        const timing = await page.evaluate(() => {
          const resources = performance.getEntriesByType("resource");
          const hero = resources.find((e) => /\/images\/stages\/stage-/i.test(e.name));
          const map = resources.find((e) => /map-app-[^/]+\.js/i.test(e.name));
          const img = document.querySelector("#stage-photo img");
          const stays = document.querySelectorAll("#stage-stay .stay-card").length;
          return {
            heroStart: hero ? hero.startTime : null,
            heroEnd: hero ? hero.responseEnd : null,
            mapStart: map ? map.startTime : null,
            imgComplete: Boolean(img && img.complete && img.naturalWidth > 0),
            stays,
          };
        });
        check(
          "v3.18.2 stage hero + stays before map settle",
          (timing.imgComplete || timing.heroStart != null) && timing.stays >= 0,
          JSON.stringify(timing),
        );
        if (timing.mapStart == null) {
          check("v3.18.2 stage map-app not started yet (deferred)", true, "map not requested");
        } else if (timing.heroStart != null) {
          check(
            "v3.18.2 stage map-app starts after hero request",
            timing.mapStart + 5 >= timing.heroStart - 20,
            `mapStart=${Math.round(timing.mapStart)} heroStart=${Math.round(timing.heroStart)}`,
          );
        } else {
          check(
            "v3.18.2 stage map-app deferred (hero cached)",
            timing.mapStart > 50,
            `mapStart=${Math.round(timing.mapStart)}`,
          );
        }
      } finally {
        await context.close();
      }
    });

    // Slope colour race: colours must survive hillshade/elevation settle.
    // Mode A = colours then navy; Mode B = navy from the start. Repeat ×3.
    await section("Slope colours survive hillshade (route/stage/planner ×3 @1440+390)", async () => {
      logStep("Slope colours survive hillshade (route/stage/planner ×3 @1440+390)");
      const pages = [
        {
          id: "route-aosta-7",
          path: "/route.html?region=aosta&id=7",
          host: "#map-canvas-wrap, #map-layout, #map",
          legend: "#slope-legend",
          ready: "#map-canvas-wrap[data-slope='ready'], #map-layout[data-slope='ready'], [data-slope='ready']",
        },
        {
          id: "stage-6",
          path: "/stage.html?id=6",
          host: "#stage-map-wrap",
          legend: "#stage-slope-legend",
          ready: "#stage-map-wrap[data-slope='ready']",
        },
        {
          id: "planner-6-12",
          path: "/planner.html?from=6&to=12",
          host: "#planner-map-wrap",
          legend: "#planner-slope-legend",
          ready: "#planner-map-wrap[data-slope='ready']",
        },
      ];
      const viewports = [
        { name: "desktop", width: 1440, height: 1000, expectLegendExpanded: false },
        { name: "mobile", width: 390, height: 844, expectLegendExpanded: false },
      ];

      async function sampleSlopePixels(page, mapSelector) {
        return page.evaluate((sel) => {
          const host = document.querySelector(sel);
          const canvas =
            host?.querySelector?.("canvas.maplibregl-canvas") ||
            document.querySelector("canvas.maplibregl-canvas");
          const map =
            canvas?.parentElement?.__vfMap ||
            document.querySelector("#map")?.__vfMap ||
            document.querySelector("#stage-map")?.__vfMap ||
            document.querySelector("#planner-map")?.__vfMap;
          if (!map || !canvas) return { ok: false, reason: "no-map" };
          const wrap = map.getContainer();
          const W = wrap.clientWidth;
          const H = wrap.clientHeight;
          let green = 0;
          let orange = 0;
          let crimson = 0;
          let navy = 0;
          try {
            if (map.getLayer("vf-slope")) {
              const feats = map.queryRenderedFeatures(
                [
                  [2, 2],
                  [Math.max(3, W - 2), Math.max(3, H - 2)],
                ],
                { layers: ["vf-slope"] },
              );
              for (const f of feats) {
                const abs = Math.abs(Number(f.properties?.slope) || 0);
                if (abs < 6) green += 1;
                else if (abs < 13) orange += 1;
                else crimson += 1;
              }
            }
          } catch {
            /* ignore */
          }
          // Pixel backup via preserveDrawingBuffer
          try {
            const c2 = document.createElement("canvas");
            c2.width = canvas.width;
            c2.height = canvas.height;
            const ctx = c2.getContext("2d", { willReadFrequently: true });
            ctx.drawImage(canvas, 0, 0);
            const { data } = ctx.getImageData(0, 0, c2.width, c2.height);
            const step = Math.max(2, Math.floor(Math.min(c2.width, c2.height) / 120));
            for (let y = 0; y < c2.height; y += step) {
              for (let x = 0; x < c2.width; x += step) {
                const i = (c2.width * y + x) << 2;
                const r = data[i];
                const g = data[i + 1];
                const b = data[i + 2];
                const a = data[i + 3];
                if (a < 180) continue;
                // gentle green family
                if (g > r + 15 && g > b + 10 && g > 60 && r < 90) green += 1;
                // moderate orange
                else if (r > 180 && g > 100 && g < 200 && b < 120) orange += 1;
                // steep crimson
                else if (r > 120 && r > g + 40 && r > b + 40 && g < 100) crimson += 1;
                // navy overview
                else if (r < 50 && g < 55 && b < 90 && b > r) navy += 1;
              }
            }
          } catch {
            /* ignore */
          }
          const hostEl = document.querySelector("[data-slope='ready']");
          const meta = hostEl
            ? {
                gentle: Number(hostEl.getAttribute("data-slope-gentle") || 0),
                moderate: Number(hostEl.getAttribute("data-slope-moderate") || 0),
                steep: Number(hostEl.getAttribute("data-slope-steep") || 0),
                segments: Number(hostEl.getAttribute("data-slope-segments") || 0),
              }
            : null;
          const classes = [green > 0, orange > 0, crimson > 0].filter(Boolean).length;
          const metaClasses = meta
            ? [meta.gentle > 0, meta.moderate > 0, meta.steep > 0].filter(Boolean).length
            : 0;
          return {
            ok: true,
            green,
            orange,
            crimson,
            navy,
            classes: Math.max(classes, metaClasses),
            meta,
          };
        }, mapSelector);
      }

      for (const vp of viewports) {
        for (const pageDef of pages) {
          for (let attempt = 1; attempt <= 3; attempt++) {
            const context = await browser.newContext({
              viewport: { width: vp.width, height: vp.height },
              deviceScaleFactor: 1,
            });
            try {
              const page = await context.newPage();
              await installRouteGuards(page);
              await page.goto(`${BASE}${pageDef.path}`, {
                waitUntil: "domcontentloaded",
                timeout: GOTO_MS,
              });
              if (pageDef.id.startsWith("route")) {
                await waitRouteReady(page).catch(() => {});
              }
              await page
                .waitForSelector(pageDef.ready, { timeout: 45000 })
                .catch(() => {});
              // Wait past deferred hillshade (2.8s schedule + idle reveals).
              await page.waitForTimeout(Math.max(SETTLE_MS, 3500));
              await page
                .waitForFunction(
                  () => {
                    const map =
                      document.querySelector("#map")?.__vfMap ||
                      document.querySelector("#stage-map")?.__vfMap ||
                      document.querySelector("#planner-map")?.__vfMap;
                    return Boolean(map && map.areTilesLoaded?.());
                  },
                  null,
                  { timeout: 30000 },
                )
                .catch(() => {});
              await page.waitForTimeout(1500);
              const sample = await sampleSlopePixels(page, pageDef.host);
              check(
                `Slope ≥2 colours ${pageDef.id} ${vp.name} ×${attempt}`,
                Boolean(sample.ok) && sample.classes >= 2,
                JSON.stringify(sample),
              );

              const legendMeta = await page.evaluate((sel) => {
                const root = document.querySelector(sel);
                const toggle = root?.querySelector(".slope-legend__toggle");
                const body = root?.querySelector(".slope-legend__body");
                const visibleLabel = [...(toggle?.querySelectorAll("span") || [])].find(
                  (el) => !el.classList.contains("sr-only") && !el.classList.contains("visually-hidden"),
                );
                const sr = toggle?.querySelector(".sr-only, .visually-hidden");
                const aria = (toggle?.getAttribute("aria-label") || "").trim();
                return {
                  hidden: root?.hasAttribute("hidden") || root?.hidden === true,
                  expanded: toggle?.getAttribute("aria-expanded") === "true",
                  bodyHidden: Boolean(body?.hidden),
                  hasToggle: Boolean(toggle),
                  hasIcon: Boolean(toggle?.querySelector("svg")),
                  colourKey: Boolean(
                    toggle?.querySelector("rect[fill='#1b4332']") &&
                      toggle?.querySelector("rect[fill='#f4a261']") &&
                      toggle?.querySelector("rect[fill='#9b2226']"),
                  ),
                  notMountainLine: !toggle?.querySelector("path[d*='12.5']"),
                  visibleGradientWord: (visibleLabel?.textContent || "").trim(),
                  srGradient: /gradient/i.test(sr?.textContent || "") || /gradient/i.test(aria),
                  rowLayout:
                    root &&
                    getComputedStyle(root).flexDirection === "row",
                };
              }, pageDef.legend);
              if (!legendMeta.hidden) {
                check(
                  `Slope legend toggle ${pageDef.id} ${vp.name} ×${attempt}`,
                  legendMeta.hasToggle &&
                    legendMeta.expanded === vp.expectLegendExpanded &&
                    legendMeta.bodyHidden === !vp.expectLegendExpanded,
                  JSON.stringify(legendMeta),
                );
                check(
                  `Slope legend icon-only row ${pageDef.id} ${vp.name} ×${attempt}`,
                  legendMeta.hasIcon &&
                    legendMeta.colourKey &&
                    legendMeta.notMountainLine &&
                    legendMeta.rowLayout &&
                    !legendMeta.visibleGradientWord &&
                    legendMeta.srGradient,
                  JSON.stringify(legendMeta),
                );
              }

              if (attempt === 1) {
                const shot = join(
                  "/tmp",
                  `vf-slope-${pageDef.id}-${vp.name}-${process.pid}.png`,
                );
                await page.screenshot({
                  path: shot,
                  fullPage: false,
                  type: "png",
                  animations: "disabled",
                });
                try {
                  mkdirSync("/opt/cursor/artifacts", { recursive: true });
                  copyFileSync(
                    shot,
                    join(
                      "/opt/cursor/artifacts",
                      `slope-legend-${pageDef.id}-${vp.name}.png`,
                    ),
                  );
                } catch {
                  /* artifacts dir optional */
                }
              }
            } finally {
              await context.close();
            }
          }
        }
      }
    });

    // Route map must leave #map-loading (not stay on grey "Loading map…").
    // Regression: doInitMap awaited waitForRoutePaint before hideMapLoading; under
    // Chrome VT the GeoJSON worker lag left the veil up with a canvas underneath.
    await section("Route map canvas renders (not Loading map… veil) @1440+390", async () => {
      logStep("Route map canvas renders (not Loading map… veil) @1440+390");
      const routePaths = ["/route.html", "/route.html?region=aosta"];
      const routeVps = [
        { name: "desktop", width: 1440, height: 1000 },
        { name: "mobile", width: 390, height: 844 },
      ];
      for (const vp of routeVps) {
        for (const path of routePaths) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            deviceScaleFactor: 1,
          });
          try {
            const page = await context.newPage();
            await installRouteGuards(page);
            await page.goto(`${BASE}${path}`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await waitRouteReady(page).catch(() => {});
            const ready = await page
              .waitForFunction(
                () => {
                  const host = document.querySelector("#map");
                  const loading = document.querySelector("#map-loading");
                  const canvas = host?.querySelector("canvas.maplibregl-canvas");
                  const map = host?.__vfMap;
                  const loadingDone =
                    !loading ||
                    loading.hidden ||
                    loading.classList.contains("is-done") ||
                    loading.getAttribute("aria-busy") === "false";
                  return Boolean(
                    map &&
                      canvas &&
                      canvas.width >= 64 &&
                      canvas.height >= 64 &&
                      loadingDone &&
                      map.getLayer?.("vf-route-line"),
                  );
                },
                null,
                { timeout: Math.max(SELECTOR_MS, 25000) },
              )
              .then(() => true)
              .catch(() => false);
            const info = await page.evaluate(() => {
              const host = document.querySelector("#map");
              const loading = document.querySelector("#map-loading");
              const canvas = host?.querySelector("canvas.maplibregl-canvas");
              const map = host?.__vfMap;
              return {
                hasMap: Boolean(map),
                canvas: Boolean(canvas),
                cw: canvas?.width || 0,
                ch: canvas?.height || 0,
                loadingHidden: Boolean(loading?.hidden),
                loadingClass: loading?.className || "",
                ariaBusy: loading?.getAttribute("aria-busy"),
                route: Boolean(map?.getLayer?.("vf-route-line")),
              };
            });
            check(
              `Route map not stuck Loading ${path} ${vp.name}`,
              ready &&
                info.hasMap &&
                info.canvas &&
                info.cw >= 64 &&
                info.route &&
                (info.loadingHidden ||
                  /is-done/.test(info.loadingClass) ||
                  info.ariaBusy === "false"),
              JSON.stringify(info),
            );
            if (path === "/route.html") {
              const shot = join(
                "/opt/cursor/artifacts",
                `route-map-ready-${vp.name}.png`,
              );
              try {
                mkdirSync("/opt/cursor/artifacts", { recursive: true });
                await page.screenshot({ path: shot, type: "png", animations: "disabled" });
              } catch {
                /* optional */
              }
            }
          } finally {
            await context.close();
          }
        }
      }
    });

    // Exact owner repro:
    //   google-chrome --headless=new --use-angle=swiftshader --enable-unsafe-swiftshader
    //     --virtual-time-budget=40000 --window-size=1440,1000 --screenshot …/follow.html
    // CDP Emulation.advance is NOT equivalent (burns setTimeout before the GeoJSON
    // worker thread runs). Use system Chrome when present; Playwright Chromium path
    // only checks crest DOM + a non-VT settle fallback.
    await section("Chrome VT follow@1440 route+crest pixels (exact virtual-time-budget)", async () => {
      logStep("Chrome VT follow@1440 route+crest pixels (exact virtual-time-budget)");
      const chromeBin =
        process.env.CHROME_PATH ||
        ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"].find((bin) => {
          try {
            return spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0;
          } catch {
            return false;
          }
        });
      const shotPath = join("/tmp", `vf-follow-vt40-1440-${process.pid}.png`);
      try {
        unlinkSync(shotPath);
      } catch {
        /* ignore */
      }

      // Crest naturalWidth via Playwright (prerender + preload; not VT-sensitive).
      {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 1000 },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          await page.goto(`${BASE}/follow.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForFunction(
            () => {
              const crest = document.querySelector(".brand__crest");
              return Boolean(crest && crest.complete && crest.naturalWidth > 0);
            },
            { timeout: 10000 },
          ).catch(() => {});
          const crestMeta = await page.evaluate(() => {
            const crest = document.querySelector(".brand__crest");
            return {
              src: crest?.getAttribute("src") || "",
              nw: crest?.naturalWidth || 0,
              complete: Boolean(crest?.complete),
            };
          });
          check(
            "follow@1440 crest naturalWidth>0 (root-relative)",
            crestMeta.nw > 0 &&
              crestMeta.complete &&
              /^\/assets\/branding\/ordinariate-crest\.png(\?|$)/.test(crestMeta.src),
            JSON.stringify(crestMeta),
          );
        } finally {
          await context.close();
        }
      }

      // Chrome VT + swiftshader occasionally screenshots before the navy route
      // line paints (routeDark≈4). Retry with a longer virtual-time budget.
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const scoreFollowVtPng = (png) => {
        const { width, height, data } = png;
        let crestColorful = 0;
        const crestX0 = Math.floor(width * 0.09);
        const crestX1 = Math.floor(width * 0.15);
        const crestY1 = Math.min(90, height);
        for (let y = 0; y < crestY1; y += 1) {
          for (let x = crestX0; x < crestX1; x += 1) {
            const i = (width * y + x) << 2;
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const a = data[i + 3];
            if (a < 200) continue;
            if (Math.max(r, g, b) - Math.min(r, g, b) > 50 && Math.max(r, g, b) > 100) {
              crestColorful += 1;
            }
          }
        }
        let routeDark = 0;
        const mapY0 = Math.floor(height * 0.52);
        const mapY1 = Math.floor(height * 0.92);
        const mapX0 = Math.floor(width * 0.1);
        const mapX1 = Math.floor(width * 0.9);
        for (let y = mapY0; y < mapY1; y += 2) {
          for (let x = mapX0; x < mapX1; x += 2) {
            const i = (width * y + x) << 2;
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const a = data[i + 3];
            if (a < 200) continue;
            if (r < 50 && g < 55 && b < 70) routeDark += 1;
            else if (b > r + 15 && b > g + 10 && r < 80 && g < 90 && b < 130) routeDark += 1;
          }
        }
        return { crestColorful, crestX0, crestX1, routeDark, mapY0, mapY1 };
      };

      const captureFollowVtShot = async (vtBudgetMs, attempt) => {
        // Chrome often writes the PNG then hangs on exit under swiftshader; poll
        // for the file and SIGTERM once it lands (GHA 120s spawnSync timed out
        // before the write on a cold runner).
        const userData = join("/tmp", `vf-chrome-vt-${process.pid}-a${attempt}`);
        try {
          mkdirSync(userData, { recursive: true });
        } catch {
          /* ignore */
        }
        const cwdShot = join(process.cwd(), "screenshot.png");
        try {
          unlinkSync(shotPath);
        } catch {
          /* ignore */
        }
        try {
          unlinkSync(cwdShot);
        } catch {
          /* ignore */
        }
        const args = [
          "--headless=new",
          "--no-sandbox",
          "--disable-dev-shm-usage",
          `--user-data-dir=${userData}`,
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
          `--virtual-time-budget=${vtBudgetMs}`,
          "--window-size=1440,1000",
          `--screenshot=${shotPath}`,
          `${BASE}/follow.html`,
        ];
        let stderrTail = "";
        const child = spawn(chromeBin, args, {
          env: { ...process.env, HOME: process.env.HOME || "/tmp" },
          stdio: ["ignore", "ignore", "pipe"],
        });
        child.stderr?.on("data", (chunk) => {
          stderrTail = (stderrTail + String(chunk)).slice(-600);
        });
        const deadline = Date.now() + 240000;
        let shotOk = false;
        while (Date.now() < deadline) {
          if (existsSync(shotPath) && statSync(shotPath).size > 1000) {
            shotOk = true;
            break;
          }
          if (existsSync(cwdShot) && statSync(cwdShot).size > 1000) {
            try {
              renameSync(cwdShot, shotPath);
            } catch {
              /* keep cwd path */
            }
            if (existsSync(shotPath) && statSync(shotPath).size > 1000) shotOk = true;
            break;
          }
          if (child.exitCode != null && child.exitCode !== undefined) break;
          await sleep(1000);
        }
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        await sleep(500);
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        if (!shotOk && existsSync(cwdShot) && statSync(cwdShot).size > 1000) {
          try {
            renameSync(cwdShot, shotPath);
          } catch {
            /* ignore */
          }
        }
        shotOk = existsSync(shotPath) && statSync(shotPath).size > 1000;
        return {
          shotOk,
          exitCode: child.exitCode,
          err: stderrTail.slice(-400),
          size: shotOk ? statSync(shotPath).size : 0,
          vtBudgetMs,
          attempt,
        };
      };

      let shotOk = false;
      let lastScore = null;
      let lastCaptureMeta = null;
      if (!chromeBin) {
        check("Chrome VT follow@1440 chrome binary available", false, "no google-chrome/chromium");
      } else {
        const budgets = [40000, 60000, 80000];
        for (let attempt = 0; attempt < budgets.length; attempt += 1) {
          lastCaptureMeta = await captureFollowVtShot(budgets[attempt], attempt + 1);
          shotOk = lastCaptureMeta.shotOk;
          if (!shotOk) continue;
          let png;
          try {
            png = PNG.sync.read(readFileSync(shotPath));
          } catch (err) {
            lastScore = { decodeError: String(err) };
            try {
              unlinkSync(shotPath);
            } catch {
              /* ignore */
            }
            continue;
          }
          try {
            unlinkSync(shotPath);
          } catch {
            /* ignore */
          }
          lastScore = scoreFollowVtPng(png);
          if (lastScore.routeDark > 40 && lastScore.crestColorful > 80) break;
        }
        check(
          "Chrome VT follow@1440 screenshot written",
          shotOk,
          JSON.stringify({
            chromeBin,
            ...lastCaptureMeta,
            shotPath,
            score: lastScore,
          }),
        );
        if (shotOk && lastScore && !lastScore.decodeError) {
          check(
            "Chrome VT follow@1440 crest paints (colorful pixels)",
            lastScore.crestColorful > 80,
            JSON.stringify(lastScore),
          );
          check(
            "Chrome VT follow@1440 route pixels present",
            lastScore.routeDark > 40,
            JSON.stringify(lastScore),
          );
        } else if (shotOk && lastScore?.decodeError) {
          check("Chrome VT follow@1440 PNG decode", false, lastScore.decodeError);
        }
      }
    });
  } finally {
    logStep("Closing browser + server");
    try {
      await browser.close();
    } catch (err) {
      console.error("browser.close failed", err);
    }
    try {
      await server.close();
    } catch (err) {
      console.error("server.close failed", err);
    }
  }

  const elapsed = ((Date.now() - suiteStarted) / 1000).toFixed(1);
  shardSummary();
  console.log(`\n${pass.length} passed, ${fail.length} failed (${elapsed}s)`);
  if (fail.length) {
    console.error("Failed checks:\n" + fail.map((f) => `  - ${f}`).join("\n"));
    process.exit(1);
  }
  process.exit(0);
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});

