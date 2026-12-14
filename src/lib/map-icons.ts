/**
 * Inline SVG icons for map chrome — Nunito/Lora latin subsets omit ⌖/⛶
 * and many systems render them as tofu. Keep icons tiny and currentColor.
 */

const SVG_ATTRS =
  'xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"';

/** Crosshair / locate / show-on-map pin. */
export function iconLocate(size = 16): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
  <circle cx="8" cy="8" r="3.1"/>
  <path d="M8 1.5v2.4M8 12.1v2.4M1.5 8h2.4M12.1 8h2.4"/>
</svg>`;
}

/** Expand / fullscreen corners. */
export function iconExpand(size = 16): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
  <path d="M2.5 5.5V2.5h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3"/>
</svg>`;
}

/** Close / × for expanded map. */
export function iconClose(size = 16): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
  <path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/>
</svg>`;
}

/** Magnifying glass for collapsed search. */
export function iconSearch(size = 16): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
  <circle cx="7" cy="7" r="4.2"/>
  <path d="M10.4 10.4L13.5 13.5"/>
</svg>`;
}

/**
 * Compact map-pin for stage rows.
 * Do not reuse SVG_ATTRS here — that sets fill="none", and duplicate fill=
 * attributes leave the first value (none) so a filled pin paints invisible.
 */
export function iconMapPin(size = 16): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
  <path d="M8 1.4c-2.6 0-4.7 2-4.7 4.5 0 3.2 4.1 8.3 4.4 8.7a.4.4 0 0 0 .6 0c.3-.4 4.4-5.5 4.4-8.7C12.7 3.4 10.6 1.4 8 1.4zm0 6.4a1.9 1.9 0 1 1 0-3.8 1.9 1.9 0 0 1 0 3.8z"/>
</svg>`;
}

/** Bold chevron for the mobile “View stage” control (~55% of 36px circle ≈ 20px). */
export function iconChevronRight(size = 20, strokeWidth = 2.5): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">
  <path d="M5.5 2.75L11 8l-5.5 5.25"/>
</svg>`;
}

/** Mountain / elevation profile for the regions-panel elev toggle. */
export function iconElevation(size = 14): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
  <path d="M1.5 12.5L5.2 6.2l2.3 3.1 2.8-4.8L14.5 12.5H1.5z"/>
</svg>`;
}

/** Fit / reset map view to the full route. */
export function iconResetView(size = 16): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
  <rect x="2.5" y="2.5" width="11" height="11" rx="1.2"/>
  <path d="M5 10.2l2.1-3.2 1.7 2.2 1.9-3.2"/>
</svg>`;
}
