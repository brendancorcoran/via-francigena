import "../styles/base.css";
import "../styles/pray.css";
import "../styles/route-section-tabs.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { praySectionTabsHTML } from "../lib/pray-section-tabs";
import { PRAYER_EMAIL, mailtoHref } from "../lib/site-config";
import type { ViewModule, ViewContext } from "../spa/types";
import { requestPrayerTemplate } from "./templates/request-a-prayer";

let abort: AbortController | null = null;

export const requestPrayerView: ViewModule = {
  id: "request-prayer",
  title: "Request a prayer | Via Francigena 2027",
  template: requestPrayerTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const crumb = root.querySelector("#request-prayer-breadcrumb");
    if (crumb && !crumb.querySelector(".breadcrumbs")) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Pray", href: "./pray.html" },
        { label: "Request a prayer" },
      ]);
    }

    const tabsHost = root.querySelector("#pray-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = praySectionTabsHTML("request-prayer");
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
  },
  unmount() {
    abort?.abort();
    abort = null;
  },
};
