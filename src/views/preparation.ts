import "../styles/base.css";
import "../styles/join.css";
import "../styles/route-section-tabs.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { scrollToHash, wireSignImages } from "../lib/join-hub";
import { joinSectionTabsHTML } from "../lib/route-section-tabs";
import type { ViewModule, ViewContext } from "../spa/types";
import { preparationTemplate } from "./templates/preparation";

const signImageObserver: { current: IntersectionObserver | null } = { current: null };

export const preparationView: ViewModule = {
  id: "preparation",
  title: "Preparation | Via Francigena 2027",
  template: preparationTemplate,
  mount(root: HTMLElement, ctx: ViewContext) {
    const crumb = root.querySelector("#preparation-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Join", href: "./join.html" },
        { label: "Preparation" },
      ]);
    }

    const tabsHost = root.querySelector("#join-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = joinSectionTabsHTML("preparation");
    }

    wireSignImages(root, signImageObserver);

    if (ctx.hash) {
      const hash = ctx.hash.toLowerCase() === "#credential" ? "#passport" : ctx.hash;
      scrollToHash(hash);
    }
  },
  update(ctx: ViewContext) {
    if (ctx.hash) {
      const hash = ctx.hash.toLowerCase() === "#credential" ? "#passport" : ctx.hash;
      scrollToHash(hash);
    }
    return true;
  },
  unmount() {
    signImageObserver.current?.disconnect();
    signImageObserver.current = null;
  },
};
