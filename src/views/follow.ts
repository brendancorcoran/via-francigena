import "../styles/base.css";
import "../styles/follow.css";
import { breadcrumbHTML } from "../lib/breadcrumbs";
import { calendarTodayISO } from "../lib/calendar-today";
import {
  computeWalkProgress,
  followDayLabel,
  overnightBlurb,
  resolveFollowFocus,
} from "../lib/follow-day";
import { formatLongDate, formatShortDate, getStages } from "../lib/stages";
import { isArrivalDay, nonWalkingLabel } from "../lib/stage-kind";
import type { ViewModule, ViewContext } from "../spa/types";
import type { Stage } from "../lib/types";
import { followTemplate } from "./templates/follow";

let abort: AbortController | null = null;

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function stagePageHref(stage: Stage): string {
  return `./stage.html?id=${encodeURIComponent(String(stage.id))}`;
}

function mapStageHref(stage: Stage): string {
  return `./route.html?stage=${encodeURIComponent(String(stage.id))}`;
}

function cardTitle(stage: Stage, phase: "pre" | "during" | "post"): string {
  if (phase === "pre") return `Stage ${stage.id}`;
  if (phase === "post") return "Rome";
  if (stage.rest) return nonWalkingLabel(stage) || (isArrivalDay(stage) ? "Arrival" : "Rest day");
  return `Stage ${stage.id}`;
}

function renderTodayCard(stage: Stage, phase: "pre" | "during" | "post"): string {
  const dateLine =
    phase === "pre"
      ? `First stage · ${escapeHtml(formatLongDate(stage.date))}`
      : phase === "post"
        ? escapeHtml(formatLongDate(stage.date))
        : escapeHtml(formatLongDate(stage.date));

  const route =
    stage.rest && phase !== "pre"
      ? escapeHtml(stage.start || stage.end)
      : escapeHtml(`${stage.start} → ${stage.end}`);

  const metaParts: string[] = [];
  if (!stage.rest && stage.distance > 0) {
    metaParts.push(`${stage.distance} km`);
  }
  if (!stage.rest && stage.difficulty && stage.difficulty !== "Rest") {
    metaParts.push(stage.difficulty);
  }
  if (phase === "pre") {
    metaParts.unshift("Upcoming");
  }

  const stay = overnightBlurb(stage);
  const actions = `<div class="follow-today-card__actions">
      <a class="btn" href="${stagePageHref(stage)}">Stage page</a>
      <a class="btn btn-ghost" href="${mapStageHref(stage)}" id="follow-show-on-map">Show on map</a>
    </div>`;

  return `
    <p class="follow-today-card__date">${dateLine}</p>
    <h3 class="follow-today-card__title">${escapeHtml(cardTitle(stage, phase))}</h3>
    <p class="follow-today-card__route">${route}</p>
    ${metaParts.length ? `<p class="follow-today-card__meta">${escapeHtml(metaParts.join(" · "))}</p>` : ""}
    ${stay ? `<p class="follow-today-card__stay">${escapeHtml(stay)}</p>` : ""}
    ${actions}
  `;
}

export const followView: ViewModule = {
  id: "follow",
  title: "Follow the walk | Via Francigena 2027",
  bodyClass: "follow-page-body",
  template: followTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const crumb = root.querySelector("#follow-breadcrumb");
    if (crumb && !crumb.querySelector(".breadcrumbs")) {
      crumb.innerHTML = breadcrumbHTML([
        { label: "Home", href: "./index.html" },
        { label: "Follow the walk" },
      ]);
    }

    const today = calendarTodayISO(ctx.params);
    const stages = await getStages();
    if (abort?.signal.aborted) return;

    const focus = resolveFollowFocus(stages, today);
    const status = root.querySelector<HTMLElement>("#follow-status-line");
    const card = root.querySelector<HTMLElement>("#follow-today-card");
    const progressHost = root.querySelector<HTMLElement>("#follow-progress");
    const progressLabel = root.querySelector<HTMLElement>("#follow-progress-label");
    const progressTrack = root.querySelector<HTMLElement>("#follow-progress-track");
    const progressFill = root.querySelector<HTMLElement>("#follow-progress-fill");

    if (status) {
      if (focus.phase === "pre") {
        const n = focus.daysUntilStart ?? 0;
        status.textContent =
          n === 1
            ? "1 day until the walk begins in Aigle"
            : `${n} days until the walk begins in Aigle`;
      } else if (focus.phase === "post") {
        status.textContent = "Arrived in Rome";
      } else {
        status.textContent = formatShortDate(today);
      }
    }

    if (card) {
      card.innerHTML = renderTodayCard(focus.cardStage, focus.phase);
      // Keep a stable id for tests that look for today's stage identity.
      card.dataset.stageId = String(focus.cardStage.id);
      card.dataset.phase = focus.phase;
      card.dataset.date = focus.cardStage.date;
      card.removeAttribute("aria-busy");
    }

    if (progressHost && progressLabel && progressTrack && progressFill) {
      if (focus.phase === "pre") {
        progressHost.hidden = true;
      } else {
        const progress = computeWalkProgress(stages, today);
        progressHost.hidden = false;
        progressLabel.textContent = progress.label;
        const pct = Math.round(progress.ratio * 100);
        progressFill.style.width = `${pct}%`;
        progressTrack.setAttribute("aria-valuenow", String(pct));
      }
    }

    const list = root.querySelector("#follow-day-list");
    if (list) {
      list.innerHTML = stages
        .map((s) => {
          const label = followDayLabel(s);
          const dist = s.rest ? nonWalkingLabel(s) : `${s.distance} km`;
          const isToday = focus.phase === "during" && s.date === today;
          const href = stagePageHref(s);
          return `<a class="follow-day${isToday ? " is-today" : ""}" role="listitem" href="${href}" data-date="${escapeHtml(s.date)}"${isToday ? ' aria-current="date"' : ""}>
            <time datetime="${escapeHtml(s.date)}">${escapeHtml(formatShortDate(s.date))}</time>
            <span class="follow-day__label">${escapeHtml(label)}</span>
            <span class="follow-day__meta">${escapeHtml(dist)}</span>
          </a>`;
        })
        .join("");

      const todayRow = list.querySelector<HTMLElement>(".follow-day.is-today");
      if (todayRow) {
        // After layout: mark + scroll today's row into view (octogenarian scan).
        requestAnimationFrame(() => {
          todayRow.scrollIntoView({ block: "center", inline: "nearest", behavior: "auto" });
        });
      }
    }
  },
  unmount() {
    abort?.abort();
    abort = null;
  },
};
