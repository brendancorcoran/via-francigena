import "../styles/base.css";
import "../styles/pray.css";
import "../styles/route-section-tabs.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { praySectionTabsHTML } from "../lib/pray-section-tabs";
import type { ViewModule, ViewContext } from "../spa/types";
import { prayTemplate } from "./templates/pray";

let abort: AbortController | null = null;

export const prayView: ViewModule = {
  id: "pray",
  title: "Pray | Via Francigena 2027",
  template: prayTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    // Old deep link /pray.html#intention → Request a prayer page.
    if (ctx.hash === "#intention" || location.hash === "#intention") {
      ctx.go("/request-a-prayer.html#intention", { replace: true });
      return;
    }

    const crumb = root.querySelector("#pray-breadcrumb");
    if (crumb && !crumb.querySelector(".breadcrumbs")) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Pray" },
      ]);
    }

    const tabsHost = root.querySelector("#pray-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = praySectionTabsHTML("pray");
    }
  },
  unmount() {
    abort?.abort();
    abort = null;
  },
};
