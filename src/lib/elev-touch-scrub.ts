/**
 * Touch/pen gesture gate for interactive elevation profiles.
 *
 * Vertical pans must scroll the page (no scrub, no preventDefault) when the
 * caller uses `touch-action: pan-y` (stage / region charts).
 * Horizontal pans scrub the marker. A tap with no real movement jumps the marker.
 * Mouse hover/scrub is left to the caller — this only handles touch/pen.
 *
 * Map elev strip: Android Chrome cancels a sliding gesture when the browser
 * claims pan-y scrolling — tap still works (pointerup → scrub), slide does not
 * (pointercancel before scrub locks). Pass `{ captureOnDown: true }` and set
 * `touch-action: none` on the strip so moves keep firing.
 *
 * Important: after a vertical pan the browser often fires pointercancel on a
 * parent (e.g. #region-elev), not on the profile element. Reset must not rely
 * on the cancel target — clear state on every new pointerdown, on document
 * pointercancel/up for our pointerId, and on lostpointercapture.
 */

export const ELEV_TOUCH_SLOP_PX = 9;

export type ElevTouchScrubHandlers = {
  /** Sample the profile at a viewport X while scrubbing or on tap. */
  scrubAtClientX: (clientX: number) => void;
  /** Optional clear when a vertical scroll wins before any scrub. */
  clear?: () => void;
};

export type ElevTouchScrubOptions = {
  /**
   * Capture the pointer on pointerdown (map elev strip).
   * Prevents Android Chrome from pointercancel-ing a horizontal slide when it
   * would otherwise claim the gesture for scrolling. Pair with touch-action: none.
   */
  captureOnDown?: boolean;
};

type Mode = "pending" | "scrub" | "scroll";

function isTouchLike(pe: PointerEvent): boolean {
  return pe.pointerType === "touch" || pe.pointerType === "pen";
}

/**
 * Wire touch/pen direction gating on an elev profile element.
 * Default: caller sets `touch-action: pan-y` in CSS (page scroll wins vertically).
 * Map strip: pass `{ captureOnDown: true }` and `touch-action: none`.
 * Returns destroy().
 */
export function wireElevTouchScrub(
  el: HTMLElement | SVGElement,
  handlers: ElevTouchScrubHandlers,
  opts: ElevTouchScrubOptions = {},
): () => void {
  const captureOnDown = Boolean(opts.captureOnDown);
  let mode: Mode = "pending";
  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let didScrub = false;

  const reset = (): void => {
    mode = "pending";
    pointerId = null;
    didScrub = false;
  };

  const releaseCapture = (id: number): void => {
    try {
      if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
    } catch {
      /* ignore */
    }
  };

  /** End the active gesture. allowTap only when the lift is a real pointerup. */
  const endGesture = (pe: PointerEvent, allowTap: boolean): void => {
    if (pointerId === null || pe.pointerId !== pointerId) return;
    if (allowTap && mode === "pending" && !didScrub && isTouchLike(pe)) {
      handlers.scrubAtClientX(pe.clientX);
    }
    releaseCapture(pe.pointerId);
    reset();
  };

  const onDown = (e: Event): void => {
    const pe = e as PointerEvent;
    if (!isTouchLike(pe) || pe.button !== 0) return;
    // Always start fresh — a prior cancel may have landed off-element and left
    // pointerId set, which would otherwise ignore every later touch.
    if (pointerId !== null) releaseCapture(pointerId);
    reset();
    pointerId = pe.pointerId;
    startX = pe.clientX;
    startY = pe.clientY;
    mode = "pending";
    didScrub = false;
    // Capture immediately so slide moves keep targeting us (tap already worked
    // without this; Android pan-y would cancel before scrub locked).
    if (captureOnDown) {
      try {
        el.setPointerCapture(pe.pointerId);
      } catch {
        /* ignore */
      }
    }
    // Do not preventDefault on down — vertical page scroll (pan-y callers) must
    // stay free until direction is known; captureOnDown pairs with touch-action:none.
  };

  const onMove = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pointerId === null || pe.pointerId !== pointerId) return;
    if (!isTouchLike(pe)) return;

    const dx = pe.clientX - startX;
    const dy = pe.clientY - startY;

    if (mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < ELEV_TOUCH_SLOP_PX) {
        // With captureOnDown + touch-action:none, block native scroll during slop.
        if (captureOnDown && pe.cancelable) pe.preventDefault();
        return;
      }
      if (Math.abs(dy) > Math.abs(dx)) {
        handlers.clear?.();
        releaseCapture(pe.pointerId);
        // Vertical scroll wins — free the gate immediately. Do not wait for a
        // cancel/up that may target a parent container instead of `el`.
        reset();
        return;
      }
      mode = "scrub";
      if (!captureOnDown) {
        try {
          el.setPointerCapture(pe.pointerId);
        } catch {
          /* ignore */
        }
      }
      didScrub = true;
      handlers.scrubAtClientX(pe.clientX);
      if (pe.cancelable) pe.preventDefault();
      return;
    }

    if (mode === "scrub") {
      handlers.scrubAtClientX(pe.clientX);
      if (pe.cancelable) pe.preventDefault();
    }
  };

  const onUp = (e: Event): void => {
    endGesture(e as PointerEvent, true);
  };

  const onCancel = (e: Event): void => {
    endGesture(e as PointerEvent, false);
  };

  const onLostCapture = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pointerId !== null && pe.pointerId === pointerId) reset();
  };

  // Document capture: cancel/up often retargets to #region-elev (or body), not the SVG.
  const onDocUp = (e: Event): void => {
    endGesture(e as PointerEvent, true);
  };
  const onDocCancel = (e: Event): void => {
    endGesture(e as PointerEvent, false);
  };

  // Native touchmove: Android Chrome may still need preventDefault on the Touch
  // Event path even when Pointer Events are wired (captureOnDown / none only).
  const onTouchMove = (e: Event): void => {
    if (!captureOnDown) return;
    if (pointerId === null) return;
    const te = e as TouchEvent;
    if (mode === "scrub" || mode === "pending") {
      if (te.cancelable) te.preventDefault();
    }
    // Drive scrub from the touch point when we already locked horizontal —
    // covers rare cases where pointermove is suppressed after capture.
    if (mode === "scrub" && te.touches.length > 0) {
      handlers.scrubAtClientX(te.touches[0].clientX);
    }
  };

  el.addEventListener("pointerdown", onDown, { passive: true });
  el.addEventListener("pointermove", onMove, { passive: false });
  el.addEventListener("pointerup", onUp, { passive: true });
  el.addEventListener("pointercancel", onCancel, { passive: true });
  el.addEventListener("lostpointercapture", onLostCapture);
  if (captureOnDown) {
    el.addEventListener("touchmove", onTouchMove, { passive: false });
  }
  document.addEventListener("pointerup", onDocUp, true);
  document.addEventListener("pointercancel", onDocCancel, true);

  return () => {
    el.removeEventListener("pointerdown", onDown);
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", onCancel);
    el.removeEventListener("lostpointercapture", onLostCapture);
    if (captureOnDown) {
      el.removeEventListener("touchmove", onTouchMove);
    }
    document.removeEventListener("pointerup", onDocUp, true);
    document.removeEventListener("pointercancel", onDocCancel, true);
    if (pointerId !== null) releaseCapture(pointerId);
    reset();
  };
}
