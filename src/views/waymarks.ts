import "../styles/base.css";
import "../styles/join.css";
import "../styles/route-section-tabs.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { scrollToHash, wireSignImages } from "../lib/join-hub";
import { routeSectionTabsHTML } from "../lib/route-section-tabs";
import type { ViewModule, ViewContext } from "../spa/types";
import { waymarksTemplate } from "./templates/waymarks";

const signImageObserver: { current: IntersectionObserver | null } = { current: null };

export const waymarksView: ViewModule = {
  id: "waymarks",
  title: "Waymarks | Via Francigena 2027",
  template: waymarksTemplate,
  mount(root: HTMLElement, ctx: ViewContext) {
    const crumb = root.querySelector("#route-band-crumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "/" },
        { label: "The Route", href: "/journey.html" },
        { label: "Waymarks" },
      ]);
    }

    const tabsHost = root.querySelector("#waymarks-route-tabs");
    if (tabsHost) tabsHost.innerHTML = routeSectionTabsHTML("waymarks");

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
