import "../styles/base.css";
import "../styles/join.css";
import "../styles/route-section-tabs.css";
import { joinFamilyBreadcrumbHTML, joinSectionTabsHTML } from "../lib/route-section-tabs";
import { getTravelHubs, type TravelHubsFile } from "../lib/travel-hubs";
import { CONTACT_EMAIL, mailtoHref, WHATSAPP_URL } from "../lib/site-config";
import {
  applyPlannerPrefill,
  joinFamilyPageForHash,
  resolveJoinHash,
  scrollToHash,
  wireCopyButton,
  type JoinCopyHandler,
} from "../lib/join-hub";
import type { ViewModule, ViewContext } from "../spa/types";
import { joinTemplate } from "./templates/join";

let copyHandlers: JoinCopyHandler[] = [];
let abort: AbortController | null = null;
let travelHubsCache: TravelHubsFile | null = null;

function prefill(root: HTMLElement, params: URLSearchParams, hubs: TravelHubsFile | null): void {
  applyPlannerPrefill(root, params, hubs, (subject, body) => mailtoHref(subject, body));
}

export const joinView: ViewModule = {
  id: "join",
  title: "How to join | Via Francigena 2027",
  template: joinTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    const signal = abort.signal;
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const hop = joinFamilyPageForHash(ctx.hash || location.hash);
    if (hop) {
      ctx.go(hop, { replace: true });
      return;
    }

    const crumb = root.querySelector("#join-breadcrumb");
    if (crumb) crumb.innerHTML = joinFamilyBreadcrumbHTML(true);

    const tabsHost = root.querySelector("#join-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = joinSectionTabsHTML("join");
    }

    root.querySelectorAll<HTMLAnchorElement>("#join-whatsapp, #join-whatsapp-footer").forEach((a) => {
      a.href = WHATSAPP_URL;
    });

    // Keep button labels short so long addresses do not force mobile overflow;
    // the full address stays visible beside the copy control.
    const emailCta = root.querySelector<HTMLAnchorElement>("#join-email-cta");
    if (emailCta) {
      emailCta.href = mailtoHref("Via Francigena 2027 — I would like to join");
      emailCta.textContent = "Send an email";
    }
    const emailSteps = root.querySelector<HTMLAnchorElement>("#join-email-steps");
    if (emailSteps) {
      emailSteps.href = mailtoHref("Via Francigena 2027 — I would like to join");
      emailSteps.textContent = "Send an email";
    }

    const emailEl = root.querySelector("#contact-email");
    if (emailEl) emailEl.textContent = CONTACT_EMAIL;
    const stepsEmailEl = root.querySelector("#steps-contact-email");
    if (stepsEmailEl) stepsEmailEl.textContent = CONTACT_EMAIL;

    wireCopyButton(
      root.querySelector<HTMLButtonElement>("#copy-email"),
      emailEl as HTMLElement | null,
      root.querySelector("#copy-status"),
      copyHandlers,
    );
    wireCopyButton(
      root.querySelector<HTMLButtonElement>("#copy-email-steps"),
      stepsEmailEl as HTMLElement | null,
      root.querySelector("#copy-status-steps"),
      copyHandlers,
    );

    // Prefill panel stays hidden until hubs (and params) are ready — avoids empty flash.
    prefill(root, ctx.params, null);

    let hubs: TravelHubsFile = { towns: {} };
    try {
      hubs = await getTravelHubs(signal);
      travelHubsCache = hubs;
    } catch {
      hubs = { towns: {} };
      travelHubsCache = hubs;
    }
    if (signal.aborted) return;

    prefill(root, ctx.params, hubs);

    if (ctx.hash) scrollToHash(ctx.hash, resolveJoinHash);
  },
  update(ctx: ViewContext) {
    const hop = joinFamilyPageForHash(ctx.hash);
    if (hop) {
      ctx.go(hop, { replace: true });
      return true;
    }
    const root = document.querySelector<HTMLElement>("#app-view");
    if (root) prefill(root, ctx.params, travelHubsCache);
    if (ctx.hash) scrollToHash(ctx.hash, resolveJoinHash);
    return true;
  },
  unmount() {
    abort?.abort();
    abort = null;
    for (const { btn, handler } of copyHandlers) {
      btn.removeEventListener("click", handler);
    }
    copyHandlers = [];
    travelHubsCache = null;
  },
};
