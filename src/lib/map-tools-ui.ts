/**
 * Map chrome UI that must work before MapLibre loads (tools pill, etc.).
 * Kept free of maplibre-gl so Route can wire the 2D▾ panel without parsing ~1MB.
 */

export type CollapsibleMapTools = {
  setOpen: (open: boolean) => void;
  isOpen: () => boolean;
  setModeLabel: (label: string) => void;
  destroy: () => void;
};

/**
 * Collapse a map-glass tools panel (terrain + legend) to a compact mode pill by default.
 * Escape + outside click close the panel when open.
 */
export function enableCollapsibleMapTools(
  panel: HTMLElement,
  opts: { toggle?: HTMLButtonElement | null; modeLabel?: HTMLElement | null; body?: HTMLElement | null } = {},
): CollapsibleMapTools {
  const toggle =
    opts.toggle ||
    panel.querySelector<HTMLButtonElement>(".map-tools-toggle, [data-map-tools-toggle]");
  const body =
    opts.body ||
    panel.querySelector<HTMLElement>(".map-tools-body, [data-map-tools-body]");
  const modeLabel =
    opts.modeLabel ||
    panel.querySelector<HTMLElement>(".map-tools-toggle__mode, [data-map-tools-mode]");

  let open = false;

  const setOpen = (next: boolean): void => {
    open = next;
    panel.classList.toggle("is-collapsed", !next);
    panel.classList.toggle("is-open", next);
    if (body) body.hidden = !next;
    if (toggle) {
      toggle.setAttribute("aria-expanded", String(next));
      const chev = toggle.querySelector(".map-tools-toggle__chevron");
      if (chev) chev.textContent = next ? "▴" : "▾";
    }
  };

  const onToggleClick = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(!open);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
      toggle?.focus();
    }
  };

  const onDocClick = (e: MouseEvent): void => {
    if (!open) return;
    const t = e.target as Node | null;
    if (t && panel.contains(t)) return;
    setOpen(false);
  };

  // Selecting 2D / 3D Terrain should dismiss the panel immediately (Escape /
  // outside-click still work too).
  const onChoiceClick = (e: MouseEvent): void => {
    const btn = (e.target as Element | null)?.closest?.(
      "#basemap-editorial, #basemap-alpine, #terrain-2d, #terrain-3d",
    );
    if (!btn || !open) return;
    setOpen(false);
  };

  toggle?.addEventListener("click", onToggleClick);
  body?.addEventListener("click", onChoiceClick);
  document.addEventListener("keydown", onKey);
  // Bubble phase so the toggle's own click (stopPropagation) does not race-close.
  document.addEventListener("click", onDocClick);

  // Start collapsed
  setOpen(false);

  return {
    setOpen,
    isOpen: () => open,
    setModeLabel: (label: string) => {
      if (modeLabel) modeLabel.textContent = label;
    },
    destroy: () => {
      toggle?.removeEventListener("click", onToggleClick);
      body?.removeEventListener("click", onChoiceClick);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onDocClick);
    },
  };
}
