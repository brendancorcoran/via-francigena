/**
 * Shared Route section tabs — Overview / Interactive map / Stages.
 * Placed under the dark title band on journey, route, stage, and stages pages.
 * Primary nav still has a single “The Route” item → /journey.html (no dropdown).
 */

export type RouteSectionTab = "overview" | "map" | "stages";

const TABS: { id: RouteSectionTab; label: string; href: string }[] = [
  { id: "overview", label: "Overview", href: "/journey.html" },
  { id: "map", label: "Interactive map", href: "/route.html" },
  { id: "stages", label: "Stages", href: "/stages.html" },
];

/** Markup for the three Route section tabs. */
export function routeSectionTabsHTML(current: RouteSectionTab): string {
  const links = TABS.map((t) => {
    const currentAttr = t.id === current ? ' aria-current="page"' : "";
    return `<a class="route-section-tabs__link" href="${t.href}"${currentAttr}>${t.label}</a>`;
  }).join("\n      ");
  return `<nav class="route-section-tabs" aria-label="Route sections">
  <div class="route-section-tabs__inner wrap">
    <div class="route-section-tabs__list" role="list">
      ${links}
    </div>
  </div>
</nav>`;
}
