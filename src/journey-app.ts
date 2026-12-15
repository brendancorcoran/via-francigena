/**
 * Standalone entry for /journey.html — chrome + sticky region/stage wayfinding.
 * Guidebook HTML is prerendered at build time into #journey-fragment.
 */
import "./styles/base.css";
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
  if (!select || !here) return;

  const stickyEl = () => document.querySelector<HTMLElement>("#journey-stickynav");
  const headerEl = () => document.querySelector<HTMLElement>(".site-header");

  /** Document Y so `el` sits just below sticky header + stickynav when both are stuck. */
  const clearOffset = () => {
    const headerH = headerEl()?.offsetHeight || 68;
    const stickyH = stickyEl()?.offsetHeight || 72;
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

  const jumpToRegion = (hash: string) => {
    const target =
      document.querySelector<HTMLElement>(`${hash} .journey-region__banner`) ||
      document.querySelector<HTMLElement>(hash);
    if (!target) return;
    scrollElBelowSticky(target);
    history.replaceState(null, "", hash);
    // Region banner sits just under the bar — show that region immediately
    const regionName = document.querySelector<HTMLElement>(hash)?.dataset.regionName;
    if (regionName) here.textContent = regionName;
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

  let current = "Overview";
  const paint = (label: string) => {
    if (label === current) return;
    current = label;
    here.textContent = label;
  };

  const update = () => {
    const y = stickyBottom();
    // Region banner parked just under the bar (dropdown jump) wins over the
    // prior stage still intersecting the sticky probe line.
    for (const region of regions) {
      const banner =
        region.querySelector<HTMLElement>(".journey-region__banner") || region;
      const top = banner.getBoundingClientRect().top;
      if (top >= y - 12 && top <= y + 200) {
        paint(region.dataset.regionName || "Overview");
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
      const region = stageHit.dataset.regionName || "";
      const label = stageHit.dataset.stageLabel || "";
      paint(region && label ? `${region} · ${label}` : label || region || "Overview");
      return;
    }
    let regionHit: HTMLElement | null = null;
    for (let i = regions.length - 1; i >= 0; i -= 1) {
      if (regions[i].getBoundingClientRect().top <= y) {
        regionHit = regions[i];
        break;
      }
    }
    paint(regionHit?.dataset.regionName || "Overview");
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
