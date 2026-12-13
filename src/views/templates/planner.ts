export function plannerTemplate(): string {
  return `
<section class="page-splash" aria-labelledby="planner-title">
      <div class="hero-watermark" aria-hidden="true">
        <img src="./assets/branding/watermark-crest-white.svg" alt="" width="220" height="212" loading="lazy" decoding="async" />
      </div>
      <div class="page-splash__inner">
        <div id="planner-breadcrumb" style="min-height: 1.6rem"></div>
        <p class="eyebrow">Pilgrimage leg planner</p>
        <h1 id="planner-title">Plan Your Leg</h1>
        <p class="lede">
          Choose any start and end day. Totals update live — days, rest days, kilometres, miles, ascent and
          descent — with a highlighted map and custom GPX download.
        </p>
      </div>
    </section>
    <main id="main" class="wrap planner-body">
      <div class="planner-layout">
        <section class="panel">
          <h2>Regions</h2>
          <p class="muted">Select a chapter to focus the map, then refine your start and end stages.</p>
          <div class="chapter-grid" id="chapter-grid" role="listbox" aria-label="Regions"></div>

          <h2>Select leg</h2>
          <form class="planner-fields" id="planner-form">
            <label>
              Start stage
              <select id="start-stage" required></select>
            </label>
            <label>
              End stage
              <select id="end-stage" required></select>
            </label>
          </form>

          <div class="planner-stats" id="planner-stats">
            <div><strong id="stat-days">—</strong><span>days (incl. rest)</span></div>
            <div><strong id="stat-rest">—</strong><span>rest days</span></div>
            <div><strong id="stat-km">—</strong><span>kilometres</span></div>
            <div><strong id="stat-miles">—</strong><span>miles</span></div>
            <div><strong id="stat-ascent">—</strong><span>ascent (m)</span></div>
            <div><strong id="stat-descent">—</strong><span>descent (m)</span></div>
          </div>
          <p id="planner-summary" class="muted"></p>
          <button class="btn btn-primary" type="button" id="download-leg-gpx">Download leg GPX</button>
          <p class="muted" id="gpx-status" role="status" aria-live="polite"></p>
        </section>

        <div class="planner-map map-expand-host" id="planner-map-wrap" style="min-height: 320px" role="region" aria-label="Selected leg map">
          <div id="planner-map"></div>
        </div>
      </div>
    </main>
`;
}
