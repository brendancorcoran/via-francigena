export function homeTemplate(): string {
  return `
<main id="main"><!-- 1. Hero -->
      <section class="home-hero" aria-labelledby="hero-title">
        <div class="hero-watermark" aria-hidden="true">
          <img src="./assets/branding/watermark-crest-white.svg" alt="" width="280" height="270" loading="lazy" decoding="async" />
        </div>
        <div class="wrap">
          <div>
            <p class="eyebrow">The Friends of The Ordinariate of Our Lady of Walsingham — Pilgrimage to Rome 2027</p>
            <h1 id="hero-title">Via Francigena</h1>
            <p class="lede">
              Aigle to Rome · <span id="hero-dates">29 May – 27 July 2027</span>
            </p>
            <div class="hero-actions">
              <a class="btn btn-on-dark" href="./route.html">Explore route map →</a>
              <a class="btn btn-on-dark-outline" href="./planner.html">Plan a leg →</a>
              <a class="btn btn-on-dark-outline" href="./join.html">How to join →</a>
            </div>
          </div>
        </div>
      </section>

      <!-- 2. Image row -->
      <section class="photo-scroller" id="home-gallery" aria-label="Landmark photographs along the Via Francigena">
        <button type="button" class="photo-scroller__nav prev" id="gallery-prev" aria-label="Previous photos">‹</button>
        <button type="button" class="photo-scroller__nav next" id="gallery-next" aria-label="Next photos">›</button>
        <div class="photo-scroller__inner" id="hero-gallery"></div>
        <div class="photo-scroller__footer">
          <a href="./route.html">View all 50 stages →</a>
          <a href="./credits.html">Photo credits →</a>
        </div>
      </section>

      <!-- 3. Interactive route map (loads after first paint / gallery image) -->
      <section class="home-map-section" id="overview-map" aria-labelledby="overview-map-title">
        <div class="wrap">
          <h2 id="overview-map-title">Route overview</h2>
          <p class="home-map-section__lede">Aigle to Rome at a glance — pan and zoom once the map loads.</p>
          <div class="hero-map" role="region" aria-label="Route overview map">
            <div id="home-map"></div>
            <div
              id="home-map-loading"
              class="map-loading"
              role="status"
              aria-live="polite"
              aria-busy="true"
            >
              <div class="map-loading__spinner" aria-hidden="true"></div>
              <span class="map-loading__label">Loading map…</span>
            </div>
          </div>
        </div>
      </section>

      <!-- 4. Fr Nicholas note (Newman portrait + verbatim letter) -->
      <article class="letter letter--featured" id="fr-nicholas" aria-labelledby="letter-title">
        <h2 id="letter-title">A word from Fr Nicholas Leviseur</h2>
        <div class="letter__mark" aria-hidden="true">“</div>
        <blockquote>
          <p class="letter__pull">
            A reverse Quo Vadis: public witness and pilgrimage as thanksgiving for whatever time I have left.
          </p>
          <p>I am, God willing, walking much of the Via Francigena to Rome in 2027. This is why.</p>
          <p>
            It was my father’s favourite psalm that did it:
            <em>“The days of our age are three score years and ten; and though men be so strong that they come to fourscore years: yet is their strength but labour and sorrow; so soon passeth it away, and we are gone”</em>
            That and sepsis and then prostate cancer in quick succession at 70. Cancer is unpleasant but sepsis is worse and I got that first so cancer seemed something of an improvement. I promptly vowed that regardless of outcome if I had any time left I was walking across the Alps to Rome.
          </p>
          <p>
            Ordinariate priests don’t get a pension and the Ordinariate doesn't have the wherewithal to do much for its priests when they get sick and old and can’t work. Lying in a cold sweat being irradiated one morning it occurred to me that it might be possible to muddle these up and see what happened.
          </p>
          <p>
            This site lets you see quite what I’ve let myself in for and how and when you could join me for each or any of the stages and indeed for the rest days. I’m carrying everything on my back for 60 days over
            <strong id="letter-distance">about 1,105 kilometres (686 miles)</strong> and two mountain ranges. I’m sleeping in hostels and I’m allowing myself £2,000 for the whole of the pilgrimage. That is the state pension for two months, £33 a day, which is what our priests will have to live on when they leave their parishes so it seemed right that I stick to that for everything. Everything I raise will go to the Friends of The Ordinariate so that the Clergy Support Fund can be given what it needs to care for our priests.
          </p>
          <p>
            Please will you sponsor me; please will you pray for me; please will you join me at some stage on this pilgrimage whether for a day, a week or longer; and please will you tell others about this. I really want this to be an opportunity for witness and for participation by as many as possible. Fit rich atheists particularly welcome: God is calling you home.
          </p>
        </blockquote>
        <div class="letter__closing">
          <div class="letter__closing-text">
            <p class="letter__sign">— Fr Nicholas Leviseur</p>
            <p class="letter__invite">
              Pilgrims are warmly invited to join for as long or as short a distance as they can manage — whether a single day, a week, or the full journey to St Peter’s.
            </p>
          </div>
          <figure class="letter__portrait">
            <img
              src="./images/newman-portrait.jpg"
              width="320"
              height="418"
              alt="Portrait of St John Henry Newman"
              loading="lazy"
              decoding="async"
            />
          </figure>
        </div>
      </article>

      <!-- 5. How to join / pilgrimage info -->
      <section class="stats" aria-label="Pilgrimage statistics">
        <div class="stat"><strong id="stat-km">—</strong><span>kilometres on foot</span></div>
        <div class="stat"><strong id="stat-miles">—</strong><span>miles · 50 stages</span></div>
        <div class="stat"><strong id="stat-rest">10</strong><span>rest days</span></div>
        <div class="stat"><strong id="stat-span">60</strong><span>days on the road</span></div>
      </section>

      <section class="home-join-band" id="how-to-join" aria-labelledby="home-join-title">
        <div class="wrap home-join-band__inner">
          <div>
            <h2 id="home-join-title">How to join</h2>
            <p>
              Walk a day, a week, or the full road to St Peter’s. Practical details — dates, fitness, kit, and how to walk with Fr Nicholas — are on the Join page.
            </p>
          </div>
          <a class="btn btn-primary" href="./join.html">How to join →</a>
        </div>
      </section>

      <section class="vf-history" id="history" aria-labelledby="history-title">
        <div class="vf-history__inner">
          <h2 id="history-title">History of the Via Francigena</h2>
          <p class="vf-history__lede">
            English pilgrims have been walking to Rome for more than a thousand years. Fr Nicholas joins their road at Aigle, at the foot of the Alps, and follows it about 1,100 km to St Peter's.
          </p>

          <div class="vf-history__beats">
            <article class="vf-history__beat">
              <h3>AD 990: Archbishop Sigeric of Canterbury</h3>
              <p>
                In 990 Sigeric, the new Archbishop of Canterbury, went to Rome to receive his pallium from Pope John XV. On the way home someone listed each place where he stopped overnight: 79 stages from Rome back to the Channel. The list survives in an eleventh-century manuscript in the British Library, and walkers still use it as the outline of the route.
              </p>
            </article>
            <article class="vf-history__beat">
              <h3>Across the Alps: the Great St Bernard</h3>
              <p>
                The name means "the road from France". From Switzerland it climbs to the Great St Bernard Pass at 2,469 m. Tradition says St Bernard of Menthon, Archdeacon of Aosta, founded a hospice there around 1050 to shelter travellers. His canons still run it today. Beyond the pass the road goes down the Aosta Valley, across the Po plain, over the Apennines at the Cisa Pass and through Tuscany to Rome.
              </p>
            </article>
            <article class="vf-history__beat">
              <h3>1994 to today</h3>
              <p>
                The Council of Europe certified the Via Francigena as one of its Cultural Routes in 1994. It calls the road "a bridge between the cultures of Anglo-Saxon Europe and Latin Europe." Pilgrims today carry a credential, a pilgrim passport stamped at churches, monasteries and hostels along the way. Fr Nicholas's walk in 2027 is one more in that long line of English pilgrimages to Rome.
              </p>
            </article>
          </div>

          <div class="vf-history__gallery" role="list">
            <figure class="vf-history__shot" role="listitem">
              <img
                src="./images/stages/stage-01.jpg"
                width="960"
                height="540"
                alt="Château d'Aigle above Rhône Valley vineyards"
                loading="lazy"
                decoding="async"
              />
              <figcaption>Rhône approaches near Aigle — the Swiss doorway toward the Alps and Rome.</figcaption>
            </figure>
            <figure class="vf-history__shot" role="listitem">
              <img
                src="./images/stages/stage-05.jpg"
                width="960"
                height="640"
                alt="Great St Bernard Hospice beside the mountain lake"
                loading="lazy"
                decoding="async"
              />
              <figcaption>Great St Bernard Hospice — alpine shelter for pilgrims since the eleventh century.</figcaption>
            </figure>
            <figure class="vf-history__shot" role="listitem">
              <img
                src="./images/stages/stage-36.jpg"
                width="960"
                height="640"
                alt="Towers of San Gimignano above the Tuscan hills"
                loading="lazy"
                decoding="async"
              />
              <figcaption>San Gimignano — medieval Tuscan towers on the road south through Italy.</figcaption>
            </figure>
            <figure class="vf-history__shot" role="listitem">
              <img
                src="./images/stages/stage-50.jpg"
                width="1280"
                height="720"
                alt="St Peter's Square and Basilica in Vatican City"
                loading="lazy"
                decoding="async"
              />
              <figcaption>St Peter’s Square — the pilgrim’s destination at the heart of Rome.</figcaption>
            </figure>
          </div>
        </div>
      </section>

      <section class="region-preview" aria-labelledby="regions-title">
        <h2 id="regions-title">Eight chapters of the road</h2>
        <p class="muted">Jump into a region on the route map, or sketch a custom stretch in the leg planner.</p>
        <div class="region-grid" id="region-grid"></div>
      </section></main>
`;
}
