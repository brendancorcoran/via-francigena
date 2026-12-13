/**
 * Document scroll-lock for full-viewport map expand.
 * Kept separate from map-app so the SPA router can clear it without
 * pulling MapLibre into the app entry chunk.
 */

export const MAP_EXPANDED_LOCK = "map-expanded-lock";
export const MAP_EXPANDED_SHELL = "is-map-expanded";

/** Drop only the html/body overflow lock (safe during SPA navigation). */
export function clearMapExpandedScrollLock(): void {
  document.documentElement.classList.remove(MAP_EXPANDED_LOCK);
  document.body.classList.remove(MAP_EXPANDED_LOCK);
}

/** Drop html/body overflow lock and any leftover expanded shells. */
export function clearMapExpandedLock(): void {
  clearMapExpandedScrollLock();
  document.querySelectorAll(`.${MAP_EXPANDED_SHELL}`).forEach((el) => {
    el.classList.remove(MAP_EXPANDED_SHELL);
  });
}
