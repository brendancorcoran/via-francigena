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
import { clearMapExpandedScrollLock } from "./lib/map-expand-lock";
import { purgeServiceWorkers } from "./runtime/sw-purge";
import { startRouter } from "./spa/router";
import type { ViewId, ViewModule } from "./spa/types";
import { homeView } from "./views/home";
import { routeView } from "./views/route";
import { stageView } from "./views/stage";
import { stagesView } from "./views/stages";
import { plannerView } from "./views/planner";
import { joinView } from "./views/join";
import { travelView } from "./views/travel";
import { walkingAndPreparationView } from "./views/walking-and-preparation";
import { prayView } from "./views/pray";
import { requestPrayerView } from "./views/request-a-prayer";
import { prayerCalendarView } from "./views/prayer-calendar";
import { followView } from "./views/follow";
import { aboutView } from "./views/about";
import { letterView } from "./views/letter";
import { historyView } from "./views/history";
import { creditsView } from "./views/credits";
import { informationSourcesView } from "./views/information-sources";

const views: Record<ViewId, ViewModule> = {
  home: homeView,
  route: routeView,
  stage: stageView,
  stages: stagesView,
  planner: plannerView,
  join: joinView,
  travel: travelView,
  "walking-and-preparation": walkingAndPreparationView,
  pray: prayView,
  "request-prayer": requestPrayerView,
  "prayer-calendar": prayerCalendarView,
  follow: followView,
  about: aboutView,
  letter: letterView,
  history: historyView,
  credits: creditsView,
  "information-sources": informationSourcesView,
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
      // Popup "View details" / "Open stage" can leave html.map-expanded-lock
      // stuck after the router replaces body.className (scroll lock + blank map).
      // Only clear the document lock here — shell class goes away with unmount.
      clearMapExpandedScrollLock();
    },
    onViewChange: (id) => {
      setActiveNav(id);
    },
  });
}

boot().catch((err) => {
  console.error("SPA boot failed", err);
});
