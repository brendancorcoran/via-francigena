/**
 * Touch/pen gesture gate for interactive elevation profiles.
 *
 * Vertical pans must scroll the page (no scrub, no preventDefault).
 * Horizontal pans scrub the marker. A tap with no real movement jumps the marker.
 * Mouse hover/scrub is left to the caller — this only handles touch/pen.
 */

export const ELEV_TOUCH_SLOP_PX = 9;

export type ElevTouchScrubHandlers = {
  /** Sample the profile at a viewport X while scrubbing or on tap. */
  scrubAtClientX: (clientX: number) => void;
  /** Optional clear when a vertical scroll wins before any scrub. */
  clear?: () => void;
};

type Mode = "pending" | "scrub" | "scroll";

function isTouchLike(pe: PointerEvent): boolean {
  return pe.pointerType === "touch" || pe.pointerType === "pen";
}

/**
 * Wire touch/pen direction gating on an elev profile element.
 * Caller should set `touch-action: pan-y` in CSS.
 * Returns destroy().
 */
export function wireElevTouchScrub(
  el: HTMLElement | SVGElement,
  handlers: ElevTouchScrubHandlers,
): () => void {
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

  const onDown = (e: Event): void => {
    const pe = e as PointerEvent;
    if (!isTouchLike(pe) || pe.button !== 0) return;
    // One active gesture at a time.
    if (pointerId !== null) return;
    pointerId = pe.pointerId;
    startX = pe.clientX;
    startY = pe.clientY;
    mode = "pending";
    didScrub = false;
    // Do not preventDefault — vertical must remain free to scroll.
  };

  const onMove = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pointerId === null || pe.pointerId !== pointerId) return;
    if (!isTouchLike(pe)) return;

    const dx = pe.clientX - startX;
    const dy = pe.clientY - startY;

    if (mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < ELEV_TOUCH_SLOP_PX) return;
      if (Math.abs(dy) > Math.abs(dx)) {
        mode = "scroll";
        handlers.clear?.();
        // Release so the browser owns the pan; never preventDefault.
        try {
          if (el.hasPointerCapture?.(pe.pointerId)) el.releasePointerCapture(pe.pointerId);
        } catch {
          /* ignore */
        }
        return;
      }
      mode = "scrub";
      try {
        el.setPointerCapture(pe.pointerId);
      } catch {
        /* ignore */
      }
      didScrub = true;
      handlers.scrubAtClientX(pe.clientX);
      // Horizontal scrub — block page scroll for the rest of this gesture.
      if (pe.cancelable) pe.preventDefault();
      return;
    }

    if (mode === "scrub") {
      handlers.scrubAtClientX(pe.clientX);
      if (pe.cancelable) pe.preventDefault();
      return;
    }
    // mode === "scroll": let the page scroll; no preventDefault, no scrub.
  };

  const onUp = (e: Event): void => {
    const pe = e as PointerEvent;
    if (pointerId === null || pe.pointerId !== pointerId) return;
    if (!isTouchLike(pe)) {
      reset();
      return;
    }

    if (mode === "pending" && !didScrub) {
      // Tap with no real movement → jump marker.
      handlers.scrubAtClientX(pe.clientX);
    }

    try {
      if (el.hasPointerCapture?.(pe.pointerId)) el.releasePointerCapture(pe.pointerId);
    } catch {
      /* ignore */
    }
    reset();
  };

  // Non-passive move so we can preventDefault only after horizontal scrub wins.
  el.addEventListener("pointerdown", onDown, { passive: true });
  el.addEventListener("pointermove", onMove, { passive: false });
  el.addEventListener("pointerup", onUp, { passive: true });
  el.addEventListener("pointercancel", onUp, { passive: true });

  return () => {
    el.removeEventListener("pointerdown", onDown);
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", onUp);
    reset();
  };
}
