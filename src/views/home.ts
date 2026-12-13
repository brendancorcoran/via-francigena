import "../styles/base.css";
import "../styles/home.css";
import "../styles/accommodations.css";
import { computeStats, getStages } from "../lib/stages";
import { REGIONS } from "../lib/regions";
import { getHeroStrip, imageUrl } from "../lib/stage-images";
import type { ViewModule, ViewContext } from "../spa/types";
import { homeTemplate } from "./templates/home";

let abort: AbortController | null = null;
let galleryCleanup: (() => void) | null = null;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

async function initGallery(root: HTMLElement, signal: AbortSignal): Promise<void> {
  const track = root.querySelector<HTMLElement>("#hero-gallery");
  if (!track) return;
  const heroes = await getHeroStrip();
  if (signal.aborted) return;
  track.innerHTML = heroes
    .map((img, i) => {
      const eager = i === 0;
      const src = imageUrl(img.local_url || img.thumb_url, 640);
      return `
      <a class="photo-scroller__card" href="./stage.html?id=${img.stage_number}">
        <img src="${escapeHtml(src)}" alt="${escapeHtml(img.landmark_name)}" width="${img.width || 640}" height="${img.height || 360}" loading="${eager ? "eager" : "lazy"}" decoding="async"${eager ? ' fetchpriority="high"' : ""} />
        <span class="cap">Stage ${img.stage_number} · ${escapeHtml(img.landmark_name)}${img.town ? `, ${escapeHtml(img.town)}` : ""}</span>
      </a>`;
    })
    .join("");

  const scrollBy = (dir: number) => {
    track.scrollBy({ left: dir * Math.min(track.clientWidth * 0.8, 320), behavior: "smooth" });
  };
  const prev = root.querySelector("#gallery-prev");
  const next = root.querySelector("#gallery-next");
  const onPrev = () => scrollBy(-1);
  const onNext = () => scrollBy(1);
  prev?.addEventListener("click", onPrev);
  next?.addEventListener("click", onNext);
  galleryCleanup = () => {
    prev?.removeEventListener("click", onPrev);
    next?.removeEventListener("click", onNext);
  };
}

export const homeView: ViewModule = {
  id: "home",
  title: "Via Francigena 2027 — Aigle to Rome pilgrimage",
  template: homeTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    const signal = abort.signal;
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    const regionGrid = root.querySelector("#region-grid");
    if (regionGrid) {
      regionGrid.innerHTML = REGIONS.map(
        (r) =>
          `<a class="region-card" href="./route.html?region=${encodeURIComponent(r.id)}">
      <strong>${r.name}</strong>
      <span>${r.blurb}</span>
    </a>`,
      ).join("");
    }

    const galleryP = initGallery(root, signal);
    const stages = await getStages();
    if (signal.aborted) return;
    const stats = computeStats(stages);
    const km = root.querySelector("#stat-km");
    const miles = root.querySelector("#stat-miles");
    const rest = root.querySelector("#stat-rest");
    const span = root.querySelector("#stat-span");
    const dates = root.querySelector("#hero-dates");
    const letterDistance = root.querySelector("#letter-distance");
    if (km) km.textContent = stats.totalKm.toLocaleString("en-GB");
    if (miles) miles.textContent = String(stats.totalMiles);
    if (rest) rest.textContent = String(stats.restDays);
    if (span) span.textContent = String(stats.totalEntries);
    if (dates) dates.textContent = `${stats.startLabel} – ${stats.endLabel}`;
    if (letterDistance) {
      letterDistance.textContent = `${stats.totalKm.toLocaleString("en-GB")} kilometres (${stats.totalMiles} miles)`;
    }

    await galleryP;
    if (signal.aborted) return;

    if (ctx.hash) {
      const id = ctx.hash.slice(1);
      requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
    }
  },
  update(ctx) {
    if (ctx.hash) {
      const id = ctx.hash.slice(1);
      document.getElementById(id)?.scrollIntoView({ block: "start" });
    }
    return true;
  },
  unmount() {
    abort?.abort();
    abort = null;
    galleryCleanup?.();
    galleryCleanup = null;
  },
};
