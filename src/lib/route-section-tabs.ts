/**
 * Shared Route section tabs — Overview / Interactive map / Stages.
 * First row inside the navy splash on journey, route, stage, and stages.
 * Primary nav still has a single “The Route” item → /journey.html (no dropdown).
 */

export type RouteSectionTab = "overview" | "map" | "stages";

const TABS: { id: RouteSectionTab; label: string; href: string }[] = [
  { id: "overview", label: "Overview", href: "/journey.html" },
  { id: "map", label: "Interactive map", href: "/route.html" },
  { id: "stages", label: "Stages", href: "/stages.html" },
];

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
    <p class="route-section-tabs__kicker">The Route</p>
    <ul class="route-section-tabs__list">
      ${items}
    </ul>
  </div>
</nav>`;
}
