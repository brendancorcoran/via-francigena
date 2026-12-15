/**
 * Standalone entry for /journey.html — chrome + sticky region/stage wayfinding.
 * Guidebook HTML is prerendered at build time into #journey-fragment.
 */
import "./styles/base.css";
import "./styles/accommodations.css"; // stage-photo__meta caption overlay (shared with Stage page)
import "./styles/journey.css";
import { ensureChrome } from "./lib/chrome";
import { purgeServiceWorkers } from "./runtime/sw-purge";

purgeServiceWorkers();
ensureChrome();

document.body.classList.add("page-journey");
document.documentElement.dataset.page = "journey";

function initJourneyStickyNav(): void {
  const select = document.querySelector<HTMLSelectElement>("#journey-region-select");
  const here = document.querySelector<HTMLElement>("#journey-stickynav-here");
  const nameEl = document.querySelector<HTMLElement>(".journey-stickynav__name");
  const stageEl = document.querySelector<HTMLElement>(".journey-stickynav__stage");
  const metaEl = document.querySelector<HTMLElement>(".journey-stickynav__meta");
  if (!select || !here || !nameEl || !stageEl || !metaEl) return;

  const stickyEl = () => document.querySelector<HTMLElement>("#journey-stickynav");

  /**
   * Stickynav is flush at top:0 when stuck (site header has left its short
   * chrome containing block). Clear only the stickynav height.
   */
  const clearOffset = () => {
    const sticky = stickyEl();
    const stickyH = sticky?.offsetHeight || 72;
    // If the site header is still covering the top (early scroll), clear both.
    const header = document.querySelector<HTMLElement>(".site-header");
    const headerRect = header?.getBoundingClientRect();
    const headerStillPinned =
      headerRect && headerRect.top >= -1 && headerRect.bottom > 0 && headerRect.top < 8;
    const headerH = headerStillPinned ? headerRect.height : 0;
    return headerH + stickyH + 8;
  };

  /**
   * Instant scroll — base.css sets html { scroll-behavior: smooth }, so the
   * two-arg scrollTo / behavior:"auto" animate and leave headings under the bar
   * (and make Playwright/sync checks look broken).
   */
  const scrollInstant = (top: number) => {
    window.scrollTo({ top: Math.max(0, top), left: 0, behavior: "instant" });
  };

  const scrollElBelowSticky = (el: HTMLElement) => {
    const top = el.getBoundingClientRect().top + window.scrollY;
    scrollInstant(top - clearOffset());
  };

  let currentKey = "";
  const paint = (opts: {
    name: string;
    stage?: string;
    meta?: string;
    accent?: string;
  }) => {
    const key = `${opts.name}|${opts.stage || ""}|${opts.meta || ""}|${opts.accent || ""}`;
    if (key === currentKey) return;
    currentKey = key;
    nameEl.textContent = opts.name;
    if (opts.stage) {
      stageEl.textContent = opts.stage;
      stageEl.hidden = false;
    } else {
      stageEl.textContent = "";
      stageEl.hidden = true;
    }
    metaEl.textContent = opts.meta || "";
    if (opts.accent) {
      here.style.setProperty("--region-accent", opts.accent);
      here.classList.add("is-active");
    } else {
      here.style.removeProperty("--region-accent");
      here.classList.remove("is-active");
    }
  };

  const paintFromRegion = (region: HTMLElement | null, stageLabel = "") => {
    if (!region) {
      paint({ name: "Overview" });
      return;
    }
    const accent =
      region.style.getPropertyValue("--region-accent").trim() ||
      getComputedStyle(region).getPropertyValue("--region-accent").trim();
    paint({
      name: region.dataset.regionName || "Overview",
      stage: stageLabel,
      meta: region.dataset.regionMeta || "",
      accent: accent || undefined,
    });
  };

  const jumpToRegion = (hash: string) => {
    const region = document.querySelector<HTMLElement>(hash);
    const target =
      region?.querySelector<HTMLElement>(".journey-region__banner") || region;
    if (!target) return;
    scrollElBelowSticky(target);
    history.replaceState(null, "", hash);
    paintFromRegion(region);
  };

  select.addEventListener("change", () => {
    const hash = select.value;
    if (!hash) return;
    jumpToRegion(hash);
    select.selectedIndex = 0;
  });

  // Back to top — scroll the splash/title clear of sticky chrome
  document.querySelector<HTMLAnchorElement>(".journey-stickynav__top")?.addEventListener("click", (e) => {
    e.preventDefault();
    scrollInstant(0);
    history.replaceState(null, "", "#journey-title");
    paint({ name: "Overview" });
  });

  const stages = [
    ...document.querySelectorAll<HTMLElement>(
      ".journey-stage[data-stage-label], .journey-rest[data-stage-label]",
    ),
  ];
  const regions = [...document.querySelectorAll<HTMLElement>(".journey-region[data-region-name]")];
  if (!stages.length && !regions.length) return;

  const sticky = document.querySelector<HTMLElement>("#journey-stickynav");
  const stickyBottom = () => {
    if (!sticky) return 120;
    const r = sticky.getBoundingClientRect();
    return Math.max(80, r.bottom + 8);
  };

  const regionByName = (name: string) =>
    regions.find((r) => r.dataset.regionName === name) || null;

  const update = () => {
    const y = stickyBottom();
    // Region banner parked just under the bar (dropdown jump) wins over the
    // prior stage still intersecting the sticky probe line.
    for (const region of regions) {
      const banner =
        region.querySelector<HTMLElement>(".journey-region__banner") || region;
      const top = banner.getBoundingClientRect().top;
      if (top >= y - 12 && top <= y + 200) {
        paintFromRegion(region);
        return;
      }
    }
    let stageHit: HTMLElement | null = null;
    for (const el of stages) {
      const r = el.getBoundingClientRect();
      if (r.top <= y && r.bottom > y) {
        stageHit = el;
        break;
      }
    }
    if (!stageHit) {
      for (let i = stages.length - 1; i >= 0; i -= 1) {
        if (stages[i].getBoundingClientRect().top <= y) {
          stageHit = stages[i];
          break;
        }
      }
    }
    if (stageHit) {
      paintFromRegion(regionByName(stageHit.dataset.regionName || ""), stageHit.dataset.stageLabel || "");
      return;
    }
    let regionHit: HTMLElement | null = null;
    for (let i = regions.length - 1; i >= 0; i -= 1) {
      if (regions[i].getBoundingClientRect().top <= y) {
        regionHit = regions[i];
        break;
      }
    }
    paintFromRegion(regionHit);
  };

  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      update();
    });
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  update();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initJourneyStickyNav, { once: true });
} else {
  initJourneyStickyNav();
}
