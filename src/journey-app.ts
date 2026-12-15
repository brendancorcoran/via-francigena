/**
 * Standalone entry for /journey.html — chrome only; guidebook HTML is
 * prerendered at build time into #journey-fragment (no MapLibre / Chart.js).
 */
import "./styles/base.css";
import "./styles/journey.css";
import { ensureChrome } from "./lib/chrome";
import { purgeServiceWorkers } from "./runtime/sw-purge";

purgeServiceWorkers();
ensureChrome();

document.body.classList.add("page-journey");
document.documentElement.dataset.page = "journey";
