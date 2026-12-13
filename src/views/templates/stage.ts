export function stageTemplate(): string {
  return `
<section class="page-splash page-splash--stage" id="stage-wayfind" aria-labelledby="stage-title">
      <div class="hero-watermark" aria-hidden="true">
        <img src="./assets/branding/watermark-crest-white.svg" alt="" width="220" height="212" loading="lazy" decoding="async" />
      </div>
      <div class="page-splash__inner">
        <div class="stage-splash-meta">
          <div id="stage-breadcrumb"></div>
          <p class="stage-date-inline" id="stage-date">&nbsp;</p>
        </div>
        <header class="stage-hero">
          <h1 id="stage-title">Stage</h1>
          <p class="splash-sub" id="stage-subtitle">&nbsp;</p>
          <div class="stage-facts" id="stage-facts"></div>
        </header>
        <div class="wayfind" id="stage-wayfind-nav" aria-label="Stage previous, jump and next"></div>
      </div>
    </section>
    <main id="main" class="wrap">
      <p id="stage-loading" class="muted stage-loading">Loading stage…</p>
      <article id="stage-content" class="is-loading">
        <div id="stage-photo" class="stage-photo stage-photo--reserve" aria-hidden="true"></div>

        <div class="stage-grid">
          <div>
            <div class="stage-map" id="stage-map-wrap" role="region" aria-label="Stage route map">
              <div id="stage-map"></div>
              <div
                id="stage-map-loading"
                class="map-loading"
                role="status"
                aria-live="polite"
                aria-busy="true"
              >
                <div class="map-loading__spinner" aria-hidden="true"></div>
                <span class="map-loading__label">Loading map…</span>
              </div>
              <div class="map-glass stage-map-tools is-collapsed" id="stage-map-tools">
                <button
                  type="button"
                  class="map-tools-toggle"
                  id="stage-map-tools-toggle"
                  aria-expanded="false"
                  aria-controls="stage-map-tools-body"
                  aria-label="Map view and slope legend"
                >
                  <span class="map-tools-toggle__mode" id="stage-map-tools-mode">2D</span>
                  <span class="map-tools-toggle__chevron" aria-hidden="true">▾</span>
                </button>
                <div class="map-tools-body" id="stage-map-tools-body" hidden>
                  <div class="segmented" role="group" aria-label="Terrain mode">
                    <button type="button" id="terrain-2d" aria-pressed="true">2D</button>
                    <button type="button" id="terrain-3d" aria-pressed="false">3D Terrain</button>
                  </div>
                  <div class="slope-legend" aria-label="Slope colour legend">
                    <span><i style="background:#1b4332"></i>gentle</span>
                    <span><i style="background:#f4a261"></i>moderate</span>
                    <span><i style="background:#9b2226"></i>steep</span>
                  </div>
                </div>
              </div>
            </div>
            <section class="panel elev-panel" style="margin-top: 0.85rem" aria-labelledby="elev-heading">
              <h2 id="elev-heading">Elevation profile</h2>
              <div class="elev-live" id="stage-elev-live" aria-live="polite"></div>
              <div class="chart-wrap">
                <canvas id="stage-elev-chart" aria-label="Elevation profile chart"></canvas>
              </div>
            </section>
            <div class="stage-actions" id="stage-actions"></div>
          </div>

          <div>
            <section class="panel" id="notes-section" aria-labelledby="notes-heading">
              <h2 id="notes-heading">Notes &amp; travel</h2>
              <div id="stage-notes"></div>
            </section>
          </div>
        </div>

        <section class="stay-section" aria-labelledby="stay-heading">
          <div class="stay-section__head">
            <div>
              <h2 id="stay-heading">Accommodation</h2>
              <p class="muted" style="margin: 0.25rem 0 0">
                Verified stays near this stage. Click a card to highlight it on the map and see the off-trail distance.
              </p>
              <div id="stay-booking-browse" class="stay-booking-browse"></div>
            </div>
            <div class="stay-controls">
              <div class="stay-filters" id="stay-filters" role="group" aria-label="Filter stays by type"></div>
              <label class="stay-sort" for="stay-sort">
                <span class="stay-sort__label">Sort</span>
                <select id="stay-sort" aria-label="Sort stays">
                  <option value="recommended" selected>Pilgrim nearby, then distance</option>
                  <option value="destination">Nearest to destination</option>
                  <option value="trail">Nearest to trail</option>
                  <option value="category">Type (Pilgrim first)</option>
                  <option value="name">Name (A–Z)</option>
                </select>
              </label>
            </div>
          </div>
          <div class="stay-grid" id="stage-stay"></div>
        </section>

        <nav class="pager" id="stage-pager" aria-label="Stage navigation"></nav>
      </article>
    </main>
`;
}
