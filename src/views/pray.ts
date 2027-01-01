import "../styles/base.css";
import "../styles/pray.css";
import "../styles/route-section-tabs.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { praySectionTabsHTML } from "../lib/pray-section-tabs";
import { formatShortDate, getStages } from "../lib/stages";
import { nonWalkingLabel } from "../lib/stage-kind";
import type { ViewModule, ViewContext } from "../spa/types";
import { prayTemplate } from "./templates/pray";

let abort: AbortController | null = null;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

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

    const stages = await getStages();
    if (abort?.signal.aborted) return;

    const cal = root.querySelector("#pray-calendar");
    if (cal) {
      cal.innerHTML = stages
        .map((s) => {
          const label = s.rest
            ? `${nonWalkingLabel(s)} — ${s.start}`
            : `Stage ${s.id}: ${s.start} → ${s.end}`;
          const dist = s.rest ? nonWalkingLabel(s) : `${s.distance} km`;
          const href = `./stage.html?id=${encodeURIComponent(String(s.id))}`;
          return `<a class="pray-day" role="listitem" href="${href}">
            <time datetime="${escapeHtml(s.date)}">${escapeHtml(formatShortDate(s.date))}</time>
            <span class="pray-day__label">${escapeHtml(label)}</span>
            <span class="pray-day__meta">${escapeHtml(dist)}</span>
          </a>`;
        })
        .join("");
    }
  },
  unmount() {
    abort?.abort();
    abort = null;
  },
};
