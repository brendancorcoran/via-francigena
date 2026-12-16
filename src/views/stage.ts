import "../styles/base.css";
import "../styles/stage.css";
import "../styles/map.css";
import "../styles/accommodations.css";
import "../styles/route-section-tabs.css";
import type { GeoJSONSource, Map as MapLibreMap, Marker, Popup } from "maplibre-gl";
import { routeSectionTabsHTML } from "../lib/route-section-tabs";
import { clearMapExpandedLock } from "../lib/map-expand-lock";
import { destroyAllMaps } from "../runtime/map-registry";
import { loadStaysForStagePage } from "../spa/store";
import { pushSpaState, replaceSpaState, type SpaHistoryState } from "../spa/router";
import type { ViewModule, ViewContext } from "../spa/types";
import { stageTemplate } from "./templates/stage";
import { regionForStage } from "../lib/regions";
import { dataUrl } from "../lib/paths";
import {
  appleMapsUrl,
  calendarNeighbors,
  cleanNotes,
  cleanTravelNote,
  formatLongDate,
  formatWeekdayLongDate,
  getStages,
  googleMapsUrl,
  stageById,
  walkingNeighbors,
} from "../lib/stages";
import { getTravelHubs, townTravel, type TownTravel } from "../lib/travel-hubs";
import { wireSlopeLegend } from "../lib/slope-legend";
import {
  bookingUrlWithDates,
  categoryLabel,
  destinationDistanceLabel,
  distanceLabel,
  distanceToDestinationM,
  filterStays,
  formatBookingDateLabel,
  formatSleepsLabel,
  formatStarLabel,
  websiteHref,
  isPilgrimStyle,
  sanitizeCardCost,
  sanitizeCardNotes,
  seasonalOpensAfterStage,
  sortStays,
  stageBookingDates,
  stageDestinationCoords,
  stayHasCoords,
  staySortPrice,
  stayStars,
  STAY_SORT_MODE_VALUES,
  telHref,
  townBookingBrowseUrl,
  waHref,
  type DestCoords,
  type Stay,
  type StayFilter,
  type StaySortMode,
} from "../lib/accommodations";
import { getStageImages, imageForStage, imageUrl } from "../lib/stage-images";
import type { Stage } from "../lib/types";
import type { Chart } from "chart.js";
import { fetchJsonOrNull } from "../runtime/fetch";

let stageCleanup: (() => void) | null = null;
let stageGo: ViewContext["go"] | null = null;
let stageMountedId: string | null = null;
/** Soft-update / deep-link helper set by mount — focuses stay card + map popup. */
let stageFocusStayById: ((stayId: string) => boolean) | null = null;
/** Close map popup + jump back to the accommodation card (Back from stay-map). */
let stageRestoreStayReturn: ((ret: { id: string; y: number }) => void) | null = null;

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Desktop prev/next label — short when space is tight. */
function desktopNavLabel(stage: Stage, side: "prev" | "next"): string {
  if (stage.rest) {
    const name =
      stage.title.replace(/^Arrival\s*[-–—]\s*/i, "").replace(/^Rest\s*day\s*[-–—]\s*/i, "").trim() ||
      stage.start;
    return side === "prev" ? `‹ Rest: ${name}` : `Rest: ${name} ›`;
  }
  return side === "prev" ? `‹ Stage ${stage.id}` : `Stage ${stage.id} ›`;
}

/** Mobile square control: "‹ 1" / "3 ›". */
function mobileNavLabel(stage: Stage, side: "prev" | "next"): string {
  return side === "prev" ? `‹ ${stage.id}` : `${stage.id} ›`;
}

function navAriaLabel(stage: Stage, side: "prev" | "next"): string {
  if (stage.rest) {
    const name =
      stage.title.replace(/^Arrival\s*[-–—]\s*/i, "").replace(/^Rest\s*day\s*[-–—]\s*/i, "").trim() ||
      stage.start;
    return side === "prev" ? `Previous: Rest day, ${name}` : `Next: Rest day, ${name}`;
  }
  const place = stage.end || stage.start;
  return side === "prev"
    ? `Previous: Stage ${stage.id}, ${place}`
    : `Next: Stage ${stage.id}, ${place}`;
}

/** Select option / current jump label — full stage name. */
function stageSelectLabel(stage: Stage): string {
  if (stage.rest) {
    const name =
      stage.title.replace(/^Arrival\s*[-–—]\s*/i, "").replace(/^Rest\s*day\s*[-–—]\s*/i, "").trim() ||
      stage.start;
    return `Rest Day: ${name}`;
  }
  const stripped = stage.title.replace(/^\d+\.\s*/, "").trim();
  return `Stage ${stage.id}: ${stripped || `${stage.start} – ${stage.end}`}`;
}

function renderFacts(stage: Stage): void {
  const el = document.querySelector("#stage-facts")!;
  if (stage.rest) {
    el.innerHTML =
      `<span class="stage-stats__item"><strong>Rest day</strong></span>` +
      `<span class="stage-stats__sep" aria-hidden="true"> · </span>` +
      `<span class="stage-stats__item">${escapeHtml(stage.start)}</span>`;
    return;
  }
  const km = stage.distance.toFixed(1);
  const miles = stage.distanceMiles.toFixed(1);
  const up = Math.round(stage.ascent);
  const down = Math.round(stage.descent);
  el.innerHTML =
    `<span class="stage-stats__item"><strong>${km}</strong> km (<strong>${miles}</strong> miles)</span>` +
    `<span class="stage-stats__sep" aria-hidden="true"> · </span>` +
    `<span class="stage-stats__item"><strong>${escapeHtml(stage.difficulty)}</strong></span>` +
    `<span class="stage-stats__sep" aria-hidden="true"> · </span>` +
    `<span class="stage-stats__item">↑ <strong>${up}</strong> m</span>` +
    `<span class="stage-stats__sep" aria-hidden="true"> · </span>` +
    `<span class="stage-stats__item">↓ <strong>${down}</strong> m</span>`;
}

function renderActions(stage: Stage): void {
  const el = document.querySelector("#stage-actions")!;
  const destLat = stage.rest ? stage.lat : stage.endLat;
  const destLon = stage.rest ? stage.lon : stage.endLon;
  const label = stage.rest ? stage.start : stage.end;
  const gpx = stage.rest ? "" : dataUrl(`data/gpx/stage-${stage.id}.gpx`);
  el.innerHTML = `
    ${stage.rest ? "" : `<a class="btn btn-primary" href="${gpx}" download>Download GPX →</a>`}
    <a class="btn btn-secondary" href="${googleMapsUrl(destLat, destLon)}" target="_blank" rel="noopener noreferrer">Google Maps →</a>
    <a class="btn btn-ghost" href="${appleMapsUrl(destLat, destLon, label)}" target="_blank" rel="noopener noreferrer">Apple Maps →</a>
  `;
}

function hubTravelHtml(label: string, town: string, hub: TownTravel | undefined): string {
  if (!hub?.railway && !hub?.airport && !hub?.tip) return "";
  const rows: string[] = [];
  if (hub.railway) {
    rows.push(
      `<li><strong>Rail:</strong> ${escapeHtml(hub.railway.name)}${hub.railway.note ? ` — ${escapeHtml(hub.railway.note)}` : ""}</li>`,
    );
  }
  if (hub.airport) {
    const code = hub.airport.code ? ` (${escapeHtml(hub.airport.code)})` : "";
    rows.push(
      `<li><strong>Airport:</strong> ${escapeHtml(hub.airport.name)}${code}${hub.airport.note ? ` — ${escapeHtml(hub.airport.note)}` : ""}</li>`,
    );
  }
  const tip = hub.tip ? `<p class="muted" style="margin:0.35rem 0 0">${escapeHtml(hub.tip)}</p>` : "";
  return `<div class="stage-travel-hub">
    <p style="margin:0 0 0.35rem"><strong>${escapeHtml(label)} · ${escapeHtml(town)}</strong></p>
    ${rows.length ? `<ul style="margin:0;padding-left:1.1rem">${rows.join("")}</ul>` : ""}
    ${tip}
  </div>`;
}

async function renderNotes(stage: Stage, signal?: AbortSignal): Promise<void> {
  const section = document.querySelector<HTMLElement>("#notes-section");
  const el = document.querySelector("#stage-notes");
  if (!el) return;
  const travel = cleanTravelNote(stage.transport);
  const notes = cleanNotes(stage.notes);
  const hubs = await getTravelHubs(signal);
  const startHub = townTravel(hubs, stage.start);
  const endHub = townTravel(hubs, stage.end);
  const hubBlocks =
    hubTravelHtml(stage.rest ? "Town" : "Start", stage.start, startHub) +
    (stage.rest || stage.start === stage.end
      ? ""
      : hubTravelHtml("End", stage.end, endHub));

  if (!travel && !notes && !hubBlocks) {
    if (section) section.hidden = true;
    el.innerHTML = "";
    return;
  }
  if (section) section.hidden = false;
  const bits: string[] = [];
  if (hubBlocks) bits.push(hubBlocks);
  // Prefer structured hubs; keep stage.transport only when it adds something hubs omit.
  if (travel && !startHub?.tip && !endHub?.tip) {
    bits.push(`<p><strong>Travel:</strong> ${escapeHtml(travel)}</p>`);
  } else if (travel && travel !== startHub?.tip && travel !== endHub?.tip) {
    bits.push(`<p><strong>Travel note:</strong> ${escapeHtml(travel)}</p>`);
  }
  if (notes) bits.push(`<p><strong>Notes:</strong> ${escapeHtml(notes)}</p>`);
  bits.push(
    `<p class="muted">From <strong>${escapeHtml(stage.start)}</strong> to <strong>${escapeHtml(stage.end)}</strong>.</p>`,
  );
  el.innerHTML = bits.join("");
}

function renderWayfind(stages: Stage[], stage: Stage): void {
  const navHost = document.querySelector("#stage-wayfind-nav");
  const strip = document.querySelector<HTMLElement>("#stage-wayfind");
  if (navHost) {
    const { prev, next } = calendarNeighbors(stages, String(stage.id));
    const options = stages
      .map((s) => {
        const selected = String(s.id) === String(stage.id) ? " selected" : "";
        return `<option value="${escapeHtml(String(s.id))}"${selected}>${escapeHtml(stageSelectLabel(s))}</option>`;
      })
      .join("");
    navHost.innerHTML = `
      ${
        prev
          ? `<a class="wayfind__prev" href="./stage.html?id=${encodeURIComponent(prev.id)}" aria-label="${escapeHtml(navAriaLabel(prev, "prev"))}"><span class="wayfind__full">${escapeHtml(desktopNavLabel(prev, "prev"))}</span><span class="wayfind__compact" aria-hidden="true">${escapeHtml(mobileNavLabel(prev, "prev"))}</span></a>`
          : `<span class="wayfind__prev is-disabled" aria-disabled="true"><span class="wayfind__full">‹ Previous</span><span class="wayfind__compact" aria-hidden="true">‹</span></span>`
      }
      <label class="sr-only" for="stage-jump">Jump to stage</label>
      <select class="wayfind__jump" id="stage-jump" aria-label="Jump to stage">${options}</select>
      ${
        next
          ? `<a class="wayfind__next" href="./stage.html?id=${encodeURIComponent(next.id)}" aria-label="${escapeHtml(navAriaLabel(next, "next"))}"><span class="wayfind__full">${escapeHtml(desktopNavLabel(next, "next"))}</span><span class="wayfind__compact" aria-hidden="true">${escapeHtml(mobileNavLabel(next, "next"))}</span></a>`
          : `<span class="wayfind__next is-disabled" aria-disabled="true"><span class="wayfind__full">Next ›</span><span class="wayfind__compact" aria-hidden="true">›</span></span>`
      }
    `;
    navHost.querySelector<HTMLSelectElement>("#stage-jump")?.addEventListener("change", (e) => {
      const id = (e.target as HTMLSelectElement).value;
      if (id) {
        const href = `./stage.html?id=${encodeURIComponent(id)}`;
        if (stageGo) void stageGo(href);
        else location.assign(href);
      }
    });
  }
  if (strip) strip.removeAttribute("hidden");
}

function renderPager(stages: Stage[], stage: Stage): void {
  const { prev, next } = walkingNeighbors(stages, stage.id);
  const el = document.querySelector("#stage-pager")!;
  el.innerHTML = `
    ${
      prev
        ? `<a class="btn btn-secondary" href="./stage.html?id=${encodeURIComponent(prev.id)}">← ${escapeHtml(prev.title)}</a>`
        : `<span></span>`
    }
    <a class="btn btn-ghost" href="./route.html?region=${encodeURIComponent(regionForStage(stage).id)}&id=${encodeURIComponent(stage.id)}">View on map</a>
    ${
      next
        ? `<a class="btn btn-secondary" href="./stage.html?id=${encodeURIComponent(next.id)}">${escapeHtml(next.title)} →</a>`
        : `<span></span>`
    }
  `;
}

/** Paint the local hero JPEG immediately — never wait on stage-images-bundle.json. */
function renderStageHeroImmediate(stage: Stage): void {
  const wrap = document.querySelector<HTMLElement>("#stage-photo");
  if (!wrap) return;
  // Rest days have no dedicated stage-<id>.jpg — skip the <img> to avoid 404s.
  if (stage.rest || !/^\d+$/.test(String(stage.id))) {
    wrap.hidden = true;
    wrap.setAttribute("aria-hidden", "true");
    wrap.innerHTML = "";
    return;
  }
  const imgId = String(Number(stage.id)).padStart(2, "0");
  const src = dataUrl(`images/stages/stage-${imgId}.jpg`);
  const label = stage.end || stage.start || stage.title;
  wrap.hidden = false;
  wrap.removeAttribute("aria-hidden");
  wrap.classList.remove("is-pano");
  wrap.innerHTML = `
    <img src="${escapeHtml(src)}" alt="${escapeHtml(stage.title)}" width="960" height="540" loading="eager" decoding="async" fetchpriority="high" />
    <div class="stage-photo__meta">
      <strong>${escapeHtml(label)}</strong>
    </div>
  `;
}

/** Optional caption enrichment once the slim image bundle arrives (non-blocking). */
function enrichStagePhotoFromBundle(
  stage: Stage,
  bundle: Awaited<ReturnType<typeof getStageImages>>,
): void {
  const wrap = document.querySelector<HTMLElement>("#stage-photo");
  if (!wrap) return;
  const img = imageForStage(bundle, stage.id);
  if (!img) return;
  const caption =
    img.caption && img.caption.trim().toLowerCase() !== img.landmark_name.trim().toLowerCase()
      ? img.caption
      : "";
  wrap.classList.toggle("is-pano", img.width / Math.max(img.height, 1) >= 2.2);
  const existing = wrap.querySelector("img");
  if (existing) {
    existing.alt = img.landmark_name;
    if (img.width) existing.width = img.width;
    if (img.height) existing.height = img.height;
  }
  const meta = wrap.querySelector(".stage-photo__meta");
  if (meta) {
    meta.innerHTML = `<strong>${escapeHtml(img.landmark_name)}</strong>${
      caption ? `<span>${escapeHtml(caption)}</span>` : ""
    }`;
  }
}

function actionButtons(
  stay: Stay,
  bookingDates: { checkin: string; checkout: string } | null,
): string {
  const call = telHref(stay.phone) || telHref(stay.mobile_phone);
  const waConfirmed = stay.whatsapp ? waHref(stay.whatsapp) : null;
  const waTry = !waConfirmed && stay.mobile_phone ? waHref(stay.mobile_phone) : null;
  const directions =
    stay.lat != null && stay.lon != null ? googleMapsUrl(stay.lat, stay.lon) : "";
  const pilgrim = isPilgrimStyle(stay.category);
  const bits: string[] = [];
  const bookingHref =
    stay.booking_url && bookingDates
      ? bookingUrlWithDates(stay.booking_url, bookingDates.checkin, bookingDates.checkout)
      : stay.booking_url || "";

  if (pilgrim) {
    if (call) bits.push(`<a class="btn btn-primary" href="${call}">Call →</a>`);
    if (waConfirmed) {
      bits.push(
        `<a class="btn btn-secondary" href="${waConfirmed}" target="_blank" rel="noopener noreferrer">WhatsApp →</a>`,
      );
    } else if (waTry) {
      bits.push(
        `<a class="btn btn-secondary" href="${waTry}" target="_blank" rel="noopener noreferrer" title="Mobile number — not yet confirmed on WhatsApp">Try WhatsApp →</a>`,
      );
    }
    const site = websiteHref(stay.website);
    if (site) {
      bits.push(
        `<a class="btn btn-ghost" href="${escapeHtml(site)}" target="_blank" rel="noopener noreferrer">Website →</a>`,
      );
    }
    if (stay.email) {
      bits.push(`<a class="btn btn-ghost" href="mailto:${escapeHtml(stay.email)}">Email →</a>`);
    }
    if (bookingHref) {
      bits.push(
        `<a class="btn btn-ghost stay-booking-direct" href="${escapeHtml(bookingHref)}" target="_blank" rel="noopener noreferrer">Booking.com →</a>`,
      );
    }
  } else {
    const site = websiteHref(stay.website);
    if (site) {
      bits.push(
        `<a class="btn btn-primary" href="${escapeHtml(site)}" target="_blank" rel="noopener noreferrer">Website →</a>`,
      );
    }
    if (bookingHref) {
      bits.push(
        `<a class="btn btn-secondary stay-booking-direct" href="${escapeHtml(bookingHref)}" target="_blank" rel="noopener noreferrer">Booking.com →</a>`,
      );
    }
    if (call) bits.push(`<a class="btn btn-ghost" href="${call}">Call →</a>`);
    if (stay.email) {
      bits.push(`<a class="btn btn-ghost" href="mailto:${escapeHtml(stay.email)}">Email →</a>`);
    }
    if (directions) {
      bits.push(
        `<a class="btn btn-ghost" href="${directions}" target="_blank" rel="noopener noreferrer">Directions →</a>`,
      );
    }
  }

  bits.push(
    `<button type="button" class="btn btn-ghost stay-show-map" data-stay-map="${escapeHtml(stay.id)}">Show on map →</button>`,
  );
  return bits.join("");
}

function stayCardHtml(
  stay: Stay,
  activeId: string | null,
  stageDate: string,
  bookingDates: { checkin: string; checkout: string } | null,
  destCoords: DestCoords,
): string {
  const meta: string[] = [];
  const notes = sanitizeCardNotes(stay.notes);
  const cost = sanitizeCardCost(stay.cost_note);
  const sleeps = formatSleepsLabel(stay.beds);
  if (sleeps) meta.push(`<div><strong>${escapeHtml(sleeps)}</strong></div>`);
  if (cost) meta.push(`<div><strong>Cost:</strong> ${escapeHtml(cost)}</div>`);
  if (stay.opening_hours) {
    const seasonal = seasonalOpensAfterStage(stay.opening_hours, stageDate);
    meta.push(
      `<div class="stay-hours${seasonal ? " stay-hours--seasonal" : ""}"><strong>Hours:</strong> ${escapeHtml(stay.opening_hours)}${
        seasonal
          ? `<span class="stay-seasonal-notice">Opens after this stage’s 2027 date — verify availability</span>`
          : ""
      }</div>`,
    );
  }
  if (notes) meta.push(`<div>${escapeHtml(notes)}</div>`);
  const destM = distanceToDestinationM(stay, destCoords);
  const sortPrice = staySortPrice(stay.cost_note);
  const destBadge =
    destM == null
      ? ""
      : `<span class="stay-dist stay-dist--town">${escapeHtml(destinationDistanceLabel(destM))}</span>`;
  const stars = stayStars(stay);
  const starsBadge = stars
    ? `<span class="stay-stars" aria-label="${stars}-star">${escapeHtml(formatStarLabel(stars))}</span>`
    : "";
  return `
    <article class="stay-card${activeId === stay.id ? " is-active" : ""}" id="stay-${escapeHtml(stay.id)}" data-stay="${escapeHtml(stay.id)}" data-geo="${stayHasCoords(stay) ? "1" : "0"}" data-dest-m="${destM == null ? "" : String(Math.round(destM))}" data-trail-m="${stay.distance_from_trail_m == null ? "" : String(stay.distance_from_trail_m)}" data-category="${escapeHtml(String(stay.category))}" data-sort-price="${sortPrice == null ? "" : String(sortPrice)}">
      <div class="stay-card__top">
        <span class="stay-badge${isPilgrimStyle(stay.category) ? "" : " is-soft"}">${escapeHtml(categoryLabel(stay.category))}</span>
        ${starsBadge}
        <span class="stay-dist">${escapeHtml(distanceLabel(stay.distance_from_trail_m))}</span>
        ${destBadge}
      </div>
      <h3>${escapeHtml(stay.name)}</h3>
      <div class="town">${escapeHtml(stay.town)}${stay.address ? ` · ${escapeHtml(stay.address)}` : ""}</div>
      <div class="stay-meta">${meta.join("")}</div>
      <div class="stay-actions">${actionButtons(stay, bookingDates)}</div>
    </article>
  `;
}

async function mountStageInner(ctx: ViewContext): Promise<void> {
  const abort = new AbortController();
  ctx.signal.addEventListener("abort", () => abort.abort(), { once: true });
  stageGo = ctx.go;

  const onStayShowMap = (e: Event) => {
    const btn = (e.target as Element | null)?.closest?.("button.stay-show-map") as HTMLButtonElement | null;
    if (!btn) return;
    const stayId = btn.getAttribute("data-stay-map") || "";
    if (!stayId) return;
    e.preventDefault();
    btn.classList.add("is-busy");
    btn.setAttribute("aria-busy", "true");
    // Remember the card scroll on this history entry, then push a stay-map entry
    // so Back returns here instead of leaving the stage page.
    const y = window.scrollY;
    const here = `${location.pathname}${location.search}`;
    replaceSpaState(here, { stayReturn: { id: stayId, y } });
    pushSpaState(`${here}#stay-map-${stayId}`, { stayMap: stayId });
    const focused = stageFocusStayById?.(stayId);
    document.querySelector<HTMLElement>("#stage-map-wrap")?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
    window.setTimeout(() => {
      btn.classList.remove("is-busy");
      btn.removeAttribute("aria-busy");
    }, focused ? 900 : 1600);
  };
  document.addEventListener("click", onStayShowMap);

  const id = ctx.params.get("id");
  if (!id) {
    // parseLocation should have routed bare /stage.html to stages; belt-and-braces.
    document.removeEventListener("click", onStayShowMap);
    ctx.go("/stages.html", { replace: true });
    return;
  }
  const stayParam = ctx.params.get("stay");
  stageMountedId = id;
  stageFocusStayById = null;
  const tabsHost = document.querySelector("#stage-route-tabs");
  if (tabsHost) tabsHost.innerHTML = routeSectionTabsHTML("stages");
  const loading = document.querySelector("#stage-loading")!;
  const content = document.querySelector<HTMLElement>("#stage-content")!;

  // Critical path: stages first (needed to resolve rest-day stay sheets), then
  // stays. Do NOT start stage-images-bundle (~50KB) or geojson until stay cards
  // are painted — those competed on Slow4G.
  const stages = await getStages();
  if (abort.signal.aborted) return;

  const found = stageById(stages, id);

  if (!found) {
    loading.textContent = "Stage not found.";
    stageCleanup = () => {
      abort.abort();
      document.removeEventListener("click", onStayShowMap);
      stageCleanup = null;
      stageGo = null;
      stageMountedId = null;
      stageFocusStayById = null;
      stageRestoreStayReturn = null;
    };
    return;
  }
  const stage = found;
  const stageStays = await loadStaysForStagePage(stage, stages, abort.signal);
  if (abort.signal.aborted) return;

  document.title = `${stage.title} | Via Francigena 2027`;
  const meta = document.querySelector('meta[name="description"]');
  if (meta) {
    meta.setAttribute(
      "content",
      `${stage.title} on ${formatLongDate(stage.date)} — Via Francigena pilgrimage details, map, and GPX.`,
    );
  }

  const region = regionForStage(stage);
  const bandMeta = document.querySelector("#stage-band-meta");
  if (bandMeta) {
    const dateLabel = formatWeekdayLongDate(stage.date);
    bandMeta.innerHTML =
      `<a href="/route.html?region=${encodeURIComponent(region.id)}">${escapeHtml(region.name)}</a>` +
      `<span class="stage-band-meta__sep" aria-hidden="true">·</span>` +
      `<time datetime="${escapeHtml(stage.date)}">${escapeHtml(dateLabel)}</time>`;
  }
  document.querySelector("#stage-title")!.textContent = stage.title;

  renderFacts(stage);
  renderActions(stage);
  void renderNotes(stage, abort.signal);
  renderWayfind(stages, stage);
  renderPager(stages, stage);

  // Rest days have no GPX / elevation — hide the panel before map boot so the
  // desktop map spans the full content width (no empty second column).
  const elevPanel = document.querySelector<HTMLElement>(".elev-panel");
  const slopeLegend = document.querySelector<HTMLElement>("#stage-slope-legend");
  const unwireSlopeLegend = wireSlopeLegend(slopeLegend);
  if (stage.rest) {
    elevPanel?.setAttribute("hidden", "");
    slopeLegend?.setAttribute("hidden", "");
  } else {
    elevPanel?.removeAttribute("hidden");
    slopeLegend?.removeAttribute("hidden");
  }

  // Hero JPEG from known local path — paints before any bundle / map.
  renderStageHeroImmediate(stage);

  loading.setAttribute("hidden", "");
  content.classList.remove("is-loading");
  content.hidden = false;

  const mapOpts = {
    center: [stage.lon, stage.lat] as [number, number],
    zoom: stage.rest ? 12 : 10.5,
  };

  // Caption enrichment AFTER stays are ready to paint (never on critical path).
  void getStageImages()
    .then((bundle) => {
      if (!abort.signal.aborted) enrichStagePhotoFromBundle(stage, bundle);
    })
    .catch(() => null);

  // GeoJSON only after stay paint — rest days skip entirely (no 404s).
  const geoP = stage.rest
    ? Promise.resolve(null)
    : fetchJsonOrNull<GeoJSON.Feature>(dataUrl(`data/geojson/stage-${id}.geojson`), {
        signal: abort.signal,
      });

  const allStays = stageStays;
  const destCoords = stageDestinationCoords(stage);
  const bookingDates = stageBookingDates(stages, String(stage.id));
  const stageDate = stage.date;
  const stayTown = stage.end || allStays[0]?.town || stage.start || "this town";
  let filter: StayFilter = "all";
  let sortMode: StaySortMode = "recommended";
  let activeStayId: string | null = null;
  let feature: GeoJSON.Feature | null = null;
  let scrub: Marker | null = null;
  let elevChart: Chart | null = null;
  let stayMarkers = new Map<string, Marker>();
  let popup: Popup | null = null;
  let stageStartMarker: Marker | null = null;
  let stayOcclusion: import("../lib/map-occlusion").StayOcclusionController | null = null;

  function renderBookingBrowse(): void {
    const el = document.querySelector("#stay-booking-browse");
    if (!el || !bookingDates) {
      if (el) el.innerHTML = "";
      return;
    }
    const href = townBookingBrowseUrl(stayTown, bookingDates.checkin, bookingDates.checkout);
    const inLabel = formatBookingDateLabel(bookingDates.checkin);
    const outLabel = formatBookingDateLabel(bookingDates.checkout);
    el.innerHTML = `<a class="btn btn-secondary stay-booking-browse__btn" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">Browse all stays in ${escapeHtml(stayTown)} on Booking.com (${escapeHtml(inLabel)}–${escapeHtml(outLabel)})</a>`;
  }

  function renderFilters(): void {
    const el = document.querySelector("#stay-filters")!;
    const counts = {
      all: allStays.length,
      pilgrim: filterStays(allStays, "pilgrim").length,
      hostel: filterStays(allStays, "hostel").length,
      bnb_hotel: filterStays(allStays, "bnb_hotel").length,
      campsite: filterStays(allStays, "campsite").length,
    };
    const items: [StayFilter, string][] = [
      ["all", `All (${counts.all})`],
      ["pilgrim", `Pilgrim (${counts.pilgrim})`],
      ["hostel", `Hostels & Huts (${counts.hostel})`],
      ["bnb_hotel", `B&Bs & Hotels (${counts.bnb_hotel})`],
      ["campsite", `Campsites (${counts.campsite})`],
    ];
    el.innerHTML = items
      .map(
        ([key, label]) =>
          `<button type="button" data-filter="${key}" aria-pressed="${filter === key}">${escapeHtml(label)}</button>`,
      )
      .join("");
    el.querySelectorAll("button").forEach((btn) => {
      btn.addEventListener("click", () => {
        filter = btn.getAttribute("data-filter") as StayFilter;
        renderFilters();
        renderStayList();
      });
    });
  }

  function wireStaySort(): void {
    const select = document.querySelector<HTMLSelectElement>("#stay-sort");
    if (!select) return;
    select.value = sortMode;
    select.addEventListener("change", () => {
      const next = select.value as StaySortMode;
      if (!STAY_SORT_MODE_VALUES.includes(next)) return;
      sortMode = next;
      renderStayList();
    });
  }

  function renderStayList(): void {
    const el = document.querySelector("#stage-stay")!;
    const visible = sortStays(filterStays(allStays, filter), sortMode, destCoords);
    if (!visible.length) {
      el.innerHTML = `<div class="stay-empty">No stays in this category for this stage yet. Check the WhatsApp group closer to the date.</div>`;
      return;
    }
    el.innerHTML = visible
      .map((s) => stayCardHtml(s, activeStayId, stageDate, bookingDates, destCoords))
      .join("");
  }

  // Stays + photo render without waiting for MapLibre (~408KB).
  renderBookingBrowse();
  renderFilters();
  wireStaySort();
  renderStayList();

  type MapApp = typeof import("../lib/map-app");
  let mapApp: MapApp | null = null;
  let map: MapLibreMap | null = null;
  let mapExpand: ReturnType<MapApp["enableMapExpand"]> | null = null;
  let mapBootPromise: Promise<void> | null = null;
  let pendingFocusStay: Stay | null = null;
  let focusStayLive: ((stay: Stay) => void) | null = null;
  let highlightStayCard: ((stayId: string) => void) | null = null;

  function focusStay(stay: Stay): void {
    if (focusStayLive) {
      focusStayLive(stay);
      return;
    }
    pendingFocusStay = stay;
    void ensureStageMap();
  }

  function applyStayDeepLink(stayId: string): boolean {
    const stay = allStays.find((s) => s.id === stayId);
    if (!stay) return false;
    if (filter !== "all") {
      filter = "all";
      renderFilters();
    }
    activeStayId = stay.id;
    renderStayList();
    // Open map popup (now or once the map boots).
    focusStay(stay);
    // Highlight + scroll the stay card without waiting on MapLibre.
    if (highlightStayCard) {
      highlightStayCard(stay.id);
    } else {
      const card = document.getElementById(`stay-${stay.id}`);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        card.classList.add("is-flash");
        window.setTimeout(() => card.classList.remove("is-flash"), 2100);
      }
    }
    return true;
  }
  stageFocusStayById = applyStayDeepLink;

  // Available before MapLibre boots so Back from a stay-map entry still works.
  stageRestoreStayReturn = (ret) => {
    pendingFocusStay = null;
    window.scrollTo({ top: ret.y, behavior: "instant" as ScrollBehavior });
    if (filter !== "all") {
      filter = "all";
      renderFilters();
      renderStayList();
    }
    activeStayId = ret.id;
    renderStayList();
    const card = document.getElementById(`stay-${ret.id}`);
    if (!card) return;
    card.classList.add("is-active");
    card.classList.remove("is-flash");
    void card.offsetWidth;
    card.classList.add("is-flash");
    window.setTimeout(() => card.classList.remove("is-flash"), 2100);
    const focusable = card.querySelector<HTMLElement>("a, button");
    focusable?.focus?.({ preventScroll: true });
  };

  // Cold load: stage.html?id=N&stay=vf-xxx — focus card + queue map popup.
  if (stayParam) {
    applyStayDeepLink(stayParam);
  }

  function hideStageMapLoading(): void {
    const el = document.querySelector<HTMLElement>("#stage-map-loading");
    if (!el) return;
    el.classList.add("is-done");
    el.setAttribute("aria-busy", "false");
    window.setTimeout(() => {
      if (el.classList.contains("is-done")) el.hidden = true;
    }, 320);
  }

  async function bootStageMap(): Promise<void> {
    if (map || abort.signal.aborted) return;
    // GeoJSON for the track — fetch in parallel with MapLibre, never block stay cards.
    if (!feature) {
      feature = await geoP;
    }
    if (abort.signal.aborted) return;
    mapApp = await import("../lib/map-app");
    if (abort.signal.aborted) return;
    const mapShell = document.querySelector<HTMLElement>("#stage-map-wrap");
    const mapEl = document.querySelector<HTMLElement>("#stage-map");
    if (!mapShell || !mapEl) return;
    map = mapApp.createMap(mapEl, "editorial", mapOpts);
    mapExpand = mapApp.enableMapExpand(map, mapShell);
    const locateBtn = document.createElement("button");
    locateBtn.type = "button";
    locateBtn.className = "map-corner-btn";
    locateBtn.setAttribute("aria-label", "Show my location");
    locateBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="3.1"/><path d="M8 1.5v2.4M8 12.1v2.4M1.5 8h2.4M12.1 8h2.4"/></svg>`;
    mapShell.appendChild(locateBtn);
    mapApp.enableLocate(map, locateBtn);

    function flashStayCard(card: HTMLElement): void {
      card.classList.remove("is-flash");
      void card.offsetWidth;
      card.classList.add("is-flash");
      window.setTimeout(() => card.classList.remove("is-flash"), 2100);
    }

    function jumpToStayCard(stayId: string): void {
      mapExpand?.collapse();
      if (filter !== "all") {
        filter = "all";
        renderFilters();
        renderStayList();
      }
      const card = document.getElementById(`stay-${stayId}`);
      if (!card) return;
      activeStayId = stayId;
      renderStayList();
      const fresh = document.getElementById(`stay-${stayId}`);
      if (!fresh) return;
      fresh.scrollIntoView({ behavior: "smooth", block: "center" });
      flashStayCard(fresh);
      stayMarkers.forEach((m, sid) => {
        m.getElement().classList.toggle("is-active", sid === stayId);
      });
    }
    highlightStayCard = jumpToStayCard;

    async function ensureSlopeColouring(): Promise<void> {
      if (!map || !mapApp || !feature || !mapApp.featureHasElevations(feature)) return;
      const ok = await mapApp.addSlopeRoute(map, feature);
      mapApp.reassertSlopeOverlay(map);
      if (ok) slopeLegend?.removeAttribute("hidden");
    }

    function clearConnector(): void {
      if (!map) return;
      try {
        if (map.getLayer("vf-stay-connector")) map.removeLayer("vf-stay-connector");
        if (map.getSource("vf-stay-connector")) map.removeSource("vf-stay-connector");
      } catch {
        /* map torn down */
      }
      document.querySelector("#stage-map-wrap")?.removeAttribute("data-connector");
    }

    function closeStayPopup(): void {
      popup?.remove();
      popup = null;
      map?.getContainer().querySelectorAll(".maplibregl-popup").forEach((el) => el.remove());
      clearConnector();
      stayMarkers.forEach((m) => m.getElement().classList.remove("is-active"));
    }

    stageRestoreStayReturn = (ret) => {
      mapExpand?.collapse();
      closeStayPopup();
      window.scrollTo({ top: ret.y, behavior: "instant" as ScrollBehavior });
      if (filter !== "all") {
        filter = "all";
        renderFilters();
        renderStayList();
      }
      activeStayId = ret.id;
      renderStayList();
      const card = document.getElementById(`stay-${ret.id}`);
      if (!card) return;
      card.classList.add("is-active");
      flashStayCard(card);
      const focusable = card.querySelector<HTMLElement>("a, button");
      focusable?.focus?.({ preventScroll: true });
    };

    mapShell.addEventListener("click", (e) => {
      const link = (e.target as Element | null)?.closest?.(
        "a.stay-jump-card",
      ) as HTMLAnchorElement | null;
      if (!link) return;
      const stayId =
        link.getAttribute("data-stay-id") || link.getAttribute("href")?.replace(/^#stay-/, "");
      if (!stayId) return;
      e.preventDefault();
      e.stopPropagation();
      // Show-on-map pushed a stayMap entry — Back returns to the card scroll.
      const st = history.state as SpaHistoryState | null;
      if (st && typeof st === "object" && st.stayMap) {
        history.back();
        return;
      }
      jumpToStayCard(stayId);
    });

    async function drawConnector(stay: Stay): Promise<void> {
      if (!map) return;
      clearConnector();
      if (stay.lat == null || stay.lon == null || !feature) return;
      const { lineCoordsFromFeature, nearestPointOnLine } = await import("../lib/geo");
      const coords = lineCoordsFromFeature(feature);
      const nearest = nearestPointOnLine(coords, [stay.lon, stay.lat]);
      if (!nearest) return;
      const metres = stay.distance_from_trail_m ?? Math.round(nearest.distanceM);
      const fc: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { distance_m: metres },
            geometry: {
              type: "LineString",
              coordinates: [
                [stay.lon, stay.lat],
                nearest.point,
              ],
            },
          },
        ],
      };
      map.addSource("vf-stay-connector", { type: "geojson", data: fc });
      map.addLayer({
        id: "vf-stay-connector",
        type: "line",
        source: "vf-stay-connector",
        paint: {
          "line-color": "#c7ad73",
          "line-width": 3,
          "line-dasharray": [1.2, 1.6],
          "line-opacity": 0.95,
        },
      });
      document
        .querySelector("#stage-map-wrap")
        ?.setAttribute("data-connector", `${stay.id}:${metres}`);
    }

    focusStayLive = (stay: Stay) => {
      if (!map || !mapApp) return;
      activeStayId = stay.id;
      renderStayList();
      stayMarkers.forEach((m, sid) => {
        m.getElement().classList.toggle("is-active", sid === stay.id);
      });
      if (stay.lat == null || stay.lon == null) return;
      map.flyTo({ center: [stay.lon, stay.lat], zoom: Math.max(map.getZoom(), 13), speed: 0.9 });
      void drawConnector(stay);
      popup?.remove();
      popup = null;
      map.getContainer().querySelectorAll(".maplibregl-popup").forEach((el) => el.remove());
      popup = new mapApp.Popup({ offset: 18, maxWidth: "280px" })
        .setLngLat([stay.lon, stay.lat])
        .setHTML(
          `<strong style="font-family:var(--font-display);color:#062038">${escapeHtml(stay.name)}</strong>
           <div style="font-size:0.85rem;margin:0.3rem 0;color:#4f575e">${escapeHtml(categoryLabel(stay.category))} · ${escapeHtml(distanceLabel(stay.distance_from_trail_m))}</div>
           <a class="stay-jump-card" href="#stay-${escapeHtml(stay.id)}" data-stay-id="${escapeHtml(stay.id)}">View details ↓</a>`,
        )
        .addTo(map);
      if (!mapExpand?.isExpanded()) {
        mapShell.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    };

    function syncStageStayOcclusion(): void {
      if (!stayOcclusion || !stageStartMarker) return;
      const el = stageStartMarker.getElement();
      stayOcclusion.setStagePins([
        { id: String(stage.id), lon: stage.lon, lat: stage.lat, element: el },
      ]);
      const stays: { id: string; lon: number; lat: number }[] = [];
      stayMarkers.forEach((m, sid) => {
        const ll = m.getLngLat();
        stays.push({ id: sid, lon: ll.lng, lat: ll.lat });
      });
      stayOcclusion.setStayPins(stays);
      stayOcclusion.setEnabled(stays.length > 0);
      stayOcclusion.refresh();
    }

    function addStayMarkers(mapInst: MapLibreMap): void {
      if (!mapApp) return;
      stayMarkers.forEach((m) => m.remove());
      stayMarkers.clear();
      const seen = new Set<string>();
      // Pins are the geocoded subset of the same `allStays` array as the list.
      for (const stay of allStays) {
        if (!stayHasCoords(stay)) continue;
        if (seen.has(stay.id)) continue;
        seen.add(stay.id);
        const el = document.createElement("button");
        el.type = "button";
        el.className = `vf-stay-marker${isPilgrimStyle(stay.category) ? "" : " is-bnb"}`;
        el.setAttribute("data-stay", stay.id);
        el.setAttribute("aria-label", stay.name);
        el.textContent = isPilgrimStyle(stay.category) ? "P" : "B";
        el.addEventListener("click", (e) => {
          e.stopPropagation();
          focusStay(stay);
        });
        const marker = new mapApp.Marker({ element: el, anchor: "center" })
          .setLngLat([stay.lon, stay.lat])
          .addTo(mapInst);
        stayMarkers.set(stay.id, marker);
      }
      syncStageStayOcclusion();
    }

    const onStyleReady = async () => {
      if (!map || !mapApp) return;
      try {
        map.resize();
        stayOcclusion?.destroy();
        const { createStayOcclusionController } = await import("../lib/map-occlusion");
        stayOcclusion = createStayOcclusionController(map);

        // Numbered start pin (same visual as Route map) so stay occlusion badges apply.
        stageStartMarker?.remove();
        stageStartMarker = mapApp.createStageMarker(stage).addTo(map);

        if (!stage.rest) {
          new mapApp.Marker({ color: "#c7ad73" }).setLngLat([stage.endLon, stage.endLat]).addTo(map);
          if (!feature) {
            feature = await mapApp.addSingleStageTrack(map, String(stage.id));
          } else {
            mapApp.addStageFeature(map, feature);
          }
          if (feature) {
            mapApp.fitToFeature(map, feature, 56, false);
          } else {
            map.jumpTo({ center: [stage.lon, stage.lat], zoom: 11 });
          }
        } else {
          map.jumpTo({ center: [stage.lon, stage.lat], zoom: 12 });
          document.querySelector(".elev-panel")?.setAttribute("hidden", "");
          document.querySelector("#stage-slope-legend")?.setAttribute("hidden", "");
        }
        mapApp.scheduleTerrariumHillshade(map);
        // Slope may already be painted; reassert above navy after DEM insert.
        mapApp.reassertSlopeOverlay(map);
        addStayMarkers(map);

        // Prefer pending deep-link / card focus (from ?stay= or Show on map).
        if (pendingFocusStay) {
          const stay = pendingFocusStay;
          pendingFocusStay = null;
          focusStayLive?.(stay);
        }

        const hash = location.hash.replace(/^#/, "");
        if (hash.startsWith("stay-map-")) {
          const stayId = hash.slice("stay-map-".length);
          if (stayId) {
            const stay = allStays.find((s) => s.id === stayId);
            if (stay) focusStayLive?.(stay);
          }
        } else if (hash.startsWith("stay-")) {
          const stayId = hash.slice("stay-".length);
          if (stayId) {
            requestAnimationFrame(() => jumpToStayCard(stayId));
          }
        }

        // Query ?stay=<id> — open popup if still missing (e.g. soft-update race).
        const urlStay = new URL(location.href).searchParams.get("stay");
        if (urlStay) {
          const stay = allStays.find((s) => s.id === urlStay);
          if (stay && !document.querySelector(".maplibregl-popup")) {
            focusStayLive?.(stay);
          }
          requestAnimationFrame(() => jumpToStayCard(urlStay));
        }
      } finally {
        // Map is usable — hide spinner before Chart.js / slope colouring.
        hideStageMapLoading();
      }

      // Defer elevation chart + slope colour (Chart.js ~160 KB) after first map paint.
      if (!stage.rest && feature) {
        void (async () => {
          try {
            if (abort.signal.aborted) return;
            await ensureSlopeColouring();
            if (abort.signal.aborted) return;
            const { buildElevationPoints, renderElevationChart } = await import("../lib/elevation");
            if (abort.signal.aborted) return;
            const points = buildElevationPoints(
              (feature!.properties?.distances_m as number[]) || [],
              (feature!.properties?.elevations as number[]) || [],
            );
            const canvas = document.querySelector<HTMLCanvasElement>("#stage-elev-chart");
            if (!canvas || !canvas.isConnected) return;
            const live = document.querySelector("#stage-elev-live");
            elevChart = renderElevationChart(
              canvas,
              points,
              (detail) => {
                if (abort.signal.aborted || !map || !mapApp) return;
                if (live) {
                  live.innerHTML = detail
                    ? `<span><strong>${detail.distanceKm.toFixed(1)}</strong> km</span>
                       <span><strong>${Math.round(detail.elevation)}</strong> m</span>
                       <span><strong>${detail.gradePct >= 0 ? "+" : ""}${detail.gradePct}</strong>% grade</span>`
                    : "";
                }
                if (!detail) {
                  scrub?.remove();
                  scrub = null;
                  return;
                }
                const ll = mapApp.pointAlongTrack(feature!, detail.distanceKm);
                if (!ll) return;
                if (!scrub) {
                  const el = document.createElement("div");
                  el.className = "scrub-dot";
                  scrub = new mapApp.Marker({ element: el }).setLngLat(ll).addTo(map);
                } else scrub.setLngLat(ll);
              },
            );
          } catch (err) {
            console.warn("Elevation panel deferred load failed", err);
          }
        })();
      }
    };

    // whenStyleReady closes the isStyleLoaded → once("style.load") race.
    void mapApp.whenStyleReady(map).then(() => onStyleReady());

    void elevChart;
    void (0 as unknown as GeoJSONSource);
  }

  function ensureStageMap(): Promise<void> {
    if (!mapBootPromise) mapBootPromise = bootStageMap();
    return mapBootPromise;
  }

  // Yield so hero + stay cards paint before MapLibre parses (~1 MB). Cap any
  // hero-image wait — never block map start on a slow/hung JPEG.
  async function afterContentPaint(): Promise<void> {
    const img = document.querySelector<HTMLImageElement>("#stage-photo img");
    const heroDone =
      !img || (img.complete && img.naturalWidth > 0)
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            img.addEventListener("load", () => resolve(), { once: true });
            img.addEventListener("error", () => resolve(), { once: true });
          });
    await Promise.race([heroDone, new Promise<void>((r) => window.setTimeout(r, 600))]);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }

  function armStageMap(): void {
    void afterContentPaint().then(() => {
      if (abort.signal.aborted) return;
      void ensureStageMap();
    });
  }

  const mapHost =
    document.querySelector<HTMLElement>("#stage-map-wrap") ||
    document.querySelector<HTMLElement>("#stage-map");
  if (!mapHost || !("IntersectionObserver" in window)) {
    armStageMap();
  } else {
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          armStageMap();
        }
      },
      { rootMargin: "150px 0px" },
    );
    io.observe(mapHost);
    stageCleanup = () => {
      abort.abort();
      unwireSlopeLegend();
      document.removeEventListener("click", onStayShowMap);
      io.disconnect();
      try {
        mapExpand?.dispose();
      } catch {
        /* ignore */
      }
      mapExpand = null;
      clearMapExpandedLock();
      try {
      } catch {
        /* ignore */
      }
      elevChart?.destroy();
      scrub?.remove();
      popup?.remove();
      try {
        stayOcclusion?.destroy();
      } catch {
        /* ignore */
      }
      stayOcclusion = null;
      try {
        stageStartMarker?.remove();
      } catch {
        /* ignore */
      }
      stageStartMarker = null;
      stayMarkers.forEach((m) => m.remove());
      destroyAllMaps();
      stageCleanup = null;
      stageGo = null;
      stageMountedId = null;
      stageFocusStayById = null;
      stageRestoreStayReturn = null;
    };
    return;
  }

  stageCleanup = () => {
    abort.abort();
    unwireSlopeLegend();
    document.removeEventListener("click", onStayShowMap);
    try {
      mapExpand?.dispose();
    } catch {
      /* ignore */
    }
    mapExpand = null;
    clearMapExpandedLock();
    elevChart?.destroy();
    scrub?.remove();
    popup?.remove();
    try {
      stayOcclusion?.destroy();
    } catch {
      /* ignore */
    }
    stayOcclusion = null;
    try {
      stageStartMarker?.remove();
    } catch {
      /* ignore */
    }
    stageStartMarker = null;
    stayMarkers.forEach((m) => m.remove());
    destroyAllMaps();
    stageCleanup = null;
    stageGo = null;
    stageMountedId = null;
    stageFocusStayById = null;
    stageRestoreStayReturn = null;
  };
}

function highlightStayFromHash(hash: string): boolean {
  const h = hash.replace(/^#/, "");
  // #stay-map-<id> is history for "Show on map", not a card deep-link.
  if (h.startsWith("stay-map-")) {
    const stayId = h.slice("stay-map-".length);
    if (!stayId) return false;
    return Boolean(stageFocusStayById?.(stayId));
  }
  if (!h.startsWith("stay-")) return false;
  const stayId = h.slice("stay-".length);
  if (!stayId) return false;
  const card = document.getElementById(`stay-${stayId}`);
  if (!card) return false;
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.classList.add("is-active");
  return true;
}

export const stageView: ViewModule = {
  id: "stage",
  title: "Stage details | Via Francigena 2027",
  template: stageTemplate,
  async mount(_root, ctx) {
    try {
      await mountStageInner(ctx);
    } catch (err) {
      console.error(err);
      const loading = document.querySelector("#stage-loading");
      if (loading) loading.textContent = "Could not load this stage.";
    }
  },
  unmount() {
    stageCleanup?.();
    stageCleanup = null;
    stageRestoreStayReturn = null;
    clearMapExpandedLock();
    destroyAllMaps();
  },
  update(ctx) {
    const id = ctx.params.get("id");
    if (!id) return false;
    if (id !== stageMountedId) return false;
    const st = history.state as SpaHistoryState | null;
    // Same-stage popstate: restore card scroll or re-open the map popup — never remount.
    if (st && typeof st === "object" && st.stayReturn) {
      stageRestoreStayReturn?.(st.stayReturn);
      return true;
    }
    if (st && typeof st === "object" && st.stayMap) {
      stageFocusStayById?.(st.stayMap);
      document.querySelector<HTMLElement>("#stage-map-wrap")?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
      return true;
    }
    const stayParam = ctx.params.get("stay");
    if (stayParam && stageFocusStayById?.(stayParam)) return true;
    if (ctx.hash) return highlightStayFromHash(ctx.hash);
    // Hash / stay cleared via Back — drop stay highlight without remounting.
    document.querySelectorAll(".stay-card.is-active").forEach((el) => el.classList.remove("is-active"));
    return true;
  },
};
