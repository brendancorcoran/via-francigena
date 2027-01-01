import "../styles/base.css";
import "../styles/join.css";
import "../styles/route-section-tabs.css";
import { joinFamilyBreadcrumbHTML, joinSectionTabsHTML } from "../lib/route-section-tabs";
import { scrollToHash, wireSignImages } from "../lib/join-hub";
import type { ViewModule, ViewContext } from "../spa/types";
import { walkingAndPreparationTemplate } from "./templates/walking-and-preparation";

const signImageObserver: { current: IntersectionObserver | null } = { current: null };

export const walkingAndPreparationView: ViewModule = {
  id: "walking-and-preparation",
  title: "Walking and preparation | Via Francigena 2027",
  template: walkingAndPreparationTemplate,
  mount(root: HTMLElement, ctx: ViewContext) {
    const crumb = root.querySelector("#walking-breadcrumb");
    if (crumb) crumb.innerHTML = joinFamilyBreadcrumbHTML(false);

    const tabsHost = root.querySelector("#join-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = joinSectionTabsHTML("walking");
    }

    wireSignImages(root, signImageObserver);

    if (ctx.hash) scrollToHash(ctx.hash);
  },
  update(ctx: ViewContext) {
    if (ctx.hash) scrollToHash(ctx.hash);
    return true;
  },
  unmount() {
    signImageObserver.current?.disconnect();
    signImageObserver.current = null;
  },
};
