import "../styles/base.css";
import "../styles/home.css";
import "../styles/map.css";
import "../styles/accommodations.css";
import { computeStats, getStages } from "../lib/stages";
import { REGIONS } from "../lib/regions";
import { dataUrl } from "../lib/paths";
import { getHeroStrip, imageUrl } from "../lib/stage-images";
import { destroyAllMaps } from "../runtime/map-registry";
import { navigate } from "../spa/router";
import type { ViewModule, ViewContext } from "../spa/types";
import { homeTemplate } from "./templates/home";

let abort: AbortController | null = null;
let io: IntersectionObserver | null = null;
let galleryCleanup: (() => void) | null = null;

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function hideHomeMapLoading(root: HTMLElement): void {
  const el = root.querySelector<HTMLElement>("#home-map-loading");
  if (!el) return;
  el.classList.add("is-done");
  el.setAttribute("aria-busy", "false");
  window.setTimeout(() => {
    if (el.classList.contains("is-done")) el.hidden = true;
  }, 320);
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

function initHomeMapLazy(
  root: HTMLElement,
  stages: Awaited<ReturnType<typeof getStages>>,
  signal: AbortSignal,
): void {
  const host = root.querySelector<HTMLElement>("#home-map");
  if (!host) return;

  let started = false;
  const start = async () => {
    if (started || signal.aborted) return;
    started = true;
    try {
      const mapApp = await import("../lib/map-app");
      if (signal.aborted) return;
      const isMobile = window.matchMedia("(max-width: 639px)").matches;
      const map = mapApp.createMap(host, "editorial", {
        center: [9.5, 44.5],
        zoom: isMobile ? 3.8 : 4.1,
      });
      const onReady = async () => {
        try {
          if (signal.aborted) return;
          map.resize();
          await mapApp.addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"));
          map.fitBounds(
            [
              [-3.5, 38.0],
              [20.5, 50.8],
            ],
            {
              padding: isMobile
                ? { top: 28, bottom: 36, left: 16, right: 16 }
                : { top: 28, bottom: 28, left: 28, right: 28 },
              duration: 0,
              maxZoom: isMobile ? 4.05 : 4.25,
            },
          );
          const { resolveMilestones } = await import("../lib/milestones");
          const endpoints = resolveMilestones(stages).filter((m) => m.id === "aigle" || m.id === "rome");
          for (const m of endpoints) {
            const placement = m.id === "aigle" ? "start" : "end";
            mapApp
              .createMilestoneMarker(
                m.label,
                m.lat,
                m.lon,
                () => {
                  void navigate(`./route.html?id=${encodeURIComponent(m.stageId)}`);
                },
                placement,
              )
              .addTo(map);
          }
        } finally {
          hideHomeMapLoading(root);
        }
      };
      if (map.isStyleLoaded()) void onReady();
      else map.once("style.load", () => void onReady());
    } catch (err) {
      console.warn("Home map failed to start", err);
      hideHomeMapLoading(root);
    }
  };

  async function afterHeroPaint(): Promise<void> {
    const startedAt = performance.now();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const img = root.querySelector<HTMLImageElement>("#hero-gallery img");
    if (img && !(img.complete && img.naturalWidth > 0)) {
      await Promise.race([
        new Promise<void>((resolve) => {
          img.addEventListener("load", () => resolve(), { once: true });
          img.addEventListener("error", () => resolve(), { once: true });
        }),
        new Promise<void>((resolve) => {
          window.setTimeout(resolve, 1400);
        }),
      ]);
    }
    const minDeferMs = 520;
    const elapsed = performance.now() - startedAt;
    if (elapsed < minDeferMs) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, minDeferMs - elapsed);
      });
    }
  }

  const arm = () => {
    void afterHeroPaint().then(() => void start());
  };

  if (!("IntersectionObserver" in window)) {
    arm();
    return;
  }
  io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io?.disconnect();
        io = null;
        arm();
      }
    },
    { rootMargin: "150px 0px" },
  );
  io.observe(host);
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
    initHomeMapLazy(root, stages, signal);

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
    io?.disconnect();
    io = null;
    galleryCleanup?.();
    galleryCleanup = null;
    destroyAllMaps();
  },
};
