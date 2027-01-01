import "../styles/base.css";
import "../styles/home.css";
import "../styles/accommodations.css";
import { computeStats, formatShortDate, getStages } from "../lib/stages";
import { REGIONS, stagesInRegion } from "../lib/regions";
import { getHeroStrip, imageUrl } from "../lib/stage-images";
import { sponsorLink } from "../lib/site-config";
import type { ViewModule, ViewContext } from "../spa/types";
import { homeTemplate } from "./templates/home";
import type { Stage } from "../lib/types";

let abort: AbortController | null = null;
let galleryCleanup: (() => void) | null = null;
const homeNumberFmt = new Intl.NumberFormat("en-GB");

/** Representative photo per region (local images under /images/). */
const REGION_PHOTOS: Record<string, { src: string; alt: string }> = {
  switzerland: { src: "./images/stages/stage-01.jpg", alt: "Aigle, Switzerland" },
  aosta: { src: "./images/stages/stage-06.jpg", alt: "Aosta Valley" },
  piedmont: { src: "./images/stages/stage-11.jpg", alt: "Piedmont" },
  lombardy: { src: "./images/stages/stage-18.jpg", alt: "Lombardy" },
  emilia: { src: "./images/regions/emilia-romagna.jpg", alt: "Berceto, Emilia-Romagna" },
  liguria: { src: "./images/regions/liguria.jpg", alt: "Brunella fortress, Aulla" },
  tuscany: { src: "./images/stages/stage-36.jpg", alt: "San Gimignano, Tuscany" },
  lazio: { src: "./images/stages/stage-50.jpg", alt: "St Peter’s Square, Rome" },
};

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function compactRange(startIso: string, endIso: string): string {
  if (!startIso || !endIso) return "";
  const a = formatShortDate(startIso).replace(/ \d{4}$/, "");
  const b = formatShortDate(endIso);
  return `${a} – ${b}`;
}

function regionCardHTML(regionId: string, stages: Stage[]): string {
  const region = REGIONS.find((r) => r.id === regionId);
  if (!region) return "";
  const regionStages = stagesInRegion(stages, region.id);
  const walking = regionStages.filter((s) => !s.rest);
  const km = Math.round(walking.reduce((sum, s) => sum + (s.distance || 0), 0) * 10) / 10;
  const first = regionStages[0];
  const last = regionStages[regionStages.length - 1];
  const dates = compactRange(first?.date || "", last?.date || "");
  const photo = REGION_PHOTOS[region.id] || REGION_PHOTOS.switzerland;
  return `<a class="region-card" href="./route.html?region=${encodeURIComponent(region.id)}" style="--region-accent:${escapeHtml(region.accent)}">
      <img class="region-card__photo" src="${escapeHtml(photo.src)}" width="640" height="427" alt="${escapeHtml(photo.alt)}" loading="lazy" decoding="async" />
      <span class="region-card__body">
        <strong>${escapeHtml(region.name)}</strong>
        <span class="region-card__meta">${escapeHtml(dates)} · ${km} km</span>
        <span>${escapeHtml(region.blurb)}</span>
      </span>
    </a>`;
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

function syncSponsorCtas(root: HTMLElement): void {
  const s = sponsorLink();
  root.querySelectorAll<HTMLAnchorElement>("a.btn-sponsor, a[data-sponsor-link]").forEach((a) => {
    a.href = s.href;
    a.title = s.title;
    if (a.classList.contains("btn-sponsor")) a.textContent = s.label;
    if (s.disabled) {
      a.setAttribute("aria-disabled", "true");
      a.removeAttribute("target");
      a.removeAttribute("rel");
    } else {
      a.removeAttribute("aria-disabled");
      a.target = "_blank";
      a.rel = "noopener";
    }
  });
}

export const homeView: ViewModule = {
  id: "home",
  title: "Via Francigena 2027 — Aigle to Rome pilgrimage",
  template: homeTemplate,
  async mount(root: HTMLElement, ctx: ViewContext) {
    abort = new AbortController();
    const signal = abort.signal;
    ctx.signal.addEventListener("abort", () => abort?.abort(), { once: true });

    syncSponsorCtas(root);

    const galleryP = initGallery(root, signal);
    const stages = await getStages();
    if (signal.aborted) return;

    const regionGrid = root.querySelector("#region-grid");
    if (regionGrid) {
      regionGrid.innerHTML = REGIONS.map((r) => regionCardHTML(r.id, stages)).join("");
    }

    const stats = computeStats(stages);
    const kmExact = homeNumberFmt.format(stats.totalKm);
    const kmRounded = homeNumberFmt.format(Math.round(stats.totalKm));
    const km = root.querySelector("#stat-km");
    const miles = root.querySelector("#stat-miles");
    const rest = root.querySelector("#stat-rest");
    const span = root.querySelector("#stat-span");
    const dates = root.querySelector("#hero-dates");
    const tagline = root.querySelector(".home-hero__tagline");
    const mapLink = root.querySelector<HTMLAnchorElement>("a.home-hero__map");
    const mapCaption = root.querySelector(".home-hero__map-caption");
    if (km) km.textContent = kmExact;
    if (miles) miles.textContent = String(stats.totalMiles);
    if (rest) rest.textContent = String(stats.restDays);
    if (span) span.textContent = String(stats.totalEntries);
    if (dates) dates.textContent = `${stats.startLabel} – ${stats.endLabel}`;
    // Hero marketing totals — same source as stats / journey-credits (stages.json).
    if (tagline) {
      tagline.textContent = `Fr Nicholas Leviseur is walking ${kmRounded} km to Rome for the Ordinariate Clergy Support Fund.`;
    }
    if (mapCaption) {
      mapCaption.textContent = `~${kmRounded} km · ${stats.walkingStages} stages`;
    }
    if (mapLink) {
      mapLink.setAttribute(
        "aria-label",
        `The Route: about ${kmRounded} km in ${stats.walkingStages} stages from Aigle to Rome`,
      );
    }

    await galleryP;
    if (signal.aborted) return;

    // Old deep link /index.html#fr-nicholas → dedicated Letter page.
    if (ctx.hash === "#fr-nicholas" || location.hash === "#fr-nicholas") {
      ctx.go("/letter.html", { replace: true });
      return;
    }

    if (ctx.hash) {
      const id = ctx.hash.slice(1);
      requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
    }
  },
  update(ctx) {
    if (ctx.hash === "#fr-nicholas") {
      ctx.go("/letter.html", { replace: true });
      return true;
    }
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
