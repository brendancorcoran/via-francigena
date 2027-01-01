/**
 * Shared Join-family helpers: planner prefill, travel hubs, sign photos, hash hops.
 */
import { formatShortDate } from "./stages";
import { nonWalkingLabel } from "./stage-kind";
import { CONTACT_EMAIL } from "./site-config";
import { townTravel, type TownTravel, type TravelHubsFile } from "./travel-hubs";
import type { Stage } from "./types";

export type JoinCopyHandler = { btn: HTMLButtonElement; handler: () => void };

/** Same-page Join hashes (travel/walking hashes hop to the other pages). */
export const JOIN_HASH_REDIRECTS: Record<string, string> = {
  "#how-to-join": "#steps",
  "#dates": "#steps",
  "#meeting": "#tell-us",
  "#contact": "#tell-us",
};

/**
 * Gateway lines for the Travel page, verified against travel-hubs.json airport codes.
 * Each line names only airports that appear as primary `airport.code` (or, for BLQ,
 * in airport notes) for towns in the named areas.
 */
export const GATEWAY_LINES: { area: string; line: string; codes: string[] }[] = [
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

export function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function formatTownTravelBits(t: TownTravel | undefined): string[] {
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

export function renderTownHubHtml(title: string, town: string, hubs: TownTravel | undefined): string {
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

export function applyPlannerPrefill(
  root: HTMLElement,
  params: URLSearchParams,
  hubs: TravelHubsFile | null,
  mailtoHref: (subject: string, body: string) => string,
): void {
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

/** Old Join hashes that now live on Travel or Preparation. */
export function joinFamilyPageForHash(hash: string): string | null {
  const h = (hash || "").toLowerCase();
  if (!h) return null;
  if (h === "#travel" || h.startsWith("#practical") || h.startsWith("#rest")) {
    return "/travel.html#travel";
  }
  if (
    h === "#credential" ||
    h === "#passport" ||
    h === "#before" ||
    h === "#fitness" ||
    h === "#kit" ||
    h === "#costs" ||
    h === "#signs" ||
    h.startsWith("#prep")
  ) {
    if (h === "#credential") return "/preparation.html#passport";
    if (
      h === "#passport" ||
      h === "#before" ||
      h === "#fitness" ||
      h === "#kit" ||
      h === "#costs" ||
      h === "#signs"
    ) {
      return `/preparation.html${h}`;
    }
    return "/preparation.html#before";
  }
  return null;
}

export function resolveJoinHash(hash: string): string {
  if (!hash) return "";
  return JOIN_HASH_REDIRECTS[hash.toLowerCase()] || hash;
}

export function scrollToHash(hash: string, resolve: (h: string) => string = (h) => h): void {
  const resolved = resolve(hash);
  if (!resolved) return;
  const id = resolved.slice(1);
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    if (el instanceof HTMLDetailsElement) el.open = true;
    el?.scrollIntoView({ block: "start" });
  });
}

export function wireCopyButton(
  btn: HTMLButtonElement | null,
  emailEl: HTMLElement | null,
  status: HTMLElement | null,
  copyHandlers: JoinCopyHandler[],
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

export function stageTowns(stages: Stage[]): string[] {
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
export function gatewayLinesFromHubs(hubs: TravelHubsFile): string[] {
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

export function renderTownNotes(hubs: TravelHubsFile | null, town: string): string {
  if (!town) return "";
  const bits = formatTownTravelBits(townTravel(hubs, town));
  if (!bits.length) {
    return `<p class="muted" style="margin:0">No travel notes listed for ${escapeHtml(town)}. See that town’s stage page.</p>`;
  }
  return `<p style="margin:0"><strong>${escapeHtml(town)}</strong></p><p class="muted" style="margin:0.35rem 0 0">${escapeHtml(bits.join(" · "))}</p>`;
}

export function renderRestListHtml(stages: Stage[], hubs: TravelHubsFile): string {
  return stages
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

/** Load sign photos only when near the viewport (keeps walking-page transfer under budget). */
export function wireSignImages(
  root: HTMLElement,
  observerRef: { current: IntersectionObserver | null },
): void {
  observerRef.current?.disconnect();
  observerRef.current = null;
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

  observerRef.current = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target;
        if (!(img instanceof HTMLImageElement)) continue;
        activate(img);
        observerRef.current?.unobserve(img);
      }
    },
    // No prefetch margin — Preparation’s shorter splash would otherwise pull
    // sign JPEGs into the first-viewport transfer budget on mobile.
    { rootMargin: "0px 0px", threshold: 0.01 },
  );
  imgs.forEach((img) => observerRef.current?.observe(img));
}
