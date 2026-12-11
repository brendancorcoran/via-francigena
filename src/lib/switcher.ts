import { conceptHref, detectConcept, type ConceptId } from "./paths";

const CONCEPTS: { id: ConceptId; label: string; hint: string }[] = [
  { id: "editorial", label: "Editorial", hint: "Refined parchment map" },
  { id: "alpine", label: "Alpine 3D", hint: "Terrain & slope colours" },
  { id: "journey", label: "Journey", hint: "Chapters & leg planner" },
];

function pageForSwitcher(): string {
  const path = location.pathname;
  if (path.includes("planner")) return "planner.html";
  if (path.includes("route")) return "route.html";
  if (path.includes("stage")) return `stage.html${location.search || ""}`;
  if (path.includes("join")) return "join.html";
  return "index.html";
}

/** When switching concepts, map planner → route for concepts without a planner. */
function targetPage(concept: ConceptId, page: string): string {
  const base = page.split("?")[0];
  const q = page.includes("?") ? page.slice(page.indexOf("?")) : "";
  if (base === "planner.html" && concept !== "journey") return `route.html${q}`;
  return page;
}

/** Floating concept pill — unobtrusive, keyboard accessible. */
export function mountConceptSwitcher(): void {
  if (document.querySelector(".concept-switcher")) return;
  const current = detectConcept();
  const page = pageForSwitcher();
  const el = document.createElement("nav");
  el.className = "concept-switcher";
  el.setAttribute("aria-label", "Design concept");
  el.innerHTML = `
    <div class="concept-switcher__pill" role="list">
      ${CONCEPTS.map((c) => {
        const target = targetPage(c.id, page);
        const file = target.split("?")[0];
        const q = target.includes("?") ? target.slice(target.indexOf("?")) : "";
        return `<a role="listitem" class="concept-switcher__btn${c.id === current ? " is-active" : ""}"
           href="${conceptHref(c.id, file)}${q}"
           aria-current="${c.id === current ? "true" : "false"}"
           title="${c.hint}">${c.label}</a>`;
      }).join("")}
    </div>
  `;
  document.body.appendChild(el);
}
