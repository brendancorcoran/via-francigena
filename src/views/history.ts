import "../styles/base.css";
import "../styles/home.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import type { ViewModule, ViewContext } from "../spa/types";
import { historyTemplate } from "./templates/history";

export const historyView: ViewModule = {
  id: "history",
  title: "History of the Via Francigena | Via Francigena 2027",
  template: historyTemplate,
  mount(root: HTMLElement, _ctx: ViewContext) {
    const crumb = root.querySelector("#history-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "History" },
      ]);
    }
  },
  unmount() {
    /* static */
  },
};
