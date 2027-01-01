import "../styles/base.css";
import "../styles/join.css";
import "../styles/route-section-tabs.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { joinSectionTabsHTML } from "../lib/route-section-tabs";
import { getStages } from "../lib/stages";
import { getTravelHubs, type TravelHubsFile } from "../lib/travel-hubs";
import {
  escapeHtml,
  gatewayLinesFromHubs,
  renderRestListHtml,
  renderTownNotes,
  scrollToHash,
  stageTowns,
} from "../lib/join-hub";
import type { ViewModule, ViewContext } from "../spa/types";
import { travelTemplate } from "./templates/travel";

let townSelectHandler: ((e: Event) => void) | null = null;
let abort: AbortController | null = null;
let travelHubsCache: TravelHubsFile | null = null;

export const travelView: ViewModule = {
  id: "travel",
  title: "Travel | Via Francigena 2027",
  template: travelTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    const signal = abort.signal;
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const crumb = root.querySelector("#travel-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Join", href: "./join.html" },
        { label: "Travel" },
      ]);
    }

    const tabsHost = root.querySelector("#join-section-tabs");
    if (tabsHost && !tabsHost.querySelector(".route-section-tabs")) {
      tabsHost.innerHTML = joinSectionTabsHTML("travel");
    }

    const stages = await getStages();
    if (signal.aborted) return;

    let hubs: TravelHubsFile = { towns: {} };
    try {
      hubs = await getTravelHubs(signal);
      travelHubsCache = hubs;
    } catch {
      hubs = { towns: {} };
      travelHubsCache = hubs;
    }
    if (signal.aborted) return;

    const gatewaysEl = root.querySelector("#join-gateways");
    if (gatewaysEl) {
      const lines = gatewayLinesFromHubs(hubs);
      const current = [...gatewaysEl.querySelectorAll("li")].map((li) => li.textContent?.trim() || "");
      const same =
        lines.length === current.length && lines.every((line, i) => line === current[i]);
      if (!same && lines.length) {
        gatewaysEl.innerHTML = lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
      }
    }

    const towns = stageTowns(stages);
    const select = root.querySelector<HTMLSelectElement>("#join-town-select");
    const notesEl = root.querySelector<HTMLElement>("#join-town-notes");
    if (select) {
      select.innerHTML =
        `<option value="">Select a town…</option>` +
        towns.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      townSelectHandler = () => {
        if (notesEl) notesEl.innerHTML = renderTownNotes(travelHubsCache, select.value);
      };
      select.addEventListener("change", townSelectHandler);
    }

    const restList = root.querySelector("#join-rest-list");
    if (restList) {
      restList.innerHTML = renderRestListHtml(stages, hubs);
    }

    if (ctx.hash) scrollToHash(ctx.hash);
  },
  update(ctx: ViewContext) {
    if (ctx.hash) scrollToHash(ctx.hash);
    return true;
  },
  unmount() {
    abort?.abort();
    abort = null;
    const select = document.querySelector<HTMLSelectElement>("#join-town-select");
    if (select && townSelectHandler) select.removeEventListener("change", townSelectHandler);
    townSelectHandler = null;
    travelHubsCache = null;
  },
};
