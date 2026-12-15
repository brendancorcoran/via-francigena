/**
 * Screen-space occlusion badges for stage pins that cover stay markers.
 * Shared by Route map (ProgressiveMarkers) and Stage map (start pin).
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { stageMarkerScaleForZoom } from "./stage-marker-scale";

/** Visual radius of `.vf-marker__pin` (32px) + white outer ring (~2.5px) at full size. */
export const STAGE_PIN_RADIUS_PX = 18.5;
/** Visual radius of `.vf-stay-marker` (28px). */
export const STAY_MARKER_RADIUS_PX = 14;
/**
 * Centres closer than this → stay is covered / mostly hidden behind the stage pin.
 * Tuned on Stage 21 (Orio Litta) vs Ostello Grangia Benedettina (~40 m apart).
 */
export const OCCLUSION_THRESHOLD_PX = STAGE_PIN_RADIUS_PX + STAY_MARKER_RADIUS_PX * 0.5; // 32
/** Target screen separation after click-to-reveal (pin clears the stay). */
export const REVEAL_SEPARATION_PX = STAGE_PIN_RADIUS_PX + STAY_MARKER_RADIUS_PX + 14; // 53
export const REVEAL_MAX_ZOOM = 16.75;
export const REVEAL_MIN_ZOOM = 13.5;

const BADGE_CLASS = "vf-marker__stay-badge";

const BED_ICON = `<svg class="vf-marker__stay-badge-icon" width="10" height="10" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M1.5 13.25V7.5A1.5 1.5 0 0 1 3 6h1.25V4.75A1.75 1.75 0 0 1 6 3h4a1.75 1.75 0 0 1 1.75 1.75V6H13a1.5 1.5 0 0 1 1.5 1.5v5.75h-1.25v-1.5H2.75v1.5H1.5Zm4-7.5h5V4.75a.5.5 0 0 0-.5-.5H6a.5.5 0 0 0-.5.5V5.75ZM2.75 10.5h10.5V7.5a.25.25 0 0 0-.25-.25H3a.25.25 0 0 0-.25.25v3Z"/></svg>`;

export type StagePinTarget = {
  id: string;
  lon: number;
  lat: number;
  element: HTMLElement;
};

export type StayPinTarget = {
  id: string;
  lon: number;
  lat: number;
};

export type StayOcclusionController = {
  setStagePins: (pins: StagePinTarget[]) => void;
  setStayPins: (stays: StayPinTarget[]) => void;
  setEnabled: (enabled: boolean) => void;
  refresh: () => void;
  destroy: () => void;
};

function mercatorY(lat: number): number {
  const sin = Math.sin((lat * Math.PI) / 180);
  const y = 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
  return Math.min(1, Math.max(0, y));
}

/** Screen-pixel distance between two lng/lats at a given zoom (Web Mercator / 512px tiles). */
export function projectedDistancePx(
  a: { lon: number; lat: number },
  b: { lon: number; lat: number },
  zoom: number,
): number {
  const world = 512 * 2 ** zoom;
  const x1 = ((a.lon + 180) / 360) * world;
  const x2 = ((b.lon + 180) / 360) * world;
  const y1 = mercatorY(a.lat) * world;
  const y2 = mercatorY(b.lat) * world;
  return Math.hypot(x2 - x1, y2 - y1);
}

export function zoomForSeparation(
  stage: { lon: number; lat: number },
  stays: { lon: number; lat: number }[],
  separationPx: number,
  maxZoom = REVEAL_MAX_ZOOM,
  minZoom = REVEAL_MIN_ZOOM,
): number {
  if (!stays.length) return Math.max(minZoom, Math.min(maxZoom, 14));
  let lo = minZoom;
  let hi = maxZoom;
  for (let i = 0; i < 18; i += 1) {
    const mid = (lo + hi) / 2;
    const minDist = Math.min(...stays.map((s) => projectedDistancePx(stage, s, mid)));
    if (minDist >= separationPx) hi = mid;
    else lo = mid;
  }
  return Math.min(maxZoom, Math.max(minZoom, hi));
}

function badgeLabel(count: number): string {
  return count === 1
    ? "1 stay hidden here — click to zoom in"
    : `${count} stays hidden here — click to zoom in`;
}

function ensureBadge(host: HTMLElement): HTMLButtonElement {
  let badge = host.querySelector<HTMLButtonElement>(`.${BADGE_CLASS}`);
  if (badge) return badge;
  badge = document.createElement("button");
  badge.type = "button";
  badge.className = BADGE_CLASS;
  badge.hidden = true;
  badge.setAttribute("aria-hidden", "true");
  badge.innerHTML = `${BED_ICON}<span class="vf-marker__stay-badge-count">0</span>`;
  host.appendChild(badge);
  return badge;
}

function hideBadge(host: HTMLElement): void {
  const badge = host.querySelector<HTMLButtonElement>(`.${BADGE_CLASS}`);
  if (!badge) return;
  badge.hidden = true;
  badge.setAttribute("aria-hidden", "true");
  badge.removeAttribute("title");
  badge.removeAttribute("aria-label");
}

function showBadge(host: HTMLElement, count: number): HTMLButtonElement {
  const badge = ensureBadge(host);
  const label = badgeLabel(count);
  const countEl = badge.querySelector(".vf-marker__stay-badge-count");
  if (countEl) countEl.textContent = String(count);
  badge.hidden = false;
  badge.removeAttribute("aria-hidden");
  badge.title = label;
  badge.setAttribute("aria-label", label);
  return badge;
}

export function createStayOcclusionController(
  map: MapLibreMap,
  opts: {
    thresholdPx?: number;
    revealSeparationPx?: number;
    maxZoom?: number;
  } = {},
): StayOcclusionController {
  const thresholdPx = opts.thresholdPx ?? OCCLUSION_THRESHOLD_PX;
  const revealSeparationPx = opts.revealSeparationPx ?? REVEAL_SEPARATION_PX;
  const maxZoom = opts.maxZoom ?? REVEAL_MAX_ZOOM;

  let stagePins: StagePinTarget[] = [];
  let stayPins: StayPinTarget[] = [];
  let enabled = false;
  let destroyed = false;
  let raf = 0;
  /** Stay ids currently counted under each stage pin (for reveal zoom). */
  let occludedByStage = new Map<string, StayPinTarget[]>();

  const onBadgeActivate = (stage: StagePinTarget, e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if ("stopImmediatePropagation" in e) {
      (e as Event & { stopImmediatePropagation: () => void }).stopImmediatePropagation();
    }
    const occluded = occludedByStage.get(stage.id) || [];
    if (!occluded.length) return;
    const centerLon =
      (stage.lon + occluded.reduce((s, x) => s + x.lon, 0)) / (1 + occluded.length);
    const centerLat =
      (stage.lat + occluded.reduce((s, x) => s + x.lat, 0)) / (1 + occluded.length);
    const zoom = zoomForSeparation(stage, occluded, revealSeparationPx, maxZoom);
    // Nudge slightly past the separation target so the badge clears cleanly.
    const targetZoom = Math.min(maxZoom, Math.max(map.getZoom(), zoom) + 0.15);
    map.easeTo({
      center: [centerLon, centerLat],
      zoom: targetZoom,
      duration: 750,
      essential: true,
    });
  };

  const clearAllBadges = () => {
    for (const pin of stagePins) hideBadge(pin.element);
    occludedByStage = new Map();
  };

  const recompute = () => {
    if (destroyed) return;
    raf = 0;
    if (!enabled || !stayPins.length || !stagePins.length) {
      clearAllBadges();
      return;
    }

    // Style / container may already be gone during SPA unmount.
    try {
      if (!map.getStyle?.() || !map.getContainer?.()?.isConnected) {
        clearAllBadges();
        return;
      }
    } catch {
      clearAllBadges();
      return;
    }

    const next = new Map<string, StayPinTarget[]>();
    let canvas: HTMLCanvasElement | null = null;
    let zoom = 14;
    try {
      canvas = map.getCanvas();
      zoom = map.getZoom();
    } catch {
      clearAllBadges();
      return;
    }
    // Match ProgressiveMarkers zoom scale so badges track the visual pin, not the layout box.
    const pinScale = stageMarkerScaleForZoom(zoom);
    const fullPinRadius = thresholdPx - STAY_MARKER_RADIUS_PX * 0.5;
    const scaledThreshold = Math.max(
      STAY_MARKER_RADIUS_PX + 4,
      fullPinRadius * pinScale + STAY_MARKER_RADIUS_PX * 0.5,
    );
    const viewW = canvas?.clientWidth || 0;
    const viewH = canvas?.clientHeight || 0;
    // Pad so pins near the edge still get badges as they enter the frame.
    const pad = scaledThreshold + 48;

    for (const pin of stagePins) {
      // Skip pins not currently in the map (overview mode removes them).
      if (!pin.element.isConnected) {
        hideBadge(pin.element);
        continue;
      }
      let stagePt: { x: number; y: number };
      try {
        stagePt = map.project([pin.lon, pin.lat]);
      } catch {
        hideBadge(pin.element);
        continue;
      }
      // Off-screen pins keep their stays occluded geographically, but hide the
      // badge DOM so zoomed-in views don't leave dozens of hidden badges mounted.
      if (
        viewW > 0 &&
        viewH > 0 &&
        (stagePt.x < -pad || stagePt.y < -pad || stagePt.x > viewW + pad || stagePt.y > viewH + pad)
      ) {
        hideBadge(pin.element);
        continue;
      }
      const hit: StayPinTarget[] = [];
      for (const stay of stayPins) {
        let stayPt: { x: number; y: number };
        try {
          stayPt = map.project([stay.lon, stay.lat]);
        } catch {
          continue;
        }
        const dist = Math.hypot(stayPt.x - stagePt.x, stayPt.y - stagePt.y);
        if (dist < scaledThreshold) hit.push(stay);
      }
      if (hit.length) {
        next.set(pin.id, hit);
        const badge = showBadge(pin.element, hit.length);
        badge.onclick = (e) => onBadgeActivate(pin, e);
        badge.onpointerdown = (e) => {
          e.stopPropagation();
        };
        badge.onkeydown = (e) => {
          if (e.key === "Enter" || e.key === " ") onBadgeActivate(pin, e);
        };
      } else {
        hideBadge(pin.element);
      }
    }
    occludedByStage = next;
  };

  const schedule = () => {
    if (destroyed || raf) return;
    raf = requestAnimationFrame(recompute);
  };

  const onLoad = () => schedule();
  const onZoom = () => schedule();
  const onZoomEnd = () => recompute();
  const onMoveEnd = () => recompute();

  map.on("load", onLoad);
  map.on("zoom", onZoom);
  map.on("zoomend", onZoomEnd);
  map.on("moveend", onMoveEnd);

  return {
    setStagePins(pins) {
      stagePins = pins;
    },
    setStayPins(stays) {
      stayPins = stays;
    },
    setEnabled(next) {
      enabled = next;
      if (!next) clearAllBadges();
      else schedule();
    },
    refresh() {
      recompute();
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      try {
        map.off("load", onLoad);
        map.off("zoom", onZoom);
        map.off("zoomend", onZoomEnd);
        map.off("moveend", onMoveEnd);
      } catch {
        /* map already gone */
      }
      clearAllBadges();
      stagePins = [];
      stayPins = [];
      enabled = false;
    },
  };
}
