export function routeTemplate(): string {
  return `
<section class="page-splash page-splash--compact" aria-labelledby="route-splash-title">
      <div class="hero-watermark" aria-hidden="true">
        <img src="./assets/branding/watermark-crest-white.svg" alt="" width="220" height="212" loading="lazy" decoding="async" />
      </div>
      <div class="page-splash__inner">
        <div id="route-breadcrumb"></div>
        <p class="eyebrow">Aigle to Rome · 2027</p>
        <h1 id="route-splash-title">The Route — Aigle to Rome</h1>
        <p class="splash-sub" id="route-splash-sub">Fifty walking stages and ten rest days across eight chapters of the road.</p>
      </div>
    </section>
    <main id="main" class="map-shell">
      <div class="map-layout" id="map-layout">
        <div class="map-canvas-wrap map-expand-host" id="map-canvas-wrap">
          <div id="map" role="region" aria-label="Interactive Via Francigena pilgrimage map"></div>
          <div
            id="map-loading"
            class="map-loading"
            role="status"
            aria-live="polite"
            aria-busy="true"
          >
            <div class="map-loading__spinner" aria-hidden="true"></div>
            <span class="map-loading__label">Loading map…</span>
          </div>

          <div class="map-glass map-glass--tl" aria-label="Map controls">
            <button type="button" id="zoom-in" aria-label="Zoom in">+</button>
            <button type="button" id="zoom-out" aria-label="Zoom out">−</button>
            <button type="button" id="locate-me" aria-label="Show my location">⌖</button>
          </div>

          <div class="route-map-tr-controls" aria-label="Map stays and terrain controls">
            <button
              type="button"
              id="toggle-stays"
              class="map-corner-pill route-stays-toggle"
              aria-pressed="false"
              title="Show verified stays on the map"
            >
              <span class="route-stays-toggle__icon" aria-hidden="true">⌂</span>
              Stays
            </button>
            <div class="map-corner-pill route-map-tools is-collapsed" id="route-map-tools">
              <button
                type="button"
                class="map-tools-toggle"
                id="route-map-tools-toggle"
                aria-expanded="false"
                aria-controls="route-map-tools-body"
                aria-label="Map view and slope legend"
              >
                <span class="map-tools-toggle__mode" id="route-map-tools-mode">2D</span>
                <span class="map-tools-toggle__chevron" aria-hidden="true">▾</span>
              </button>
              <div class="map-tools-body" id="route-map-tools-body" hidden>
                <div class="segmented" role="group" aria-label="Terrain mode">
                  <button type="button" id="basemap-editorial" aria-pressed="true">2D</button>
                  <button type="button" id="basemap-alpine" aria-pressed="false">3D Terrain</button>
                </div>
                <div class="slope-legend" id="slope-legend" hidden aria-label="Slope colour legend">
                  <span><i style="background:#1b4332"></i>gentle</span>
                  <span><i style="background:#f4a261"></i>moderate</span>
                  <span><i style="background:#9b2226"></i>steep</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <aside class="stage-panel" id="stage-panel" aria-label="Stage list and filters">
          <div class="stage-panel__header">
            <div class="stage-panel__title-row">
              <h2>Stages</h2>
              <button
                type="button"
                class="filters-toggle"
                id="filters-toggle"
                aria-expanded="false"
                aria-controls="filters-extra"
              >
                Filters <span class="filters-toggle__chevron" aria-hidden="true">▾</span>
                <span class="filters-toggle__badge" id="filters-badge" hidden>0</span>
              </button>
            </div>
            <div class="region-pills" id="region-pills" aria-label="Jump to region"></div>
            <form class="filters" id="filters" role="search">
              <label class="sr-only" for="filter-q">Search stages</label>
              <input id="filter-q" type="search" placeholder="Search stages…" autocomplete="off" />
              <div class="filters-extra" id="filters-extra" hidden>
                <label class="sr-only" for="filter-type">Stage type</label>
                <select id="filter-type">
                  <option value="all">All days</option>
                  <option value="walking">Walking stages</option>
                  <option value="rest">Rest days</option>
                </select>
                <label class="sr-only" for="filter-difficulty">Difficulty</label>
                <select id="filter-difficulty">
                  <option value="all">Any difficulty</option>
                  <option value="Easy">Easy</option>
                  <option value="Average">Average</option>
                  <option value="Demanding">Demanding</option>
                  <option value="Very Demanding">Very Demanding</option>
                  <option value="Rest">Rest</option>
                </select>
              </div>
            </form>
          </div>
          <ul class="stage-list" id="stage-list"></ul>
          <div class="elevation-dock" id="elevation-dock" hidden>
            <div class="elevation-dock__head">
              <h3 id="elev-title">Elevation</h3>
              <button type="button" class="elevation-dock__close" id="elev-close" aria-label="Close elevation profile">
                ×
              </button>
            </div>
            <div class="elev-live" id="elev-live" aria-live="polite"></div>
            <div class="chart-wrap"><canvas id="elev-chart" aria-label="Stage elevation profile"></canvas></div>
          </div>
        </aside>
      </div>
    </main>
`;
}
