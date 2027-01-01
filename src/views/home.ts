import "../styles/base.css";
import "../styles/home.css";
import "../styles/accommodations.css";
import { computeStats, getStages } from "../lib/stages";
import { REGIONS } from "../lib/regions";
import { getHeroStrip, imageUrl } from "../lib/stage-images";
import { sponsorLink } from "../lib/site-config";
import type { ViewModule, ViewContext } from "../spa/types";
import { homeTemplate } from "./templates/home";

let abort: AbortController | null = null;
let galleryCleanup: (() => void) | null = null;
const homeNumberFmt = new Intl.NumberFormat("en-GB");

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

    const regionList = root.querySelector("#region-list");
    if (regionList) {
      regionList.innerHTML = REGIONS.map(
        (r) =>
          `<li><a href="/journey.html#region-${encodeURIComponent(r.id)}">${escapeHtml(r.name)}</a></li>`,
      ).join("");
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
