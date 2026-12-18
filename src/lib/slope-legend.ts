/**
 * Collapsible gentle/moderate/steep legend — parchment/navy/bronze.
 * Collapsed by default on all viewports (desktop + mobile).
 */

const LEGEND_BODY = `
  <div class="slope-legend__swatches">
    <span><i style="background:#1b4332"></i>gentle</span>
    <span><i style="background:#f4a261"></i>moderate</span>
    <span><i style="background:#9b2226"></i>steep</span>
  </div>
`;

const TOGGLE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"><path d="M2 12.5 L6 4.5 L10 9.5 L14 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M2 12.5 H14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity="0.45"/></svg>`;

export function ensureSlopeLegendStructure(root: HTMLElement): {
  toggle: HTMLButtonElement;
  body: HTMLElement;
} {
  let toggle = root.querySelector<HTMLButtonElement>(".slope-legend__toggle");
  let body = root.querySelector<HTMLElement>(".slope-legend__body");
  if (!toggle || !body) {
    const existing = root.innerHTML.trim();
    const coloursBtn = root.querySelector("#map-slope-toggle");
    root.innerHTML = "";
    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "slope-legend__toggle";
    toggle.innerHTML = `${TOGGLE_ICON}<span class="sr-only">Gradient</span>`;
    toggle.setAttribute("aria-label", "Gradient");
    body = document.createElement("div");
    body.className = "slope-legend__body";
    body.innerHTML = existing.includes("gentle") ? existing : LEGEND_BODY;
    if (coloursBtn && !body.contains(coloursBtn)) {
      body.append(coloursBtn);
    }
    root.append(toggle, body);
  }
  if (!body.querySelector(".slope-legend__swatches") && body.querySelector("span i")) {
    const swatches = document.createElement("div");
    swatches.className = "slope-legend__swatches";
    const spans = [...body.querySelectorAll(":scope > span")];
    for (const span of spans) swatches.append(span);
    body.prepend(swatches);
  }
  if (!body.id) {
    body.id = `${root.id || "slope-legend"}-body`;
  }
  toggle.setAttribute("aria-controls", body.id);
  return { toggle, body };
}

export function wireSlopeLegend(root: HTMLElement | null): () => void {
  if (!root) return () => {};
  const { toggle, body } = ensureSlopeLegendStructure(root);

  const apply = (expanded: boolean) => {
    root.classList.toggle("is-collapsed", !expanded);
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    body.hidden = !expanded;
    toggle.setAttribute(
      "aria-label",
      expanded ? "Hide slope gradient legend" : "Show slope gradient legend",
    );
  };

  const onToggle = () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    apply(open);
  };

  // Collapsed by default on every viewport (including desktop).
  apply(false);
  toggle.addEventListener("click", onToggle);

  return () => {
    toggle.removeEventListener("click", onToggle);
  };
}
