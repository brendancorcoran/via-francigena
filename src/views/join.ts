import "../styles/base.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatShortDate, getStages } from "../lib/stages";
import { CONTACT_EMAIL, mailtoHref, WHATSAPP_URL } from "../lib/site-config";
import { getTravelHubs } from "../lib/travel-hubs";
import type { ViewModule, ViewContext } from "../spa/types";
import { joinTemplate } from "./templates/join";

let copyHandler: ((e: Event) => void) | null = null;
let abort: AbortController | null = null;

/** Legacy hashes → current Join hub anchors. */
const HASH_REDIRECTS: Record<string, string> = {
  "#practical": "#travel",
  "#practical-notes": "#travel",
  "#practical-info": "#travel",
  "#how-to-join": "#dates",
  "#steps": "#dates",
  "#prep": "#kit",
  "#preparation": "#kit",
  "#rest": "#rest-days",
  "#restdays": "#rest-days",
  "#contact": "#tell-us",
};

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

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

  email.href = mailtoHref(
    "Via Francigena 2027 — joining for selected dates",
    ["Hello,", "", "I would like to join the pilgrimage for the following selection:", parts.join("\n"), "", "Thank you."].join(
      "\n",
    ),
  );

  if (planner) {
    const q = new URLSearchParams();
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    planner.href = q.toString() ? `./planner.html?${q}` : "./planner.html";
  }
}

function resolveHash(hash: string): string {
  if (!hash) return "";
  return HASH_REDIRECTS[hash.toLowerCase()] || hash;
}

function scrollToHash(hash: string): void {
  const resolved = resolveHash(hash);
  if (!resolved) return;
  const id = resolved.slice(1);
  requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
}

export const joinView: ViewModule = {
  id: "join",
  title: "How to join | Via Francigena 2027",
  template: joinTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    const signal = abort.signal;
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const crumb = root.querySelector("#join-breadcrumb");
    if (crumb && !crumb.querySelector(".breadcrumbs")) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Join" },
      ]);
    }

    root.querySelectorAll<HTMLAnchorElement>("#join-whatsapp, #join-whatsapp-footer").forEach((a) => {
      a.href = WHATSAPP_URL;
    });

    const emailCta = root.querySelector<HTMLAnchorElement>("#join-email-cta");
    if (emailCta) {
      emailCta.href = mailtoHref("Via Francigena 2027 — I would like to join");
      emailCta.textContent = `Email ${CONTACT_EMAIL}`;
    }
    const emailEl = root.querySelector("#contact-email");
    if (emailEl) emailEl.textContent = CONTACT_EMAIL;

    applyPlannerPrefill(root, ctx.params);

    const copyBtn = root.querySelector<HTMLButtonElement>("#copy-email");
    const status = root.querySelector("#copy-status");

    copyHandler = async () => {
      const email = emailEl?.textContent?.trim() || CONTACT_EMAIL;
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

    const stages = await getStages();
    if (signal.aborted) return;

    const restList = root.querySelector("#join-rest-list");
    if (restList) {
      restList.innerHTML = stages
        .filter((s) => s.rest)
        .map((s) => {
          const name = s.title.replace(/^Arrival\s*[-–—]\s*/i, "Arrival — ").replace(/^Rest\s*day\s*[-–—]\s*/i, "Rest day — ");
          return `<li><a href="./stage.html?id=${encodeURIComponent(String(s.id))}">
            <time datetime="${escapeHtml(s.date)}">${escapeHtml(formatShortDate(s.date))}</time>
            <span>${escapeHtml(name)}</span>
          </a></li>`;
        })
        .join("");
    }

    const hubsEl = root.querySelector("#join-travel-hubs");
    if (hubsEl) {
      try {
        const hubs = await getTravelHubs(signal);
        if (signal.aborted) return;
        const towns = Object.keys(hubs.towns).sort((a, b) => a.localeCompare(b));
        if (!towns.length) {
            hubsEl.innerHTML = `<p class="muted">No travel notes loaded. See each <a href="./route.html">stage page</a>.</p>`;
        } else {
          const verified = hubs.verified_at ? ` Checked ${hubs.verified_at}.` : "";
          hubsEl.innerHTML =
            `<p class="muted" style="margin:0 0 0.35rem">Town notes from the shared travel file.${verified}</p>` +
            towns
              .slice(0, 24)
              .map((town) => {
                const t = hubs.towns[town];
                const bits: string[] = [];
                if (t.railway) bits.push(`Rail: ${t.railway.name}${t.railway.note ? ` — ${t.railway.note}` : ""}`);
                if (t.airport) bits.push(`Air: ${t.airport.name}${t.airport.code ? ` (${t.airport.code})` : ""}${t.airport.note ? ` — ${t.airport.note}` : ""}`);
                if (t.tip) bits.push(t.tip);
                return `<div class="join-travel-item"><strong>${escapeHtml(town)}</strong><span class="muted">${escapeHtml(bits.join(" · "))}</span></div>`;
              })
              .join("") +
            (towns.length > 24
              ? `<p class="muted">Showing 24 of ${towns.length} towns. See a stage page or the Pilgrimage Planner for more.</p>`
              : "");
        }
      } catch {
        hubsEl.innerHTML = `<p class="muted">Travel notes failed to load. See the <a href="./planner.html">Pilgrimage Planner</a> or stage Notes &amp; travel.</p>`;
      }
    }

    if (ctx.hash) scrollToHash(ctx.hash);
  },
  update(ctx: ViewContext) {
    const root = document.querySelector<HTMLElement>("#app-view");
    if (root) applyPlannerPrefill(root, ctx.params);
    if (ctx.hash) scrollToHash(ctx.hash);
    return true;
  },
  unmount() {
    abort?.abort();
    abort = null;
    copyHandler = null;
  },
};
