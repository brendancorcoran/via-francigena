/**
 * Standalone noindex page for /photo-credits.html — chrome only.
 * Body is prerendered at build time into #photo-credits-fragment.
 */
import "./styles/base.css";
import "./styles/splash.css";
import "./styles/journey.css";
import { ensureChrome } from "./lib/chrome";
import { purgeServiceWorkers } from "./runtime/sw-purge";

purgeServiceWorkers();
ensureChrome();

document.body.classList.add("page-photo-credits");
document.documentElement.dataset.page = "photo-credits";
