/**
 * Collapsible gentle/moderate/steep legend — parchment/navy/bronze.
 * Collapsed by default on all viewports (desktop + mobile).
 */
import { iconSlopeColourKey } from "./map-icons";

const LEGEND_BODY = `
  <div class="slope-legend__swatches">
    <span><i style="background:#1b4332"></i>gentle</span>
    <span><i style="background:#f4a261"></i>moderate</span>
    <span><i style="background:#9b2226"></i>steep</span>
  </div>
`;

/** Mini green→amber→red colour key — distinct from the Elevation mountain icon. */
const TOGGLE_ICON = iconSlopeColourKey(14);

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
  // Keep the colour-key icon even when markup was baked with an older mountain SVG.
  const sr = toggle.querySelector(".sr-only, .visually-hidden");
  const srHtml = sr ? sr.outerHTML : `<span class="sr-only">Gradient</span>`;
  if (!toggle.querySelector("rect[fill='#1b4332']")) {
    toggle.innerHTML = `${TOGGLE_ICON}${srHtml}`;
  }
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
