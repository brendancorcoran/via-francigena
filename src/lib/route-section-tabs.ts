/**
 * Shared Route section chrome — breadcrumb + Overview / Interactive map / Stages
 * tabs inside the navy splash on journey, route, stage, and stages.
 * Primary nav still has a single “The Route” item → /journey.html (no dropdown).
 */

export type RouteSectionTab = "overview" | "map" | "stages";

const TABS: { id: RouteSectionTab; label: string; href: string }[] = [
  { id: "overview", label: "Overview", href: "/journey.html" },
  { id: "map", label: "Interactive map", href: "/route.html" },
  { id: "stages", label: "Stages", href: "/stages.html" },
];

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
  const items = TABS.map((t) => {
    const currentAttr = t.id === current ? ' aria-current="page"' : "";
    if (t.id === "map") {
      return (
        `<li class="route-section-tabs__item">` +
        `<a class="route-section-tabs__link" href="${t.href}" aria-label="Interactive map"${currentAttr}>` +
        `<span class="route-section-tabs__label-full">Interactive map</span>` +
        `<span class="route-section-tabs__label-short" aria-hidden="true">Map</span>` +
        `</a></li>`
      );
    }
    return `<li class="route-section-tabs__item"><a class="route-section-tabs__link" href="${t.href}"${currentAttr}>${t.label}</a></li>`;
  }).join("\n      ");
  return `<nav class="route-section-tabs" aria-label="Route sections">
  <div class="route-section-tabs__row">
    <ul class="route-section-tabs__list">
      ${items}
    </ul>
  </div>
</nav>`;
}
