import "../styles/base.css";
import "../styles/home.css";
import "../styles/route-section-tabs.css";
import { aboutFamilyBreadcrumbHTML, aboutSectionTabsHTML } from "../lib/route-section-tabs";
import type { ViewModule, ViewContext } from "../spa/types";
import { historyTemplate } from "./templates/history";

export const historyView: ViewModule = {
  id: "history",
  title: "History of the Via Francigena | Via Francigena 2027",
  template: historyTemplate,
  mount(root: HTMLElement, _ctx: ViewContext) {
    const crumb = root.querySelector("#history-breadcrumb");
    if (crumb) crumb.innerHTML = aboutFamilyBreadcrumbHTML(false);
    const tabsHost = root.querySelector("#about-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = aboutSectionTabsHTML("history");
    }
  },
  unmount() {
    /* static */
  },
};
