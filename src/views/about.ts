import "../styles/base.css";
import "../styles/about.css";
import "../styles/route-section-tabs.css";
import { aboutFamilyBreadcrumbHTML, aboutSectionTabsHTML } from "../lib/route-section-tabs";
import type { ViewModule, ViewContext } from "../spa/types";
import { aboutTemplate } from "./templates/about";

export const aboutView: ViewModule = {
  id: "about",
  title: "About | Via Francigena 2027",
  template: aboutTemplate,
  mount(root: HTMLElement, _ctx: ViewContext) {
    const crumb = root.querySelector("#about-breadcrumb");
    if (crumb) crumb.innerHTML = aboutFamilyBreadcrumbHTML(true);
    const tabsHost = root.querySelector("#about-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = aboutSectionTabsHTML("about");
    }
  },
  unmount() {
    /* static */
  },
};
