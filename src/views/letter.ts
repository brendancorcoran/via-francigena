import "../styles/base.css";
import "../styles/home.css";
import "../styles/route-section-tabs.css";
import { aboutFamilyBreadcrumbHTML, aboutSectionTabsHTML } from "../lib/route-section-tabs";
import { computeStats, getStages } from "../lib/stages";
import { sponsorLink } from "../lib/site-config";
import type { ViewModule, ViewContext } from "../spa/types";
import { letterTemplate } from "./templates/letter";

const numberFmt = new Intl.NumberFormat("en-GB");

export const letterView: ViewModule = {
  id: "letter",
  title: "A word from Fr Nicholas Leviseur | Via Francigena 2027",
  template: letterTemplate,
  async mount(root: HTMLElement, _ctx: ViewContext) {
    const crumb = root.querySelector("#letter-breadcrumb");
    if (crumb) crumb.innerHTML = aboutFamilyBreadcrumbHTML(false);
    const tabsHost = root.querySelector("#about-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = aboutSectionTabsHTML("letter");
    }

    const s = sponsorLink();
    root.querySelectorAll<HTMLAnchorElement>("a[data-sponsor-link]").forEach((a) => {
      a.href = s.href;
      a.title = s.title;
      if (s.disabled) {
        a.setAttribute("aria-disabled", "true");
        a.removeAttribute("target");
        a.removeAttribute("rel");
      } else {
        a.removeAttribute("aria-disabled");
        a.target = "_blank";
        a.rel = "noopener";
      }
    });

    const stages = await getStages();
    const stats = computeStats(stages);
    const letterDistance = root.querySelector("#letter-distance");
    if (letterDistance) {
      letterDistance.textContent = `${numberFmt.format(stats.totalKm)} kilometres (${stats.totalMiles} miles)`;
    }
  },
  unmount() {
    /* static */
  },
};
