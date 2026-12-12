/**
 * Via Francigena v3.4 — automated QA + performance-budget suite.
 * Run via: npm run test:qa  (builds dist/, serves preview, asserts budgets)
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.VF_QA_PORT || 4173);
const BASE = process.env.VF_BASE_URL || `http://127.0.0.1:${PORT}`;
const fail = [];
const pass = [];

function check(name, ok, detail = "") {
  const line = `${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`;
  console.log(line);
  (ok ? pass : fail).push(name);
}

const PAGES = [
  { id: "home", path: "/index.html", transferKb: 850 },
  { id: "route", path: "/route.html?region=aosta", transferKb: 1000 },
  { id: "stage13", path: "/stage.html?id=13", transferKb: 1000 },
  { id: "stage50", path: "/stage.html?id=50", transferKb: 1000 },
  { id: "planner", path: "/planner.html", transferKb: 1000 },
  { id: "join", path: "/join.html", transferKb: 250 },
  { id: "credits", path: "/credits.html", transferKb: 400 },
];

const VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
];

function isMapTile(url) {
  return /arcgisonline\.com|tile\.opentopomap\.org|openfreemap\.org|elevation-tiles-prod|amazonaws\.com/.test(
    url,
  );
}

async function ensureBuild() {
  if (process.env.VF_SKIP_BUILD === "1" && existsSync(join(root, "dist", "index.html"))) return;
  console.log("Building dist/…");
  await new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: true });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build exited ${code}`))));
  });
}

async function startPreview() {
  if (process.env.VF_BASE_URL) return { close: async () => {} };
  console.log(`Starting preview on ${BASE}…`);
  const child = spawn(
    "npx",
    ["vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], shell: true },
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("preview timeout")), 30000);
    const onData = (buf) => {
      const s = String(buf);
      if (/Local:|preview|4173|ready/i.test(s)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`preview exited early: ${code}`));
    });
  });
  await new Promise((r) => setTimeout(r, 400));
  return {
    close: async () => {
      child.kill("SIGTERM");
    },
  };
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
    if (!isMapTile(url)) appTransferBytes += encoded;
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

  await page.addInitScript(() => {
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
  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  // Settle content; avoid waiting for every map tile.
  await page.waitForTimeout(2200);
  // Force LCP/CLS observers to flush final values.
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
  await ensureBuild();
  const server = await startPreview();
  const browser = await chromium.launch({ headless: true });

  try {
    for (const vp of VIEWPORTS) {
      for (const pageDef of PAGES) {
        const label = `${vp.name} ${pageDef.id}`;
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.name === "mobile" ? 3 : 1,
        });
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

        if (pageDef.id !== "home") {
          const crumbs = await page.locator(".breadcrumbs").count();
          check(`${label} breadcrumbs present`, crumbs > 0);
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

        // Photo overlays must stay clean — attributions live on credits.html only.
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
          await page.waitForSelector(".credit-card", { timeout: 20000 });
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

        if (pageDef.id === "route") {
          const gpxBtn = await page.locator("#map-layout button", { hasText: /GPX/i }).count();
          check(`${label} no GPX toolbar button`, gpxBtn === 0);

          await page.waitForSelector("#stage-list[data-ready='1'] li, #stage-list a.stage-list__card", {
            timeout: 20000,
          });
          const pills = await page.locator("#region-pills button").count();
          check(`${label} 8 region pills`, pills === 8, String(pills));

          if (vp.name === "mobile") {
            const listVisible = await page.locator("#stage-list").evaluate((el) => {
              const r = el.getBoundingClientRect();
              return r.height > 40 && r.width > 40;
            });
            check(`${label} stage list visible`, listVisible);

            const pillOverflow = await page.locator("#region-pills").evaluate((el) => {
              return el.scrollWidth > el.clientWidth + 2;
            });
            check(`${label} region pills fit`, !pillOverflow);
          }

          // Vite may name a tiny shared preload-helper chunk "accommodations-*.js"
          // because route imports accommodations.css. Fail only if the stays data
          // module or accommodations.json actually loads before the toggle.
          const accJs = result.requested.filter((u) =>
            /\/accommodations-[A-Za-z0-9_-]+\.js(\?|$)/i.test(u),
          );
          const accommodationsHit =
            result.requested.some((u) => /\/data\/accommodations\.json/i.test(u)) ||
            accJs.length > 1;
          check(
            `${label} accommodations chunk not loaded`,
            !accommodationsHit,
            accJs.map((u) => u.split("/").pop()).join(", "),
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

        const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
        const serious = axe.violations.filter((v) => ["serious", "critical"].includes(v.impact || ""));
        check(
          `${label} axe serious/critical = 0`,
          serious.length === 0,
          serious.map((v) => v.id).join(", "),
        );

        const cls = Number(result.metrics.cls || 0);
        check(`${label} CLS ≤ 0.10`, cls <= 0.1 + 1e-6, `cls=${cls.toFixed(3)}`);

        const kb = result.appTransferBytes / 1024;
        const budget = vp.name === "desktop" ? pageDef.transferKb * 1.35 : pageDef.transferKb;
        check(
          `${label} transfer ≤ ${Math.round(budget)}KB`,
          kb <= budget,
          `${kb.toFixed(0)}KB encoded, tiles excluded`,
        );

        await context.close();
      }
    }

    // Focused mobile 4G-style performance pass (CDP throttle).
    {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
      });
      const page = await context.newPage();
      const client = await context.newCDPSession(page);
      await client.send("Network.enable");
      await client.send("Network.emulateNetworkConditions", {
        offline: false,
        downloadThroughput: ((4 * 1024 * 1024) / 8) * 0.9,
        uploadThroughput: ((3 * 1024 * 1024) / 8) * 0.9,
        latency: 150,
      });
      await client.send("Network.setCacheDisabled", { cacheDisabled: true });

      for (const pageDef of [
        { id: "home", path: "/index.html" },
        { id: "route", path: "/route.html?region=aosta" },
        { id: "stage13", path: "/stage.html?id=13" },
        { id: "planner", path: "/planner.html" },
        { id: "join", path: "/join.html" },
      ]) {
        await page.addInitScript(() => {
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
          } catch {
            /* ignore */
          }
        });

        let cardsBeforeTiles = true;
        let cardsAt = null;
        if (pageDef.id === "route") {
          await page.goto(`${BASE}${pageDef.path}`, { waitUntil: "commit", timeout: 60000 });
          const t0 = Date.now();
          await page.waitForSelector("#stage-list[data-ready='1']", { timeout: 12000 });
          cardsAt = Date.now() - t0;
          cardsBeforeTiles = (await page.locator("#stage-list li").count()) > 0;
          await page.waitForTimeout(2800);
        } else {
          await page.goto(`${BASE}${pageDef.path}`, { waitUntil: "domcontentloaded", timeout: 60000 });
          if (pageDef.id.startsWith("stage")) {
            await page.waitForSelector("#stage-content:not(.is-loading)", { timeout: 15000 });
            await page.waitForSelector("#stage-photo img", { timeout: 15000 }).catch(() => null);
          }
          await page.waitForTimeout(2800);
        }

        const metrics = await page.evaluate(() => window.__vfPerf || {});
        const fcp = Number(metrics.fcp || 0);
        const lcp = Number(metrics.lcp || 0);
        const fcpBudget = Number(process.env.VF_FCP_BUDGET_MS || 1200);
        const lcpBudget = Number(process.env.VF_LCP_BUDGET_MS || 2500);
        check(
          `4G ${pageDef.id} FCP ≤ ${fcpBudget}ms`,
          fcp > 0 && fcp <= fcpBudget,
          `fcp=${Math.round(fcp)}`,
        );
        check(
          `4G ${pageDef.id} LCP ≤ ${lcpBudget}ms`,
          lcp > 0 && lcp <= lcpBudget,
          `lcp=${Math.round(lcp)}`,
        );
        if (pageDef.id === "route") {
          check(`4G route cards before map settle`, cardsBeforeTiles, `cardsAt=${cardsAt}ms`);
        }
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  console.log(`\n${pass.length} passed, ${fail.length} failed`);
  if (fail.length) {
    console.error("Failed checks:\n" + fail.map((f) => `  - ${f}`).join("\n"));
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
