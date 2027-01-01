import { armPageLifetime } from "../runtime/lifetime";
import { purgeServiceWorkers } from "../runtime/sw-purge";
import { sponsorLink } from "./site-config";

export type PageId =
  | "home"
  | "route"
  | "planner"
  | "stage"
  | "stages"
  | "join"
  | "travel"
  | "preparation"
  | "pray"
  | "request-prayer"
  | "prayer-calendar"
  | "follow"
  | "about"
  | "letter"
  | "history"
  | "credits"
  | "information-sources";

let chromeWired = false;

/** Root-relative brand URLs — stable under SPA navigation and virtual-time loads. */
function brandAsset(file: string): string {
  return `/assets/branding/${file}`;
}

function escapeAttr(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

function closeNavSubmenu(btnId: string, panelId: string): void {
  const btn = document.querySelector<HTMLButtonElement>(`#${btnId}`);
  const panel = document.querySelector<HTMLElement>(`#${panelId}`);
  panel?.classList.remove("is-open");
  panel?.setAttribute("hidden", "");
  btn?.setAttribute("aria-expanded", "false");
}

/** Close hamburger + Join/About/Pray submenus (called on every SPA navigation). */
export function closeChromeNav(): void {
  const toggle = document.querySelector<HTMLButtonElement>("#nav-toggle");
  const drawer = document.querySelector<HTMLElement>("#site-nav");
  drawer?.classList.remove("is-open");
  toggle?.setAttribute("aria-expanded", "false");
  document.body.classList.remove("nav-open");
  closeNavSubmenu("nav-join-toggle", "nav-join");
  closeNavSubmenu("nav-about-toggle", "nav-about");
  closeNavSubmenu("nav-pray-toggle", "nav-pray");
}

export function setActiveNav(current: PageId): void {
  // Stages + interactive map live under The Route in primary nav.
  let navCurrent: PageId | string = current === "stages" || current === "stage" ? "route" : current;
  // Join family: highlight Join parent on Travel.
  if (navCurrent === "travel") navCurrent = "join";
  // Pray family: highlight Pray parent on Request a prayer and Prayer calendar.
  if (navCurrent === "request-prayer" || navCurrent === "prayer-calendar") navCurrent = "pray";
  // About family: highlight About parent on Letter / History / Credits.
  if (
    navCurrent === "letter" ||
    navCurrent === "history" ||
    navCurrent === "credits" ||
    navCurrent === "information-sources"
  ) {
    navCurrent = "about";
  }

  document.querySelectorAll("#site-nav a[data-page]").forEach((a) => {
    a.removeAttribute("aria-current");
    const page = a.getAttribute("data-page");
    // Exact page match (panel items) and section parent when on a family child.
    if (page === current || (page === navCurrent && a.classList.contains("nav-submenu__parent"))) {
      a.setAttribute("aria-current", "page");
    }
  });

  const aboutPages = new Set(["about", "letter", "history", "credits", "information-sources"]);
const prayPages = new Set(["pray", "request-prayer", "prayer-calendar"]);
  const joinPages = new Set(["join", "travel"]);
  document
    .querySelector<HTMLButtonElement>("#nav-about-toggle")
    ?.classList.toggle("is-current", aboutPages.has(current));
  document
    .querySelector<HTMLButtonElement>("#nav-pray-toggle")
    ?.classList.toggle("is-current", prayPages.has(current));
  document
    .querySelector<HTMLButtonElement>("#nav-join-toggle")
    ?.classList.toggle("is-current", joinPages.has(current));
}

function sponsorButtonHTML(extraClass = ""): string {
  const s = sponsorLink();
  const cls = ["btn", "btn-sponsor", extraClass].filter(Boolean).join(" ");
  if (s.disabled) {
    return `<a class="${cls}" href="${escapeAttr(s.href)}" aria-disabled="true" title="${escapeAttr(s.title)}">${escapeAttr(s.label)}</a>`;
  }
  return `<a class="${cls}" href="${escapeAttr(s.href)}" title="${escapeAttr(s.title)}" target="_blank" rel="noopener">${escapeAttr(s.label)}</a>`;
}

/** Parent link to the section page + caret that opens sub-items. */
function navSubmenuHTML(opts: {
  page: string;
  href: string;
  label: string;
  toggleId: string;
  panelId: string;
  panel: string;
}): string {
  return `
        <div class="nav-submenu">
          <div class="nav-submenu__head">
            <a data-page="${opts.page}" class="nav-submenu__parent" href="${opts.href}">${opts.label}</a>
            <button
              type="button"
              class="nav-submenu__caret"
              id="${opts.toggleId}"
              aria-expanded="false"
              aria-controls="${opts.panelId}"
              aria-label="${opts.label} submenu"
            >▾</button>
          </div>
          <div class="nav-submenu__panel" id="${opts.panelId}" hidden>
            ${opts.panel}
          </div>
        </div>`;
}

function primaryNavLinksHTML(): string {
  return `
        <a data-page="route" href="./journey.html">The Route</a>
        ${navSubmenuHTML({
          page: "join",
          href: "./join.html",
          label: "Join",
          toggleId: "nav-join-toggle",
          panelId: "nav-join",
          panel: `<a data-page="travel" href="./travel.html">Travel</a>`,
        })}
        <a data-page="preparation" href="./preparation.html">Preparation</a>
        <a data-page="planner" href="./planner.html">Planner</a>
        ${navSubmenuHTML({
          page: "pray",
          href: "./pray.html",
          label: "Pray",
          toggleId: "nav-pray-toggle",
          panelId: "nav-pray",
          panel: `<a data-page="request-prayer" href="./request-a-prayer.html">Request a prayer</a>
            <a data-page="prayer-calendar" href="./prayer-calendar.html">Prayer calendar</a>`,
        })}
        <a data-page="follow" href="/follow.html">Follow</a>
        ${navSubmenuHTML({
          page: "about",
          href: "./about.html",
          label: "About",
          toggleId: "nav-about-toggle",
          panelId: "nav-about",
          panel: `<a data-page="letter" href="./letter.html">Letter</a>
            <a data-page="history" href="./history.html">History</a>
            <a href="https://www.ordinariate.org.uk/" target="_blank" rel="noopener noreferrer">Ordinariate</a>
            <a data-page="credits" href="./credits.html">Photo credits</a>
            <a data-page="information-sources" href="./information-sources.html">Information sources</a>`,
        })}`;
}

/**
 * Inject header/footer once and wire hamburger / About (once).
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
    // Ensure sponsor button reflects runtime config even on prerendered shells.
    syncSponsorButtons(headerHost);
  }
  if (footerHost && footerHost.dataset.ready !== "1" && footerHost.childElementCount === 0) {
    footerHost.innerHTML = footerHTML();
    footerHost.dataset.ready = "1";
    syncSponsorButtons(footerHost);
  } else if (footerHost) {
    footerHost.dataset.ready = "1";
    syncSponsorButtons(footerHost);
  }

  if (chromeWired) return;
  chromeWired = true;

  const toggle = document.querySelector<HTMLButtonElement>("#nav-toggle");
  const drawer = document.querySelector<HTMLElement>("#site-nav");
  const aboutBtn = document.querySelector<HTMLButtonElement>("#nav-about-toggle");
  const aboutPanel = document.querySelector<HTMLElement>("#nav-about");
  const prayBtn = document.querySelector<HTMLButtonElement>("#nav-pray-toggle");
  const prayPanel = document.querySelector<HTMLElement>("#nav-pray");
  const joinBtn = document.querySelector<HTMLButtonElement>("#nav-join-toggle");
  const joinPanel = document.querySelector<HTMLElement>("#nav-join");

  const submenuPairs: Array<{ btn: HTMLButtonElement | null; panel: HTMLElement | null; toggleId: string; panelId: string }> = [
    { btn: joinBtn, panel: joinPanel, toggleId: "nav-join-toggle", panelId: "nav-join" },
    { btn: prayBtn, panel: prayPanel, toggleId: "nav-pray-toggle", panelId: "nav-pray" },
    { btn: aboutBtn, panel: aboutPanel, toggleId: "nav-about-toggle", panelId: "nav-about" },
  ];

  function toggleSubmenu(btn: HTMLButtonElement | null, panel: HTMLElement | null): void {
    if (!btn || !panel) return;
    const open = panel.hasAttribute("hidden");
    // Only one submenu open at a time.
    for (const other of submenuPairs) {
      if (other.panel && other.panel !== panel && !other.panel.hasAttribute("hidden")) {
        closeNavSubmenu(other.toggleId, other.panelId);
      }
    }
    if (open) {
      panel.removeAttribute("hidden");
      panel.classList.add("is-open");
      btn.setAttribute("aria-expanded", "true");
    } else {
      panel.setAttribute("hidden", "");
      panel.classList.remove("is-open");
      btn.setAttribute("aria-expanded", "false");
    }
  }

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

  aboutBtn?.addEventListener("click", () => {
    toggleSubmenu(aboutBtn, aboutPanel);
  });

  prayBtn?.addEventListener("click", () => {
    toggleSubmenu(prayBtn, prayPanel);
  });

  joinBtn?.addEventListener("click", () => {
    toggleSubmenu(joinBtn, joinPanel);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (joinPanel && !joinPanel.hasAttribute("hidden")) {
        closeNavSubmenu("nav-join-toggle", "nav-join");
        joinBtn?.focus();
        return;
      }
      if (prayPanel && !prayPanel.hasAttribute("hidden")) {
        closeNavSubmenu("nav-pray-toggle", "nav-pray");
        prayBtn?.focus();
        return;
      }
      if (aboutPanel && !aboutPanel.hasAttribute("hidden")) {
        closeNavSubmenu("nav-about-toggle", "nav-about");
        aboutBtn?.focus();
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

  // Block navigation when Sponsor is a placeholder.
  document.addEventListener("click", (e) => {
    const link = (e.target as Element | null)?.closest?.("a.btn-sponsor");
    if (!link) return;
    if (link.getAttribute("aria-disabled") === "true") {
      e.preventDefault();
    }
  });

  if (window.matchMedia("(min-width: 768px)").matches) {
    document.querySelectorAll<HTMLDetailsElement>(".footer-col--accordion").forEach((el) => {
      el.open = true;
    });
  }
}

function syncSponsorButtons(root: ParentNode): void {
  const s = sponsorLink();
  root.querySelectorAll<HTMLAnchorElement>("a.btn-sponsor, a[data-sponsor-link]").forEach((a) => {
    a.href = s.href;
    a.title = s.title;
    if (s.disabled) {
      a.setAttribute("aria-disabled", "true");
      a.removeAttribute("target");
      a.removeAttribute("rel");
    } else {
      a.removeAttribute("aria-disabled");
      a.target = "_blank";
      a.rel = "noopener";
    }
  });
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
        <img class="brand__crest" src="${crest}" width="44" height="64" alt="" decoding="async" fetchpriority="high" loading="eager" />
        <span class="brand__text">
          <small>Pilgrimage to Rome 2027</small>
          <strong>Via Francigena</strong>
        </span>
      </a>
      <nav class="site-nav" id="site-nav" aria-label="Primary">
        <div class="site-nav__inner">
          ${primaryNavLinksHTML()}
        </div>
      </nav>
      <div class="header-actions">
        ${sponsorButtonHTML()}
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
    </div>
  </header>`;
}

function sponsorTextLinkHTML(): string {
  const s = sponsorLink();
  if (s.disabled) {
    return `<a data-sponsor-link href="${escapeAttr(s.href)}" aria-disabled="true" title="${escapeAttr(s.title)}">${escapeAttr(s.label)}</a>`;
  }
  return `<a data-sponsor-link href="${escapeAttr(s.href)}" title="${escapeAttr(s.title)}" target="_blank" rel="noopener">${escapeAttr(s.label)}</a>`;
}

export function footerHTML(): string {
  const lockup = brandAsset("ofooterbranding.svg");
  const watermark = brandAsset("watermark-crest-white.svg");
  const sponsorText = sponsorTextLinkHTML();
  return `
  <footer class="site-footer">
    <div class="site-footer__social">
      <div class="wrap site-footer__social-inner">
        <a href="./journey.html">The Via Francigena</a>
        <a href="./join.html">Join</a>
        <a href="./preparation.html">Preparation</a>
        <a href="./planner.html">Planner</a>
        <a href="./pray.html">Pray</a>
        <a href="./follow.html">Follow</a>
        <a href="./about.html">About</a>
      </div>
    </div>
    <div class="site-footer__body">
      <div class="site-footer__watermark" aria-hidden="true">
        <img src="${watermark}" alt="" width="280" height="270" loading="lazy" decoding="async" />
      </div>
      <div class="wrap site-footer__grid site-footer__grid--slim">
        <div class="footer-col footer-col--brand">
          <a class="footer-lockup" href="https://www.ordinariate.org.uk/" target="_blank" rel="noopener noreferrer">
            <img src="${lockup}" width="220" height="80" alt="Personal Ordinariate of Our Lady of Walsingham" loading="eager" decoding="async" fetchpriority="low" />
          </a>
          <p>Aigle to Rome · 29 May – 27 July 2027</p>
          <p class="footer-muted">The Friends of The Ordinariate of Our Lady of Walsingham · Pilgrimage to Rome 2027</p>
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
            <li><a href="./journey.html">The Via Francigena</a></li>
            <li><a href="./route.html">Map</a></li>
            <li><a href="./stages.html">Stages</a></li>
            <li><a href="./data/gpx/full-route.gpx" download>GPX download</a></li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion" open>
          <summary>
            <h2>Join and Pilgrimage Planner</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./join.html">Join</a></li>
            <li><a href="./travel.html">Travel</a></li>
            <li><a href="./planner.html">Pilgrimage Planner</a></li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion" open>
          <summary>
            <h2>Preparation</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./preparation.html">Preparation</a></li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion" open>
          <summary>
            <h2>Pray and Follow</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./pray.html">Pray</a></li>
            <li><a href="/request-a-prayer.html">Request a prayer</a></li>
            <li><a href="./prayer-calendar.html">Prayer calendar</a></li>
            <li><a href="./follow.html">Follow</a></li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion footer-col--info" open>
          <summary>
            <h2>About</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li><a href="./about.html">About</a></li>
            <li><a href="./letter.html">Letter</a></li>
            <li><a href="./history.html">History</a></li>
            <li><a href="./credits.html">Photo credits</a></li>
            <li><a href="./information-sources.html">Information sources</a></li>
            <li>
              <a href="https://www.ordinariate.org.uk/" target="_blank" rel="noopener noreferrer">
                Ordinariate
              </a>
            </li>
          </ul>
        </details>
        <details class="footer-col footer-col--accordion" open>
          <summary>
            <h2>Sponsor</h2>
            <span class="footer-accordion-cue" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="14" height="14" focusable="false">
                <path d="M5.2 7.4 L10 12.2 L14.8 7.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </span>
          </summary>
          <ul>
            <li>${sponsorText}</li>
          </ul>
        </details>
      </div>
    </div>
    <div class="site-footer__credits">
      <div class="wrap">
        <nav aria-label="Footer">
          <a href="./index.html">Home</a>
          <a href="./credits.html">Photo credits</a>
          <a href="mailto:OLWViaFrancigena@proton.me">Email</a>
        </nav>
        <p>© Via Francigena 2027 · Friends of the Ordinariate of Our Lady of Walsingham</p>
        <p class="footer-muted" style="margin-top:0.35rem">
          Landmark photographs via Wikimedia Commons ·
          <a href="./credits.html" style="color:var(--color-accent)!important">Photo credits</a>.
        </p>
      </div>
    </div>
  </footer>`;
}
