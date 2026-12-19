import "../styles/base.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { formatShortDate, getStages } from "../lib/stages";
import { nonWalkingLabel } from "../lib/stage-kind";
import { CONTACT_EMAIL, mailtoHref, WHATSAPP_URL } from "../lib/site-config";
import { getTravelHubs, townTravel, type TownTravel, type TravelHubsFile } from "../lib/travel-hubs";
import type { Stage } from "../lib/types";
import type { ViewModule, ViewContext } from "../spa/types";
import { joinTemplate } from "./templates/join";

let copyHandlers: Array<{ btn: HTMLButtonElement; handler: () => void }> = [];
let townSelectHandler: ((e: Event) => void) | null = null;
let abort: AbortController | null = null;
let travelHubsCache: TravelHubsFile | null = null;
let signImageObserver: IntersectionObserver | null = null;

/** Legacy hashes → current Join hub anchors. */
const HASH_REDIRECTS: Record<string, string> = {
  "#practical": "#travel",
  "#practical-notes": "#travel",
  "#practical-info": "#travel",
  "#how-to-join": "#steps",
  "#dates": "#steps",
  "#prep": "#before",
  "#preparation": "#before",
  "#fitness": "#before",
  "#kit": "#before",
  "#costs": "#before",
  "#rest": "#travel",
  "#restdays": "#travel",
  "#rest-days": "#travel",
  "#meeting": "#tell-us",
  "#contact": "#tell-us",
};

/**
 * Gateway lines for the Join hub, verified against travel-hubs.json airport codes.
 * Each line names only airports that appear as primary `airport.code` (or, for BLQ,
 * in airport notes) for towns in the named areas.
 */
const GATEWAY_LINES: { area: string; line: string; codes: string[] }[] = [
  {
    area: "Switzerland",
    line: "Switzerland — Geneva GVA",
    codes: ["GVA"],
  },
  {
    area: "Aosta Valley / Piedmont",
    line: "Aosta Valley / Piedmont — Turin TRN (Milan Malpensa MXP for Santhià and Vercelli)",
    codes: ["TRN", "MXP"],
  },
  {
    area: "Lombardy / Emilia",
    line: "Lombardy / Emilia — Milan LIN (Bologna BLQ also usable where noted)",
    codes: ["LIN"],
  },
  {
    area: "Liguria / northern Tuscany",
    line: "Liguria / northern Tuscany — Pisa PSA",
    codes: ["PSA"],
  },
  {
    area: "Central Tuscany",
    line: "Central Tuscany — Florence FLR",
    codes: ["FLR"],
  },
  {
    area: "Lazio",
    line: "Lazio — Rome FCO",
    codes: ["FCO"],
  },
];

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function formatTownTravelBits(t: TownTravel | undefined): string[] {
  if (!t) return [];
  const bits: string[] = [];
  if (t.railway) bits.push(`Rail: ${t.railway.name}${t.railway.note ? ` — ${t.railway.note}` : ""}`);
  if (t.airport) {
    bits.push(
      `Air: ${t.airport.name}${t.airport.code ? ` (${t.airport.code})` : ""}${t.airport.note ? ` — ${t.airport.note}` : ""}`,
    );
  }
  if (t.tip) bits.push(t.tip);
  return bits;
}

function renderTownHubHtml(title: string, town: string, hubs: TownTravel | undefined): string {
  const bits = formatTownTravelBits(hubs);
  if (!bits.length) {
    return `<article class="join-plan-hub"><h3>${escapeHtml(title)} · ${escapeHtml(town)}</h3><p class="muted" style="margin:0">No travel notes listed for this town. See the stage page.</p></article>`;
  }
  const rail = hubs?.railway;
  const air = hubs?.airport;
  const tip = hubs?.tip;
  const railHtml = rail
    ? `<dt>Rail</dt><dd>${escapeHtml(rail.name)}${rail.note ? ` — ${escapeHtml(rail.note)}` : ""}</dd>`
    : "";
  const airCode = air?.code ? ` (${escapeHtml(air.code)})` : "";
  const airHtml = air
    ? `<dt>Air</dt><dd>${escapeHtml(air.name)}${airCode}${air.note ? ` — ${escapeHtml(air.note)}` : ""}</dd>`
    : "";
  const tipHtml = tip ? `<p class="muted" style="margin:0.45rem 0 0">${escapeHtml(tip)}</p>` : "";
  return `<article class="join-plan-hub"><h3>${escapeHtml(title)} · ${escapeHtml(town)}</h3><dl>${railHtml}${airHtml}</dl>${tipHtml}</article>`;
}

function applyPlannerPrefill(root: HTMLElement, params: URLSearchParams, hubs: TravelHubsFile | null): void {
  const from = params.get("from");
  const to = params.get("to");
  const start = params.get("start");
  const end = params.get("end");
  const startTown = params.get("startTown");
  const endTown = params.get("endTown");
  const box = root.querySelector<HTMLElement>("#join-plan-summary");
  const body = root.querySelector<HTMLElement>("#join-plan-body");
  const travel = root.querySelector<HTMLElement>("#join-plan-travel");
  const email = root.querySelector<HTMLAnchorElement>("#join-plan-email");
  const planner = root.querySelector<HTMLAnchorElement>("#join-plan-planner");
  if (!box || !body || !email) return;

  if (!from && !to && !start && !end) {
    box.hidden = true;
    body.textContent = "";
    if (travel) travel.innerHTML = "";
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

  if (travel) {
    const blocks: string[] = [];
    if (startTown) blocks.push(renderTownHubHtml("Join at", startTown, townTravel(hubs, startTown)));
    if (endTown && endTown !== startTown) {
      blocks.push(renderTownHubHtml("Leave from", endTown, townTravel(hubs, endTown)));
    }
    travel.innerHTML = blocks.join("");
  }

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

function wireCopyButton(
  btn: HTMLButtonElement | null,
  emailEl: HTMLElement | null,
  status: HTMLElement | null,
): void {
  if (!btn) return;
  const handler = async () => {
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
  btn.addEventListener("click", handler);
  copyHandlers.push({ btn, handler });
}

function stageTowns(stages: Stage[]): string[] {
  const towns = new Set<string>();
  for (const s of stages) {
    if (s.start) towns.add(s.start);
    if (s.end) towns.add(s.end);
  }
  return [...towns].sort((a, b) => a.localeCompare(b));
}

/**
 * Confirm gateway codes against hubs for towns in the named region groups.
 * Drops a line only when none of its primary codes appear in the data.
 */
function gatewayLinesFromHubs(hubs: TravelHubsFile): string[] {
  const codesPresent = new Set<string>();
  let blqNoted = false;
  for (const town of Object.values(hubs.towns)) {
    if (town.airport?.code) codesPresent.add(town.airport.code);
    if (town.airport?.note && /\bBLQ\b/.test(town.airport.note)) blqNoted = true;
  }

  return GATEWAY_LINES.filter((g) => {
    if (g.codes.every((c) => !codesPresent.has(c))) return false;
    if (g.area.startsWith("Lombardy") && g.line.includes("BLQ") && !blqNoted) {
      return codesPresent.has("LIN"); // keep LIN line without BLQ claim if note missing
    }
    return true;
  }).map((g) => {
    if (g.area.startsWith("Lombardy") && g.line.includes("BLQ") && !blqNoted) {
      return "Lombardy / Emilia — Milan LIN";
    }
    return g.line;
  });
}

function renderTownNotes(hubs: TravelHubsFile | null, town: string): string {
  if (!town) return "";
  const bits = formatTownTravelBits(townTravel(hubs, town));
  if (!bits.length) {
    return `<p class="muted" style="margin:0">No travel notes listed for ${escapeHtml(town)}. See that town’s stage page.</p>`;
  }
  return `<p style="margin:0"><strong>${escapeHtml(town)}</strong></p><p class="muted" style="margin:0.35rem 0 0">${escapeHtml(bits.join(" · "))}</p>`;
}

/** Load sign photos only when near the viewport (keeps join transfer under budget). */
function wireSignImages(root: HTMLElement): void {
  signImageObserver?.disconnect();
  signImageObserver = null;
  const imgs = [...root.querySelectorAll<HTMLImageElement>("img.join-sign__img[data-src]")];
  if (!imgs.length) return;

  const activate = (img: HTMLImageElement): void => {
    const picture = img.closest("picture");
    picture?.querySelectorAll<HTMLSourceElement>("source[data-srcset]").forEach((source) => {
      const srcset = source.getAttribute("data-srcset");
      if (srcset) {
        source.setAttribute("srcset", srcset);
        source.removeAttribute("data-srcset");
      }
    });
    const src = img.getAttribute("data-src");
    if (src) {
      img.src = src;
      img.removeAttribute("data-src");
    }
    img.classList.add("is-loaded");
  };

  if (typeof IntersectionObserver !== "function") {
    imgs.forEach(activate);
    return;
  }

  signImageObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target;
        if (!(img instanceof HTMLImageElement)) continue;
        activate(img);
        signImageObserver?.unobserve(img);
      }
    },
    { rootMargin: "80px 0px", threshold: 0.01 },
  );
  imgs.forEach((img) => signImageObserver?.observe(img));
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

    // Keep button labels short so long addresses do not force mobile overflow;
    // the full address stays visible beside the copy control.
    const emailCta = root.querySelector<HTMLAnchorElement>("#join-email-cta");
    if (emailCta) {
      emailCta.href = mailtoHref("Via Francigena 2027 — I would like to join");
      emailCta.textContent = "Email us";
    }
    const emailSteps = root.querySelector<HTMLAnchorElement>("#join-email-steps");
    if (emailSteps) {
      emailSteps.href = mailtoHref("Via Francigena 2027 — I would like to join");
      emailSteps.textContent = "Email us";
    }

    const emailEl = root.querySelector("#contact-email");
    if (emailEl) emailEl.textContent = CONTACT_EMAIL;
    const stepsEmailEl = root.querySelector("#steps-contact-email");
    if (stepsEmailEl) stepsEmailEl.textContent = CONTACT_EMAIL;

    wireCopyButton(
      root.querySelector<HTMLButtonElement>("#copy-email"),
      emailEl as HTMLElement | null,
      root.querySelector("#copy-status"),
    );
    wireCopyButton(
      root.querySelector<HTMLButtonElement>("#copy-email-steps"),
      stepsEmailEl as HTMLElement | null,
      root.querySelector("#copy-status-steps"),
    );

    // Prefill panel stays hidden until hubs (and params) are ready — avoids empty flash.
    applyPlannerPrefill(root, ctx.params, null);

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

    applyPlannerPrefill(root, ctx.params, hubs);

    // Gateways ship in the template (stable layout). Re-derive from hubs and
    // rewrite only if verification against travel-hubs.json drops or adjusts a line.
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
      restList.innerHTML = stages
        .filter((s) => s.rest)
        .map((s) => {
          const town = s.start || s.end;
          const kind = nonWalkingLabel(s);
          const hub = townTravel(hubs, town);
          const station = hub?.railway?.name;
          const stationHtml = station
            ? `<span class="join-rest-station">Station: ${escapeHtml(station)}</span>`
            : "";
          return `<li><a href="./stage.html?id=${encodeURIComponent(String(s.id))}">
            <time datetime="${escapeHtml(s.date)}">${escapeHtml(formatShortDate(s.date))}</time>
            <span>${escapeHtml(kind)} · ${escapeHtml(town)}</span>
            ${stationHtml}
          </a></li>`;
        })
        .join("");
    }

    wireSignImages(root);

    if (ctx.hash) scrollToHash(ctx.hash);
  },
  update(ctx: ViewContext) {
    const root = document.querySelector<HTMLElement>("#app-view");
    if (root) applyPlannerPrefill(root, ctx.params, travelHubsCache);
    if (ctx.hash) scrollToHash(ctx.hash);
    return true;
  },
  unmount() {
    abort?.abort();
    abort = null;
    signImageObserver?.disconnect();
    signImageObserver = null;
    for (const { btn, handler } of copyHandlers) {
      btn.removeEventListener("click", handler);
    }
    copyHandlers = [];
    const select = document.querySelector<HTMLSelectElement>("#join-town-select");
    if (select && townSelectHandler) select.removeEventListener("change", townSelectHandler);
    townSelectHandler = null;
    travelHubsCache = null;
  },
};
