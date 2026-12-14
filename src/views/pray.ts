import "../styles/base.css";
import "../styles/pray.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatShortDate, getStages } from "../lib/stages";
import { CONTACT_EMAIL, mailtoHref } from "../lib/site-config";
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

    const crumb = root.querySelector("#pray-breadcrumb");
    if (crumb && !crumb.querySelector(".breadcrumbs")) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Pray" },
      ]);
    }

    const mail = root.querySelector<HTMLAnchorElement>("#pray-intention-mail");
    if (mail) {
      mail.href = mailtoHref(
        "Via Francigena 2027 — prayer intention",
        "Hello,\n\nI would like to offer this prayer intention for the pilgrimage:\n\n[Your intention]\n\nThank you.\n",
      );
      mail.textContent = `Email a prayer intention`;
      mail.setAttribute("aria-label", `Email a prayer intention to ${CONTACT_EMAIL}`);
    }

    const stages = await getStages();
    if (abort?.signal.aborted) return;

    const cal = root.querySelector("#pray-calendar");
    if (cal) {
      cal.innerHTML = stages
        .map((s) => {
          const label = s.rest
            ? s.title.replace(/^Arrival\s*[-–—]\s*/i, "Arrival — ").replace(/^Rest\s*day\s*[-–—]\s*/i, "Rest day — ")
            : `Stage ${s.id}: ${s.start} → ${s.end}`;
          const dist = s.rest ? "Rest day" : `${s.distance} km`;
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
