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

/**
 * Compass needle for reset-north — bronze/red-brown north tip, navy south.
 * Rotated via CSS transform on the outer button/icon (bearing → −bearing).
 */
export function iconCompassNeedle(size = 18): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true" focusable="false" class="map-compass__needle">
  <polygon points="12,2.8 15.6,12 12,10.4 8.4,12" fill="#9a5b3c"/>
  <polygon points="12,21.2 15.6,12 12,13.6 8.4,12" fill="#062038"/>
  <circle cx="12" cy="12" r="1.35" fill="#f4efe4" stroke="#062038" stroke-width="0.7"/>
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

/** Clear mountain / elevation-profile silhouette for the Elevation control. */
export function iconElevation(size = 16): string {
  return `<svg ${SVG_ATTRS} width="${size}" height="${size}" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
  <path fill="currentColor" fill-opacity="0.18" stroke="none" d="M1.5 13.2 L4.8 7.2 L7.2 10.1 L10.4 3.6 L14.5 13.2 Z"/>
  <path d="M1.5 13.2 L4.8 7.2 L7.2 10.1 L10.4 3.6 L14.5 13.2"/>
  <path d="M1.5 13.2 H14.5" opacity="0.55"/>
</svg>`;
}

/**
 * Mini colour-key for the collapsed Gradient legend toggle.
 * Three horizontal swatches in the gentle → moderate → steep slope colours —
 * deliberately not a mountain/line so it stays distinct from Elevation.
 */
export function iconSlopeColourKey(size = 14): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
  <rect x="2" y="2.5" width="12" height="2.6" rx="0.7" fill="#1b4332"/>
  <rect x="2" y="6.7" width="12" height="2.6" rx="0.7" fill="#f4a261"/>
  <rect x="2" y="10.9" width="12" height="2.6" rx="0.7" fill="#9b2226"/>
</svg>`;
}
