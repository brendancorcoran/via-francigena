import "../styles/base.css";
import "../styles/pray.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatShortDate, getStages } from "../lib/stages";
import { PRAYER_EMAIL, mailtoHref } from "../lib/site-config";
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

    const intentionMailto = mailtoHref(
      "Via Francigena 2027 — prayer intention",
      "Hello,\n\nI would like to offer this prayer intention for the pilgrimage:\n\n[Your intention]\n\nThank you.\n",
      PRAYER_EMAIL,
    );
    const mail = root.querySelector<HTMLAnchorElement>("#pray-intention-mail");
    if (mail) {
      mail.href = intentionMailto;
      mail.textContent = "EMAIL FR NICHOLAS";
      mail.setAttribute("aria-label", `Email Fr Nicholas a prayer intention at ${PRAYER_EMAIL}`);
    }

    const address = root.querySelector<HTMLAnchorElement>("#pray-intention-address");
    if (address) {
      address.href = `mailto:${PRAYER_EMAIL}`;
      address.textContent = PRAYER_EMAIL;
    }

    const copyBtn = root.querySelector<HTMLButtonElement>("#pray-intention-copy");
    const copyStatus = root.querySelector<HTMLElement>("#pray-intention-copy-status");
    if (copyBtn) {
      const idleLabel = "Copy";
      let resetTimer = 0;
      const onCopy = async () => {
        const email = address?.textContent?.trim() || PRAYER_EMAIL;
        window.clearTimeout(resetTimer);
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(email);
          } else {
            throw new Error("clipboard unavailable");
          }
          copyBtn.textContent = "Copied";
          if (copyStatus) copyStatus.textContent = "Copied";
        } catch {
          // Fallback: select the visible address so the reader can copy manually.
          if (address) {
            const range = document.createRange();
            range.selectNodeContents(address);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
          }
          copyBtn.textContent = idleLabel;
          if (copyStatus) {
            copyStatus.textContent = "Select the highlighted address and copy it.";
          }
        }
        resetTimer = window.setTimeout(() => {
          copyBtn.textContent = idleLabel;
          if (copyStatus) copyStatus.textContent = "";
        }, 2200);
      };
      copyBtn.addEventListener("click", onCopy, { signal: abort!.signal });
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
