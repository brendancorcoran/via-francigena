import "../styles/base.css";
import "../styles/route-section-tabs.css";
import "../styles/stages-list.css";
import { routeSectionTabsHTML } from "../lib/route-section-tabs";
import { getStages } from "../lib/stages";
import {
  stagesChooserOptionsHTML,
  stagesListHTML,
  wireStagesChooser,
} from "../lib/stages-list";
import type { ViewContext, ViewModule } from "../spa/types";
import { stagesTemplate } from "./templates/stages";

let abort: AbortController | null = null;
let unwireChooser: (() => void) | null = null;

async function mount(root: HTMLElement, ctx: ViewContext): Promise<void> {
  abort?.abort();
  abort = new AbortController();
  const signal = abort.signal;

  // Canonicalise /stage.html (no id) → /stages.html without remounting.
  if (/\/stage\.html$/i.test(location.pathname) && !ctx.params.get("id")) {
    ctx.replaceUrl("/stages.html");
  }

  const tabsHost = root.querySelector("#stages-route-tabs");
  if (tabsHost) tabsHost.innerHTML = routeSectionTabsHTML("stages");

  const listRoot = root.querySelector<HTMLElement>("#stages-list-root");
  const chooser = root.querySelector<HTMLSelectElement>("#stages-chooser");
  if (!listRoot) return;

  const stages = await getStages();
  if (signal.aborted) return;

  document.title = "Stages | Via Francigena 2027";
  const meta = document.querySelector('meta[name="description"]');
  if (meta) {
    meta.setAttribute(
      "content",
      "All 50 Via Francigena walking stages, the arrival day, and rest days from Aigle to Rome, grouped by region with dates and distances.",
    );
  }

  if (chooser) {
    chooser.innerHTML = `<option value="">Choose a stage…</option>\n${stagesChooserOptionsHTML(stages)}`;
    unwireChooser?.();
    unwireChooser = wireStagesChooser(chooser, (href) => ctx.go(href));
  }

  listRoot.innerHTML = stagesListHTML(stages);
  listRoot.removeAttribute("aria-busy");
}

function unmount(): void {
  abort?.abort();
  abort = null;
  unwireChooser?.();
  unwireChooser = null;
}

export const stagesView: ViewModule = {
  id: "stages",
  title: "Stages | Via Francigena 2027",
  bodyClass: "page-stages",
  template: stagesTemplate,
  mount,
  unmount,
};
