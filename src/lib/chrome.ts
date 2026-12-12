export type PageId = "home" | "route" | "planner" | "stage" | "join" | "credits";

function brandAsset(file: string): string {
  return new URL(`./assets/branding/${file}`, location.href).href;
}

export function initChrome(current: PageId): void {
  const toggle = document.querySelector<HTMLButtonElement>("#nav-toggle");
  const drawer = document.querySelector<HTMLElement>("#site-nav");
  const regionsBtn = document.querySelector<HTMLButtonElement>("#nav-regions-toggle");
  const regionsPanel = document.querySelector<HTMLElement>("#nav-regions");

  const closeNav = () => {
    drawer?.classList.remove("is-open");
    toggle?.setAttribute("aria-expanded", "false");
    document.body.classList.remove("nav-open");
    regionsPanel?.classList.remove("is-open");
    regionsPanel?.setAttribute("hidden", "");
    regionsBtn?.setAttribute("aria-expanded", "false");
  };

  const openNav = () => {
    drawer?.classList.add("is-open");
    toggle?.setAttribute("aria-expanded", "true");
    document.body.classList.add("nav-open");
  };

  if (toggle && drawer) {
    toggle.addEventListener("click", () => {
      if (drawer.classList.contains("is-open")) closeNav();
      else openNav();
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
        closeNav();
        toggle?.focus();
      }
    }
  });

  document.addEventListener("click", (e) => {
    const t = e.target as Node | null;
    if (!drawer?.classList.contains("is-open")) return;
    if (drawer.contains(t) || toggle?.contains(t)) return;
    closeNav();
  });

  drawer?.querySelectorAll("a[data-page]").forEach((a) => {
    a.removeAttribute("aria-current");
    if (a.getAttribute("data-page") === current) a.setAttribute("aria-current", "page");
  });

  // Desktop footer: keep Regions / Pilgrimage Info expanded
  if (window.matchMedia("(min-width: 768px)").matches) {
    document.querySelectorAll<HTMLDetailsElement>(".footer-col--regions, .footer-col--info").forEach((el) => {
      el.open = true;
    });
  }

  registerServiceWorker();
}

/**
 * Register the PWA service worker AFTER first paint / load.
 *
 * Installing or updating the SW downloads the whole precache (~600 KB) and will
 * starve Slow 4G pages of bandwidth for 10–20s if it races the critical path.
 * Never auto-reload on controllerchange — that doubled every deploy visit.
 */
function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;

  const resolved = new URL("./sw.js", location.href).href;
  const hadControllerAtStart = Boolean(navigator.serviceWorker.controller);

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // First claim: silent. Deploy update: offer refresh — never force reload.
    if (!hadControllerAtStart) return;
    showUpdateBanner();
  });

  const scheduleIdle = (fn: () => void): void => {
    const ric = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof ric === "function") ric(fn, { timeout: 4000 });
    else window.setTimeout(fn, 1200);
  };

  let started = false;
  const start = (): void => {
    if (started) return;
    started = true;
    scheduleIdle(() => {
      void navigator.serviceWorker
        .register(resolved, { updateViaCache: "none" })
        .then((reg) => {
          // Check for updates only after the page is quiet — never on critical path.
          scheduleIdle(() => void reg.update());
          window.setInterval(() => void reg.update(), 60 * 60 * 1000);
          document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") scheduleIdle(() => void reg.update());
          });
        })
        .catch(() => {
          /* preview / offline */
        });
    });
  };

  if (document.readyState === "complete") start();
  else {
    window.addEventListener("load", start, { once: true });
    // Map tile requests can delay window.load indefinitely on Slow 4G —
    // still register the SW so offline precache is not starved forever.
    window.setTimeout(start, 6000);
  }
}

function showUpdateBanner(): void {
  if (document.getElementById("vf-sw-update")) return;
  const bar = document.createElement("div");
  bar.id = "vf-sw-update";
  bar.setAttribute("role", "status");
  bar.innerHTML =
    `<span>Update available</span>` +
    `<button type="button" class="vf-sw-update__btn">Refresh</button>` +
    `<button type="button" class="vf-sw-update__dismiss" aria-label="Dismiss">×</button>`;
  bar.querySelector(".vf-sw-update__btn")?.addEventListener("click", () => location.reload());
  bar.querySelector(".vf-sw-update__dismiss")?.addEventListener("click", () => bar.remove());
  document.body.appendChild(bar);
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
        <a data-page="planner" href="./planner.html">Leg Planner</a>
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
        <a href="./planner.html">Plan a leg</a>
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
            <li><a href="./planner.html">Leg Planner</a></li>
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
