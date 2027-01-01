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

type JourneyHistoryState = {
  /** True when this history entry is a region jump we pushed this session. */
  journeyRegion?: boolean;
  /** Region hashes from the overview up to this entry ( fore/back stack). */
  regionStack?: string[];
};

function isRegionHash(hash: string): boolean {
  return /^#region-[\w-]+$/i.test(hash);
}

function readJourneyState(state: unknown = history.state): JourneyHistoryState {
  return state && typeof state === "object" ? (state as JourneyHistoryState) : {};
}

/** Depth of region entries we pushed (0 for shared-link landings with no state). */
function regionStackDepth(state: unknown = history.state): number {
  const st = readJourneyState(state);
  if (Array.isArray(st.regionStack) && st.regionStack.length) return st.regionStack.length;
  return st.journeyRegion && isRegionHash(location.hash) ? 1 : 0;
}

function initJourneyStickyNav(): void {
  const select = document.querySelector<HTMLSelectElement>("#journey-region-select");
  const here = document.querySelector<HTMLElement>("#journey-stickynav-here");
  const nameEl = document.querySelector<HTMLElement>(".journey-stickynav__name");
  const stageEl = document.querySelector<HTMLElement>(".journey-stickynav__stage");
  const metaEl = document.querySelector<HTMLElement>(".journey-stickynav__meta");
  if (!select || !here || !nameEl || !stageEl || !metaEl) return;

  // Own Back/Forward scroll so hash restores use sticky-aware jumps, not the
  // browser's default hash scroll (which lands under the sticky bar).
  try {
    history.scrollRestoration = "manual";
  } catch {
    /* older WebViews */
  }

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

  /**
   * History model (one entry per distinct region pick):
   * - Each jump to a different #region-* pushes a history entry so Back walks
   *   Lombardy → Piedmont → Switzerland → overview, then leaves the page.
   * - Re-picking the region already showing is a no-op (no duplicate entry).
   * - Top pops the whole region stack (history.go(-N)) so the next Back leaves.
   * - Shared links / reload with #region-X do not push an extra entry.
   * - Forward replays the region stack in order.
   */
  /** Scroll Y to restore when Back finally leaves the region stack. */
  let overviewScrollY = 0;
  /** Pending overview Y for the next non-region popstate (Top forces 0). */
  let pendingOverviewScrollY = 0;

  const syncRegionHash = (hash: string) => {
    const cur = location.hash || "";
    if (cur === hash) return; // same region already showing — no duplicate entry
    if (!isRegionHash(hash)) {
      history.replaceState(null, "", hash);
      return;
    }
    let stack: string[];
    if (isRegionHash(cur)) {
      const prev = readJourneyState().regionStack;
      stack = Array.isArray(prev) && prev.length ? [...prev, hash] : [cur, hash];
    } else {
      overviewScrollY = window.scrollY;
      pendingOverviewScrollY = overviewScrollY;
      stack = [hash];
    }
    history.pushState(
      { journeyRegion: true, regionStack: stack } satisfies JourneyHistoryState,
      "",
      hash,
    );
  };

  /** Bumped to cancel in-flight region settle rAF/timeouts (Back can outrun them). */
  let jumpGen = 0;

  const jumpToRegion = (hash: string, opts: { updateHistory?: boolean } = {}) => {
    const { updateHistory = true } = opts;
    const region = document.querySelector<HTMLElement>(hash);
    const target =
      region?.querySelector<HTMLElement>(".journey-region__banner") || region;
    if (!target) return;
    const gen = ++jumpGen;
    // Paint first so the stickynav grows to the destination meta before we
    // measure clearOffset — otherwise long rows (e.g. Lazio) expand over the h2.
    // Opener jump: stage line shows the region date range (not a prior stage).
    const openerLabel = region?.dataset.regionDates?.trim() || "";
    paintFromRegion(region, openerLabel);
    // Sync history before scrolling so overviewScrollY is the pre-jump position.
    if (updateHistory) syncRegionHash(hash);
    const settle = () => {
      if (gen !== jumpGen) return;
      scrollElBelowSticky(target);
    };
    settle();
    // Re-park after layout: lazy images above the target can still decode and
    // shove the banner down; keep destination paint (don't let update() briefly
    // re-select the previous region while the banner sits ~100px under the bar).
    requestAnimationFrame(() => {
      if (gen !== jumpGen) return;
      settle();
      requestAnimationFrame(() => {
        if (gen !== jumpGen) return;
        settle();
        paintFromRegion(region, openerLabel);
      });
    });
    window.setTimeout(() => {
      if (gen !== jumpGen) return;
      settle();
      paintFromRegion(region, openerLabel);
    }, 160);
  };

  const showOverview = (scrollY: number) => {
    jumpGen += 1; // cancel pending region re-parks so Back stays at overview
    scrollInstant(scrollY);
    paint({ name: "Overview" });
  };

  select.addEventListener("change", () => {
    const hash = select.value;
    if (!hash) return;
    jumpToRegion(hash);
    select.selectedIndex = 0;
  });

  // In-page region index / "Next region" links — same history + sticky offset.
  document.querySelector("#journey-fragment")?.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest?.("a[href^='#']");
    if (!a) return;
    const href = a.getAttribute("href") || "";
    if (!isRegionHash(href)) return;
    e.preventDefault();
    jumpToRegion(href);
  });

  // Back to top — scroll the splash/title clear of sticky chrome
  document.querySelector<HTMLAnchorElement>(".journey-stickynav__top")?.addEventListener("click", (e) => {
    e.preventDefault();
    const cur = location.hash || "";
    const depth = regionStackDepth();
    if (depth > 0 && isRegionHash(cur)) {
      // Pop every region entry we pushed so the next Back leaves the page.
      pendingOverviewScrollY = 0;
      history.go(-depth);
      return;
    }
    showOverview(0);
    if (cur !== "#journey-title") {
      history.replaceState(null, "", "#journey-title");
    }
  });

  window.addEventListener("popstate", () => {
    if (isRegionHash(location.hash)) {
      jumpToRegion(location.hash, { updateHistory: false });
      return;
    }
    showOverview(pendingOverviewScrollY);
  });

  // Shared / reloaded #region-… links: sticky-aware land (no extra history entry).
  if (isRegionHash(location.hash)) {
    jumpToRegion(location.hash, { updateHistory: false });
  }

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
