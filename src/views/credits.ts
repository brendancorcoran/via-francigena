import "../styles/base.css";
import "../styles/credits.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { loadCreditsFragment } from "../spa/store";
import type { ViewModule, ViewContext } from "../spa/types";
import { creditsTemplate } from "./templates/credits";

export const creditsView: ViewModule = {
  id: "credits",
  title: "Photo Credits | Via Francigena 2027",
  template: creditsTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    const crumb = root.querySelector("#credits-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Photo Credits" },
      ]);
    }
    const host = root.querySelector("#credits-fragment");
    if (host) {
      host.innerHTML = await loadCreditsFragment(ctx.signal);
    }
  },
  unmount() {
    /* static */
  },
};
