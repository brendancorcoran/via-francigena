import "../styles/base.css";
import "../styles/credits.css";
import type { ViewModule, ViewContext } from "../spa/types";
import { creditsTemplate } from "./templates/credits";
// Built into first paint (no post-mount fetch) — avoids ~0.5 CLS on credits.
import creditsFragment from "../../public/data/credits-list.fragment.html?raw";

function creditsMarkup(): string {
  // Template may already include fragment from build-time shell prerender;
  // when navigating client-side, inject from the raw import.
  const base = creditsTemplate();
  if (base.includes('id="credits-summary"') || base.includes('class="credits-list"')) {
    return base;
  }
  return base.replace(
    '<div id="credits-fragment"></div>',
    `<div id="credits-fragment">${creditsFragment}</div>`,
  );
}

export const creditsView: ViewModule = {
  id: "credits",
  title: "Photo Credits | Via Francigena 2027",
  template: creditsMarkup,
  mount(_root: HTMLElement, _ctx: ViewContext) {
    // Breadcrumbs + credits list are prerendered in the template (no post-mount DOM
    // injection) so desktop CLS stays under budget.
  },
  unmount() {
    /* static */
  },
};
