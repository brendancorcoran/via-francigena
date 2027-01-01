import "../styles/base.css";
import "../styles/about.css";
import "../styles/route-section-tabs.css";
import { aboutSectionTabsHTML } from "../lib/route-section-tabs";
import type { ViewModule, ViewContext } from "../spa/types";
import { informationSourcesTemplate } from "./templates/information-sources";

export const informationSourcesView: ViewModule = {
  id: "information-sources",
  title: "Information sources | Via Francigena 2027",
  template: informationSourcesTemplate,
  mount(root: HTMLElement, _ctx: ViewContext) {
    // Breadcrumb + tabs are prerendered in the template (avoid CLS rewrite).
    const tabsHost = root.querySelector("#about-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = aboutSectionTabsHTML("information-sources");
    }
  },
  unmount() {
    /* static */
  },
};
