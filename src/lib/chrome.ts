import { armPageLifetime } from "../runtime/lifetime";
import { purgeServiceWorkers } from "../runtime/sw-purge";

export type PageId = "home" | "route" | "planner" | "stage" | "join" | "credits";

let chromeWired = false;

function brandAsset(file: string): string {
  return new URL(`./assets/branding/${file}`, location.href).href;
}

/** Close hamburger + regions submenu (called on every SPA navigation). */
export function closeChromeNav(): void {
  const toggle = document.querySelector<HTMLButtonElement>("#nav-toggle");
  const drawer = document.querySelector<HTMLElement>("#site-nav");
  const regionsBtn = document.querySelector<HTMLButtonElement>("#nav-regions-toggle");
  const regionsPanel = document.querySelector<HTMLElement>("#nav-regions");
  drawer?.classList.remove("is-open");
  toggle?.setAttribute("aria-expanded", "false");
  document.body.classList.remove("nav-open");
  regionsPanel?.classList.remove("is-open");
  regionsPanel?.setAttribute("hidden", "");
  regionsBtn?.setAttribute("aria-expanded", "false");
}

export function setActiveNav(current: PageId): void {
  document.querySelectorAll("#site-nav a[data-page]").forEach((a) => {
    a.removeAttribute("aria-current");
    if (a.getAttribute("data-page") === current) a.setAttribute("aria-current", "page");
  });
}

/**
 * Inject header/footer once and wire hamburger / regions (once).
 * SPA navigations only update aria-current via setActiveNav.
 */
export function ensureChrome(): void {
  armPageLifetime();
  purgeServiceWorkers();

  const headerHost = document.querySelector<HTMLElement>("#app-chrome-header");
  const footerHost = document.querySelector<HTMLElement>("#app-chrome-footer");
  // Build-time prerendered shells already include chrome (data-ready=1) — do not
  // reinject (that caused desktop CLS on content-heavy pages like Credits).
  if (headerHost && headerHost.dataset.ready !== "1" && headerHost.childElementCount === 0) {
    headerHost.innerHTML = headerHTML();
    headerHost.dataset.ready = "1";
  } else if (headerHost) {
    headerHost.dataset.ready = "1";
  }
  if (footerHost && footerHost.dataset.ready !== "1" && footerHost.childElementCount === 0) {
    footerHost.innerHTML = footerHTML();
    footerHost.dataset.ready = "1";
  } else if (footerHost) {
    footerHost.dataset.ready = "1";
  }

  if (chromeWired) return;
  chromeWired = true;

  const toggle = document.querySelector<HTMLButtonElement>("#nav-toggle");
  const drawer = document.querySelector<HTMLElement>("#site-nav");
  const regionsBtn = document.querySelector<HTMLButtonElement>("#nav-regions-toggle");
  const regionsPanel = document.querySelector<HTMLElement>("#nav-regions");

  if (toggle && drawer) {
    toggle.addEventListener("click", () => {
      if (drawer.classList.contains("is-open")) closeChromeNav();
      else {
        drawer.classList.add("is-open");
        toggle.setAttribute("aria-expanded", "true");
        document.body.classList.add("nav-open");
      }
    });

    // Always close + unlock scroll on every menu link click — including same-page
    // targets (Home→Home, Route→?region=…) where the SPA soft-update path would
    // otherwise skip onBeforeNavigate / closeChromeNav.
    drawer.addEventListener("click", (e) => {
      const link = (e.target as Element | null)?.closest?.("a");
      if (!link || !drawer.contains(link)) return;
      closeChromeNav();
    });
  }

  regionsBtn?.addEventListener("click", () => {
    if (!regionsPanel) return;
    const open = regionsPanel.hasAttribute("hidden");
    if (open) {
      regionsPanel.removeAttribute("hidden");
      regionsPanel.classList.add("is-open");
      regionsBtn.setAttribute("aria-expanded", "true");
    } else {
      regionsPanel.setAttribute("hidden", "");
      regionsPanel.classList.remove("is-open");
      regionsBtn.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (regionsPanel && !regionsPanel.hasAttribute("hidden")) {
        regionsPanel.setAttribute("hidden", "");
        regionsPanel.classList.remove("is-open");
        regionsBtn?.setAttribute("aria-expanded", "false");
        regionsBtn?.focus();
        return;
      }
      if (drawer?.classList.contains("is-open")) {
        closeChromeNav();
        toggle?.focus();
      }
    }
  });

  document.addEventListener("click", (e) => {
    const t = e.target as Node | null;
    if (!drawer?.classList.contains("is-open")) return;
    if (drawer.contains(t) || toggle?.contains(t)) return;
    closeChromeNav();
  });

  if (window.matchMedia("(min-width: 768px)").matches) {
    document.querySelectorAll<HTMLDetailsElement>(".footer-col--regions, .footer-col--info").forEach((el) => {
      el.open = true;
    });
  }
}

/** @deprecated Use ensureChrome + setActiveNav in SPA. */
export function initChrome(current: PageId): void {
  ensureChrome();
  setActiveNav(current);
}

export function headerHTML(): string {
  const crest = brandAsset("ordinariate-crest.png");
  const watermark = brandAsset("watermark-crest.svg");
  return `
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="site-header__watermark" aria-hidden="true">
      <img src="${watermark}" alt="" width="120" height="116" decoding="async" />
    </div>
    <div class="site-header__inner">
      <a class="brand" href="./index.html" aria-label="Pilgrimage to Rome 2027 Via Francigena — home">
        <img class="brand__crest" src="${crest}" width="44" height="64" alt="" decoding="async" fetchpriority="high" />
        <span class="brand__text">
          <small>Pilgrimage to Rome 2027</small>
          <strong>Via Francigena</strong>
        </span>
      </a>
      <button
        type="button"
        class="nav-toggle"
        id="nav-toggle"
        aria-expanded="false"
        aria-controls="site-nav"
        aria-label="Open menu"
      >
        <span class="nav-toggle__bars" aria-hidden="true">
          <i></i><i></i><i></i>
        </span>
      </button>
    </div>
    <nav class="site-nav" id="site-nav" aria-label="Primary">
      <div class="site-nav__inner">
        <a data-page="home" href="./index.html">Home</a>
        <a data-page="route" href="./route.html">Route Map</a>
        <a data-page="planner" href="./planner.html">Pilgrimage Planner</a>
        <div class="nav-submenu">
          <button type="button" id="nav-regions-toggle" aria-expanded="false" aria-controls="nav-regions">
            Regions
          </button>
          <div class="nav-submenu__panel" id="nav-regions" hidden>
            <a href="./route.html?region=switzerland">Switzerland</a>
            <a href="./route.html?region=aosta">Aosta Valley</a>
            <a href="./route.html?region=piedmont">Piedmont</a>
            <a href="./route.html?region=lombardy">Lombardy</a>
            <a href="./route.html?region=emilia">Emilia-Romagna</a>
            <a href="./route.html?region=liguria">Liguria</a>
            <a href="./route.html?region=tuscany">Tuscany</a>
            <a href="./route.html?region=lazio">Lazio / Rome</a>
          </div>
        </div>
        <a data-page="join" href="./join.html">Practical Info</a>
      </div>
    </nav>
  </header>`;
}

export function footerHTML(): string {
  const lockup = brandAsset("ofooterbranding.svg");
  const watermark = brandAsset("watermark-crest-white.svg");
  return `
  <footer class="site-footer">
    <div class="site-footer__social">
      <div class="wrap site-footer__social-inner">
        <a href="./route.html">Explore the map</a>
        <a href="./planner.html">Pilgrimage Planner</a>
        <a href="./join.html">How to join</a>
        <a href="https://www.ordinariate.org.uk/" target="_blank" rel="noopener noreferrer">Ordinariate</a>
      </div>
    </div>
    <div class="site-footer__body">
      <div class="site-footer__watermark" aria-hidden="true">
        <img src="${watermark}" alt="" width="280" height="270" loading="lazy" decoding="async" />
      </div>
      <div class="wrap site-footer__grid">
        <div class="footer-col footer-col--brand">
          <a class="footer-lockup" href="https://www.ordinariate.org.uk/" target="_blank" rel="noopener noreferrer">
            <img src="${lockup}" width="220" height="80" alt="Personal Ordinariate of Our Lady of Walsingham" loading="lazy" decoding="async" />
          </a>
          <p>Aigle to Rome · 29 May – 27 July 2027</p>
          <p class="footer-muted">The Friends of The Ordinariate of Our Lady of Walsingham — Pilgrimage to Rome 2027</p>
        </div>
        <details class="footer-col footer-col--accordion" open>
          <summary>
            <h2>The Route</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./index.html">Home</a></li>
            <li><a href="./route.html">Interactive Route Map</a></li>
            <li><a href="./planner.html">Pilgrimage Planner</a></li>
            <li><a href="./data/gpx/full-route.gpx" download>GPX Downloads</a></li>
            <li><a class="footer-more" href="./route.html">— MORE IN THE ROUTE</a></li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion footer-col--regions">
          <summary>
            <h2>Regions</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./route.html?region=switzerland">Switzerland</a></li>
            <li><a href="./route.html?region=aosta">Aosta Valley</a></li>
            <li><a href="./route.html?region=piedmont">Piedmont</a></li>
            <li><a href="./route.html?region=lombardy">Lombardy</a></li>
            <li><a href="./route.html?region=emilia">Emilia-Romagna</a></li>
            <li><a href="./route.html?region=liguria">Liguria</a></li>
            <li><a href="./route.html?region=tuscany">Tuscany</a></li>
            <li><a href="./route.html?region=lazio">Lazio</a></li>
            <li><a class="footer-more" href="./route.html">— MORE IN REGIONS</a></li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion footer-col--info">
          <summary>
            <h2>Pilgrimage Info</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./index.html#letter-title">Fr Nicholas’s Letter</a></li>
            <li><a href="./index.html#history">History of the Via Francigena</a></li>
            <li><a href="./route.html">Rest Days</a></li>
            <li><a href="./join.html">Practical Notes</a></li>
            <li><a href="./credits.html">Photo Credits</a></li>
            <li>
              <a href="https://www.ordinariate.org.uk/" target="_blank" rel="noopener noreferrer">
                Ordinariate of Our Lady of Walsingham
              </a>
            </li>
          </ul>
          <a class="btn btn-accent" href="./join.html">Join the pilgrimage →</a>
        </details>
      </div>
    </div>
    <div class="site-footer__credits">
      <div class="wrap">
        <nav aria-label="Footer">
          <a href="./index.html">Home</a>
          <a href="./route.html">Route</a>
          <a href="./planner.html">Planner</a>
          <a href="./join.html">Join</a>
          <a href="./credits.html">Photo Credits</a>
          <a href="mailto:OLWViaFrancigena@proton.me">Email</a>
        </nav>
        <p>© Via Francigena 2027 · Friends of the Ordinariate of Our Lady of Walsingham</p>
        <p class="footer-muted" style="margin-top:0.35rem">
          Landmark photographs via Wikimedia Commons —
          <a href="./credits.html" style="color:var(--color-accent)!important">Photo Credits</a>.
          <a href="./data/accommodations.csv" download style="color:var(--color-accent)!important">Download accommodations.csv</a>
        </p>
      </div>
    </div>
  </footer>`;
}
