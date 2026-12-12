import "./styles/base.css";
import "./styles/home.css";
import "./styles/map.css";
import "./styles/accommodations.css";
import { footerHTML, headerHTML, initChrome } from "./lib/chrome";
import { computeStats, getStages } from "./lib/stages";
import { REGIONS } from "./lib/regions";
import { dataUrl } from "./lib/paths";
import { getHeroStrip, imageUrl } from "./lib/stage-images";

document.querySelector("#app-chrome-header")!.innerHTML = headerHTML();
document.querySelector("#app-chrome-footer")!.innerHTML = footerHTML();
initChrome("home");

const regionGrid = document.querySelector("#region-grid");
if (regionGrid) {
  regionGrid.innerHTML = REGIONS.map(
    (r) =>
      `<a class="region-card" href="./route.html?region=${encodeURIComponent(r.id)}">
      <strong>${r.name}</strong>
      <span>${r.blurb}</span>
    </a>`,
  ).join("");
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

async function initGallery(): Promise<void> {
  const track = document.querySelector<HTMLElement>("#hero-gallery");
  if (!track) return;
  const heroes = await getHeroStrip();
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
  document.querySelector("#gallery-prev")?.addEventListener("click", () => scrollBy(-1));
  document.querySelector("#gallery-next")?.addEventListener("click", () => scrollBy(1));
}

function hideHomeMapLoading(): void {
  const el = document.querySelector<HTMLElement>("#home-map-loading");
  if (!el) return;
  el.classList.add("is-done");
  el.setAttribute("aria-busy", "false");
  window.setTimeout(() => {
    if (el.classList.contains("is-done")) el.hidden = true;
  }, 320);
}

function initHomeMapLazy(stages: Awaited<ReturnType<typeof getStages>>): void {
  const host = document.querySelector<HTMLElement>("#home-map");
  if (!host) return;

  let started = false;
  const start = async () => {
    if (started) return;
    started = true;
    try {
    const mapApp = await import("./lib/map-app");
    const isMobile = window.matchMedia("(max-width: 639px)").matches;
    const map = mapApp.createMap(host, "editorial", {
      // Wide Western/Central Europe context — route sits mid-frame.
      center: [9.5, 44.5],
      zoom: isMobile ? 3.8 : 4.1,
    });
    const onReady = async () => {
      try {
      map.resize();
      await mapApp.addRouteLayers(map, dataUrl("data/geojson/stages-overview.geojson"));
      // Prefer fixed European bounds over fitting the route tightly.
      map.fitBounds(
        [
          [-3.5, 38.0],
          [20.5, 50.8],
        ],
        {
          // Extra bottom padding on mobile keeps Rome clear of the attribution chip.
          padding: isMobile
            ? { top: 28, bottom: 36, left: 16, right: 16 }
            : { top: 28, bottom: 28, left: 28, right: 28 },
          duration: 0,
          maxZoom: isMobile ? 4.05 : 4.25,
        },
      );
      const { resolveMilestones } = await import("./lib/milestones");
      // Home overview: only the start (Aigle) and finish (Rome) towns.
      const endpoints = resolveMilestones(stages).filter((m) => m.id === "aigle" || m.id === "rome");
      for (const m of endpoints) {
        const placement = m.id === "aigle" ? "start" : "end";
        mapApp
          .createMilestoneMarker(
            m.label,
            m.lat,
            m.lon,
            () => {
              location.href = `./route.html?id=${encodeURIComponent(m.stageId)}`;
            },
            placement,
          )
          .addTo(map);
      }
      } finally {
        hideHomeMapLoading();
      }
    };
    if (map.isStyleLoaded()) void onReady();
    else map.once("style.load", () => void onReady());
    } catch (err) {
      console.warn("Home map failed to start", err);
      hideHomeMapLoading();
    }
  };

  // Map sits just under the image row (near the top). Still protect LCP:
  // wait for first paint + first gallery image (+ a short post-paint buffer
  // when the image is already cached), then start when intersecting.
  async function afterHeroPaint(): Promise<void> {
    const startedAt = performance.now();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const img = document.querySelector<HTMLImageElement>("#hero-gallery img");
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
    // Cached gallery images finish instantly — keep map-app off the LCP window.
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
  const io = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        arm();
      }
    },
    { rootMargin: "150px 0px" },
  );
  io.observe(host);
}

async function boot(): Promise<void> {
  const galleryP = initGallery();
  const stages = await getStages();
  const stats = computeStats(stages);
  const km = document.querySelector("#stat-km");
  const miles = document.querySelector("#stat-miles");
  const rest = document.querySelector("#stat-rest");
  const span = document.querySelector("#stat-span");
  const dates = document.querySelector("#hero-dates");
  const letterDistance = document.querySelector("#letter-distance");
  if (km) km.textContent = stats.totalKm.toLocaleString("en-GB");
  if (miles) miles.textContent = String(stats.totalMiles);
  if (rest) rest.textContent = String(stats.restDays);
  if (span) span.textContent = String(stats.totalEntries);
  if (dates) dates.textContent = `${stats.startLabel} – ${stats.endLabel}`;
  if (letterDistance) {
    letterDistance.textContent = `${stats.totalKm.toLocaleString("en-GB")} kilometres (${stats.totalMiles} miles)`;
  }

  await galleryP;
  initHomeMapLazy(stages);
}

boot().catch(console.error);
