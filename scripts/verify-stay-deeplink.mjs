/**
 * Verify accommodation "Show on map" deep links enable the Accommodations layer
 * and focus the stay pin. Also checks stage VIEW ON MAP (?id=) still works with
 * accommodations off by default.
 */
import { chromium } from "playwright";

const BASE = process.env.VF_BASE_URL || "http://127.0.0.1:4173";
const STAY_ID = "vf-100"; // Santhià pilgrim hostel
const fail = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) fail.push(name);
};

const browser = await chromium.launch({ headless: true });

try {
  // 1) Stage card link points at route.html?stay=
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`${BASE}/stage.html?id=13`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector(".stay-show-map", { timeout: 30000 });
    const href = await page.locator(`.stay-card[data-stay="${STAY_ID}"] .stay-show-map`).getAttribute("href");
    check(
      "stage13: Show on map links to route.html?stay=",
      !!href && href.includes("route.html") && href.includes(`stay=${STAY_ID}`),
      String(href),
    );
    await context.close();
  }

  // 2) Deep link enables Accommodations + focuses pin/popup
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e) => errors.push(String(e)));

    await page.goto(`${BASE}/route.html?stay=${STAY_ID}`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector("#toggle-stays", { timeout: 30000 });
    // Wait for lazy accommodations load + markers
    await page.waitForFunction(
      () =>
        document.querySelector("#toggle-stays")?.getAttribute("aria-pressed") === "true" &&
        document.querySelectorAll(".vf-stay-marker").length > 0,
      { timeout: 30000 },
    );
    await page.waitForTimeout(800);

    const state = await page.evaluate((stayId) => {
      const pressed = document.querySelector("#toggle-stays")?.getAttribute("aria-pressed") === "true";
      const pins = document.querySelectorAll(".vf-stay-marker").length;
      const active = document.querySelector(`.vf-stay-marker[data-stay="${stayId}"]`);
      const popup = document.querySelector(".maplibregl-popup");
      const popupText = popup?.textContent || "";
      return {
        pressed,
        pins,
        hasActivePin: !!active && active.classList.contains("is-active"),
        hasPopup: !!popup,
        popupMentionsOstello: /Ostello|Amici|Santhi/i.test(popupText),
      };
    }, STAY_ID);

    check("deeplink: Accommodations toggle pressed", state.pressed);
    check("deeplink: stay markers rendered", state.pins > 50, `pins=${state.pins}`);
    check("deeplink: target stay pin active", state.hasActivePin);
    check("deeplink: stay popup open", state.hasPopup && state.popupMentionsOstello, state.hasPopup ? "popup ok" : "no popup");
    check("deeplink: no console/page errors", errors.length === 0, errors.join(" | "));
    await context.close();
  }

  // 3) Regular route visit keeps accommodations OFF
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${BASE}/route.html`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector("#toggle-stays", { timeout: 30000 });
    await page.waitForTimeout(1000);
    const plain = await page.evaluate(() => ({
      pressed: document.querySelector("#toggle-stays")?.getAttribute("aria-pressed") === "true",
      pins: document.querySelectorAll(".vf-stay-marker").length,
    }));
    check("plain route: accommodations off", !plain.pressed && plain.pins === 0, JSON.stringify(plain));
    await context.close();
  }

  // 4) Stage VIEW ON MAP (?id=) still focuses stage without forcing stays on
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${BASE}/route.html?id=13`, { waitUntil: "networkidle", timeout: 90000 });
    await page.waitForSelector("#toggle-stays", { timeout: 30000 });
    await page.waitForTimeout(1500);
    const stageFocus = await page.evaluate(() => {
      const pressed = document.querySelector("#toggle-stays")?.getAttribute("aria-pressed") === "true";
      const pins = document.querySelectorAll(".vf-stay-marker").length;
      const activeCard = document.querySelector('.stage-list__card.is-active[data-id="13"]');
      const popup = document.querySelector(".maplibregl-popup");
      return {
        pressed,
        pins,
        stageActive: !!activeCard,
        hasPopup: !!popup,
        popupStage: /Viverone|Santhi/i.test(popup?.textContent || ""),
      };
    });
    check("view-on-map: accommodations stay off", !stageFocus.pressed && stageFocus.pins === 0, JSON.stringify(stageFocus));
    check("view-on-map: stage 13 focused", stageFocus.stageActive || stageFocus.popupStage, JSON.stringify(stageFocus));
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
