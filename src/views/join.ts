import "../styles/base.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import type { ViewModule, ViewContext } from "../spa/types";
import { joinTemplate } from "./templates/join";

let copyHandler: ((e: Event) => void) | null = null;

function applyPlannerPrefill(root: HTMLElement, params: URLSearchParams): void {
  const from = params.get("from");
  const to = params.get("to");
  const start = params.get("start");
  const end = params.get("end");
  const startTown = params.get("startTown");
  const endTown = params.get("endTown");
  const box = root.querySelector<HTMLElement>("#join-plan-summary");
  const body = root.querySelector<HTMLElement>("#join-plan-body");
  const email = root.querySelector<HTMLAnchorElement>("#join-plan-email");
  const planner = root.querySelector<HTMLAnchorElement>("#join-plan-planner");
  if (!box || !body || !email) return;

  if (!from && !to && !start && !end) {
    box.hidden = true;
    body.textContent = "";
    return;
  }

  const parts: string[] = [];
  if (start && end) parts.push(`Dates: ${start} → ${end}`);
  else if (start) parts.push(`Start date: ${start}`);
  if (from && to) parts.push(`Stages: ${from} → ${to}`);
  else if (from) parts.push(`From stage: ${from}`);
  if (startTown) parts.push(`Join at: ${startTown}`);
  if (endTown) parts.push(`Leave from: ${endTown}`);
  body.textContent = parts.join(" · ") || "Selection received from the Pilgrimage Planner.";
  box.hidden = false;

  const subject = encodeURIComponent("Via Francigena 2027 — joining for selected dates");
  const mailBody = encodeURIComponent(
    [
      "Hello,",
      "",
      "I would like to join the pilgrimage for the following selection:",
      parts.join("\n"),
      "",
      "Thank you.",
    ].join("\n"),
  );
  email.href = `mailto:OLWViaFrancigena@proton.me?subject=${subject}&body=${mailBody}`;

  if (planner) {
    const q = new URLSearchParams();
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    planner.href = q.toString() ? `./planner.html?${q}` : "./planner.html";
  }
}

export const joinView: ViewModule = {
  id: "join",
  title: "How to join | Via Francigena 2027",
  template: joinTemplate,
  mount(root: HTMLElement, ctx: ViewContext) {
    const crumb = root.querySelector("#join-breadcrumb");
    if (crumb) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "How to Join" },
      ]);
    }

    applyPlannerPrefill(root, ctx.params);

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
  update(ctx: ViewContext) {
    const root = document.querySelector<HTMLElement>("#app-view");
    if (root) applyPlannerPrefill(root, ctx.params);
    return true;
  },
  unmount() {
    copyHandler = null;
  },
};
