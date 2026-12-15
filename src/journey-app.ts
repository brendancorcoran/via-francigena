/**
 * Standalone entry for /journey.html — chrome + sticky region/stage wayfinding.
 * The Route page HTML is prerendered at build time into #journey-fragment.
 */
import "./styles/base.css";
import "./styles/accommodations.css"; // stage-photo__meta caption overlay (shared with Stage page)
import "./styles/route-section-tabs.css";
import "./styles/journey.css";
import { ensureChrome, setActiveNav } from "./lib/chrome";
import { purgeServiceWorkers } from "./runtime/sw-purge";

purgeServiceWorkers();
ensureChrome();
// Same nav item as the interactive map — mark The Route current on both pages.
setActiveNav("route");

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
    // Paint first so the stickynav grows to the destination meta before we
    // measure clearOffset — otherwise long rows (e.g. Lazio) expand over the h2.
    // Opener jump: stage line shows the region date range (not a prior stage).
    const openerLabel = region?.dataset.regionDates?.trim() || "";
    paintFromRegion(region, openerLabel);
    const settle = () => scrollElBelowSticky(target);
    settle();
    history.replaceState(null, "", hash);
    // Re-park after layout: lazy images above the target can still decode and
    // shove the banner down; keep destination paint (don't let update() briefly
    // re-select the previous region while the banner sits ~100px under the bar).
    requestAnimationFrame(() => {
      settle();
      requestAnimationFrame(() => {
        settle();
        paintFromRegion(region, openerLabel);
      });
    });
    window.setTimeout(() => {
      settle();
      paintFromRegion(region, openerLabel);
    }, 160);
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

  const regions = [...document.querySelectorAll<HTMLElement>(".journey-region[data-region-name]")];
  if (!regions.length) return;

  const sticky = document.querySelector<HTMLElement>("#journey-stickynav");

  /**
   * Active region = last `.journey-region` whose top has reached / passed just
   * under the sticky bar. Stage line = last stage/rest card *inside that
   * region* whose top has passed the probe. Region intro (photo/copy before
   * the first stage) shows the region with no stage line — never the previous
   * region's last stage.
   *
   * Region slack covers Go-to-region landings: clearOffset parks the banner
   * below the bar, but lazy images above can leave it ~100–160px under the bar
   * for a beat (QA allows stickyBottom+160). Keep enough slack so the jumped-to
   * region stays active instead of the previous region's last stage.
   */
  const update = () => {
    const stickyRect = sticky?.getBoundingClientRect();
    const barBottom = stickyRect ? stickyRect.bottom : 120;
    const y = Math.max(80, barBottom + 4);
    const regionSlack = Math.max(160, (stickyRect?.height || 72) * 2);
    const regionProbe = y + regionSlack;
    const stageProbe = y + 20;

    // Prefer a stage/rest card that is still near the sticky band. That keeps
    // the last stage of a region active when the next region's header peeks
    // into regionProbe, without letting a previous stage (scrolled far above)
    // override the next region's opener.
    const allStageCards = [
      ...document.querySelectorAll<HTMLElement>(
        ".journey-stage[data-stage-label], .journey-rest[data-stage-label]",
      ),
    ];
    let stageCard: HTMLElement | null = null;
    for (let i = allStageCards.length - 1; i >= 0; i -= 1) {
      const top = allStageCards[i].getBoundingClientRect().top;
      if (top <= stageProbe && top >= barBottom - 48) {
        stageCard = allStageCards[i];
        break;
      }
    }
    if (stageCard) {
      const regionFromStage = stageCard.closest<HTMLElement>(".journey-region[data-region-name]");
      if (regionFromStage) {
        paintFromRegion(regionFromStage, stageCard.dataset.stageLabel || "");
        return;
      }
    }

    let regionHit: HTMLElement | null = null;
    for (let i = regions.length - 1; i >= 0; i -= 1) {
      if (regions[i].getBoundingClientRect().top <= regionProbe) {
        regionHit = regions[i];
        break;
      }
    }
    if (!regionHit) {
      paint({ name: "Overview" });
      return;
    }

    // Fall back to stages inside the hit region (may be above the near-band).
    const regionStages = [
      ...regionHit.querySelectorAll<HTMLElement>(
        ".journey-stage[data-stage-label], .journey-rest[data-stage-label]",
      ),
    ];
    let stageLabel = "";
    for (let i = regionStages.length - 1; i >= 0; i -= 1) {
      if (regionStages[i].getBoundingClientRect().top <= stageProbe) {
        stageLabel = regionStages[i].dataset.stageLabel || "";
        break;
      }
    }
    // Region opener in view: show date range so the sticky stage line isn't blank.
    if (!stageLabel) {
      stageLabel = regionHit.dataset.regionDates?.trim() || "";
    }
    paintFromRegion(regionHit, stageLabel);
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

  // Images/maps loading shift layout — refresh active region after media settles.
  const media = document.querySelectorAll<HTMLElement>(
    "#journey-fragment img, #journey-fragment picture, #journey-fragment svg",
  );
  for (const el of media) {
    el.addEventListener("load", onScroll, { passive: true });
  }
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => onScroll());
    for (const region of regions) ro.observe(region);
    if (sticky) ro.observe(sticky);
  }

  update();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initJourneyStickyNav, { once: true });
} else {
  initJourneyStickyNav();
}
