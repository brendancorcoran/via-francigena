/**
 * Via Francigena SPA entry — single long-lived document, History API routing.
 * Never registers a Service Worker. Maps are destroyed only in view unmount.
 *
 * Views are imported eagerly so their CSS ships with the app entry (prerendered
 * shell HTML must not restyle after first paint — that caused CLS ~0.8–1.2).
 * MapLibre stays dynamic via map-app imports inside map views only.
 */
import "./styles/base.css";
import { closeChromeNav, ensureChrome, setActiveNav } from "./lib/chrome";
import { purgeServiceWorkers } from "./runtime/sw-purge";
import { startRouter } from "./spa/router";
import type { ViewId, ViewModule } from "./spa/types";
import { homeView } from "./views/home";
import { routeView } from "./views/route";
import { stageView } from "./views/stage";
import { plannerView } from "./views/planner";
import { joinView } from "./views/join";
import { creditsView } from "./views/credits";

const views: Record<ViewId, ViewModule> = {
  home: homeView,
  route: routeView,
  stage: stageView,
  planner: plannerView,
  join: joinView,
  credits: creditsView,
};

async function boot(): Promise<void> {
  purgeServiceWorkers();
  ensureChrome();

  const viewRoot = document.querySelector<HTMLElement>("#app-view");
  if (!viewRoot) {
    throw new Error("SPA shell missing #app-view");
  }

  await startRouter(viewRoot, {
    getView: (id) => views[id],
    onBeforeNavigate: () => {
      closeChromeNav();
    },
    onViewChange: (id) => {
      setActiveNav(id);
    },
  });
}

boot().catch((err) => {
  console.error("SPA boot failed", err);
});
