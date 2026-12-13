/**
 * Verify accommodation "Show on map" focuses the stay on the stage explorer map
 * (stays no longer appear on the Route overview). Checks the stage card button,
 * stage.html?stay= deep links, the legacy route.html?stay= redirect, and that the
 * Route map (including stage VIEW ON MAP ?id=) never renders stay pins.
 */
import { chromium } from "playwright";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173";
const STAY_ID = "vf-100"; // Santhià pilgrim hostel
const STAGE_ID = "13";
const fail = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fail.push(name);
};

/** Pin active + popup open for `stayId` on the stage map. */
async function stageStayFocus(page, stayId) {
  return page.evaluate((id) => {
    const wrap = document.querySelector("#stage-map-wrap");
    const active = wrap?.querySelector(`.vf-stay-marker[data-stay="${id}"]`);
    const popup = wrap?.querySelector(".maplibregl-popup");
    const r = wrap?.getBoundingClientRect();
    return {
      pins: wrap?.querySelectorAll(".vf-stay-marker").length || 0,
      hasActivePin: !!active && active.classList.contains("is-active"),
      hasPopup: !!popup,
      popupMentionsOstello: /Ostello|Amici|Santhi/i.test(popup?.textContent || ""),
      cardActive: !!document.getElementById(`stay-${id}`)?.classList.contains("is-active"),
      mapInView: !!r && r.bottom > 0 && r.top < window.innerHeight,
      path: location.pathname,
      search: location.search,
    };
  }, stayId);
}

async function waitStageStayFocus(page, stayId) {
  await page
    .waitForFunction(
      (id) => {
        const wrap = document.querySelector("#stage-map-wrap");
        return Boolean(
          wrap?.querySelector(`.vf-stay-marker.is-active[data-stay="${id}"]`) &&
            wrap?.querySelector(".maplibregl-popup"),
        );
      },
      stayId,
      { timeout: 30000 },
    )
    .catch(() => null);
}

const browser = await chromium.launch({ headless: true });

try {
  // 1) Stage card Show on map is a button that focuses the stage map in place
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e) => errors.push(String(e)));

    await page.goto(`${BASE}/stage.html?id=${STAGE_ID}`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector(".stay-show-map", { timeout: 30000 });
    const btn = page.locator(`.stay-card[data-stay="${STAY_ID}"] .stay-show-map`);
    const control = await btn.evaluate((el) => ({
      tag: el.tagName,
      type: el.getAttribute("type"),
      href: el.getAttribute("href"),
      stayMap: el.getAttribute("data-stay-map"),
    }));
    check(
      `stage${STAGE_ID}: Show on map is a button for ${STAY_ID} (no route.html link)`,
      control.tag === "BUTTON" && control.type === "button" && control.href == null && control.stayMap === STAY_ID,
      JSON.stringify(control),
    );

    const urlBefore = page.url();
    await btn.click();
    await waitStageStayFocus(page, STAY_ID);
    await page.waitForTimeout(600);
    const state = await stageStayFocus(page, STAY_ID);
    check("show-on-map: stays on stage.html", page.url() === urlBefore, `${urlBefore} → ${page.url()}`);
    check("show-on-map: stage stay markers rendered", state.pins > 0, `pins=${state.pins}`);
    check("show-on-map: target stay pin active", state.hasActivePin, JSON.stringify(state));
    check(
      "show-on-map: stay popup open on stage map",
      state.hasPopup && state.popupMentionsOstello,
      state.hasPopup ? "popup ok" : "no popup",
    );
    check("show-on-map: stage map scrolled into view", state.mapInView);
    check("show-on-map: no console/page errors", errors.length === 0, errors.join(" | "));
    await context.close();
  }

  // 2) stage.html?id=&stay= deep link focuses pin/popup + card
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e) => errors.push(String(e)));

    await page.goto(`${BASE}/stage.html?id=${STAGE_ID}&stay=${STAY_ID}`, {
      waitUntil: "networkidle",
      timeout: 90000,
    });
    await waitStageStayFocus(page, STAY_ID);
    await page.waitForTimeout(800);
    const state = await stageStayFocus(page, STAY_ID);
    check("stage?stay=: target stay pin active", state.hasActivePin, JSON.stringify(state));
    check(
      "stage?stay=: stay popup open",
      state.hasPopup && state.popupMentionsOstello,
      state.hasPopup ? "popup ok" : "no popup",
    );
    check("stage?stay=: stay card highlighted", state.cardActive);
    check("stage?stay=: no console/page errors", errors.length === 0, errors.join(" | "));
    await context.close();
  }

  // 3) Legacy route.html?stay= redirects to stage.html?id=<stage>&stay=<id>
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e) => errors.push(String(e)));

    await page.goto(`${BASE}/route.html?stay=${STAY_ID}`, { waitUntil: "domcontentloaded", timeout: 90000 });
    const landed = await page
      .waitForURL(
        (u) =>
          /\/stage\.html$/.test(u.pathname) &&
          u.searchParams.get("id") === STAGE_ID &&
          u.searchParams.get("stay") === STAY_ID,
        { timeout: 30000 },
      )
      .then(() => true)
      .catch(() => false);
    check(`legacy route?stay=: lands on stage.html?id=${STAGE_ID}&stay=${STAY_ID}`, landed, page.url());
    await waitStageStayFocus(page, STAY_ID);
    const state = await stageStayFocus(page, STAY_ID);
    check("legacy route?stay=: target stay pin active", state.hasActivePin, JSON.stringify(state));
    check("legacy route?stay=: stay popup open", state.hasPopup && state.popupMentionsOstello);
    check("legacy route?stay=: no Route map rendered", !(await page.locator("#map .maplibregl-canvas").count()));
    check("legacy route?stay=: no console/page errors", errors.length === 0, errors.join(" | "));
    await context.close();
  }

  // 4) Route overview has no Stays toggle or stay pins
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${BASE}/route.html`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector("#route-map-tools-toggle", { timeout: 30000 });
    await page.waitForTimeout(1000);
    const plain = await page.evaluate(() => ({
      toggle: !!document.querySelector("#toggle-stays"),
      pins: document.querySelectorAll(".vf-stay-marker").length,
    }));
    check("plain route: no Stays toggle and no stay pins", !plain.toggle && plain.pins === 0, JSON.stringify(plain));
    await context.close();
  }

  // 5) Stage VIEW ON MAP (?id=) still focuses the stage, without stay pins
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${BASE}/route.html?id=${STAGE_ID}`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector("#route-map-tools-toggle", { timeout: 30000 });
    await page.waitForTimeout(1500);
    const stageFocus = await page.evaluate((id) => {
      const activeCard = document.querySelector(`.stage-list__card.is-active[data-id="${id}"]`);
      const popup = document.querySelector(".maplibregl-popup");
      return {
        pins: document.querySelectorAll(".vf-stay-marker").length,
        stageActive: !!activeCard,
        hasPopup: !!popup,
        popupStage: /Viverone|Santhi/i.test(popup?.textContent || ""),
      };
    }, STAGE_ID);
    check("view-on-map: no stay pins on Route map", stageFocus.pins === 0, JSON.stringify(stageFocus));
    check(
      `view-on-map: stage ${STAGE_ID} focused`,
      stageFocus.stageActive || stageFocus.popupStage,
      JSON.stringify(stageFocus),
    );
    await context.close();
  }
} finally {
  await browser.close();
}

if (fail.length) {
  console.error("FAILED", fail);
  process.exit(1);
}
console.log("All stay deep-link checks passed.");
