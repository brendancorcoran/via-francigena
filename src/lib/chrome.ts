export type PageId = "home" | "route" | "planner" | "stage" | "join";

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

  nav?.querySelectorAll("a[data-page]").forEach((a) => {
    a.removeAttribute("aria-current");
    const page = a.getAttribute("data-page");
    if (page === current) a.setAttribute("aria-current", "page");
  });

  if ("serviceWorker" in navigator) {
    const resolved = new URL("./sw.js", location.href).href;
    navigator.serviceWorker.register(resolved).catch(() => {
      /* preview / offline */
    });
  }
}

export function headerHTML(): string {
  return `
  <a class="skip-link" href="#main">Skip to content</a>
  <header class="site-header">
    <div class="site-header__inner">
      <a class="brand" href="./index.html" aria-label="Via Francigena 2027 home">
        <small>Pilgrimage to Rome 2027</small>
        <strong>VIA FRANCIGENA</strong>
      </a>
      <button type="button" class="nav-toggle" id="nav-toggle" aria-expanded="false" aria-controls="site-nav">
        Menu
      </button>
      <nav class="site-nav" id="site-nav" aria-label="Primary">
        <a data-page="home" href="./index.html">Home</a>
        <a data-page="route" href="./route.html">Route map</a>
        <a data-page="planner" href="./planner.html">Leg planner</a>
        <a data-page="join" href="./join.html">How to join</a>
      </nav>
    </div>
  </header>`;
}

export function footerHTML(): string {
  return `
  <footer class="site-footer">
    <div class="site-footer__inner">
      <span>Via Francigena · Aigle to Rome · 29 May – 27 July 2027</span>
      <span>
        <a href="./join.html">Join</a> ·
        <a href="mailto:OLWViaFrancigena@proton.me">Email</a>
      </span>
    </div>
  </footer>`;
}
