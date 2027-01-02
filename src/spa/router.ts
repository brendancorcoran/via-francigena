/**
 * History API router for the apex site (base `/` + *.html routes).
 * Never full-document reloads for in-app navigations.
 */
import type { ViewId, ViewModule, ViewContext } from "./types";

export type RouteState = {
  viewId: ViewId;
  params: URLSearchParams;
  hash: string;
  /** Full path+search+hash relative to origin, for history. */
  href: string;
};

/** History.state shape used by the SPA router (and stage stay-map entries). */
export type SpaHistoryState = {
  spa: true;
  /** Monotonic id for this history entry — keys scroll memory. */
  idx: number;
  /** Stage accommodation: return target after closing the stay-map entry. */
  stayReturn?: { id: string; y: number };
  /** Stage accommodation: stay id shown on the map for this entry. */
  stayMap?: string;
  /** Mobile Map fullscreen sentinel — one Back closes the map. */
  mapFs?: boolean;
  /** Legacy alias for mapFs. */
  vfMapFs?: boolean;
  /** Map page: this entry was pushed for an open stage card. */
  mapStage?: boolean;
  /** Stage/Planner: this entry was pushed for map Expand. */
  mapExpand?: boolean;
};

/** Transient history flags that dismiss controls must be able to strip. */
export type SpaHistoryFlag =
  | "mapFs"
  | "vfMapFs"
  | "mapStage"
  | "mapExpand"
  | "stayMap"
  | "stayReturn";

type RouterHooks = {
  getView: (id: ViewId) => ViewModule | Promise<ViewModule>;
  onBeforeNavigate?: () => void;
  onViewChange?: (id: ViewId) => void;
};

let hooks: RouterHooks | null = null;
let currentView: ViewModule | null = null;
let currentAbort: AbortController | null = null;
let viewRoot: HTMLElement | null = null;
let navigating = false;
/** Coalesce rapid Back/Forward / navigate so only the latest route wins. */
let activateGen = 0;
let activateLock: Promise<void> = Promise.resolve();

const SCROLL_STORAGE_KEY = "vf.spa.scrollByIdx";
/** Next idx to assign on pushState / first-entry init. */
let nextHistoryIdx = 1;
/** Scroll Y keyed by history.state.idx (sessionStorage-backed). */
let scrollByIdx = new Map<number, number>();
/**
 * Idx of the history entry the user is currently viewing. Kept separately from
 * `history.state` because popstate has already swapped state before our handler
 * runs — we need this to save the LEAVING entry's scroll.
 */
let activeIdx: number | null = null;
/** Last scrollY observed while `activeIdx` was current (scroll listener). */
let lastKnownScrollY = 0;
/** rAF handle for throttling scroll tracking. */
let scrollTrackRaf = 0;
/** Generation token so stale scrollToYPersistent timers cannot move a newer page. */
let scrollRestoreGen = 0;
/** Active ResizeObserver from the latest scrollToYPersistent call, if any. */
let scrollRestoreObserver: ResizeObserver | null = null;
/** Pending timeout ids from the latest scrollToYPersistent call. */
let scrollRestoreTimeouts: number[] = [];
/** Cleanup for user-gesture listeners that cancel an in-flight scroll restore. */
let scrollRestoreGestureCleanup: (() => void) | null = null;
/** Prior overflow-anchor value to restore when cancelling a persistent scroll. */
let scrollRestorePrevAnchor: string | null = null;
/**
 * While true, the scroll listener must not write scrollByIdx — async mount after
 * popstate can briefly sit at y=0/clamped and would clobber the remembered Y
 * before restoreScrollForState reads it.
 */
let scrollTrackingPaused = false;

const VIEW_FILE: Record<ViewId, string> = {
  home: "index.html",
  route: "route.html",
  planner: "planner.html",
  stage: "stage.html",
  stages: "stages.html",
  join: "join.html",
  travel: "travel.html",
  preparation: "preparation.html",
  pray: "pray.html",
  "request-prayer": "request-a-prayer.html",
  follow: "follow.html",
  about: "about.html",
  letter: "letter.html",
  history: "history.html",
  credits: "credits.html",
  "information-sources": "information-sources.html",
};

const TITLES: Record<ViewId, string> = {
  home: "Via Francigena 2027 — Aigle to Rome pilgrimage",
  route: "Map | Via Francigena 2027",
  planner: "Pilgrimage Planner | Via Francigena 2027",
  stage: "Stage details | Via Francigena 2027",
  stages: "Stages | Via Francigena 2027",
  join: "How to join | Via Francigena 2027",
  travel: "Travel | Via Francigena 2027",
  preparation: "Preparation | Via Francigena 2027",
  pray: "Pray | Via Francigena 2027",
  "request-prayer": "Request a prayer | Via Francigena 2027",
  follow: "Follow the walk | Via Francigena 2027",
  about: "About | Via Francigena 2027",
  letter: "A word from Fr Nicholas Leviseur | Via Francigena 2027",
  history: "History of the Via Francigena | Via Francigena 2027",
  credits: "Photo Credits | Via Francigena 2027",
  "information-sources": "Information sources | Via Francigena 2027",
};

function loadScrollMap(): void {
  try {
    const raw = sessionStorage.getItem(SCROLL_STORAGE_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw) as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      const idx = Number(k);
      if (Number.isFinite(idx) && typeof v === "number") {
        scrollByIdx.set(idx, v);
        // Never reuse an idx that still has a remembered scroll from this tab.
        if (idx >= nextHistoryIdx) nextHistoryIdx = idx + 1;
      }
    }
  } catch {
    /* private mode / quota */
  }
}

function persistScrollMap(): void {
  try {
    const obj: Record<string, number> = {};
    for (const [k, v] of scrollByIdx) obj[String(k)] = v;
    sessionStorage.setItem(SCROLL_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    /* private mode / quota */
  }
}

function readState(): Partial<SpaHistoryState> {
  const s = history.state;
  if (s && typeof s === "object") return { ...(s as object) } as Partial<SpaHistoryState>;
  return {};
}

function currentIdx(): number | null {
  const idx = readState().idx;
  return typeof idx === "number" && Number.isFinite(idx) ? idx : null;
}

function noteIdx(idx: number): void {
  if (idx >= nextHistoryIdx) nextHistoryIdx = idx + 1;
}

function allocIdx(): number {
  return nextHistoryIdx++;
}

/** Mark which history idx the user is looking at (and seed lastKnownScrollY). */
function setActiveIdx(idx: number, scrollY?: number): void {
  activeIdx = idx;
  lastKnownScrollY = typeof scrollY === "number" ? scrollY : window.scrollY;
}

/**
 * Persist scroll for the entry being left. Prefer `lastKnownScrollY` — on
 * popstate `window.scrollY` may already reflect the destination (or a clamp).
 */
function saveLeavingScroll(): void {
  if (typeof activeIdx !== "number") return;
  scrollByIdx.set(activeIdx, lastKnownScrollY);
  persistScrollMap();
}

/** Persist the current entry's scrollY under its idx (no-op if idx missing). */
export function saveCurrentScroll(): void {
  const idx = activeIdx ?? currentIdx();
  if (typeof idx !== "number") return;
  lastKnownScrollY = window.scrollY;
  scrollByIdx.set(idx, lastKnownScrollY);
  persistScrollMap();
}

/** Throttled scroll tracker — keeps in-memory Y for the active idx up to date. */
function armScrollTracking(): void {
  window.addEventListener(
    "scroll",
    () => {
      if (scrollTrackingPaused) return;
      if (scrollTrackRaf) return;
      scrollTrackRaf = requestAnimationFrame(() => {
        scrollTrackRaf = 0;
        if (scrollTrackingPaused) return;
        lastKnownScrollY = window.scrollY;
        if (typeof activeIdx === "number") {
          scrollByIdx.set(activeIdx, lastKnownScrollY);
        }
      });
    },
    { passive: true },
  );
}

/**
 * replaceState on the current entry, preserving idx (or assigning one).
 * Saves the leaving scroll first unless `saveScroll` is false.
 *
 * Pass `drop` to strip transient flags (mapFs / mapStage / stayMap / …) so
 * on-screen Close/× can tidy history without calling history.back().
 */
export function replaceSpaState(
  url: string,
  patch: Record<string, unknown> = {},
  opts: { saveScroll?: boolean; drop?: SpaHistoryFlag[] } = {},
): void {
  if (opts.saveScroll !== false) saveCurrentScroll();
  const prev = readState();
  const idx = typeof prev.idx === "number" ? prev.idx : allocIdx();
  noteIdx(idx);
  const drop = new Set(opts.drop || []);
  const next: Record<string, unknown> = { ...prev, ...patch, spa: true as const, idx };
  for (const key of drop) {
    if (!(key in patch)) delete next[key];
  }
  // mapFs is sticky via OR unless explicitly dropped (and not re-set in patch).
  delete next.mapFs;
  delete next.vfMapFs;
  const keepMapFs = Boolean(
    patch.mapFs || (!drop.has("mapFs") && !drop.has("vfMapFs") && (prev.mapFs || prev.vfMapFs)),
  );
  if (keepMapFs) next.mapFs = true;
  history.replaceState(next, "", url);
  setActiveIdx(idx);
}

/**
 * pushState a new entry with a fresh idx. Saves the leaving entry's scroll first.
 * Clears stayReturn / stayMap / mapFs / mapStage from the previous entry unless
 * overridden in patch.
 */
export function pushSpaState(url: string, patch: Record<string, unknown> = {}): void {
  saveCurrentScroll();
  const prev = readState();
  // Drop transient view flags from the previous entry unless the caller sets them.
  const {
    stayReturn: _sr,
    stayMap: _sm,
    mapFs: _mf,
    vfMapFs: _vf,
    mapStage: _ms,
    mapExpand: _me,
    ...rest
  } = prev;
  const idx = allocIdx();
  const mapFs = Boolean(patch.mapFs);
  const mapStage = Boolean(patch.mapStage);
  const mapExpand = Boolean(patch.mapExpand);
  history.pushState(
    {
      ...rest,
      ...patch,
      spa: true as const,
      idx,
      ...(mapFs ? { mapFs: true } : {}),
      ...(mapStage ? { mapStage: true } : {}),
      ...(mapExpand ? { mapExpand: true } : {}),
    },
    "",
    url,
  );
  setActiveIdx(idx, 0);
}

function scrollToY(y: number): void {
  // Prefer "instant"; fall back to "auto" so CSS `scroll-behavior: smooth` cannot
  // animate Back/Forward restores (and leave us short of the remembered Y).
  try {
    window.scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
  } catch {
    window.scrollTo({ top: y, behavior: "auto" });
  }
  if (Math.abs(window.scrollY - y) > 1) {
    window.scrollTo(0, y);
  }
}

function cancelScrollRestore(): void {
  scrollRestoreGen += 1;
  for (const id of scrollRestoreTimeouts) window.clearTimeout(id);
  scrollRestoreTimeouts = [];
  try {
    scrollRestoreObserver?.disconnect();
  } catch {
    /* ignore */
  }
  scrollRestoreObserver = null;
  try {
    scrollRestoreGestureCleanup?.();
  } catch {
    /* ignore */
  }
  scrollRestoreGestureCleanup = null;
  if (scrollRestorePrevAnchor !== null) {
    document.documentElement.style.overflowAnchor = scrollRestorePrevAnchor;
    scrollRestorePrevAnchor = null;
  }
}

/**
 * Stop fighting the user: mobile URL-bar resizes + lazy layout used to keep
 * re-applying a remembered Y (often 0) for ~3s via ResizeObserver/timeouts,
 * which snapped the page back toward the top while scrolling.
 */
function armScrollRestoreUserCancel(gen: number): void {
  const stop = () => {
    if (gen !== scrollRestoreGen) return;
    cancelScrollRestore();
  };
  const onKey = (event: KeyboardEvent) => {
    if (gen !== scrollRestoreGen) return;
    const key = event.key;
    if (
      key === "ArrowDown" ||
      key === "ArrowUp" ||
      key === "PageDown" ||
      key === "PageUp" ||
      key === "Home" ||
      key === "End" ||
      key === " " ||
      key === "Spacebar"
    ) {
      stop();
    }
  };
  const opts: AddEventListenerOptions = { capture: true, passive: true };
  window.addEventListener("wheel", stop, opts);
  window.addEventListener("touchstart", stop, opts);
  window.addEventListener("keydown", onKey, true);
  scrollRestoreGestureCleanup = () => {
    window.removeEventListener("wheel", stop, opts);
    window.removeEventListener("touchstart", stop, opts);
    window.removeEventListener("keydown", onKey, true);
  };
}

/**
 * Re-apply scroll after layout. Mobile remounts often clamp scrollY before
 * stay cards / images grow the document, so a single scrollTo loses the target.
 * Keep nudging until the document is tall enough (or a short deadline passes).
 * Cancelled when a newer restore / navigation starts, or when the user scrolls,
 * so stale timers cannot paint a previous page's Y onto the next one / fight flings.
 */
function scrollToYPersistent(y: number): void {
  cancelScrollRestore();
  // y≈0 needs no persistent fight — a single jump is enough, and re-applying 0
  // on URL-bar resize is exactly the "jumps back to top" mobile bug.
  if (!(y > 0)) {
    scrollToY(0);
    lastKnownScrollY = 0;
    return;
  }
  const gen = scrollRestoreGen;
  lastKnownScrollY = y;
  armScrollRestoreUserCancel(gen);
  // Image/map layout above the fold can shift scroll via overflow anchoring;
  // pin the document while we re-apply the remembered Y.
  const root = document.documentElement;
  scrollRestorePrevAnchor = root.style.overflowAnchor;
  root.style.overflowAnchor = "none";
  const tallEnough = () =>
    document.documentElement.scrollHeight >= y + Math.min(240, window.innerHeight * 0.35);
  const nearTarget = () => Math.abs(window.scrollY - y) <= 2;
  const apply = () => {
    if (gen !== scrollRestoreGen) return;
    scrollToY(y);
    lastKnownScrollY = y;
  };
  const finish = () => {
    if (gen !== scrollRestoreGen) return;
    apply();
    // Drop remaining timers/observers — do not keep re-pinning after success.
    // cancelScrollRestore also restores overflow-anchor + clears gesture hooks.
    cancelScrollRestore();
  };
  const maybeFinish = () => {
    if (gen !== scrollRestoreGen) return;
    if (tallEnough() && nearTarget()) finish();
  };
  apply();
  requestAnimationFrame(() => {
    apply();
    requestAnimationFrame(() => {
      apply();
      maybeFinish();
    });
  });
  for (const ms of [50, 120, 250, 400, 800, 1600]) {
    scrollRestoreTimeouts.push(
      window.setTimeout(() => {
        apply();
        maybeFinish();
      }, ms),
    );
  }
  scrollRestoreTimeouts.push(window.setTimeout(finish, 2000));
  if (typeof ResizeObserver === "undefined") return;
  const start = performance.now();
  const ro = new ResizeObserver(() => {
    if (gen !== scrollRestoreGen) {
      ro.disconnect();
      return;
    }
    apply();
    if (tallEnough() || performance.now() - start > 2800) {
      ro.disconnect();
      if (scrollRestoreObserver === ro) scrollRestoreObserver = null;
      maybeFinish();
    }
  });
  scrollRestoreObserver = ro;
  ro.observe(document.documentElement);
  scrollRestoreTimeouts.push(
    window.setTimeout(() => {
      if (gen !== scrollRestoreGen) return;
      ro.disconnect();
      if (scrollRestoreObserver === ro) scrollRestoreObserver = null;
      finish();
    }, 3000),
  );
}

/** Strip Vite/GitHub Pages base prefix from a pathname. */
export function stripBase(pathname: string): string {
  const base = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
  let path = pathname;
  if (base && base !== "." && path.startsWith(base)) {
    path = path.slice(base.length) || "/";
  }
  return path;
}

export function parseLocation(url: URL = new URL(location.href)): RouteState {
  const path = stripBase(url.pathname).replace(/\/$/, "") || "/";
  let viewId: ViewId = "home";

  if (/\/route\.html$/i.test(path) || path.endsWith("/route")) viewId = "route";
  else if (/\/planner\.html$/i.test(path) || path.endsWith("/planner")) viewId = "planner";
  else if (/\/stages\.html$/i.test(path) || path.endsWith("/stages")) viewId = "stages";
  else if (/\/stage\.html$/i.test(path) || path.endsWith("/stage")) {
    // /stage.html with no id must show the stages list, never an empty stage.
    viewId = url.searchParams.get("id") ? "stage" : "stages";
  }
  else if (/\/join\.html$/i.test(path) || path.endsWith("/join")) viewId = "join";
  else if (/\/travel\.html$/i.test(path) || path.endsWith("/travel")) viewId = "travel";
  else if (/\/preparation\.html$/i.test(path) || path.endsWith("/preparation")) {
    viewId = "preparation";
  }
  else if (/\/pray\.html$/i.test(path) || path.endsWith("/pray")) viewId = "pray";
  else if (/\/request-a-prayer\.html$/i.test(path) || path.endsWith("/request-a-prayer")) {
    viewId = "request-prayer";
  }
  else if (/\/follow\.html$/i.test(path) || path.endsWith("/follow")) viewId = "follow";
  else if (/\/about\.html$/i.test(path) || path.endsWith("/about")) viewId = "about";
  else if (/\/letter\.html$/i.test(path) || path.endsWith("/letter")) viewId = "letter";
  else if (/\/history\.html$/i.test(path) || path.endsWith("/history")) viewId = "history";
  else if (/\/credits\.html$/i.test(path) || path.endsWith("/credits")) viewId = "credits";
  else if (/\/information-sources\.html$/i.test(path) || path.endsWith("/information-sources")) {
    viewId = "information-sources";
  }
  else viewId = "home";

  return {
    viewId,
    params: url.searchParams,
    hash: url.hash,
    href: `${url.pathname}${url.search}${url.hash}`,
  };
}

/** Build an in-app href from a view + query (respects Vite base). */
export function hrefFor(
  viewId: ViewId,
  query?: Record<string, string | null | undefined> | URLSearchParams,
  hash = "",
): string {
  const base = import.meta.env.BASE_URL || "./";
  const file = VIEW_FILE[viewId];
  const params = new URLSearchParams();
  if (query instanceof URLSearchParams) {
    query.forEach((v, k) => params.set(k, v));
  } else if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v != null && v !== "") params.set(k, v);
    }
  }
  const q = params.toString();
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return `${prefix}${file}${q ? `?${q}` : ""}${hash || ""}`;
}

function isInternalNavAnchor(anchor: HTMLAnchorElement, event: Event): boolean {
  if (event.defaultPrevented) return false;
  const e = event as MouseEvent;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  if (e.button != null && e.button !== 0) return false;
  if (anchor.target === "_blank" || anchor.hasAttribute("download")) return false;
  const raw = anchor.getAttribute("href");
  if (!raw || raw.startsWith("mailto:") || raw.startsWith("tel:")) return false;
  // Pure hash on same document — let the view handle or native scroll.
  if (raw.startsWith("#")) return false;

  let url: URL;
  try {
    url = new URL(anchor.href, location.href);
  } catch {
    return false;
  }
  if (url.origin !== location.origin) return false;

  return isSpaAppPath(url.pathname);
}

function makeCtx(route: RouteState): ViewContext {
  return {
    signal: currentAbort!.signal,
    params: route.params,
    hash: route.hash,
    go: (href, opts) => navigate(href, opts),
    replaceUrl: (href) => {
      // Soft URL sync — keep the same idx + mapFs; do not treat as leaving the page.
      replaceSpaState(href, {}, { saveScroll: false });
    },
  };
}

function setBodyClass(view: ViewModule): void {
  document.body.className = view.bodyClass || "";
}

function restoreScrollForState(state: unknown, frozenScrollY?: number): boolean {
  const idx =
    state && typeof state === "object" && typeof (state as SpaHistoryState).idx === "number"
      ? (state as SpaHistoryState).idx
      : currentIdx();
  if (typeof idx !== "number") return false;
  // Prefer the Y frozen at popstate time (before mount can clobber the map).
  let y = typeof frozenScrollY === "number" ? frozenScrollY : scrollByIdx.get(idx);
  if (typeof y !== "number") {
    loadScrollMap();
    y = scrollByIdx.get(idx);
  }
  if (typeof y !== "number") return false;
  scrollByIdx.set(idx, y);
  setActiveIdx(idx, y);
  scrollToYPersistent(y);
  return true;
}

async function activateImpl(
  route: RouteState,
  opts: { restoreScroll: boolean; soft: boolean; historyState?: unknown; frozenScrollY?: number },
  gen: number,
): Promise<void> {
  if (!hooks || !viewRoot) return;
  // Drop superseded work only before destructive DOM/map ops. Once unmount /
  // template swap begins, finish mount so the next queued activation can remount cleanly.
  if (gen !== activateGen) return;

  const view = await hooks.getView(route.viewId);
  if (gen !== activateGen) return;
  const sameView = currentView?.id === view.id;

  if (sameView && opts.soft && view.update) {
    currentAbort?.abort();
    currentAbort = new AbortController();
    const ctx = makeCtx(route);
    const handled = await view.update(ctx);
    // Soft update is idempotent — if a newer activate is queued, let it re-apply.
    if (handled) {
      if (gen !== activateGen) return;
      document.title = view.title || TITLES[view.id];
      hooks.onViewChange?.(view.id);
      // Stay-map / stay-return entries manage their own scroll inside the view.
      const st = (opts.historyState ?? history.state) as Partial<SpaHistoryState> | null;
      if (st?.stayReturn || st?.stayMap) return;
      if (
        opts.restoreScroll &&
        restoreScrollForState(opts.historyState ?? history.state, opts.frozenScrollY)
      ) {
        return;
      }
      if (route.hash) {
        const id = route.hash.slice(1);
        // #stay-map-* is not a DOM id — stage update already handled it.
        if (!id.startsWith("stay-map-")) {
          document.getElementById(id)?.scrollIntoView({ block: "start" });
        }
      }
      return;
    }
  }

  if (gen !== activateGen) return;
  hooks.onBeforeNavigate?.();

  // Abort in-flight work, then unmount (deferred WebGL/marker teardown — never
  // on pointerdown). Incoming template swaps immediately so hop-ready nodes
  // like planner `#start-stage` appear without waiting on map.remove().
  currentAbort?.abort();
  const previous = currentView;
  currentView = null;
  currentAbort = new AbortController();
  previous?.unmount();

  // Cold load: reuse build-time prerendered markup (data-spa-ssr) to avoid CLS.
  // Client navigations always swap the template.
  const ssrId = viewRoot.getAttribute("data-spa-ssr");
  const reuseSsr = Boolean(ssrId && ssrId === view.id && viewRoot.childElementCount > 0);
  if (!reuseSsr) {
    viewRoot.innerHTML = view.template();
    viewRoot.removeAttribute("data-spa-ssr");
  } else {
    // Consume SSR marker so a later remount of the same view refreshes cleanly.
    viewRoot.removeAttribute("data-spa-ssr");
  }
  setBodyClass(view);
  document.title = view.title || TITLES[view.id];
  currentView = view;
  hooks.onViewChange?.(view.id);

  const ctx = makeCtx(route);
  await view.mount(viewRoot, ctx);
  // If a newer activation superseded us mid-mount, skip scroll only — the
  // queued successor will unmount/remount with the latest route.
  if (gen !== activateGen) return;

  if (opts.restoreScroll) {
    if (restoreScrollForState(opts.historyState ?? history.state, opts.frozenScrollY)) return;
    // Nothing stored for this idx — leave the browser's own restoration alone
    // (fall through only for hash anchors when moving forward with no memory).
  }

  if (route.hash) {
    const id = route.hash.slice(1);
    if (!id.startsWith("stay-map-")) {
      requestAnimationFrame(() => {
        document.getElementById(id)?.scrollIntoView({ block: "start" });
      });
    }
  } else if (!opts.restoreScroll) {
    window.scrollTo(0, 0);
    lastKnownScrollY = 0;
    if (typeof activeIdx === "number") scrollByIdx.set(activeIdx, 0);
  }
}

/** Serialize activations; stale generations no-op so rapid Back/Forward cannot interleave. */
function activate(
  route: RouteState,
  opts: { restoreScroll: boolean; soft: boolean; historyState?: unknown; frozenScrollY?: number },
): Promise<void> {
  const gen = ++activateGen;
  const run = () => activateImpl(route, opts, gen);
  activateLock = activateLock.then(run, run);
  return activateLock;
}

/** Paths the History API router owns (everything else is a full document load). */
function isSpaAppPath(pathname: string): boolean {
  const path = stripBase(pathname);
  return (
/\/(index|route|planner|stage|stages|join|travel|preparation|pray|request-a-prayer|follow|about|letter|history|credits|information-sources)\.html$/i.test(
      path,
    ) ||
    path === "/" ||
    path === ""
  );
}

export async function navigate(
  href: string,
  opts: { replace?: boolean; soft?: boolean } = {},
): Promise<void> {
  navigating = true;
  scrollTrackingPaused = true;
  try {
    const url = new URL(href, location.href);
    // Standalone pages (e.g. journey.html) are not SPA views — full load so
    // parseLocation cannot fall through to home while the URL says journey.
    if (url.origin === location.origin && !isSpaAppPath(url.pathname)) {
      saveCurrentScroll();
      location.assign(`${url.pathname}${url.search}${url.hash}`);
      return;
    }
    // Mark in-app hops so the Map view can push a {mapFs:true} sentinel
    // (cold landings on /route.html must not).
    try {
      sessionStorage.setItem("vf-spa-hop", "1");
    } catch {
      /* private mode */
    }
    const next = `${url.pathname}${url.search}${url.hash}`;
    const cur = `${location.pathname}${location.search}${location.hash}`;
    // Drop any in-flight scroll restore from the page we are leaving.
    cancelScrollRestore();
    // Save the LEAVING entry before the address changes (pushSpaState saves too).
    if (opts.replace || next === cur) {
      replaceSpaState(next, {});
    } else {
      pushSpaState(next, {});
    }
    const route = parseLocation(url);
    const soft = opts.soft ?? currentView?.id === route.viewId;
    await activate(route, { restoreScroll: false, soft });
  } finally {
    navigating = false;
    scrollTrackingPaused = false;
  }
}

export async function startRouter(root: HTMLElement, routerHooks: RouterHooks): Promise<void> {
  hooks = routerHooks;
  viewRoot = root;
  loadScrollMap();
  // SPA owns Back/Forward scroll via idx memory — browser auto-restoration
  // otherwise fights popstate restores (and can land on another page's Y).
  try {
    history.scrollRestoration = "manual";
  } catch {
    /* older engines */
  }

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      if (!isInternalNavAnchor(anchor, event)) return;
      event.preventDefault();
      void navigate(anchor.href);
    },
    true,
  );

  armScrollTracking();

  window.addEventListener("popstate", (event) => {
    // history.state is already the destination. Persist the LEAVING entry's
    // scroll under activeIdx using lastKnownScrollY (not window.scrollY).
    saveLeavingScroll();
    cancelScrollRestore();
    // Freeze destination Y before async mount can clobber scrollByIdx via the
    // scroll listener (DOM swap often jumps to y=0 temporarily).
    scrollTrackingPaused = true;
    const nextState = event.state as Partial<SpaHistoryState> | null;
    let frozenY: number | undefined;
    if (nextState && typeof nextState.idx === "number") {
      frozenY = scrollByIdx.get(nextState.idx);
      if (typeof frozenY !== "number") {
        loadScrollMap();
        frozenY = scrollByIdx.get(nextState.idx);
      }
      if (typeof frozenY === "number") {
        scrollByIdx.set(nextState.idx, frozenY);
      }
      setActiveIdx(nextState.idx, frozenY ?? lastKnownScrollY);
    }
    const route = parseLocation();
    void activate(route, {
      restoreScroll: true,
      soft: currentView?.id === route.viewId,
      historyState: event.state,
      frozenScrollY: frozenY,
    }).finally(() => {
      scrollTrackingPaused = false;
    });
  });

  // pagehide (not unload) keeps bfcache working and still catches full-document leaves.
  // On pagehide, window.scrollY is still the leaving page — unlike popstate.
  window.addEventListener("pagehide", () => {
    saveCurrentScroll();
  });

  // Initial route from the HTML shell that was loaded (index/route/stage/…).
  // Cold document loads are not in-app hops — Map must not push {mapFs:true}.
  try {
    sessionStorage.removeItem("vf-spa-hop");
  } catch {
    /* private mode */
  }
  // Preserve any prior idx / stay* / mapFs fields when returning via Back (full reload or bfcache).
  const prev = readState();
  const idx = typeof prev.idx === "number" ? prev.idx : allocIdx();
  noteIdx(idx);
  const mapFs = Boolean(prev.mapFs || prev.vfMapFs);
  const bootState = { ...prev, spa: true as const, idx, ...(mapFs ? { mapFs: true as const } : {}) };
  history.replaceState(
    bootState,
    "",
    `${location.pathname}${location.search}${location.hash}`,
  );
  setActiveIdx(idx);
  // Full-document Back (e.g. stage → Overview/journey.html → Back) reloads the
  // shell; restore scroll when this entry still has a remembered Y.
  const restoreBoot = scrollByIdx.has(idx);
  await activate(parseLocation(), {
    restoreScroll: restoreBoot,
    soft: false,
    historyState: bootState,
  });
}

export function currentViewId(): ViewId | null {
  return currentView?.id ?? null;
}
