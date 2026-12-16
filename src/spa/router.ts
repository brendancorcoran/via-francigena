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
let scrollPositions = new Map<string, number>();
let historyKey = () => `${location.pathname}${location.search}${location.hash}`;

const VIEW_FILE: Record<ViewId, string> = {
  home: "index.html",
  route: "route.html",
  planner: "planner.html",
  stage: "stage.html",
  stages: "stages.html",
  join: "join.html",
  pray: "pray.html",
  follow: "follow.html",
  history: "history.html",
  credits: "credits.html",
};

const TITLES: Record<ViewId, string> = {
  home: "Via Francigena 2027 — Aigle to Rome pilgrimage",
  route: "Map | Via Francigena 2027",
  planner: "Pilgrimage Planner | Via Francigena 2027",
  stage: "Stage details | Via Francigena 2027",
  stages: "Stages | Via Francigena 2027",
  join: "Join the pilgrimage | Via Francigena 2027",
  pray: "Pray | Via Francigena 2027",
  follow: "Follow the walk | Via Francigena 2027",
  history: "History of the Via Francigena | Via Francigena 2027",
  credits: "Photo Credits | Via Francigena 2027",
};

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
  else if (/\/pray\.html$/i.test(path) || path.endsWith("/pray")) viewId = "pray";
  else if (/\/follow\.html$/i.test(path) || path.endsWith("/follow")) viewId = "follow";
  else if (/\/history\.html$/i.test(path) || path.endsWith("/history")) viewId = "history";
  else if (/\/credits\.html$/i.test(path) || path.endsWith("/credits")) viewId = "credits";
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

  const path = stripBase(url.pathname);
  const isApp =
    /\/(index|route|planner|stage|stages|join|pray|follow|history|credits)\.html$/i.test(path) ||
    path === "/" ||
    path === "";
  return isApp;
}

function historyStateForWrite(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const prev = (history.state && typeof history.state === "object" ? history.state : {}) as Record<
    string,
    unknown
  >;
  const mapFs = Boolean(prev.mapFs || prev.vfMapFs || extra.mapFs);
  return { spa: true, ...extra, ...(mapFs ? { mapFs: true } : {}) };
}

function makeCtx(route: RouteState): ViewContext {
  return {
    signal: currentAbort!.signal,
    params: route.params,
    hash: route.hash,
    go: (href, opts) => navigate(href, opts),
    replaceUrl: (href) => {
      history.replaceState(historyStateForWrite(), "", href);
    },
  };
}

function setBodyClass(view: ViewModule): void {
  document.body.className = view.bodyClass || "";
}

function saveScroll(): void {
  scrollPositions.set(historyKey(), window.scrollY);
}

async function activateImpl(route: RouteState, opts: { restoreScroll: boolean; soft: boolean }, gen: number): Promise<void> {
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
      if (route.hash) {
        const id = route.hash.slice(1);
        document.getElementById(id)?.scrollIntoView({ block: "start" });
      }
      return;
    }
  }

  if (gen !== activateGen) return;
  hooks.onBeforeNavigate?.();
  saveScroll();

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
    const y = scrollPositions.get(historyKey());
    if (typeof y === "number") {
      window.scrollTo(0, y);
      return;
    }
  }

  if (route.hash) {
    const id = route.hash.slice(1);
    requestAnimationFrame(() => {
      document.getElementById(id)?.scrollIntoView({ block: "start" });
    });
  } else if (!opts.restoreScroll) {
    window.scrollTo(0, 0);
  }
}

/** Serialize activations; stale generations no-op so rapid Back/Forward cannot interleave. */
function activate(route: RouteState, opts: { restoreScroll: boolean; soft: boolean }): Promise<void> {
  const gen = ++activateGen;
  const run = () => activateImpl(route, opts, gen);
  activateLock = activateLock.then(run, run);
  return activateLock;
}

export async function navigate(
  href: string,
  opts: { replace?: boolean; soft?: boolean } = {},
): Promise<void> {
  navigating = true;
  try {
    // Mark in-app hops so the Map view can push a {mapFs:true} sentinel
    // (cold landings on /route.html must not).
    try {
      sessionStorage.setItem("vf-spa-hop", "1");
    } catch {
      /* private mode */
    }
    const url = new URL(href, location.href);
    const next = `${url.pathname}${url.search}${url.hash}`;
    const cur = `${location.pathname}${location.search}${location.hash}`;
    if (opts.replace || next === cur) {
      history.replaceState(historyStateForWrite(), "", next);
    } else {
      history.pushState(historyStateForWrite(), "", next);
    }
    const route = parseLocation(url);
    const soft = opts.soft ?? currentView?.id === route.viewId;
    await activate(route, { restoreScroll: false, soft });
  } finally {
    navigating = false;
  }
}

export async function startRouter(root: HTMLElement, routerHooks: RouterHooks): Promise<void> {
  hooks = routerHooks;
  viewRoot = root;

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

  window.addEventListener("popstate", () => {
    const route = parseLocation();
    void activate(route, { restoreScroll: true, soft: currentView?.id === route.viewId });
  });

  // Initial route from the HTML shell that was loaded (index/route/stage/…).
  try {
    sessionStorage.removeItem("vf-spa-hop");
  } catch {
    /* private mode */
  }
  history.replaceState(historyStateForWrite(), "", `${location.pathname}${location.search}${location.hash}`);
  await activate(parseLocation(), { restoreScroll: false, soft: false });
}

export function currentViewId(): ViewId | null {
  return currentView?.id ?? null;
}
