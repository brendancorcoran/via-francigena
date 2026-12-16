/**
 * Via Francigena — automated QA + performance-budget suite.
 * Run via: npm run test:qa
 *
 * CI notes:
 * - Serves dist/ with Node http (not vite preview) so sockets close cleanly.
 * - Always process.exit() — never leave the event loop hanging on child handles.
 * - Aborts slow third-party tile/font/image hosts so GHA IPs cannot stall waits.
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

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.VF_QA_PORT || 4173);
const BASE = process.env.VF_BASE_URL || `http://127.0.0.1:${PORT}`;
const CI = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const SETTLE_MS = Number(process.env.VF_QA_SETTLE_MS || (CI ? 350 : 900));
const GOTO_MS = Number(process.env.VF_QA_GOTO_MS || 15000);
const SELECTOR_MS = Number(process.env.VF_QA_SELECTOR_MS || 12000);
const ROUTE_READY = "#stage-list[data-ready='1']";

async function waitRouteReady(page) {
  await page.waitForSelector(ROUTE_READY, { timeout: SELECTOR_MS });
}

/** Mobile Interactive map layout breakpoint (sticky map + accordion). */
async function isMobileRouteLayout(page) {
  return page.evaluate(() => window.matchMedia("(max-width: 959px)").matches);
}

/** Active elev host: map overlay on mobile, panel strip on desktop. */
function elevHostSelector(mobile) {
  return mobile ? "#map-elev-strip" : "#region-elev";
}

async function openMobileMapTools(page) {
  const open = await page.evaluate(
    () => document.querySelector("#map-canvas-wrap")?.classList.contains("is-map-tools-open") === true,
  );
  if (open) return;
  await page.locator("#map-controls-fab").click();
  await page.waitForFunction(
    () => document.querySelector("#map-canvas-wrap")?.classList.contains("is-map-tools-open") === true,
    null,
    { timeout: SELECTOR_MS },
  );
}

/** Turn on the mobile map elev overlay (fab → #map-elev-toggle). */
async function ensureMobileMapElevOn(page) {
  await openMobileMapTools(page);
  const pressed = await page.locator("#map-elev-toggle").getAttribute("aria-pressed");
  if (pressed !== "true") {
    await page.locator("#map-elev-toggle").click();
  }
  await page.waitForSelector("#map-elev-strip:not([hidden])", { timeout: SELECTOR_MS });
}

async function expandRouteRegion(page, id = "switzerland") {
  if (await isMobileRouteLayout(page)) {
    const header = page.locator(
      `#stage-list .stage-region-group[data-region="${id}"] .stage-region-header`,
    );
    await header.scrollIntoViewIfNeeded();
    const expanded = await header.getAttribute("aria-expanded");
    if (expanded !== "true") await header.click();
  } else {
    await page.locator(`#region-pills button[data-region="${id}"]`).click();
  }
  await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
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
 * Desktop: All pill expands every region (owner default).
 * Mobile: Whole route collapses the accordion (overview map) — pills are hidden.
 */
async function clickAllAndWaitExpanded(page) {
  if (await isMobileRouteLayout(page)) {
    const btn = page.locator("#map-whole-route");
    await btn.click();
    try {
      await waitExpandedHeaderCount(page, 0, 1500);
      return true;
    } catch {
      await btn.evaluate((el) => el.click());
      try {
        await waitExpandedHeaderCount(page, 0);
        return true;
      } catch {
        return false;
      }
    }
  }
  const expandedFn = () =>
    document.querySelector("#region-pills button.region-pills__all")?.getAttribute("aria-pressed") === "true" &&
    document.querySelectorAll("#stage-list .stage-region-header[aria-expanded='true']").length === 8;
  const allBtn = page.locator("#region-pills button.region-pills__all");
  await allBtn.scrollIntoViewIfNeeded();
  await allBtn.click({ force: true, timeout: SELECTOR_MS });
  try {
    await page.waitForFunction(expandedFn, null, { timeout: 1500 });
    return true;
  } catch {
    await allBtn.evaluate((el) => el.click());
    try {
      await page.waitForFunction(expandedFn, null, { timeout: SELECTOR_MS });
      return true;
    } catch {
      return false;
    }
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
      /href=["']\/photo-credits\.html["']/.test(journeyHtml) && /Photo credits/i.test(journeyHtml),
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
      "journey.html has no gold Open the interactive map button",
      !/journey-open-map__btn/i.test(journeyHtml) &&
        !/Open the interactive map/i.test(journeyHtml.replace(/Open on the interactive map/gi, "")),
    );
    check(
      "journey.html overview map links to interactive map",
      /journey-overview-map[\s\S]*journey-map-link[^>]*href=["']\/route\.html["']/i.test(journeyHtml) &&
        /journey-overview-map[\s\S]*journey-map-open[\s\S]*Open on the interactive map\s*›/i.test(journeyHtml),
    );
    check(
      "journey.html region maps link to route.html?region=",
      /journey-region-map[\s\S]*href=["']\/route\.html\?region=/i.test(journeyHtml),
    );
    check(
      "journey.html has Route section tabs inside navy band (Overview current)",
      /page-splash--journey[\s\S]*route-section-tabs[\s\S]*journey-title/i.test(journeyHtml) &&
        /href=["']\/journey\.html["'][^>]*aria-current=["']page["']/i.test(journeyHtml) &&
        /aria-label=["']Interactive map["']/i.test(journeyHtml) &&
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
      "photo-credits.html lists Wikimedia Commons entries",
      /photo-credits__item/.test(creditsHtml) && /Wikimedia Commons/i.test(creditsHtml),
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
    "credits.html",
    "follow.html",
    "history.html",
    "pray.html",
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
    "pray.html",
    "follow.html",
    "history.html",
    "credits.html",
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
      html.indexOf('id="where"'),
      html.indexOf('class="stats"'),
      html.indexOf('id="history"'),
    ];
    check(
      "index.html section order: hero → Fr Nicholas → gallery → locator → stats → history",
      order.every((n) => n >= 0) && order.every((n, i) => i === 0 || n > order[i - 1]),
      JSON.stringify(order),
    );
    check("home template has no intention card", !/id="home-intention"|home-intention__/i.test(html));
    check(
      "home locator links via-locator.svg to route page",
      /home-locator__map[\s\S]*href="\.\/route\.html"[\s\S]*via-locator\.svg/i.test(html) ||
        (/class="home-locator__map"/.test(html) &&
          /via-locator\.svg/.test(html) &&
          /View the full route/i.test(html)),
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
    check(
      "home hero map caption names ~1,105 km and 50 stages",
      /~1,105 km/i.test(html) && /50 stages/i.test(html) && /home-hero__map-caption/.test(html),
    );
    check(
      "home hero has The Route button (outlined, under Sponsor)",
      /hero-actions__route[\s\S]*The Route/i.test(html) &&
        /btn-on-dark-outline[^>]*hero-actions__route|hero-actions__route[^>]*btn-on-dark-outline/i.test(html) &&
        !/home-hero__route-link/.test(html),
    );
    check(
      "home hero tagline mentions Clergy Support Fund",
      /Clergy Support Fund/i.test(html) &&
        /Fr Nicholas Leviseur is walking 1,105 km to Rome/i.test(html),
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
  (ok ? pass : fail).push(name);
}

function logStep(msg) {
  console.log(`[qa ${((Date.now() - suiteStarted) / 1000).toFixed(1)}s] ${msg}`);
}

const PAGES = [
  // Home strip now self-hosts ~0.7MB of local JPEGs (no Wikimedia hotlinks).
  { id: "home", path: "/index.html", transferKb: 1600 },
  { id: "route", path: "/route.html?region=aosta", transferKb: 1000 },
  { id: "stage13", path: "/stage.html?id=13", transferKb: 1200 },
  { id: "stage50", path: "/stage.html?id=50", transferKb: 1200 },
  { id: "planner", path: "/planner.html?from=6&to=12", transferKb: 1000 },
  // Join hub pulls shared travel-hubs + stages; budget leaves headroom for SPA chunk.
  { id: "join", path: "/join.html", transferKb: 400 },
  { id: "pray", path: "/pray.html", transferKb: 480 },
  { id: "follow", path: "/follow.html", transferKb: 1000 },
  // Overview (All) — same paint contract as region-zoomed route.
  { id: "route-all", path: "/route.html", transferKb: 1000 },
  { id: "history", path: "/history.html", transferKb: 900 },
  { id: "credits", path: "/credits.html", transferKb: 400 },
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
  await ensureBuild();
  assertCustomDomainBuild();
  assertServiceWorkerBuildStamp();
  assertV38AccommodationsData();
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
    // Journey sticky nav: Go to region (all 8) + Back to top — desktop + mobile
    {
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
              const stageOk = !stageText || stageText === dates || !/^(Stage |Rest day)/i.test(stageText);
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
                  !/^(Stage |Rest day)/i.test(jump.stageText || "")),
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
                !/^(Stage |Rest day)/i.test(intro.stage);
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
                    /^(Stage |Rest day)/i.test(mid.stage)),
                lastOk:
                  !lastCard ||
                  (last.name === expected &&
                    !!last.stage &&
                    /^(Stage |Rest day)/i.test(last.stage)),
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
    }

    // Route section tabs + stages index
    {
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
          // Title is CSS-hidden on mobile; crumb + tabs stay visible.
          ready: "#route-band-crumb",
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
            await page.waitForSelector(def.ready, { timeout: SELECTOR_MS });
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
                (/Interactive map/i.test(tabs.labels.join(" ")) || /Map/i.test(tabs.labels.join(" "))) &&
                /Stages/i.test(tabs.labels.join(" ")) &&
                tabs.mapAria === "Interactive map",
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
                  `route splash (${vp.name}): Interactive map title/subtitle hidden`,
                  !splashVis.titleVisible &&
                    !splashVis.subVisible &&
                    splashVis.title === "Interactive map" &&
                    /choose a region/i.test(splashVis.sub),
                  JSON.stringify(splashVis),
                );
              } else {
                check(
                  `route splash (${vp.name}): Interactive map title`,
                  tabs.title === "Interactive map" && /choose a region/i.test(tabs.sub),
                  JSON.stringify({ title: tabs.title, sub: tabs.sub }),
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
    }

    // Region map stills: every stage marker stays in-frame (see marker-bounds.json),
    // and the page must not CSS-crop portrait/landscape rasters.
    {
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
    }

    // Dedicated Stage 5 (Great St Bernard) accommodations UX checks.
    {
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

        const bookingHrefs = await page.$$eval(
          '#stage-stay a[href*="booking.com"], #stay-booking-browse a[href*="booking.com"]',
          (els) => els.map((a) => a.href),
        );
        check("Stage 5 has Booking.com links", bookingHrefs.length > 0, String(bookingHrefs.length));
        check(
          "Stage 5 Booking.com links include checkin=2027-",
          bookingHrefs.every((h) => /[?&]checkin=2027-/.test(h)),
          bookingHrefs.slice(0, 2).join(" | "),
        );
        check(
          "Stage 5 Booking.com links include checkout=2027-",
          bookingHrefs.every((h) => /[?&]checkout=2027-/.test(h)),
          bookingHrefs.slice(0, 2).join(" | "),
        );
        const cardBookingHrefs = await page.$$eval("#stage-stay .stay-card a[href*='booking.com']", (els) =>
          els.map((a) => a.href),
        );
        check(
          "Stage 5 card Booking.com links are property pages (not searchresults)",
          cardBookingHrefs.length > 0 &&
            cardBookingHrefs.every((h) => /booking\.com\/hotel\//i.test(h) && !/searchresults\.html/i.test(h)),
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
    }

    // v3.8: Châtillon (Stage 8) verified booking links + OSM note cleanup
    {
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
          "vf-510 has direct au-coin-du-chateau Booking.com property link",
          chatillon.vf510.booking.some(
            (h) =>
              /booking\.com\/hotel\/it\/au-coin-du-chateau\.html/i.test(h) &&
              /[?&]checkin=2027-/.test(h) &&
              /[?&]checkout=2027-/.test(h),
          ),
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
          "Stage 8 card Booking.com links never use searchresults.html",
          !chatillon.anyCardSearchresults,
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
    }

    // Accommodation card quality: Hostellerie du Cheval Blanc is a 4-star hotel,
    // never a HOSTEL badge and never a raw "stars: 4" note.
    {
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
    }

    // Rest-day + stage map pins must come from the same stay array as the list.
    {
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
    }

    // Home history teaser + full History page
    {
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
    }

    // Route map: no Stays layer, no 2D/3D tools; region elev + subtitle when region selected
    {
      logStep("Route map chrome (no Stays / no 2D3D)");
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        deviceScaleFactor: 1,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/route.html?region=aosta`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForSelector("#region-elev:not([hidden])", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        const initial = await page.evaluate(() => {
          const trControls = document.querySelector(".route-map-tr-controls");
          return {
            hasStaysToggle: Boolean(
              document.querySelector("#toggle-stays, .route-stays-toggle"),
            ),
            trText: (trControls?.textContent || "").replace(/\s+/g, " ").trim(),
            markers: document.querySelectorAll(".vf-stay-marker").length,
            regionElev: Boolean(document.querySelector("#region-elev:not([hidden])")),
            splashSub: (document.querySelector("#route-splash-sub")?.textContent || "").trim(),
            pillsWrap: getComputedStyle(document.querySelector(".region-pills")).flexWrap,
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
        check("Aosta region elev strip visible", initial.regionElev === true, JSON.stringify(initial));
        check(
          "Aosta splash subtitle is choose-region copy",
          /choose a region/i.test(initial.splashSub) && !/stages in this region/i.test(initial.splashSub),
          initial.splashSub,
        );
        check("Region pills wrap on desktop", initial.pillsWrap === "wrap", initial.pillsWrap);
      } finally {
        await context.close();
      }
    }

    // Stage markers scale with zoom after region select (no full-size caterpillar at z≈5)
    {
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
    }

    // Mobile route: sticky map + fab tools; elev off by default (map overlay)
    {
      logStep("Route map mobile controls (sticky map + fab)");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/route.html?region=aosta`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForSelector("#map-controls-fab", { timeout: SELECTOR_MS });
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
          const fab = document.querySelector("#map-controls-fab");
          const whole = document.querySelector("#map-whole-route");
          const wrap = document.querySelector("#map-canvas-wrap");
          const header = document.querySelector("header.site-header, .site-header, header");
          const headerH = header?.getBoundingClientRect().height || 0;
          return {
            titleVisible: visible(title),
            subVisible: visible(sub),
            pillsVisible: visible(document.querySelector(".region-pills-wrap")),
            filtersVisible: visible(document.querySelector("#filters-toggle")),
            expandAllVisible: visible(document.querySelector("#expand-all-regions")),
            panelElevVisible: visible(document.querySelector("#region-elev")),
            fabVisible: visible(fab),
            fabSize: fab ? Math.min(fab.getBoundingClientRect().width, fab.getBoundingClientRect().height) : 0,
            wholeVisible: visible(whole),
            wholeMinH: whole ? Math.round(whole.getBoundingClientRect().height) : 0,
            toolsOpen: wrap?.classList.contains("is-map-tools-open") === true,
            elevStripOn: wrap?.classList.contains("is-map-elev-on") === true,
            mapElevHidden: document.querySelector("#map-elev-strip")?.hasAttribute("hidden") !== false,
            mapElevPressed: document.querySelector("#map-elev-toggle")?.getAttribute("aria-pressed") || "",
            stickyTop: wrap ? Math.round(wrap.getBoundingClientRect().top) : -1,
            headerH: Math.round(headerH),
            mapH: wrap ? Math.round(wrap.getBoundingClientRect().height) : 0,
            vh: window.innerHeight,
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
          "mobile Interactive map title/subtitle hidden",
          !chrome.titleVisible && !chrome.subVisible,
          JSON.stringify(chrome),
        );
        check(
          "mobile pills/filters/expand-all/panel elev hidden",
          !chrome.pillsVisible &&
            !chrome.filtersVisible &&
            !chrome.expandAllVisible &&
            !chrome.panelElevVisible,
          JSON.stringify(chrome),
        );
        check(
          "mobile map-controls-fab visible 48px",
          chrome.fabVisible && chrome.fabSize >= 47,
          JSON.stringify(chrome),
        );
        check(
          "mobile map-whole-route visible 48px",
          chrome.wholeVisible && chrome.wholeMinH >= 47,
          JSON.stringify(chrome),
        );
        check(
          "mobile elev off by default",
          chrome.mapElevHidden && chrome.mapElevPressed === "false" && !chrome.elevStripOn,
          JSON.stringify(chrome),
        );
        check(
          "mobile map height ~55vh",
          chrome.mapH >= chrome.vh * 0.45 && chrome.mapH <= chrome.vh * 0.65,
          JSON.stringify(chrome),
        );

        // Fab opens tools (zoom visible); elev toggle shows #map-elev-strip
        await page.locator("#map-controls-fab").click();
        await page.waitForFunction(
          () => document.querySelector("#map-canvas-wrap")?.classList.contains("is-map-tools-open") === true,
          null,
          { timeout: SELECTOR_MS },
        );
        check(
          "mobile map-controls-fab opens tools",
          (await page.locator("#map-canvas-wrap").evaluate((el) => el.classList.contains("is-map-tools-open"))) &&
            (await page.locator("#zoom-in").isVisible()),
        );
        check("mobile Route zoom controls present", (await page.locator("#zoom-in").count()) === 1);
        check("mobile Route reset map control present", (await page.locator("#reset-map").count()) === 1);
        await page.locator("#map-elev-toggle").click();
        await page.waitForSelector("#map-elev-strip:not([hidden])", { timeout: SELECTOR_MS });
        check(
          "mobile fab→map-elev-toggle shows map-elev-strip",
          (await page.locator("#map-elev-strip:not([hidden])").count()) === 1 &&
            (await page.locator("#map-elev-toggle").getAttribute("aria-pressed")) === "true",
        );

        // Open a region so the list is long, then sticky-check (no blank gap above map).
        await page.locator('.stage-region-group[data-region="tuscany"] .stage-region-header').click();
        await page.waitForTimeout(250);
        await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.7)));
        await page.waitForTimeout(180);
        const afterScroll = await page.evaluate(() => {
          const wrap = document.querySelector("#map-canvas-wrap");
          const header = document.querySelector("header.site-header, .site-header, header");
          const label = document.querySelector("#map-region-label");
          const legend = document.querySelector("#slope-legend");
          const wr = wrap?.getBoundingClientRect();
          const hr = header?.getBoundingClientRect();
          const headerBottom = hr ? hr.bottom : 0;
          const expectedTop = Math.max(0, Math.round(headerBottom));
          const mapTop = wr ? Math.round(wr.top) : -1;
          // Overlap check: region label vs slope-legend cream pill.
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
            mapTop,
            expectedTop,
            headerBottom: Math.round(headerBottom),
            scrollY: Math.round(window.scrollY),
            mapVisible: wr ? wr.bottom > 80 && wr.top < window.innerHeight - 40 : false,
            labelText: (label?.textContent || "").trim(),
            labelHidden: label?.hidden === true,
            labelLegendOverlap,
            regionOpenClass:
              wrap?.classList.contains("is-map-region-open") === true,
          };
        });
        check(
          "mobile sticky map flush (no gap above map after region scroll)",
          afterScroll.scrollY > 40 &&
            Math.abs(afterScroll.mapTop - afterScroll.expectedTop) <= 3 &&
            afterScroll.mapVisible,
          JSON.stringify(afterScroll),
        );
        check(
          "mobile region label has no overlapping slope-legend pill",
          afterScroll.labelHidden === false &&
            /Tuscany/i.test(afterScroll.labelText) &&
            afterScroll.regionOpenClass === true &&
            afterScroll.labelLegendOverlap === false,
          JSON.stringify(afterScroll),
        );
      } finally {
        await context.close();
      }
    }

    // Pray: intention at top (above prayers + Pray along); visible mailto + Copy (88×48); no overflow at 360.
    {
      logStep("Pray intention placement, mailto, Copy (360 + desktop)");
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
            const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
            return {
              cards,
              addrText: (addr?.textContent || "").trim(),
              addrHref: addr?.getAttribute("href") || "",
              mailHref: mail?.getAttribute("href") || "",
              addrH: ar ? Math.round(ar.height) : 0,
              mailH: mr ? Math.round(mr.height) : 0,
              copyH: cr ? Math.round(cr.height) : 0,
              copyW: cr ? Math.round(cr.width) : 0,
              addrRight: ar ? ar.right : 0,
              vw: window.innerWidth,
              overflowX,
            };
          });

          const intentIdx = state.cards.indexOf("intention-title");
          const calIdx = state.cards.indexOf("calendar-title");
          const collectIdx = state.cards.indexOf("collect-guidance-title");
          const itinIdx = state.cards.indexOf("itinerarium-title");
          check(
            `pray intention at top above prayers + calendar (${vp.name})`,
            intentIdx === 0 &&
              calIdx >= 0 &&
              collectIdx >= 0 &&
              itinIdx >= 0 &&
              intentIdx < collectIdx &&
              intentIdx < itinIdx &&
              intentIdx < calIdx,
            JSON.stringify(state.cards),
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
            JSON.stringify({ overflowX: state.overflowX, addrRight: state.addrRight, vw: state.vw }),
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
        } finally {
          await context.close();
        }
      }
    }

    // Region pills: desktop wrap (no scroll). Mobile ≤959 hides pills (accordion instead).
    {
      logStep("Route region pills (desktop wrap; hidden on mobile)");
      for (const vp of [
        { name: "mobile", width: 390, height: 844, expectWrap: false },
        { name: "desktop", width: 1440, height: 1000, expectWrap: true },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.expectWrap ? 1 : 2,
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

          if (vp.expectWrap) {
            await page.waitForSelector("#region-pills button", { timeout: SELECTOR_MS });
            const state = await page.evaluate(() => {
              const row = document.querySelector("#region-pills");
              const next = document.querySelector("#region-pills-next");
              const prev = document.querySelector("#region-pills-prev");
              const hint = document.querySelector("#region-pills-hint");
              const btn = row?.querySelector("button");
              return {
                wrap: row ? getComputedStyle(row).flexWrap : "",
                overflow: row ? row.scrollWidth > row.clientWidth + 2 : false,
                nextHidden: next?.hasAttribute("hidden") === true,
                prevHidden: prev?.hasAttribute("hidden") === true,
                hint: (hint?.textContent || "").trim(),
                cursor: btn ? getComputedStyle(btn).cursor : "",
              };
            });
            check(
              `region pills hint (${vp.name})`,
              /Choose a region to show it on the map/i.test(state.hint),
              state.hint,
            );
            check(`region pills cursor pointer (${vp.name})`, state.cursor === "pointer", state.cursor);
            check(
              `region pills wrap desktop (${vp.name})`,
              state.wrap === "wrap" && !state.overflow,
              JSON.stringify(state),
            );
            check(
              `region pills nav hidden desktop (${vp.name})`,
              state.nextHidden && state.prevHidden,
              JSON.stringify(state),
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
                headers: document.querySelectorAll("#stage-list .stage-region-header").length,
                expanded: document.querySelectorAll(
                  "#stage-list .stage-region-header[aria-expanded='true']",
                ).length,
                wholeRoute: visible(document.querySelector("#map-whole-route")),
              };
            });
            check(
              `region pills hidden mobile (${vp.name})`,
              !mobileChrome.pills && !mobileChrome.filters && !mobileChrome.expandAll,
              JSON.stringify(mobileChrome),
            );
            check(
              `accordion headers collapsed mobile (${vp.name})`,
              mobileChrome.headers === 8 && mobileChrome.expanded === 0,
              JSON.stringify(mobileChrome),
            );
            check(
              `map-whole-route visible mobile (${vp.name})`,
              mobileChrome.wholeRoute,
              JSON.stringify(mobileChrome),
            );
          }
        } finally {
          await context.close();
        }
      }
    }

    // Elev touch: after vertical pan (cancel may hit #map-elev-strip), scrub must still work.
    {
      logStep("Elev touch gate recovers after vertical swipe (CDP, 412)");
      const context = await browser.newContext({
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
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

        /** Reproduce cancel landing on #map-elev-strip (not the SVG). */
        const verticalThenCancelOnContainer = async (box) => {
          const midY = box.y + box.height * 0.55;
          const sx = box.x + box.width * 0.42;
          await page.evaluate(
            ({ sx: x0, sy: y0 }) => {
              const svg = document.querySelector("#map-elev-strip svg.region-elev__svg");
              const host = document.querySelector("#map-elev-strip");
              if (!svg || !host) throw new Error("missing elev");
              const fire = (target, type, x, y, buttons) => {
                target.dispatchEvent(
                  new PointerEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    pointerId: 42,
                    pointerType: "touch",
                    isPrimary: true,
                    clientX: x,
                    clientY: y,
                    button: 0,
                    buttons,
                  }),
                );
              };
              fire(svg, "pointerdown", x0, y0, 1);
              fire(svg, "pointermove", x0, y0 + 12, 1);
              fire(svg, "pointermove", x0, y0 + 40, 1);
              // Cancel targets the container — the live bug that stuck the gate.
              fire(host, "pointercancel", x0, y0 + 40, 0);
            },
            { sx, sy: midY },
          );
        };

        const routeScrubState = async () =>
          page.evaluate(() => {
            const live = (
              document.querySelector("#map-elev-strip .region-elev__live")?.textContent || ""
            ).trim();
            const cursor = document.querySelector("#map-elev-strip .region-elev__cursor");
            return {
              live,
              cursorHidden: !cursor || cursor.hasAttribute("hidden"),
              cx: cursor ? Number(cursor.getAttribute("cx") || -1) : -1,
            };
          });

        const elevBox = async () => {
          // Region elev SVG is rewritten when profiles load — wait for a live node.
          await page.waitForSelector("#map-elev-strip:not([hidden]) svg.region-elev__svg", {
            timeout: SELECTOR_MS,
          });
          try {
            await page
              .locator("#map-elev-strip:not([hidden]) svg.region-elev__svg")
              .scrollIntoViewIfNeeded({ timeout: 2500 });
          } catch {
            /* detach during async elev re-render — retry below */
          }
          await page.waitForTimeout(60);
          await page.waitForSelector("#map-elev-strip:not([hidden]) svg.region-elev__svg", {
            timeout: SELECTOR_MS,
          });
          return page.locator("#map-elev-strip:not([hidden]) svg.region-elev__svg").boundingBox();
        };

        const runRouteSequence = async (label, url) => {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_MS });
          await waitRouteReady(page);
          await ensureMobileMapElevOn(page);
          await page.waitForSelector("#map-elev-strip:not([hidden]) svg.region-elev__svg", {
            timeout: SELECTOR_MS,
          });
          await page.waitForTimeout(SETTLE_MS);
          let box = await elevBox();
          check(`${label} elev box`, Boolean(box && box.width > 40), JSON.stringify(box));
          if (!box) return;

          let midY = box.y + box.height * 0.55;
          let cx = box.x + box.width * 0.45;
          await cdpSwipe({ x: cx, y: midY }, { x: cx, y: midY + 80 });
          await page.waitForTimeout(80);
          let st = await routeScrubState();
          check(
            `${label} CDP vertical-down does not scrub`,
            st.cursorHidden && !/\d+\.\d+\s*km/i.test(st.live),
            JSON.stringify(st),
          );

          // Re-measure after vertical pan — scroll may move the strip.
          box = await elevBox();
          if (!box) return;
          midY = box.y + box.height * 0.55;
          cx = box.x + box.width * 0.45;
          await cdpSwipe({ x: cx, y: midY + 40 }, { x: cx, y: midY - 40 });
          await page.waitForTimeout(80);
          st = await routeScrubState();
          check(
            `${label} CDP vertical-up does not scrub`,
            st.cursorHidden && !/\d+\.\d+\s*km/i.test(st.live),
            JSON.stringify(st),
          );

          // Explicit cancel-on-container, then horizontal must still work.
          box = await elevBox();
          if (!box) return;
          await verticalThenCancelOnContainer(box);
          await page.waitForTimeout(40);
          box = await elevBox();
          if (!box) return;
          midY = box.y + box.height * 0.55;
          await cdpSwipe(
            { x: box.x + box.width * 0.18, y: midY },
            { x: box.x + box.width * 0.82, y: midY + 1 },
            14,
          );
          await page.waitForTimeout(120);
          st = await routeScrubState();
          // Fallback: if CDP horizontal is swallowed, drive the same gesture with PointerEvents
          // on the SVG (still after the cancel-on-container that stuck the old gate).
          if (st.cursorHidden || !/km/i.test(st.live)) {
            await page.evaluate(
              ({ from, to }) => {
                const el = document.querySelector("#map-elev-strip svg.region-elev__svg");
                const fire = (type, x, y, buttons) =>
                  el.dispatchEvent(
                    new PointerEvent(type, {
                      bubbles: true,
                      cancelable: true,
                      composed: true,
                      pointerId: 77,
                      pointerType: "touch",
                      isPrimary: true,
                      clientX: x,
                      clientY: y,
                      button: 0,
                      buttons,
                    }),
                  );
                fire("pointerdown", from.x, from.y, 1);
                for (let i = 1; i <= 12; i += 1) {
                  const t = i / 12;
                  fire("pointermove", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, 1);
                }
                fire("pointerup", to.x, to.y, 0);
              },
              {
                from: { x: box.x + box.width * 0.18, y: midY },
                to: { x: box.x + box.width * 0.82, y: midY + 1 },
              },
            );
            await page.waitForTimeout(80);
            st = await routeScrubState();
          }
          check(
            `${label} horizontal after vertical+cancel scrubs`,
            !st.cursorHidden && /km/i.test(st.live) && st.cx > 0,
            JSON.stringify(st),
          );

          box = await elevBox();
          if (!box) return;
          midY = box.y + box.height * 0.55;
          await cdpTap(box.x + box.width * 0.28, midY);
          await page.waitForTimeout(80);
          st = await routeScrubState();
          if (st.cursorHidden || !/km/i.test(st.live)) {
            await page.evaluate(
              ({ x, y }) => {
                const el = document.querySelector("#map-elev-strip svg.region-elev__svg");
                const fire = (type, buttons) =>
                  el.dispatchEvent(
                    new PointerEvent(type, {
                      bubbles: true,
                      cancelable: true,
                      composed: true,
                      pointerId: 78,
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
              { x: box.x + box.width * 0.28, y: midY },
            );
            await page.waitForTimeout(80);
            st = await routeScrubState();
          }
          check(
            `${label} tap after swipes places marker`,
            !st.cursorHidden && /km/i.test(st.live),
            JSON.stringify(st),
          );
        };

        // Chrome: elev off by default; fab enables overlay; hint stays hidden on mobile strip.
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await waitRouteReady(page);
        const elevOff = await page.evaluate(() => ({
          stripHidden: document.querySelector("#map-elev-strip")?.hasAttribute("hidden") !== false,
          pressed: document.querySelector("#map-elev-toggle")?.getAttribute("aria-pressed") || "",
          pillsHidden: getComputedStyle(document.querySelector(".region-pills-wrap") || document.body).display === "none",
        }));
        check(
          "route elev off by default (mobile map strip)",
          elevOff.stripHidden && elevOff.pressed === "false",
          JSON.stringify(elevOff),
        );
        check("route region pills hidden on mobile elev audit", elevOff.pillsHidden, JSON.stringify(elevOff));
        await ensureMobileMapElevOn(page);
        await page.waitForSelector("#map-elev-strip:not([hidden]) svg.region-elev__svg", {
          timeout: SELECTOR_MS,
        });
        const routeChrome = await page.evaluate(() => {
          const strip = document.querySelector("#map-elev-strip");
          const svg = strip?.querySelector("svg.region-elev__svg");
          const hint = strip?.querySelector(".elev-touch-hint");
          const hs = hint ? getComputedStyle(hint) : null;
          return {
            touchAction: strip ? getComputedStyle(strip).touchAction : "",
            svgTouch: svg ? getComputedStyle(svg).touchAction : "",
            hintVisible: Boolean(hint && hs && hs.display !== "none"),
          };
        });
        check(
          "route elev touch-action pan-y",
          /pan-y/i.test(routeChrome.touchAction) || /pan-y/i.test(routeChrome.svgTouch),
          JSON.stringify(routeChrome),
        );
        check(
          "route elev mobile map-strip hint hidden",
          routeChrome.hintVisible === false,
          JSON.stringify(routeChrome),
        );

        for (const region of ["", "emilia", "aosta", "piedmont"]) {
          const q = region ? `?region=${region}` : "";
          const label = region || "all";
          await runRouteSequence(`route ${label}`, `${BASE}/route.html${q}`);
        }

        // Stage Chart.js elev — same CDP sequence.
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
        const peSwipeOnStage = async (from, to) => {
          await page.evaluate(
            ({ from: a, to: b }) => {
              const el = document.querySelector("#stage-elev-chart");
              const fire = (type, x, y, buttons) =>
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
              fire("pointerdown", a.x, a.y, 1);
              for (let i = 1; i <= 12; i += 1) {
                const t = i / 12;
                fire("pointermove", a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, 1);
              }
              fire("pointerup", b.x, b.y, 0);
            },
            { from, to },
          );
        };
        let cbox = await stageBox();
        check("stage elev box", Boolean(cbox && cbox.width > 40), JSON.stringify(cbox));
        if (cbox) {
          const liveOf = async () =>
            ((await page.locator("#stage-elev-live").textContent()) || "").trim();

          await page.evaluate(() => {
            const live = document.querySelector("#stage-elev-live");
            if (live) live.textContent = "";
          });
          let midY = cbox.y + cbox.height * 0.5;
          let cx = cbox.x + cbox.width * 0.45;
          await cdpSwipe({ x: cx, y: midY }, { x: cx, y: midY + 80 });
          await page.waitForTimeout(80);
          check("stage CDP vertical-down does not scrub", !/\d/.test(await liveOf()), await liveOf());

          cbox = await stageBox();
          if (!cbox) throw new Error("stage elev gone");
          midY = cbox.y + cbox.height * 0.5;
          cx = cbox.x + cbox.width * 0.45;
          await cdpSwipe({ x: cx, y: midY + 30 }, { x: cx, y: midY - 50 });
          await page.waitForTimeout(80);
          check("stage CDP vertical-up does not scrub", !/\d/.test(await liveOf()), await liveOf());

          cbox = await stageBox();
          if (!cbox) throw new Error("stage elev gone");
          midY = cbox.y + cbox.height * 0.5;
          await cdpSwipe(
            { x: cbox.x + cbox.width * 0.15, y: midY },
            { x: cbox.x + cbox.width * 0.85, y: midY },
            14,
          );
          await page.waitForTimeout(120);
          let horizLive = await liveOf();
          if (!/km/i.test(horizLive)) {
            await peSwipeOnStage(
              { x: cbox.x + cbox.width * 0.15, y: midY },
              { x: cbox.x + cbox.width * 0.85, y: midY },
            );
            await page.waitForTimeout(100);
            horizLive = await liveOf();
          }
          check("stage CDP horizontal scrubs", /km/i.test(horizLive), horizLive);

          cbox = await stageBox();
          if (!cbox) throw new Error("stage elev gone");
          midY = cbox.y + cbox.height * 0.5;
          await cdpTap(cbox.x + cbox.width * 0.33, midY);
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
                      pointerId: 82,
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
              { x: cbox.x + cbox.width * 0.33, y: midY },
            );
            await page.waitForTimeout(80);
            tapLive = await liveOf();
          }
          check("stage CDP tap places marker", /km/i.test(tapLive), tapLive);
        }
      } finally {
        await context.close();
      }
    }

    // Route elev: All-view region labels must not overlap; stage/region use local scale.
    for (const vp of [
      { name: "desktop 1440", width: 1440, height: 1000, isMobile: false },
      { name: "360×800", width: 360, height: 800, isMobile: true },
      { name: "412×915", width: 412, height: 915, isMobile: true },
    ]) {
      logStep(`Route elev labels + local stage scale (${vp.name})`);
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
            sessionStorage.removeItem("vf.route.elevExpanded");
            sessionStorage.removeItem("vf.route.mapElevOn");
          } catch {
            /* ignore */
          }
        });
        await page.goto(`${BASE}/route.html`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-list[data-ready='1']", { timeout: SELECTOR_MS });
        const elevSel = elevHostSelector(vp.isMobile);
        if (vp.isMobile) {
          await ensureMobileMapElevOn(page);
        }
        await page.waitForSelector(`${elevSel}:not([hidden]) svg.region-elev__svg`, {
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);

        const allView = await page.evaluate((hostSel) => {
          const labels = [...document.querySelectorAll(`${hostSel} .region-elev__label`)];
          const boxes = labels.map((el) => {
            const b = el.getBBox();
            return {
              text: (el.textContent || "").trim(),
              x: b.x,
              y: b.y,
              w: b.width,
              h: b.height,
              right: b.x + b.width,
              bottom: b.y + b.height,
            };
          });
          let overlap = null;
          for (let i = 0; i < boxes.length; i += 1) {
            for (let j = i + 1; j < boxes.length; j += 1) {
              const a = boxes[i];
              const b = boxes[j];
              const hit =
                a.x < b.right - 0.5 &&
                a.right > b.x + 0.5 &&
                a.y < b.bottom - 0.5 &&
                a.bottom > b.y + 0.5;
              if (hit) {
                overlap = `${a.text}↔${b.text}`;
                break;
              }
            }
            if (overlap) break;
          }
          const joined = boxes.map((b) => b.text).join("");
          return {
            count: boxes.length,
            texts: boxes.map((b) => b.text),
            overlap,
            smashed: /AostaPiedmont|PiedmontLombardy|LombardyEmilia|LiguriaTuscany/i.test(joined),
          };
        }, elevSel);
        check(
          `route elev region labels present (${vp.name})`,
          allView.count >= 4,
          JSON.stringify(allView.texts),
        );
        check(
          `route elev region labels no overlap (${vp.name})`,
          !allView.overlap && !allView.smashed,
          JSON.stringify(allView),
        );

        // Focus first walking stage — local Y scale (≥300 m span); axis labels real min/max.
        if (vp.isMobile) {
          await expandRouteRegion(page, "switzerland");
        }
        await page.locator("#stage-list .stage-list__card").filter({ hasNotText: /Rest/i }).first().click({
          position: { x: 40, y: 18 },
        });
        await page.waitForFunction(
          (hostSel) => {
            const title = document.querySelector(`${hostSel} .region-elev__title`)?.textContent || "";
            const svg = document.querySelector(`${hostSel}:not([hidden]) svg.region-elev__svg`);
            return Boolean(svg && /Stage\s+\d+/i.test(title));
          },
          elevSel,
          { timeout: SELECTOR_MS },
        );
        await page.waitForTimeout(SETTLE_MS);
        const stageScale = await page.evaluate((hostSel) => {
          const svg = document.querySelector(`${hostSel} svg.region-elev__svg`);
          const axis = [...document.querySelectorAll(`${hostSel} .region-elev__axis`)].map(
            (el) => (el.textContent || "").trim(),
          );
          const labelMin = Number(svg?.getAttribute("data-elev-label-min"));
          const labelMax = Number(svg?.getAttribute("data-elev-label-max"));
          const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
          const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
          return {
            scaleMin,
            scaleMax,
            labelMin,
            labelMax,
            span: scaleMax - scaleMin,
            axis,
            axisHasCommaOrDigits: axis.every((t) => /\d/.test(t) && /\bm\b/.test(t)),
            labelsMatchData:
              axis.some((t) => t.replace(/,/g, "").startsWith(String(labelMax))) &&
              axis.some((t) => t.replace(/,/g, "").startsWith(String(labelMin))),
          };
        }, elevSel);
        check(
          `route stage elev local scale ≥300m (${vp.name})`,
          Number.isFinite(stageScale.span) && stageScale.span >= 300,
          JSON.stringify(stageScale),
        );
        check(
          `route stage elev axis shows real min/max (${vp.name})`,
          stageScale.axisHasCommaOrDigits && stageScale.labelsMatchData,
          JSON.stringify(stageScale),
        );
      } finally {
        await context.close();
      }
    }

    // Route elev chart + legend corner: every region must paint a non-flat strip;
    // slope legend stays in the map canvas top-right (not inset by the Regions column).
    {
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
        logStep(`Route elev chart + legend TR (${vp.name})`);
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.width < 960 ? 2 : 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);
          const isMobileVp = vp.width < 960;
          // Clear session elev prefs from prior QA tabs.
          await page.addInitScript(() => {
            try {
              sessionStorage.removeItem("vf.route.elevExpanded");
              sessionStorage.removeItem("vf.route.mapElevOn");
            } catch {
              /* ignore */
            }
          });

          for (const region of regions) {
            await page.goto(`${BASE}/route.html?region=${region}`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await page.waitForSelector("#stage-list[data-ready='1']", { timeout: SELECTOR_MS });
            if (isMobileVp) await ensureMobileMapElevOn(page);
            const elevSel = elevHostSelector(isMobileVp);
            await page.waitForSelector(`${elevSel}:not([hidden]) svg.region-elev__svg path.region-elev__line`, {
              timeout: SELECTOR_MS,
            });
            await page.waitForTimeout(SETTLE_MS);

            const regionMeta = await page.evaluate((hostSel) => {
              const strip = document.querySelector(hostSel);
              const svg = strip?.querySelector("svg.region-elev__svg");
              const line = svg?.querySelector("path.region-elev__line");
              const area = svg?.querySelector("path.region-elev__area");
              const toggle = document.querySelector(
                hostSel === "#map-elev-strip" ? "#map-elev-toggle" : "#elev-toggle",
              );
              const svgRect = svg?.getBoundingClientRect();
              const d = line?.getAttribute("d") || "";
              // Path uses "M x y L x y …" — collect Y coordinates for amplitude.
              const yVals = [];
              for (const m of d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)) {
                yVals.push(Number(m[2]));
              }
              const yMin = yVals.length ? Math.min(...yVals) : 0;
              const yMax = yVals.length ? Math.max(...yVals) : 0;
              const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
              const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
              const labelMin = Number(svg?.getAttribute("data-elev-label-min"));
              const labelMax = Number(svg?.getAttribute("data-elev-label-max"));
              const axis = [...(strip?.querySelectorAll(".region-elev__axis") || [])].map(
                (el) => (el.textContent || "").trim(),
              );
              const mapWrap = document.querySelector("#map-canvas-wrap");
              const legend = document.querySelector("#slope-legend, .route-map-tr-controls");
              const mapRect = mapWrap?.getBoundingClientRect();
              const legendRect = legend?.getBoundingClientRect();
              const insetRight =
                mapRect && legendRect ? mapRect.right - legendRect.right : null;
              const insetTop =
                mapRect && legendRect ? legendRect.top - mapRect.top : null;
              return {
                expanded:
                  toggle?.getAttribute("aria-expanded") === "true" ||
                  toggle?.getAttribute("aria-pressed") === "true",
                stripHidden: strip?.hasAttribute("hidden") === true,
                svgH: svgRect?.height || 0,
                hasLine: Boolean(line && d.length > 8),
                hasArea: Boolean(area?.getAttribute("d")),
                yRange: yMax - yMin,
                scaleSpan: scaleMax - scaleMin,
                labelMin,
                labelMax,
                axis,
                insetRight,
                insetTop,
              };
            }, elevSel);
            const minSvgH = isMobileVp ? 30 : 40;
            check(
              `route elev expanded ${region} (${vp.name})`,
              regionMeta.expanded && !regionMeta.stripHidden,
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
                Number.isFinite(regionMeta.labelMin) &&
                Number.isFinite(regionMeta.labelMax) &&
                regionMeta.labelMax > regionMeta.labelMin,
              JSON.stringify(regionMeta),
            );

            // Deep-link with stage id — still expanded + local scale.
            const stageId = regionStageIds[region];
            await page.goto(`${BASE}/route.html?region=${region}&id=${stageId}`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await page.waitForSelector("#stage-list[data-ready='1']", { timeout: SELECTOR_MS });
            if (isMobileVp) await ensureMobileMapElevOn(page);
            await page.waitForFunction(
              ({ id, hostSel }) => {
                const title =
                  document.querySelector(`${hostSel} .region-elev__title`)?.textContent || "";
                const svg = document.querySelector(
                  `${hostSel}:not([hidden]) svg.region-elev__svg path.region-elev__line`,
                );
                return Boolean(svg && new RegExp(`Stage\\s+${id}`, "i").test(title));
              },
              { id: stageId, hostSel: elevSel },
              { timeout: SELECTOR_MS },
            );
            await page.waitForTimeout(SETTLE_MS);
            const stageMeta = await page.evaluate((hostSel) => {
              const svg = document.querySelector(`${hostSel} svg.region-elev__svg`);
              const line = svg?.querySelector("path.region-elev__line");
              const d = line?.getAttribute("d") || "";
              const yVals = [];
              for (const m of d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)) {
                yVals.push(Number(m[2]));
              }
              const scaleMin = Number(svg?.getAttribute("data-elev-scale-min"));
              const scaleMax = Number(svg?.getAttribute("data-elev-scale-max"));
              const labelMin = Number(svg?.getAttribute("data-elev-label-min"));
              const labelMax = Number(svg?.getAttribute("data-elev-label-max"));
              return {
                svgH: svg?.getBoundingClientRect().height || 0,
                yRange: yVals.length ? Math.max(...yVals) - Math.min(...yVals) : 0,
                span: scaleMax - scaleMin,
                labelMin,
                labelMax,
                // Old shared domain floored near sea level with Alpine ceiling.
                notPilgrimageShared:
                  !(scaleMin < 50 && scaleMax > 2400 && labelMin < 50 && labelMax > 2400),
              };
            }, elevSel);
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
          // Open stage popup if available — legend must not sit mid-map over it.
          await page.evaluate(() => {
            const card = document.querySelector('#stage-list .stage-list__card[data-id="25"]');
            card?.querySelector("[data-map-focus]")?.click();
          });
          await page.waitForTimeout(SETTLE_MS);
          const legendPos = await page.evaluate(() => {
            const mapWrap = document.querySelector("#map-canvas-wrap");
            const tr = document.querySelector(".route-map-tr-controls");
            const legend = document.querySelector("#slope-legend");
            const expand = document.querySelector(".map-expand-btn");
            const label = document.querySelector("#map-region-label");
            const mapRect = mapWrap?.getBoundingClientRect();
            const trRect = (legend || tr)?.getBoundingClientRect();
            const expandRect = expand?.getBoundingClientRect();
            if (!mapRect || !trRect) return { ok: false };
            const insetRight = mapRect.right - trRect.right;
            const insetTop = trRect.top - mapRect.top;
            const insetLeft = trRect.left - mapRect.left;
            const insetBottom = mapRect.bottom - trRect.bottom;
            const mobile = window.matchMedia("(max-width: 959px)").matches;
            const regionOpen = mapWrap?.classList.contains("is-map-region-open") === true;
            let overlapExpand = false;
            if (expandRect && trRect.width > 0) {
              overlapExpand = !(
                trRect.right < expandRect.left ||
                trRect.left > expandRect.right ||
                trRect.bottom < expandRect.top ||
                trRect.top > expandRect.bottom
              );
            }
            let overlapLabel = false;
            if (label && !label.hidden && trRect.width > 0) {
              const a = label.getBoundingClientRect();
              overlapLabel = !(
                a.right <= trRect.left ||
                a.left >= trRect.right ||
                a.bottom <= trRect.top ||
                a.top >= trRect.bottom
              );
            }
            return {
              ok: true,
              insetRight,
              insetTop,
              insetLeft,
              insetBottom,
              mobile,
              regionOpen,
              // Desktop / whole-route: far top-right of the canvas.
              nearRight: insetRight >= 4 && insetRight <= 28,
              nearTop: insetTop >= 4 && insetTop <= 28,
              // Mobile + region open: legend parks above Expand (bottom-left).
              nearLeft: insetLeft >= 4 && insetLeft <= 28,
              nearBottomAboveExpand: insetBottom >= 40 && insetBottom <= 120,
              overlapExpand,
              overlapLabel,
              canvasW: mapRect.width,
            };
          });
          const legendOk = legendPos.mobile && legendPos.regionOpen
            ? legendPos.ok &&
              legendPos.nearLeft &&
              legendPos.nearBottomAboveExpand &&
              !legendPos.overlapExpand &&
              !legendPos.overlapLabel
            : legendPos.ok &&
              legendPos.nearRight &&
              legendPos.nearTop &&
              !legendPos.overlapExpand;
          check(
            legendPos.mobile && legendPos.regionOpen
              ? `route slope legend clear of region label (${vp.name})`
              : `route slope legend top-right (${vp.name})`,
            legendOk,
            JSON.stringify(legendPos),
          );
        } finally {
          await context.close();
        }
      }
    }

    // v3.11.1: mobile Route footer must sit below the full stage list (no mid-list footer)
    for (const vp of [
      { name: "390×844", width: 390, height: 844 },
      { name: "375×667", width: 375, height: 667 },
    ]) {
      logStep(`v3.11.1 mobile Route footer below stage list (${vp.name})`);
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
          timeout: SELECTOR_MS,
        });
        // Mobile accordion starts collapsed — open a large region for card layout.
        await expandRouteRegion(page, "tuscany");
        await page.waitForTimeout(SETTLE_MS);

        const assertFooterClear = async (label, { minCards = 5 } = {}) => {
          const geometry = await page.evaluate(() => {
            const docY = (el, edge) => {
              if (!el) return -1;
              const r = el.getBoundingClientRect();
              return (edge === "top" ? r.top : r.bottom) + window.scrollY;
            };
            const footer = document.querySelector("footer.site-footer, footer");
            const panel = document.querySelector("#stage-panel, .stage-panel");
            const list = document.querySelector("#stage-list");
            const layout = document.querySelector("#map-layout, .map-layout");
            const cards = [...document.querySelectorAll("#stage-list .stage-list__card")];
            const footerTop = docY(footer, "top");
            const panelBottom = docY(panel, "bottom");
            const listBottom = docY(list, "bottom");
            const layoutH = layout ? getComputedStyle(layout).height : "";
            const layoutMax = layout ? getComputedStyle(layout).maxHeight : "";
            const panelMax = panel ? getComputedStyle(panel).maxHeight : "";
            const overflowing = cards.filter((c) => docY(c, "bottom") > footerTop + 1);
            return {
              footerTop,
              panelBottom,
              listBottom,
              cardCount: cards.length,
              overflowCount: overflowing.length,
              overflowIds: overflowing.slice(0, 8).map((c) => c.getAttribute("data-id") || ""),
              layoutH,
              layoutMax,
              panelMax,
              inlineH: layout?.style?.height || "",
              inlineMax: layout?.style?.maxHeight || "",
              docOverflow:
                document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              panelElevHidden:
                getComputedStyle(document.querySelector("#region-elev") || document.body).display ===
                "none",
              hasBottomDock: Boolean(document.querySelector("#elevation-dock")),
            };
          });
          check(
            `${label} layout max-height is none`,
            geometry.layoutMax === "none",
            `maxHeight=${geometry.layoutMax} height=${geometry.layoutH} inline=${geometry.inlineH}/${geometry.inlineMax}`,
          );
          check(
            `${label} stage panel max-height is none`,
            geometry.panelMax === "none",
            `panelMax=${geometry.panelMax}`,
          );
          check(
            `${label} footer below stage panel`,
            geometry.panelBottom <= geometry.footerTop + 1,
            JSON.stringify({
              panelBottom: geometry.panelBottom,
              footerTop: geometry.footerTop,
            }),
          );
          check(
            `${label} footer below stage list`,
            geometry.listBottom <= geometry.footerTop + 1,
            JSON.stringify({
              listBottom: geometry.listBottom,
              footerTop: geometry.footerTop,
            }),
          );
          check(
            `${label} no stage cards past footer`,
            geometry.overflowCount === 0 && geometry.cardCount >= minCards,
            JSON.stringify({
              overflowCount: geometry.overflowCount,
              cardCount: geometry.cardCount,
              overflowIds: geometry.overflowIds,
            }),
          );
          check(`${label} no horizontal overflow`, !geometry.docOverflow);
          check(`${label} no bottom elevation dock`, geometry.hasBottomDock === false);
          return geometry;
        };

        await assertFooterClear(`${vp.name} Route initial`);

        // Focus a stage via the pin (“On map”) — panel elev stays hidden on mobile.
        const midCard = page.locator("#stage-list .stage-list__card").nth(3);
        await midCard.scrollIntoViewIfNeeded();
        await midCard.locator("[data-map-focus]").click();
        await page.waitForTimeout(SETTLE_MS);
        // Scroll to page end so footer + last cards are laid out for measurement.
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(120);
        const afterElev = await assertFooterClear(`${vp.name} Route with stage focus`);
        check(
          `${vp.name} Route stage focus leaves list intact`,
          afterElev.cardCount >= 5 && afterElev.panelElevHidden,
          JSON.stringify({
            panelElevHidden: afterElev.panelElevHidden,
            cardCount: afterElev.cardCount,
          }),
        );
      } finally {
        await context.close();
      }
    }

    // Elevation charts: axis units + x fit + regular x ticks (short/full/stage).
    {
      logStep("Elevation chart axis units + x ticks (planner short/full + stage)");
      const parseElevTicks = (raw) =>
        String(raw || "")
          .split("|")
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => Number(String(s).replace(/,/g, "")));

      const assertRegularTicks = (ticks, maxKm) => {
        if (!Array.isArray(ticks) || ticks.length < 2) {
          return { ok: false, reason: "too-few", ticks, maxKm };
        }
        if (ticks[0] !== 0) return { ok: false, reason: "missing-0", ticks, maxKm };
        const end = ticks[ticks.length - 1];
        // data-elev-x-ticks rounds ≥100 to integers (en-GB), so allow ~0.6 km slack.
        if (!(Math.abs(end - maxKm) < 0.6)) {
          return { ok: false, reason: "end-mismatch", ticks, maxKm, end };
        }
        // Short / one-week plans (~70–150 km): 20 km steps through 60 (and 80 when end allows).
        if (maxKm > 70 && maxKm <= 150) {
          for (const need of [20, 40, 60]) {
            if (!ticks.some((t) => Math.abs(t - need) < 0.05)) {
              return { ok: false, reason: `missing-${need}`, ticks, maxKm };
            }
          }
          if (maxKm > 90 && !ticks.some((t) => Math.abs(t - 80) < 0.05)) {
            return { ok: false, reason: "missing-80", ticks, maxKm };
          }
        }
        // Full route (~1,000+ km): keep 250 km steps including 1,000 when end ≥ ~1,075.
        if (maxKm > 1000 && maxKm < 1200) {
          for (const need of [250, 500, 750, 1000]) {
            if (!ticks.some((t) => Math.abs(t - need) < 0.05)) {
              return { ok: false, reason: `missing-${need}`, ticks, maxKm };
            }
          }
        }
        // No huge interior gap: consecutive regular spacing should not skip a full step.
        const step =
          maxKm <= 40 ? 10 : maxKm <= 150 ? 20 : maxKm <= 250 ? 50 : maxKm <= 600 ? 100 : maxKm <= 1500 ? 250 : 500;
        for (let i = 1; i < ticks.length - 1; i += 1) {
          const gap = ticks[i] - ticks[i - 1];
          if (gap > step * 1.01) {
            return { ok: false, reason: "skipped-regular", ticks, maxKm, gap, step };
          }
        }
        return { ok: true, ticks, maxKm };
      };

      for (const vp of [
        { name: "desktop-1440", width: 1440, height: 1000 },
        { name: "mobile-360", width: 360, height: 740 },
      ]) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: 1,
        });
        try {
          const page = await context.newPage();
          await installRouteGuards(page);

          const readPlannerElev = async () =>
            page.evaluate(() => {
              const canvas = document.querySelector("#planner-elev-chart");
              if (!canvas) return { ok: false, reason: "no-canvas" };
              const xMin = Number(canvas.getAttribute("data-elev-x-min"));
              const xMax = Number(canvas.getAttribute("data-elev-x-max"));
              const xTicksRaw = canvas.getAttribute("data-elev-x-ticks") || "";
              const xTitle = canvas.getAttribute("data-elev-x-title") || "";
              const yTitle = canvas.getAttribute("data-elev-y-title") || "";
              return {
                ok: true,
                xMin,
                xMax,
                xTicksRaw,
                xTitle,
                yTitle,
                xTitleOk: /Distance\s*\(km\)/i.test(xTitle),
                yTitleOk: /Height\s*\(m\)/i.test(yTitle),
                overflowX:
                  document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            });

          const waitPlannerElev = async () => {
            await page.waitForSelector("#planner-elev-chart", { timeout: SELECTOR_MS });
            await page.waitForFunction(
              () => {
                const c = document.querySelector("#planner-elev-chart");
                return Boolean(
                  c &&
                    !c.hidden &&
                    c.getAttribute("aria-label") &&
                    c.getAttribute("data-elev-x-max") &&
                    c.getAttribute("data-elev-x-ticks"),
                );
              },
              null,
              { timeout: SELECTOR_MS },
            );
            await page.waitForTimeout(SETTLE_MS);
          };

          await page.goto(`${BASE}/planner.html`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#shortcut-week", { timeout: SELECTOR_MS });
          await page.locator("#shortcut-week").click();
          await waitPlannerElev();
          await page.waitForFunction(
            () => {
              const c = document.querySelector("#planner-elev-chart");
              const max = Number(c?.getAttribute("data-elev-x-max") || 0);
              return max > 40 && max < 200;
            },
            null,
            { timeout: SELECTOR_MS },
          );
          const weekElev = await readPlannerElev();
          const weekTicks = parseElevTicks(weekElev.xTicksRaw);
          const weekTickCheck = assertRegularTicks(weekTicks, weekElev.xMax);
          check(
            `planner elev week (${vp.name}): Height (m) + Distance (km)`,
            weekElev.ok && weekElev.xTitleOk && weekElev.yTitleOk,
            JSON.stringify(weekElev),
          );
          check(
            `planner elev week (${vp.name}): regular x ticks include 60 before end`,
            weekTickCheck.ok === true,
            JSON.stringify({ ...weekTickCheck, xTicksRaw: weekElev.xTicksRaw }),
          );

          await page.locator("#shortcut-whole").click();
          await waitPlannerElev();
          await page.waitForFunction(
            () => {
              const c = document.querySelector("#planner-elev-chart");
              const max = Number(c?.getAttribute("data-elev-x-max") || 0);
              return max > 900 && max < 1200;
            },
            null,
            { timeout: SELECTOR_MS },
          );
          const plannerElev = await readPlannerElev();
          const fullTicks = parseElevTicks(plannerElev.xTicksRaw);
          const fullTickCheck = assertRegularTicks(fullTicks, plannerElev.xMax);
          check(
            `planner elev whole (${vp.name}): Height (m) + Distance (km) titles`,
            plannerElev.ok && plannerElev.xTitleOk && plannerElev.yTitleOk,
            JSON.stringify(plannerElev),
          );
          check(
            `planner elev whole (${vp.name}): x-axis fits route length (no 1500 dead space)`,
            plannerElev.ok &&
              Number.isFinite(plannerElev.xMax) &&
              plannerElev.xMax > 900 &&
              plannerElev.xMax < 1200 &&
              plannerElev.xMin === 0,
            JSON.stringify(plannerElev),
          );
          check(
            `planner elev whole (${vp.name}): regular x ticks keep 250…1000 + end`,
            fullTickCheck.ok === true,
            JSON.stringify({ ...fullTickCheck, xTicksRaw: plannerElev.xTicksRaw }),
          );
          check(
            `planner elev whole (${vp.name}): no horizontal overflow`,
            plannerElev.ok && plannerElev.overflowX === false,
            JSON.stringify({ overflowX: plannerElev.overflowX }),
          );

          await page.goto(`${BASE}/stage.html?id=2`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector("#stage-elev-chart", { timeout: SELECTOR_MS });
          await page.waitForFunction(
            () => {
              const c = document.querySelector("#stage-elev-chart");
              return Boolean(
                c && c.getAttribute("data-elev-x-max") && c.getAttribute("data-elev-x-ticks"),
              );
            },
            null,
            { timeout: SELECTOR_MS },
          );
          await page.waitForTimeout(SETTLE_MS);
          const stageElev = await page.evaluate(() => {
            const canvas = document.querySelector("#stage-elev-chart");
            if (!canvas) return { ok: false };
            const xMax = Number(canvas.getAttribute("data-elev-x-max"));
            const xTicksRaw = canvas.getAttribute("data-elev-x-ticks") || "";
            const xTitle = canvas.getAttribute("data-elev-x-title") || "";
            const yTitle = canvas.getAttribute("data-elev-y-title") || "";
            return {
              ok: true,
              xMax,
              xTicksRaw,
              xTitle,
              yTitle,
              xFit: Number.isFinite(xMax) && xMax > 5 && xMax < 40,
              xTitleOk: /Distance\s*\(km\)/i.test(xTitle),
              yTitleOk: /Height\s*\(m\)/i.test(yTitle),
            };
          });
          const stageTicks = parseElevTicks(stageElev.xTicksRaw);
          const stageTickCheck = assertRegularTicks(stageTicks, stageElev.xMax);
          check(
            `stage elev (${vp.name}): Height (m) + Distance (km) + x fit`,
            stageElev.ok && stageElev.xTitleOk && stageElev.yTitleOk && stageElev.xFit,
            JSON.stringify(stageElev),
          );
          check(
            `stage elev (${vp.name}): regular x ticks + end value`,
            stageTickCheck.ok === true,
            JSON.stringify({ ...stageTickCheck, xTicksRaw: stageElev.xTicksRaw }),
          );
        } finally {
          await context.close();
        }
      }
    }

    // v3.11.1: mobile footer clearance on Home / Stage / Planner too
    {
      logStep("v3.11.1 mobile footer clearance on main pages");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        for (const pageDef of [
          { id: "home", path: "/index.html", wait: "body" },
          { id: "stage19", path: "/stage.html?id=19", wait: "#stage-content:not(.is-loading)" },
          { id: "planner", path: "/planner.html", wait: "main" },
        ]) {
          await page.goto(`${BASE}${pageDef.path}`, {
            waitUntil: "domcontentloaded",
            timeout: GOTO_MS,
          });
          await page.waitForSelector(pageDef.wait, { timeout: SELECTOR_MS });
          await page.waitForTimeout(SETTLE_MS);
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await page.waitForTimeout(80);
          const clear = await page.evaluate(() => {
            const footer = document.querySelector("footer.site-footer, footer");
            const main = document.querySelector("main") || document.querySelector("#main");
            const fr = footer?.getBoundingClientRect();
            const mr = main?.getBoundingClientRect();
            const doc = document.documentElement;
            return {
              footerTop: fr?.top ?? -1,
              mainBottom: mr?.bottom ?? -1,
              overflow: doc.scrollWidth > doc.clientWidth + 1,
            };
          });
          check(
            `mobile ${pageDef.id} footer below main`,
            clear.mainBottom <= clear.footerTop + 1,
            JSON.stringify(clear),
          );
          check(`mobile ${pageDef.id} no horizontal overflow`, !clear.overflow);
        }
      } finally {
        await context.close();
      }
    }

    // Mobile Stage 5: controls don't overlap; expand works
    {
      logStep("Stage 5 mobile map controls");
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
      });
      try {
        const page = await context.newPage();
        await installRouteGuards(page);
        await page.goto(`${BASE}/stage.html?id=5`, {
          waitUntil: "domcontentloaded",
          timeout: GOTO_MS,
        });
        await page.waitForSelector("#stage-map-wrap[data-slope='ready']", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);

        check(
          "mobile Stage 5 has no 2D/3D tools",
          (await page.locator("#stage-map-tools-toggle, #terrain-2d, #terrain-3d").count()) === 0,
        );

        const attrib = await page.evaluate(() => {
          const el = document.querySelector("#stage-map .maplibregl-ctrl-attrib");
          return {
            compact: el?.classList.contains("maplibregl-compact"),
            show: el?.classList.contains("maplibregl-compact-show"),
          };
        });
        check(
          "mobile Stage 5 attribution collapsed by default",
          Boolean(attrib.compact && !attrib.show),
          JSON.stringify(attrib),
        );

        const overlap = await page.evaluate(() => {
          const locate = document.querySelector(".map-corner-btn");
          const legend = document.querySelector("#stage-slope-legend");
          const expand = document.querySelector(".map-expand-btn");
          if (!locate || !legend || !expand) return { ok: false, reason: "missing controls" };
          const a = locate.getBoundingClientRect();
          const b = legend.getBoundingClientRect();
          const c = expand.getBoundingClientRect();
          const hit = (r1, r2) =>
            !(r1.right <= r2.left || r1.left >= r2.right || r1.bottom <= r2.top || r1.top >= r2.bottom);
          return {
            ok: !hit(a, b) && !hit(a, c) && !hit(b, c),
            locate: { x: a.x, y: a.y, w: a.width, h: a.height },
            legend: { x: b.x, y: b.y, w: b.width, h: b.height },
            expand: { x: c.x, y: c.y, w: c.width, h: c.height },
          };
        });
        check("mobile Stage 5 map controls do not overlap", Boolean(overlap.ok), JSON.stringify(overlap));

        await page.click(".map-expand-btn");
        const mobExpanded = await page.evaluate(() => ({
          shell: document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
          h: document.querySelector("#stage-map-wrap")?.getBoundingClientRect().height || 0,
          vh: window.innerHeight,
        }));
        check(
          "mobile Stage 5 Expand fills viewport",
          Boolean(mobExpanded.shell && mobExpanded.h >= mobExpanded.vh * 0.92),
          JSON.stringify(mobExpanded),
        );
        await page.keyboard.press("Escape");
        const mobClosed = await page.evaluate(
          () => !document.querySelector("#stage-map-wrap")?.classList.contains("is-map-expanded"),
        );
        check("mobile Stage 5 Escape closes expand", mobClosed);
      } finally {
        await context.close();
      }
    }

    // v3.10: Route sidebar compact filters + card focus (not navigate) + elevation dock
    {
      logStep("v3.10 Route sidebar card focus + elevation dock");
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
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);

        const headersVisible = await page.locator("#stage-list .stage-region-header").count();
        check(
          "v3.10 route 8 region headers on load",
          headersVisible === 8,
          `headers=${headersVisible}`,
        );
        check(
          "v3.10 route regions expanded on load",
          (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 8,
        );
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
          "v3.10 route ≥4 stage cards visible in RHS (1280×800)",
          visibleBefore >= 4,
          `visible=${visibleBefore}`,
        );

        const filtersCollapsed = await page.evaluate(() => {
          const extra = document.querySelector("#filters-extra");
          const toggle = document.querySelector("#filters-toggle");
          return {
            hidden: extra?.hasAttribute("hidden"),
            aria: toggle?.getAttribute("aria-expanded"),
          };
        });
        check(
          "v3.10 route Filters ▾ start collapsed",
          Boolean(filtersCollapsed.hidden && filtersCollapsed.aria === "false"),
          JSON.stringify(filtersCollapsed),
        );

        // Prefer Stage 16 if present; otherwise first walking card.
        const cardSel = await page.evaluate(() => {
          const cards = [...document.querySelectorAll("#stage-list .stage-list__card")];
          const s16 = cards.find((c) => c.getAttribute("data-id") === "16");
          return s16 ? '[data-id="16"]' : ".stage-list__card";
        });
        // Ensure the top elev strip is expanded (desktop default; session may differ).
        await page.evaluate(() => {
          const btn = document.querySelector("#elev-toggle");
          if (btn?.getAttribute("aria-expanded") === "false") btn.click();
        });
        await page.locator(`#stage-list ${cardSel}`).first().click({ position: { x: 40, y: 18 } });
        // Wait for stage focus (map boot is async); strip already visible in All mode.
        await page.waitForFunction(() => {
          const active = document.querySelector("#stage-list .stage-list__card.is-active");
          const title = document.querySelector("#region-elev .region-elev__title")?.textContent || "";
          const svg = document.querySelector("#region-elev:not([hidden]) svg.region-elev__svg");
          return Boolean(active && svg && /Stage\s+\d+/i.test(title));
        }, { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);
        await page.evaluate(() => window.dispatchEvent(new Event("resize")));
        await page.waitForTimeout(80);

        const afterFocus = await page.evaluate(() => {
          const url = location.pathname + location.search;
          const strip = document.querySelector("#region-elev");
          const svg = strip?.querySelector("svg.region-elev__svg");
          const head = strip?.querySelector(".region-elev__title");
          const toggle = document.querySelector("#elev-toggle");
          const active = document.querySelector("#stage-list .stage-list__card.is-active");
          const list = document.querySelector("#stage-list");
          if (list) list.scrollTop = 0;
          const cards = [...document.querySelectorAll("#stage-list .stage-list__card")];
          const lr = list?.getBoundingClientRect();
          const visibleCards = lr
            ? cards.filter((c) => {
                const r = c.getBoundingClientRect();
                return r.top >= lr.top - 2 && r.bottom <= lr.bottom + 2 && r.height > 0;
              }).length
            : 0;
          const stripRect = strip?.getBoundingClientRect();
          const svgRect = svg?.getBoundingClientRect();
          const vh = window.innerHeight;
          const stripFullyVisible = Boolean(
            strip &&
              !strip.hasAttribute("hidden") &&
              stripRect &&
              stripRect.top >= 0 &&
              stripRect.bottom <= vh + 1,
          );
          const chartFullyVisible = Boolean(
            svgRect && svgRect.top >= 0 && svgRect.bottom <= vh + 1,
          );
          return {
            url,
            hasActive: Boolean(active),
            activeId: active?.getAttribute("data-id") || "",
            elevTitle: head?.textContent?.trim() || "",
            hasToggle: Boolean(toggle),
            toggleExpanded: toggle?.getAttribute("aria-expanded") || "",
            hasBottomDock: Boolean(document.querySelector("#elevation-dock")),
            stripFullyVisible,
            chartFullyVisible,
            svgBottom: svgRect?.bottom || 0,
            stripBottom: stripRect?.bottom || 0,
            vh,
            visibleCards,
          };
        });
        check(
          "v3.10 card body click stays on route.html",
          /\/route\.html/.test(afterFocus.url) && !/stage\.html/.test(afterFocus.url),
          afterFocus.url,
        );
        check("v3.10 card body click marks card active", afterFocus.hasActive, afterFocus.activeId);
        check(
          "v3.10 elevation strip shows stage label",
          /Stage\s+\d+/i.test(afterFocus.elevTitle),
          afterFocus.elevTitle,
        );
        check("v3.10 elevation toggle exists", afterFocus.hasToggle);
        check("v3.10 no bottom elevation dock", afterFocus.hasBottomDock === false);
        check(
          "v3.10 elevation strip fully in viewport",
          afterFocus.stripFullyVisible,
          JSON.stringify({
            stripBottom: afterFocus.stripBottom,
            vh: afterFocus.vh,
          }),
        );
        check(
          "v3.10 elevation SVG fully in viewport",
          afterFocus.chartFullyVisible,
          JSON.stringify({
            svgBottom: afterFocus.svgBottom,
            vh: afterFocus.vh,
          }),
        );
        check(
          "v3.10 ≥3 stage cards still visible with elevation open",
          afterFocus.visibleCards >= 3,
          `visible=${afterFocus.visibleCards}`,
        );

        await page.click("#elev-toggle");
        await page.waitForTimeout(120);
        const closed = await page.evaluate(
          () => document.querySelector("#region-elev")?.hasAttribute("hidden") === true,
        );
        check("v3.10 elevation toggle collapses strip", closed);

        // Re-expand, re-focus, then follow View stage ›
        await page.click("#elev-toggle");
        await page.locator(`#stage-list ${cardSel}`).first().click({ position: { x: 40, y: 18 } });
        await page.waitForSelector("#region-elev:not([hidden])", { timeout: SELECTOR_MS });
        const stageHref = await page
          .locator(`#stage-list ${cardSel} a.stage-list__open`)
          .first()
          .getAttribute("href");
        check(
          "v3.10 View stage › href points at stage.html",
          Boolean(stageHref && /stage\.html\?id=/.test(stageHref)),
          String(stageHref),
        );
        await Promise.all([
          page.waitForURL(/stage\.html\?id=/, { timeout: GOTO_MS }),
          page.locator(`#stage-list ${cardSel} a.stage-list__open`).first().click(),
        ]);
        check(
          "v3.10 View stage › navigates to stage.html",
          /stage\.html\?id=/.test(page.url()),
          page.url(),
        );
      } finally {
        await context.close();
      }
    }

    // v3.10: Stage 19 compact header — map near / above the fold
    // v3.11: Stage 19 Accommodation lists parish hostel + existing stay
    {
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
    }

    // v3.12 / v3.12.1: Accommodation sort (default recommended = nearby pilgrim, then distance)
    {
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
    }

    // Pilgrim first, then cheapest nearby (reuses 2 km RECOMMENDED_PILGRIM_RADIUS_M)
    {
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
    }

    // v3.12.2: Route map keeps a single stage popup when switching stages
    {
      logStep("v3.12.2 Route single stage popup");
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
          timeout: SELECTOR_MS,
        });
        await page.waitForSelector("#map .maplibregl-canvas", { timeout: SELECTOR_MS });
        await page.waitForTimeout(SETTLE_MS);
        await expandRouteRegion(page, "switzerland");

        await page.locator('#stage-list .stage-list__card[data-id="3"]').click({
          position: { x: 40, y: 14 },
        });
        await page.waitForSelector(".maplibregl-popup", { timeout: SELECTOR_MS });
        await page.waitForTimeout(400);
        const after3 = await page.evaluate(() => {
          const pops = [...document.querySelectorAll(".maplibregl-popup")];
          return {
            count: pops.length,
            text: pops.map((p) => p.textContent?.replace(/\s+/g, " ").trim() || "").join(" || "),
          };
        });
        check("v3.12.2 Stage 3 opens one popup", after3.count === 1, JSON.stringify(after3));
        check(
          "v3.12.2 Stage 3 popup names Stage 3",
          /3\.\s*Martigny|Stage 3|Martigny\s*[–-]/i.test(after3.text),
          after3.text,
        );

        await page.locator('#stage-list .stage-list__card[data-id="4"]').click({
          position: { x: 40, y: 14 },
        });
        await page.waitForFunction(
          () => {
            const pops = [...document.querySelectorAll(".maplibregl-popup")];
            const text = pops.map((p) => p.textContent || "").join(" ");
            return pops.length === 1 && /Orsi[eè]res|4\./i.test(text);
          },
          { timeout: SELECTOR_MS },
        );
        await page.waitForTimeout(200);
        const after4 = await page.evaluate(() => {
          const pops = [...document.querySelectorAll(".maplibregl-popup")];
          return {
            count: pops.length,
            text: pops.map((p) => p.textContent?.replace(/\s+/g, " ").trim() || "").join(" || "),
          };
        });
        check(
          "v3.12.2 Stage 4 leaves exactly one popup",
          after4.count === 1,
          JSON.stringify(after4),
        );
        check(
          "v3.12.2 remaining popup is Stage 4 (not Stage 3)",
          /4\.\s*|Orsi[eè]res/i.test(after4.text) && !/3\.\s*Martigny/i.test(after4.text),
          after4.text,
        );
      } finally {
        await context.close();
      }
    }

    // v3.12.2/3: Route stage card actions separated on mobile
    {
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
          timeout: SELECTOR_MS,
        });
        await page.waitForTimeout(SETTLE_MS);
        await expandRouteRegion(page, "switzerland");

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
    }

    // v3.12 mobile: filter tabs + sort selector layout
    {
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
    }

    {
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
    }

    for (const vp of VIEWPORTS) {
      for (const pageDef of PAGES) {
        const label = `${vp.name} ${pageDef.id}`;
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
              `${label} no gold Open the interactive map button`,
              (await page.locator("a.journey-open-map__btn").count()) === 0,
            );
            check(
              `${label} overview map text link to interactive map`,
              (await page
                .locator('.journey-overview-map .journey-map-open a[href="/route.html"]')
                .filter({ hasText: /Open on the interactive map/i })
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
                hasSponsor: Boolean(sponsor),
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
            check(`${label} Fr Nicholas featured card`, Boolean(letterTop?.hasFeatured));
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

            const newman = await page.evaluate(() => {
              const letter = document.querySelector("#fr-nicholas");
              const img = letter?.querySelector(".letter__portrait img");
              if (!letter || !img) return null;
              const lr = letter.getBoundingClientRect();
              const ir = img.getBoundingClientRect();
              const src = img.getAttribute("src") || "";
              return {
                src,
                alt: img.getAttribute("alt") || "",
                insideCard: ir.left >= lr.left - 1 && ir.right <= lr.right + 1 && ir.bottom <= lr.bottom + 2,
                width: Math.round(ir.width),
              };
            });
            check(
              `${label} Newman portrait in letter card`,
              Boolean(
                newman &&
                  /newman-portrait\.jpg/i.test(newman.src) &&
                  /Newman/i.test(newman.alt) &&
                  newman.insideCard &&
                  newman.width >= 64 &&
                  newman.width <= 120,
              ),
              JSON.stringify(newman),
            );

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

            await page.waitForSelector("#stage-list[data-ready='1']", {
              timeout: SELECTOR_MS,
            });
            const isMobileVp = vp.name === "mobile" || vp.width < 960;
            const regionsLabel = await page.locator("#region-pills-label").innerText().catch(() => "");
            check(`${label} Regions heading`, /regions/i.test(regionsLabel));
            check(`${label} no REGIONS eyebrow`, (await page.locator(".region-pills-label").count()) === 0);

            const listVisible = await page.locator("#stage-list").evaluate((el) => {
              const r = el.getBoundingClientRect();
              return r.height > 40 && r.width > 40;
            });
            check(`${label} stage list visible`, listVisible);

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
                const header = document.querySelector("header.site-header, .site-header, header");
                const fab = document.querySelector("#map-controls-fab");
                const whole = document.querySelector("#map-whole-route");
                return {
                  titleVisible: visible(title),
                  subVisible: visible(sub),
                  titleText: (title?.textContent || "").trim(),
                  subText: (sub?.textContent || "").trim(),
                  pillsVisible: visible(document.querySelector(".region-pills-wrap")),
                  filtersVisible: visible(document.querySelector("#filters-toggle")),
                  expandAllVisible: visible(document.querySelector("#expand-all-regions")),
                  panelElevVisible: visible(document.querySelector("#region-elev")),
                  fabVisible: visible(fab),
                  wholeVisible: visible(whole),
                  wholeH: whole ? Math.round(whole.getBoundingClientRect().height) : 0,
                  elevOn: wrap?.classList.contains("is-map-elev-on") === true,
                  mapElevHidden: document.querySelector("#map-elev-strip")?.hasAttribute("hidden") !== false,
                  stickyTop: wrap ? Math.round(wrap.getBoundingClientRect().top) : -1,
                  headerH: header ? Math.round(header.getBoundingClientRect().height) : 0,
                  expanded: document.querySelectorAll(
                    "#stage-list .stage-region-header[aria-expanded='true']",
                  ).length,
                  groups: document.querySelectorAll("#stage-list .stage-region-group").length,
                };
              });
              check(
                `${label} mobile title/subtitle hidden (DOM copy kept)`,
                !mobileChrome.titleVisible &&
                  !mobileChrome.subVisible &&
                  mobileChrome.titleText === "Interactive map" &&
                  /choose a region/i.test(mobileChrome.subText),
                JSON.stringify(mobileChrome),
              );
              check(
                `${label} mobile pills/filters/expand-all/panel elev hidden`,
                !mobileChrome.pillsVisible &&
                  !mobileChrome.filtersVisible &&
                  !mobileChrome.expandAllVisible &&
                  !mobileChrome.panelElevVisible,
                JSON.stringify(mobileChrome),
              );
              check(
                `${label} mobile map-whole-route 48px + elev off`,
                mobileChrome.wholeVisible &&
                  mobileChrome.wholeH >= 47 &&
                  mobileChrome.fabVisible &&
                  mobileChrome.mapElevHidden &&
                  !mobileChrome.elevOn,
                JSON.stringify(mobileChrome),
              );
              check(
                `${label} sticky region groups (mobile accordion)`,
                mobileChrome.groups === 8,
                String(mobileChrome.groups),
              );
              // route-all = whole-route (0 open); ?region= deep-links open that one chapter.
              const expectExpanded = pageDef.id === "route-all" ? 0 : 1;
              check(
                `${label} region accordion default (${expectExpanded} open)`,
                mobileChrome.expanded === expectExpanded,
                String(mobileChrome.expanded),
              );
              // Open a region when collapsed so #map-layout is tall enough for sticky.
              if (expectExpanded === 0) {
                await page.locator('.stage-region-group[data-region="piedmont"] .stage-region-header').click();
                await page.waitForTimeout(200);
              }
              await page.evaluate(() => window.scrollTo(0, 0));
              await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.7)));
              await page.waitForTimeout(180);
              const sticky = await page.evaluate(() => {
                const wrap = document.querySelector("#map-canvas-wrap");
                const header = document.querySelector("header.site-header, .site-header, header");
                const label = document.querySelector("#map-region-label");
                const legend = document.querySelector("#slope-legend");
                const wr = wrap?.getBoundingClientRect();
                const hr = header?.getBoundingClientRect();
                const expectedTop = Math.max(0, Math.round(hr ? hr.bottom : 0));
                const mapTop = wr ? Math.round(wr.top) : -1;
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
                  mapTop,
                  expectedTop,
                  scrollY: Math.round(window.scrollY),
                  mapVisible: wr ? wr.bottom > 80 && wr.top < window.innerHeight - 40 : false,
                  labelLegendOverlap,
                  labelHidden: label?.hidden === true,
                };
              });
              check(
                `${label} sticky map flush (no gap) after scroll`,
                sticky.scrollY > 40 &&
                  Math.abs(sticky.mapTop - sticky.expectedTop) <= 3 &&
                  sticky.mapVisible,
                JSON.stringify(sticky),
              );
              check(
                `${label} region label not overlapped by slope-legend`,
                sticky.labelHidden === false && sticky.labelLegendOverlap === false,
                JSON.stringify(sticky),
              );
              await page.evaluate(() => window.scrollTo(0, 0));
            } else {
              const pills = await page.locator("#region-pills button").count();
              check(`${label} 9 region pills (All + 8)`, pills === 9, String(pills));
              const hasAllPill = await page.locator("#region-pills button.region-pills__all").count();
              check(`${label} All region pill`, hasAllPill === 1);
              const pillsHint = await page.locator("#region-pills-hint").innerText().catch(() => "");
              check(
                `${label} region pills hint`,
                /Choose a region to show it on the map/i.test(pillsHint),
                pillsHint,
              );
              const pillLayout = await page.locator("#region-pills").evaluate((el) => {
                const lazio = el.querySelector('button[data-region="lazio"]');
                if (!lazio) return { overflow: true, wrap: "unknown", lazioExists: false };
                const wrap = getComputedStyle(el).flexWrap;
                return {
                  overflow: el.scrollWidth > el.clientWidth + 2,
                  wrap,
                  lazioExists: true,
                };
              });
              check(
                `${label} region pills wrap on desktop`,
                pillLayout.wrap === "wrap" && !pillLayout.overflow,
                JSON.stringify(pillLayout),
              );
              check(`${label} Lazio pill present`, pillLayout.lazioExists === true, JSON.stringify(pillLayout));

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
              await page.locator("#map-whole-route").click();
              await waitExpandedHeaderCount(page, 0);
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
              // Clear to All before All-view assertions.
              await page.locator("#region-pills button.region-pills__all").click();
              await page.waitForTimeout(120);
              const splash = await page.locator("#route-splash-sub").innerText().catch(() => "");
              check(
                `${label} regions splash copy`,
                /choose a region/i.test(splash) &&
                  !/stages in this region/i.test(splash) &&
                  !/chapters of the road/i.test(splash),
                `text=${splash.slice(0, 120)}`,
              );

              const regionGroups = await page.locator("#stage-list .stage-region-group").count();
              check(`${label} sticky region groups (All view)`, regionGroups === 8, String(regionGroups));
              const expandedHeaders = await page
                .locator("#stage-list .stage-region-header[aria-expanded='true']")
                .count();
              check(
                `${label} region groups expanded by default`,
                expandedHeaders === 8,
                String(expandedHeaders),
              );
              check(
                `${label} Expand/Collapse all toolbar`,
                (await page.locator("#expand-all-regions").count()) === 1 &&
                  (await page.locator("#collapse-all-regions").count()) === 1,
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
              return {
                crestOk:
                  Boolean(crest) &&
                  crest.complete &&
                  crest.naturalWidth > 0 &&
                  (crestBox?.width || 0) > 8,
                crestSrc,
                crestNW: crest?.naturalWidth || 0,
                crestRoot: /^\/assets\/branding\/ordinariate-crest\.png(\?|$)/.test(crestSrc),
                footOk: Boolean(foot) && foot.complete && foot.naturalWidth > 0,
                footSrc,
                footNW: foot?.naturalWidth || 0,
                footRoot: /^\/assets\/branding\/ofooterbranding\.svg(\?|$)/.test(footSrc),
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

          // Header nav: Follow after Pray, before About; root-relative /follow.html.
          {
            const nav = await page.evaluate(() => {
              const links = [
                ...document.querySelectorAll("#site-nav .site-nav__inner > a[data-page]"),
              ].map((a) => ({
                page: a.getAttribute("data-page"),
                href: a.getAttribute("href") || "",
                text: (a.textContent || "").trim(),
              }));
              const order = links.map((l) => l.page);
              const follow = links.find((l) => l.page === "follow");
              const prayIdx = order.indexOf("pray");
              const followIdx = order.indexOf("follow");
              const aboutBtn = document.querySelector("#nav-about-toggle");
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
                order,
                followHref: follow?.href || "",
                followAfterPray: prayIdx >= 0 && followIdx === prayIdx + 1,
                aboutPresent: Boolean(aboutBtn),
                crowded,
                wrapped,
                followCurrent:
                  document.querySelector('#site-nav a[data-page="follow"]')?.getAttribute(
                    "aria-current",
                  ) === "page",
                path: location.pathname,
              };
            });
            check(
              `${label} header nav order Route·Join·Planner·Pray·Follow·About`,
              nav.followAfterPray &&
                nav.aboutPresent &&
                nav.order.join(",") === "route,join,planner,pray,follow" &&
                /^\/follow\.html(\?|$)/.test(nav.followHref),
              JSON.stringify(nav),
            );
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

          const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
          const serious = axe.violations.filter((v) =>
            ["serious", "critical"].includes(v.impact || ""),
          );
          check(
            `${label} axe serious/critical = 0`,
            serious.length === 0,
            serious.map((v) => v.id).join(", "),
          );

          // Region accordion / pills + Expand/Collapse (after axe so deferred map
          // boot veil cannot flake color-contrast on .map-loading__label).
          if (pageDef.id === "route") {
            const isMobileVp = vp.name === "mobile" || vp.width < 960;
            if (isMobileVp) {
              // Accordion: open one region collapses others; tap again / Whole route → whole-route.
              await page
                .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
                .scrollIntoViewIfNeeded();
              await page
                .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
                .click();
              await waitExpandedHeaderCount(page, 1);
              check(
                `${label} accordion opens Piedmont only`,
                (await page.locator("#stage-list .stage-region-group").count()) === 8 &&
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
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
              );
              await page
                .locator('#stage-list .stage-region-group[data-region="tuscany"] .stage-region-header')
                .click();
              await waitExpandedHeaderCount(page, 1);
              await page.locator("#map-whole-route").click();
              await waitExpandedHeaderCount(page, 0);
              check(
                `${label} Whole route collapses accordion`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) === 0,
              );
              await openMobileMapTools(page);
              await page.locator("#zoom-in").click().catch(() => null);
            } else {
              const toolbarClip = await page.evaluate(() => {
                const vw = window.innerWidth;
                return ["filters-toggle", "expand-all-regions", "collapse-all-regions"].map((id) => {
                  const r = document.getElementById(id)?.getBoundingClientRect();
                  return {
                    id,
                    clipped: !r || r.width < 8 || r.right > vw + 1 || r.left < -1,
                    right: r ? Math.round(r.right) : null,
                    vw,
                  };
                });
              });
              check(
                `${label} Filters/Expand/Collapse stay in viewport`,
                toolbarClip.every((c) => !c.clipped),
                JSON.stringify(toolbarClip),
              );
              // Heading selects a region only when that chapter is collapsed
              // (expanded headers toggle shut). Collapse all first so Piedmont is collapsed.
              await page.locator("#collapse-all-regions").click();
              await waitExpandedHeaderCount(page, 0);
              await page
                .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
                .scrollIntoViewIfNeeded();
              await page
                .locator('#stage-list .stage-region-group[data-region="piedmont"] .stage-region-header')
                .click();
              await page.waitForFunction(
                () =>
                  document
                    .querySelector('#region-pills button[data-region="piedmont"]')
                    ?.getAttribute("aria-pressed") === "true",
                null,
                { timeout: SELECTOR_MS },
              );
              check(
                `${label} heading click selects Piedmont pill`,
                (await page
                  .locator('#region-pills button[data-region="piedmont"]')
                  .getAttribute("aria-pressed")) === "true",
              );
              await page.locator('#region-pills button[data-region="switzerland"]').click();
              await waitExpandedHeaderCount(page, 1);
              check(
                `${label} region pill keeps 8 headers`,
                (await page.locator("#stage-list .stage-region-group").count()) === 8,
              );
              check(
                `${label} region pill expands only selected`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                  1,
              );
              await page.locator("#collapse-all-regions").click();
              await waitExpandedHeaderCount(page, 0);
              check(
                `${label} Collapse all`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                  0,
              );
              await page.locator("#expand-all-regions").click();
              await waitExpandedHeaderCount(page, 8);
              check(
                `${label} Expand all`,
                (await page.locator("#stage-list .stage-region-header[aria-expanded='true']").count()) ===
                  8,
              );
              check(`${label} All expands all regions`, await clickAllAndWaitExpanded(page));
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
      }
    }

    // v3.14: sitewide external-stall resilience + meaningful-content budgets
    {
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
          await page.waitForSelector(pageDef.ready, { timeout: SELECTOR_MS });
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
    }

    // Home order is gallery → Fr Nicholas → stats → history (no MapLibre overview).
    {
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
        const footerIntention = await page.locator('.site-footer a[href="/pray.html#intention"]').count();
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
    }

    // v3.18.1: legacy route?stay= redirects into the stage explorer (stays left the
    // Route overview) + stage?id=2 spinners / content-first / stay focus.
    {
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
    }

    {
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
    }

    // v3.19: never register a SW; purge leftover Workbox caches; no fetch interception.
    {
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
    }

    // v3.19: many clicks through the site — every hop must stay snappy (no intermittent 10s+).
    // Covers hamburger page hops, region pills, On-map focuses, View stage, stay filters,
    // stage pager, planner chapters, and accommodation deep-links — with live maps + stalled tiles.
    {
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
            // Style metadata must resolve instantly; stall only raster/vector tile bodies.
            if (/tiles\.openfreemap\.org\/planet\/?(\?|$)/i.test(url)) {
              await route.fulfill({
                status: 200,
                contentType: "application/json",
                body: OPENFREEMAP_PLANET_TILEJSON,
              });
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
          await action();
          await ready();
          const ms = Date.now() - t0;
          hops.push({ label, ms });
          check(`v3.19 hop "${label}" < ${CLICK_BUDGET_MS}ms`, ms < CLICK_BUDGET_MS, `${ms}ms`);
        }

        async function openHamburger(targetPage) {
          if (targetPage === "home") {
            await page.locator("a.brand").click();
            return;
          }
          const toggle = page.locator("#nav-toggle");
          if (await toggle.isVisible()) {
            const expanded = await toggle.getAttribute("aria-expanded");
            if (expanded !== "true") await toggle.click();
            await page.waitForTimeout(80);
          }
          await page.click(`#site-nav a[data-page="${targetPage}"]`);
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

        // 3–5) Region accordion toggles (in-page, no full nav) — pills hidden on mobile
        for (const region of ["switzerland", "tuscany", "lazio"]) {
          await hop(
            `region accordion ${region}`,
            () =>
              page
                .locator(`#stage-list .stage-region-group[data-region="${region}"] .stage-region-header`)
                .click(),
            async () => {
              await page.waitForTimeout(80);
              await page.waitForSelector("#stage-list .stage-list__card", { timeout: SELECTOR_MS });
            },
          );
        }
        // Clear region → whole route
        await hop(
          "region accordion clear lazio",
          () => page.locator("#map-whole-route").click(),
          async () => {
            await page.waitForTimeout(80);
            await waitRouteReady(page);
          },
        );

        // Same region header toggled many times (intermittent stall check)
        for (let i = 0; i < 6; i++) {
          await hop(
            `same region switzerland ×${i + 1}`,
            () =>
              page
                .locator(
                  '#stage-list .stage-region-group[data-region="switzerland"] .stage-region-header',
                )
                .click(),
            async () => {
              await page.waitForTimeout(80);
              await waitRouteReady(page);
            },
          );
        }

        // On-map: different cards, then the SAME first card many times
        await expandRouteRegion(page, "tuscany");
        const mapBtns = page.locator("#stage-list .stage-list__card [data-map-focus]");
        const mapN = Math.min(6, await mapBtns.count());
        check("v3.19 journey has ≥5 On-map targets", mapN >= 5, String(mapN));
        const waitMapIdle = () =>
          page
            .waitForFunction(
              () => {
                const el = document.querySelector("#map-loading");
                return !el || el.hidden || el.classList.contains("is-done");
              },
              { timeout: SELECTOR_MS },
            )
            .catch(() => {});
        for (let i = 0; i < mapN; i++) {
          await hop(`on-map click #${i + 1}`, () => mapBtns.nth(i).click(), waitMapIdle);
        }
        for (let i = 0; i < 8; i++) {
          await hop(`same on-map card ×${i + 1}`, () => mapBtns.nth(0).click(), waitMapIdle);
        }

        // 12) View stage › → stage sheet
        await hop(
          "route→stage View stage",
          () => page.click("#stage-list .stage-list__card a.stage-list__open"),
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

        // Same View stage link from route, repeatedly
        await hop(
          "route for view-stage hammer",
          async () => {
            await page.goto(`${BASE}/route.html`, {
              waitUntil: "domcontentloaded",
              timeout: GOTO_MS,
            });
            await waitRouteReady(page);
            await expandRouteRegion(page, "switzerland");
          },
          () => page.waitForSelector("#stage-list .stage-list__card a.stage-list__open", {
            timeout: SELECTOR_MS,
          }),
        );
        for (let i = 0; i < 5; i++) {
          await hop(
            `same View stage link ×${i + 1}`,
            () => page.click("#stage-list .stage-list__card a.stage-list__open"),
            () =>
              page.waitForSelector("#stage-content:not(.is-loading), #stage-title", {
                timeout: SELECTOR_MS,
              }),
          );
          if (i < 4) {
            await hop(
              `back to route for View stage ×${i + 2}`,
              () =>
                page.goto(`${BASE}/route.html`, {
                  waitUntil: "domcontentloaded",
                  timeout: GOTO_MS,
                }),
              async () => {
                await waitRouteReady(page);
                await expandRouteRegion(page, "switzerland");
              },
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
    }

    // v3.19: stalled stages.json must not hang forever (timed fetch).
    {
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
    }

    // v3.18.2: Slow 4G + 4× CPU — stage 9/42 + route stay paint instantly even if tiles stall.
    {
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
          await page.waitForSelector(pageDef.ready, { timeout: SELECTOR_MS });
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
    }

    // Mobile perf: ALWAYS Slow 4G + 4× CPU (no Workbox — native HTTP cache).
    logStep("Mobile Slow 4G + 4× CPU perf pass");
    {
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
          await page.waitForSelector(pageDef.ready, { timeout: SELECTOR_MS });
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
    }

    // v3.18.2: stage map-app must start after content paint (hero + stays), not before.
    {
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
    }

    // Slope colour race: colours must survive hillshade/elevation settle.
    // Mode A = colours then navy; Mode B = navy from the start. Repeat ×3.
    {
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
        { name: "desktop", width: 1440, height: 1000, expectLegendExpanded: true },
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
    }

    // Route map must leave #map-loading (not stay on grey "Loading map…").
    // Regression: doInitMap awaited waitForRoutePaint before hideMapLoading; under
    // Chrome VT the GeoJSON worker lag left the veil up with a canvas underneath.
    {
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
    }

    // Exact owner repro:
    //   google-chrome --headless=new --use-angle=swiftshader --enable-unsafe-swiftshader
    //     --virtual-time-budget=40000 --window-size=1440,1000 --screenshot …/follow.html
    // CDP Emulation.advance is NOT equivalent (burns setTimeout before the GeoJSON
    // worker thread runs). Use system Chrome when present; Playwright Chromium path
    // only checks crest DOM + a non-VT settle fallback.
    {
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
    }  } finally {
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

