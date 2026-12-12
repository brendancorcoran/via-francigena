/** Verify mobile footer accordion cues for v3.2.1 */
import { chromium } from "playwright";
import fs from "fs";
import path from "path";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173";
const OUT = process.env.VF_VERIFY_OUT || "/opt/cursor/artifacts";
fs.mkdirSync(OUT, { recursive: true });

const fail = [];
const pass = [];
const check = (name, ok, detail = "") => {
  (ok ? pass : fail).push(name);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const browser = await chromium.launch({ headless: true });

// Mobile
{
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });
  const page = await context.newPage();
  await page.goto(`${BASE}/index.html`, { waitUntil: "networkidle", timeout: 60000 });
  await page.evaluate(() => document.querySelector(".site-footer")?.scrollIntoView());
  await page.waitForTimeout(300);

  const metrics = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("details.footer-col--accordion")];
    return rows.map((d) => {
      const summary = d.querySelector("summary");
      const cue = d.querySelector(".footer-accordion-cue");
      const cs = cue ? getComputedStyle(cue) : null;
      const ss = summary ? getComputedStyle(summary) : null;
      const cueRect = cue?.getBoundingClientRect();
      return {
        open: d.open,
        title: summary?.querySelector("h2")?.textContent?.trim(),
        cueDisplay: cs?.display,
        cueVisible: !!cue && cs?.display !== "none" && (cueRect?.width ?? 0) > 8,
        cueW: cueRect?.width ?? 0,
        cueH: cueRect?.height ?? 0,
        cueColor: cs?.color,
        cueTransform: cs?.transform,
        summaryDisplay: ss?.display,
        summaryMinH: ss?.minHeight,
        summaryCursor: ss?.cursor,
        borderBottom: getComputedStyle(d).borderBottomWidth,
      };
    });
  });

  check("mobile: 3 accordion rows", metrics.length === 3, String(metrics.length));
  check(
    "mobile: all cues visible",
    metrics.every((m) => m.cueVisible && m.cueW >= 20 && m.cueH >= 20),
    JSON.stringify(metrics.map((m) => ({ t: m.title, w: m.cueW, d: m.cueDisplay }))),
  );
  check(
    "mobile: summary flex row + cursor",
    metrics.every((m) => m.summaryDisplay === "flex" && m.summaryCursor === "pointer"),
  );
  check(
    "mobile: tap target >=44px",
    metrics.every((m) => parseFloat(m.summaryMinH) >= 44),
    metrics.map((m) => m.summaryMinH).join(","),
  );
  check(
    "mobile: row dividers present",
    metrics.every((m) => parseFloat(m.borderBottom) >= 1),
  );

  // Toggle Regions closed→open and check rotation
  const regions = page.locator("details.footer-col--regions");
  const wasOpen = await regions.evaluate((el) => el.open);
  if (wasOpen) await regions.locator("summary").click();
  await page.waitForTimeout(250);
  const closedTransform = await regions.locator(".footer-accordion-cue").evaluate((el) => getComputedStyle(el).transform);
  const closedOpen = await regions.evaluate((el) => el.open);
  await regions.locator("summary").click();
  await page.waitForTimeout(250);
  const openTransform = await regions.locator(".footer-accordion-cue").evaluate((el) => getComputedStyle(el).transform);
  const nowOpen = await regions.evaluate((el) => el.open);

  check("mobile: toggle closes", closedOpen === false);
  check("mobile: toggle opens", nowOpen === true);
  check(
    "mobile: chevron rotates when open",
    openTransform.includes("matrix") && openTransform !== closedTransform,
    `closed=${closedTransform} open=${openTransform}`,
  );

  await page.screenshot({ path: path.join(OUT, "v321-footer-mobile-open.png") });
  await regions.locator("summary").click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT, "v321-footer-mobile-closed.png") });
  await context.close();
}

// Desktop — cues hidden
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${BASE}/index.html`, { waitUntil: "networkidle", timeout: 60000 });
  await page.evaluate(() => document.querySelector(".site-footer")?.scrollIntoView());
  const desktop = await page.evaluate(() => {
    const cues = [...document.querySelectorAll(".footer-accordion-cue")];
    const regions = document.querySelector("details.footer-col--regions");
    return {
      cueDisplays: cues.map((c) => getComputedStyle(c).display),
      regionsOpen: regions?.open ?? null,
      summaryPointer: getComputedStyle(document.querySelector("details.footer-col--accordion summary")).pointerEvents,
    };
  });
  check(
    "desktop: chevrons hidden",
    desktop.cueDisplays.length === 3 && desktop.cueDisplays.every((d) => d === "none"),
    JSON.stringify(desktop.cueDisplays),
  );
  check("desktop: regions expanded", desktop.regionsOpen === true);
  check("desktop: summary not clickable", desktop.summaryPointer === "none");
  await page.screenshot({ path: path.join(OUT, "v321-footer-desktop.png") });
  await context.close();
}

await browser.close();

if (fail.length) {
  console.error("FAILED", fail);
  process.exit(1);
}
console.log(`\nALL PASSED (${pass.length})`);
