import { conceptRoot, dataRoot } from "./paths";
import { mountConceptSwitcher } from "./switcher";

export type PageId = "home" | "route" | "stage" | "join" | "planner";

export function initChrome(current: PageId): void {
  const toggle = document.querySelector<HTMLButtonElement>("#nav-toggle");
  const nav = document.querySelector<HTMLElement>("#site-nav");
  if (toggle && nav) {
    toggle.addEventListener("click", () => {
      const open = nav.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && nav.classList.contains("is-open")) {
        nav.classList.remove("is-open");
        toggle.setAttribute("aria-expanded", "false");
        toggle.focus();
      }
    });
  }

  nav?.querySelectorAll("a").forEach((a) => {
    const page = a.getAttribute("data-page");
    if (
      page === current ||
      (current === "stage" && page === "route") ||
      (current === "planner" && page === "route")
    ) {
      a.setAttribute("aria-current", "page");
    }
  });

  mountConceptSwitcher();

  // Register SW from site root so alpine/ and journey/ pages resolve correctly
  if ("serviceWorker" in navigator) {
    const resolved = new URL(`${dataRoot()}sw.js`, location.href).href;
    navigator.serviceWorker.register(resolved).catch(() => {
      /* offline / file preview */
    });
  }
}

export function headerHTML(extraNav = ""): string {
  const root = conceptRoot();
  return `
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="site-header__inner">
      <a class="brand" href="${root}index.html" aria-label="Via Francigena 2027 home">
        <small>Pilgrimage to Rome 2027</small>
        <strong>VIA FRANCIGENA</strong>
      </a>
      <button type="button" class="nav-toggle" id="nav-toggle" aria-expanded="false" aria-controls="site-nav">
        Menu
      </button>
      <nav class="site-nav" id="site-nav" aria-label="Primary">
        <a data-page="home" href="${root}index.html">Home</a>
        <a data-page="route" href="${root}route.html">Route map</a>
        ${extraNav}
        <a data-page="join" href="${root}join.html">How to join</a>
      </nav>
    </div>
  </header>`;
}

export function footerHTML(): string {
  const root = conceptRoot();
  return `
  <footer class="site-footer">
    <div class="site-footer__inner">
      <span>Via Francigena · Aigle to Rome · 29 May – 27 July 2027</span>
      <span>
        <a href="${root}join.html">Join</a> ·
        <a href="mailto:OLWViaFrancigena@proton.me">Email</a>
      </span>
    </div>
  </footer>`;
}
