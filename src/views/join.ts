import "../styles/base.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import type { ViewModule, ViewContext } from "../spa/types";
import { joinTemplate } from "./templates/join";

let copyHandler: ((e: Event) => void) | null = null;

export const joinView: ViewModule = {
  id: "join",
  title: "How to join | Via Francigena 2027",
  template: joinTemplate,
  mount(root: HTMLElement, _ctx: ViewContext) {
    const crumb = root.querySelector("#join-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "How to Join" },
      ]);
    }

    const copyBtn = root.querySelector<HTMLButtonElement>("#copy-email");
    const emailEl = root.querySelector("#contact-email");
    const status = root.querySelector("#copy-status");

    copyHandler = async () => {
      const email = emailEl?.textContent?.trim() || "OLWViaFrancigena@proton.me";
      try {
        await navigator.clipboard.writeText(email);
        if (status) status.textContent = "Copied!";
      } catch {
        const range = document.createRange();
        if (emailEl) {
          range.selectNodeContents(emailEl);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }
        if (status) {
          status.textContent = "Select the highlighted address and copy it manually.";
        }
      }
      window.setTimeout(() => {
        if (status) status.textContent = "";
      }, 4000);
    };
    copyBtn?.addEventListener("click", copyHandler);
  },
  unmount() {
    copyHandler = null;
  },
};
