/**
 * Shared section chrome — cream/gold tab buttons inside the navy splash.
 * Used by The Route (Overview / Map / Stages), Pray, and About families.
 * Keep button look identical; only the tab list/count differs.
 */

export type RouteSectionTab = "overview" | "map" | "stages";
export type PraySectionTab = "pray" | "request-prayer" | "prayer-calendar";
export type JoinSectionTab = "join" | "travel" | "walking";
export type AboutSectionTab =
  | "about"
  | "letter"
  | "history"
  | "ordinariate"
  | "credits"
  | "information-sources";

type TabDef = { id: string; label: string; href: string; external?: boolean };

const ROUTE_TABS: TabDef[] = [
  { id: "overview", label: "Overview", href: "/journey.html" },
  { id: "map", label: "Map", href: "/route.html" },
  { id: "stages", label: "Stages", href: "/stages.html" },
];

const PRAY_TABS: TabDef[] = [
  { id: "pray", label: "Pray", href: "/pray.html" },
  { id: "request-prayer", label: "Request a prayer", href: "/request-a-prayer.html" },
  { id: "prayer-calendar", label: "Prayer calendar", href: "/prayer-calendar.html" },
];

const JOIN_TABS: TabDef[] = [
  { id: "join", label: "Join", href: "/join.html" },
  { id: "travel", label: "Travel", href: "/travel.html" },
  { id: "walking", label: "Walking and preparation", href: "/walking-and-preparation.html" },
];

const ABOUT_TABS: TabDef[] = [
  { id: "about", label: "About", href: "/about.html" },
  { id: "letter", label: "Letter", href: "/letter.html" },
  { id: "history", label: "History", href: "/history.html" },
  {
    id: "ordinariate",
    label: "Ordinariate",
    href: "https://www.ordinariate.org.uk/",
    external: true,
  },
  { id: "credits", label: "Photo credits", href: "/credits.html" },
  {
    id: "information-sources",
    label: "Information sources",
    href: "/information-sources.html",
  },
];

function tabsHTML(
  tabs: TabDef[],
  current: string,
  opts: { ariaLabel: string; listClass?: string; navClass?: string },
): string {
  const items = tabs
    .map((t) => {
      const currentAttr = !t.external && t.id === current ? ' aria-current="page"' : "";
      const ext = t.external ? ' target="_blank" rel="noopener noreferrer"' : "";
      return `<li class="route-section-tabs__item"><a class="route-section-tabs__link" href="${t.href}"${currentAttr}${ext}>${t.label}</a></li>`;
    })
    .join("\n      ");
  const navClass = ["route-section-tabs", opts.navClass].filter(Boolean).join(" ");
  const listClass = ["route-section-tabs__list", opts.listClass].filter(Boolean).join(" ");
  return `<nav class="${navClass}" aria-label="${opts.ariaLabel}">
  <div class="route-section-tabs__row">
    <ul class="${listClass}">
      ${items}
    </ul>
  </div>
</nav>`;
}

/**
 * HOME › THE ROUTE — same on all four Route pages so tab tops stay aligned.
 * On journey, THE ROUTE is the current (unlinked) crumb; elsewhere it links to /journey.html.
 */
export function routeFamilyBreadcrumbHTML(onJourney: boolean): string {
  const routeCrumb = onJourney
    ? `<li class="breadcrumbs__item"><span aria-current="page">The Route</span></li>`
    : `<li class="breadcrumbs__item"><a href="/journey.html">The Route</a></li>`;
  return `<nav class="breadcrumbs" aria-label="Breadcrumb"><ol class="breadcrumbs__list"><li class="breadcrumbs__item"><a href="/">Home</a></li><li class="breadcrumbs__sep" aria-hidden="true">›</li>${routeCrumb}</ol></nav>`;
}

/** Markup for the three Route section tabs (inside the navy band). */
export function routeSectionTabsHTML(current: RouteSectionTab): string {
  return tabsHTML(ROUTE_TABS, current, { ariaLabel: "Route sections" });
}

/** Pray | Request a prayer | Prayer calendar — same button look as Route tabs. */
export function praySectionTabsHTML(current: PraySectionTab): string {
  return tabsHTML(PRAY_TABS, current, {
    ariaLabel: "Pray sections",
    listClass: "route-section-tabs__list--wrap route-section-tabs__list--auto",
  });
}

/** Join | Travel | Walking and preparation — same button look as Pray tabs. */
export function joinSectionTabsHTML(current: JoinSectionTab): string {
  return tabsHTML(JOIN_TABS, current, {
    ariaLabel: "Join sections",
    listClass: "route-section-tabs__list--wrap route-section-tabs__list--auto",
  });
}

/** HOME › Join — shared crumb for Join family pages. */
export function joinFamilyBreadcrumbHTML(onJoin: boolean): string {
  const joinCrumb = onJoin
    ? `<li class="breadcrumbs__item"><span aria-current="page">Join</span></li>`
    : `<li class="breadcrumbs__item"><a href="/join.html">Join</a></li>`;
  return `<nav class="breadcrumbs" aria-label="Breadcrumb"><ol class="breadcrumbs__list"><li class="breadcrumbs__item"><a href="/">Home</a></li><li class="breadcrumbs__sep" aria-hidden="true">›</li>${joinCrumb}</ol></nav>`;
}

/** About | Letter | History | Ordinariate | Photo credits | Information sources. */
export function aboutSectionTabsHTML(current: AboutSectionTab): string {
  return tabsHTML(ABOUT_TABS, current, {
    ariaLabel: "About sections",
    listClass: "route-section-tabs__list--wrap route-section-tabs__list--auto",
  });
}

/** HOME › About — shared crumb for About family pages. */
export function aboutFamilyBreadcrumbHTML(onAbout: boolean): string {
  const aboutCrumb = onAbout
    ? `<li class="breadcrumbs__item"><span aria-current="page">About</span></li>`
    : `<li class="breadcrumbs__item"><a href="/about.html">About</a></li>`;
  return `<nav class="breadcrumbs" aria-label="Breadcrumb"><ol class="breadcrumbs__list"><li class="breadcrumbs__item"><a href="/">Home</a></li><li class="breadcrumbs__sep" aria-hidden="true">›</li>${aboutCrumb}</ol></nav>`;
}
