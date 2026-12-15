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

  select.addEventListener("change", () => {
    const hash = select.value;
    if (!hash) return;
    const target = document.querySelector(hash);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      history.replaceState(null, "", hash);
    }
    select.value = "";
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
