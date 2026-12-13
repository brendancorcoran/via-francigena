/**
 * Map chrome UI that must work before MapLibre loads (tools pill, etc.).
 * Kept free of maplibre-gl so Route can wire the 2D▾ panel without parsing ~1MB.
 */

export type CollapsibleMapTools = {
  setOpen: (open: boolean) => void;
  isOpen: () => boolean;
  setModeLabel: (label: string) => void;
};

/**
 * Collapse a map-glass tools panel (terrain + legend) to a compact mode pill by default.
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

  toggle?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(!open);
  });

  // Start collapsed
  setOpen(false);

  return {
    setOpen,
    isOpen: () => open,
    setModeLabel: (label: string) => {
      if (modeLabel) modeLabel.textContent = label;
    },
  };
}
