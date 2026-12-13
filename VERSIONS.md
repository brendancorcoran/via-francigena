# Via Francigena site versions

Tagged milestones so you can switch between iterated designs without losing work.

| Version | Git tag | Commit | Summary |
| --- | --- | --- | --- |
| **v1 Editorial Flagship** | `v1-editorial` | `549d554` | Run #3 unified site: Home / Route / Planner / Join, progressive markers, Alpine 3D, live leg planner, Fraunces/Source Sans editorial palette. |
| **v2 Southwark + Ordinariate** | `v2-southwark-ordinariate` | `6c2ab17` | Archdiocese of Southwark palette & Lora/Nunito, Ordinariate crest + footer lockup, horizontal-bars menu, Marian-blue footer, single `src/styles/theme.css`. |
| **v3 Accommodations & Gallery** | `v3-accommodations-and-gallery` | `2321f4c` | 351 verified stays + CSV sync workflow, Camino Ninja stage stay cards with map connectors, Route Map accommodations layer, Wikimedia landmark photo scroller & stage heroes. |
| **v3.1 Route UX Performance** | `v3.1-route-ux-performance` | `80211a4` | Scrollable Route Map page (footer reachable), lightweight ~101 KB overview GeoJSON, lazy accommodations layer, instant in-memory region switching (`replaceState` + `fitBounds`, no reload). |
| **v3.2 QA · Mobile · Hero · Tagline** | `v3.2-qa-mobile-hero-tagline` | `c03f4e4` | Mobile route scroll trap fixed (natural flow + wrapped region pills), site-wide tagline, curated mountain/trail hero strip + wide St Peter’s Square panorama, broken `tel:` links, compact mobile footer, axe polish. |
| **v3.2.1 Footer Accordion Cues** | `v3.2.1-footer-accordion-cues` | `dc7bae9` | Mobile footer accordion chevron pills, 44px tap rows, dividers; desktop keeps columns open with cues hidden. |
| **v3.2.2 Clean Map Toolbar** | `v3.2.2-clean-map-toolbar` | `7cbed6d` | Remove Route Map overlay GPX button; keep stage + planner GPX downloads. |
| **v3.3 Navigation Breadcrumbs** | `v3.3-navigation-breadcrumbs` | `638d858` | Site-wide breadcrumbs; stage prev/next/jump strip; Route Map cards open stage detail with separate map-focus control. |
| **v3.4 Performance & QA Suite** | `v3.4-performance-and-qa-suite` | `085bb1e` | Decouple MapLibre from content, parallel fetches, region/stage-first map fit, lazy gallery/home map/stays, trimmed SW precache, hide empty notes, mobile stage switcher fix, Playwright QA + perf budgets in CI. |
| **v3.4.1 Photo Credits Page** | `v3.4.1-photo-credits-page` | `5bf26c1` | Move Wikimedia photo author/licence lines off Home/Stage overlays onto a dedicated Photo Credits page linked from the footer. |
| **v3.4.2 CI QA Hang Fix** | `v3.4.2-ci-qa-fix` | `b92c5e4` | Fix GitHub Actions hang: always `process.exit`, Node static server (no vite preview keep-alive), stub external tiles/fonts/images, job `timeout-minutes: 10`, drop redundant QA from deploy workflow. |
| **v3.5 SW Refresh · Splash · Fr Nicholas** | `v3.5-sw-refresh-splash-fr-nicholas` | `2c67ad5` | Network-first SW for HTML/JSON with build-stamped cache + skipWaiting; dark teal/navy top splash on every sub-page; Fr Nicholas letter elevated under Home hero. |
| **v3.5.1 Home Map Context** | `v3.5.1-home-map-context` | `449ad35` | Home overview map zoomed out for European context; only Aigle + Rome pins with offset labels. |
| **v3.6 Local Images · Pins · Planner Map** | `v3.6-local-images-pins-and-planner-map` | `5f346f5` | Self-host 62 landmark JPEGs; Google/Apple Maps drop pins not directions; Esri label overlay + wider planner framing; Fr Nicholas / stats spacing. |
| **v3.7 Accommodations · EAVF · Dates · Pins** | `v3.7-accommodations-eavf-dates-and-pins` | `2fc3289` | Merge verified pin fixes + website audit + 207 EAVF official stays (557 total); unified cards; Alpine seasonal notices; Booking.com 2027 check-in/out prefill + town browse button. |
| **v3.7.1 Newman Letter Portrait** | `v3.7.1-newman-letter-portrait` | `25776d8` | Framed St John Henry Newman portrait beside Fr Nicholas’s sign-off inside the Home parchment letter card. |
| **v3.7.2 Steep Slope Colours** | `v3.7.2-steep-slope-colours` | `afe227f` | Recalibrated hiking grade stops (steep from 9%/13%); slope colouring on by default in Editorial 2D + Alpine 3D; shared gentle/moderate/steep legend. |
| **v3.7.3 Map Expand · Compact Attribution** | `v3.7.3-map-expand-and-compact-attribution` | `a0de115` | Full-screen Expand/Close on Stage/Route/Planner; attribution `(i)` collapsed by default; pin popup → stay card; collapsible 2D/3D+legend pill. |
| **v3.8 Verified Booking Links** | `v3.8-verified-booking-links` | `0ffac4f` | Card-level Booking.com only for 87 verified property URLs (+2027 dates); 3 duplicate stays merged (554 total); strip raw `OSM tourism=` notes; Stage 8 QA. |
| **v3.8.1 Route Map Stays Toggle** | `v3.8.1-route-map-stays-toggle` | `9b1c390` | Route map: one-tap **Stays** pill + compact **2D ▾** (terrain + slope legend); remove user-facing `Editorial` label; mobile no-overlap QA. |
| **v3.8.2 Verified Websites · Map Polish** | `v3.8.2-verified-websites-and-map-button-polish` | `6db57a9` | Audit websites (196 kept, 25 cleared, 6 fixed); defensive http(s) hrefs; remove card `Checked` line; separate Route **Stays** / **2D ▾** pills. |
| **v3.8.3 Fast SW · No Image Precache** | `v3.8.3-fast-sw-no-image-precache` | `6df3ba0` | Stop Workbox from precaching 62 landmark JPEGs on SW install; keep on-demand `vf-local-images` CacheFirst; slim precache QA. |
| **v3.9 Clean Stays · Pilgrimage History** | `v3.9-clean-stays-and-pilgrimage-history` | `7aadd2d` | Remove 56 bare stays (498 actionable); Home `#history` editorial section with 4 local landmark photos; data/UI QA. |
| **v3.9.1 History Copy** | `v3.9.1-history-copy` | `d8bc7cd` | Home `#history` prose updated to Brendan’s exact Sigeric / Great St Bernard / 1994-to-today wording. |
| **v3.10 Route Sidebar · Stage Header** | `v3.10-route-sidebar-and-stage-header` | `f3b4862` | Compact Route RHS Filters ▾ + denser stage cards; card body focuses map (only `View stage ›` navigates); unclipped elevation dock with ×; tighter Stage splash/hero so map sits near the fold. |
| **v3.11 EAVF PDF Stays** | `v3.11-eavf-pdf-stays` | `ee102a4` | Import 30 verified EAVF PDF + Santa Cristina stays (`vf-559`–`vf-588`, 528 total); compact Route elevation dock omits clipped axis titles; Stage 19 lists parish hostel + San Michele. |
| **v3.11.1 Mobile Route Footer Fix** | `v3.11.1-mobile-route-footer-fix` | `61b37db` | Scope Route map docking height to desktop only; mobile stage list flows naturally above `<footer>` (no mid-list footer); Playwright mobile footer-overlap regression. |
| **v3.12 Accommodation Sorting** | `v3.12-accommodation-sorting` | `37293e5` | Stage stays Sort control (default nearest to destination town); trail / type / name modes; destination distance badge; mobile-safe filter+sort layout. |
| **v3.12.1 Recommended Stay Sort** | `v3.12.1-recommended-stay-sort` | `528e3a7` | Default sort **Pilgrim nearby, then distance** (pilgrim/religious ≤2 km first); filter tab renamed to **Pilgrim** (still includes religious); keep destination / trail / type / name options. |
| **v3.12.2 Popup · Fast SW · Card Actions** | `v3.12.2-single-map-popup` | `e8659b7` | One MapLibre popup at a time; SW `vf-html`/`vf-route-data` **StaleWhileRevalidate**; Route stage cards get spaced **On map** + **View stage ›** action pills (thumb-friendly on mobile, slim on desktop). |
| **v3.13 Google Sheet Accommodations Sync** | `v3.13-google-sheet-accommodations-sync` | `fe367f0` | Export/sync stays via `data/accommodations-sheet.csv` (`publish` Yes/No, `source` Original website/EAVF/OSM/Manual, audit columns); nightly/manual Actions sync with `workflow_call` Pages deploy; optional `audit:accommodations` re-check. |
| **v3.13.1 Mobile Load Speed** | `v3.13.1-mobile-load-speed` | `7baf51a` | Non-blocking Google Fonts + SW `vf-google-fonts` CacheFirst; drop stage `accommodations.json` preload; paint stage photo before waiting on stays — fixes intermittent 5–10s mobile refresh stalls. |
| **v3.14 Sitewide Perf Audit + Tests** | `v3.14-sitewide-perf-audit-and-tests` | `f9ddc40` | Kill SW first-claim double-reload (~5s on mobile route); defer MapLibre; slim public accommodations (~696→445KB / ~89KB gz); lazy footer branding; permanent Playwright stall/payload/SW regression suite. |
| **v3.15 Fix SW + Real Perf Tests** | `v3.15-fix-sw-and-real-perf-tests` | `87a1c2e` | Fix SW `build-id.txt` conflicting-entries crash (empty Cache Storage since v3.5); NetworkFirst HTML + ignoreSearch; no auto-reload on deploy; IO-lazy MapLibre on home/stage/planner; deploy waits on QA; real SW Playwright suite + Slow 4G/4×CPU in CI. |
| **v3.16 Instant SW + Fast Stages** | `v3.16-instant-sw-and-fast-stages` | `6c66bab` | Precache HTML shells (kill NetworkFirst 2s stall); scroll-only MapLibre on home; per-stage stays JSON (~2–5 KB); ≤100 KB stage heroes; 6s stall + 5s no-scroll + real-SW Slow 4G QA locks. |
| **v3.16.1 Offline Precache + Stage LCP** | `v3.16.1-offline-precache-and-stage-lcp` | `a71b2a5` | Precache all page JS/CSS (still exclude map-app/worker/images); stage MapLibre waits for hero load; fix stage-01.jpg preload mismatch; offline + LCP regression tests. |
| **v3.17 Home Section Order** | `v3.17-home-section-order` | `6bbc64f` | Home: hero → image row → map → how-to-join/history/regions → Fr Nicholas letter; map still deferred past first paint; Playwright order + near-top map tests. |
| **v3.17.1 Fr Nicholas Under Map** | `v3.17.1-fr-nicholas-under-map` | `0a8a5ce` | Home: Fr Nicholas letter sits directly under the interactive map, before stats / how-to-join / history / regions; QA order assertions updated. |
| **v3.18 Accommodations Enrichment** | `v3.18-accommodations-enrichment` | `b88f5c2` | Sync Google Sheet enrichments (websites/phones/emails/Booking); 528 published / 320 with website; vf-189 Locanda dei Limoni; Fr Nicholas letter title promoted to a proper H2. |
| **v3.18.1 Fast Stage + Route Loads** | `v3.18.1-fast-stage-and-route-loads` | `843e779` | Defer SW install/update past `load`; slim precache (no elevation/branding); stay-first route + stage map spinners; sheet audit sync → 520 stays / 304 websites / 93 Booking. |
| **v3.18.2 Remove SW + Instant Stage Stays** | `v3.18.2-remove-sw-and-instant-stage-stays` | `d78ddd5` | Kill Workbox; cleanup self-unregistering `sw.js` (no fetch); stage hero+stays paint before map-app / image-bundle; Slow 4G+4×CPU QA with 10s stalled tiles. |
| **v3.19 Content-Shell Runtime Rewrite** | `v3.19-content-shell-runtime` | `d334828` | Clean runtime rewrite (not another SW band-aid): **never register** a Service Worker (early HTML purge + inert `sw.js` stub); **MapLibre destroy-on-navigate** (`pagehide` + `pointerdown` on in-app links) to stop Android Chrome WebGL/tile teardown stalls; **8s timed fetches** on all JSON; **self-hosted Lora/Nunito** (no Google Fonts CDN); cap parallel tile requests at 6. UI + separate accommodation sheets preserved. |
| **v4.0.0 SPA Rewrite** | `v4.0.0-spa` | `f2aa494` | True single-page app: History API router on GitHub Pages (`/via-francigena/`, `404.html` fallback, thin `*.html` SPA shells); view `mount`/`unmount` with AbortController; shared in-memory store (`stages.json`, geojson, on-demand `data/accommodations/stage-N.json`); view-scoped MapLibre (destroy only in unmount — **never** on nav `pointerdown`); fixes rest-day On map 404s + Regions submenu `getLayer` crash; zero SW register; Playwright SPA regression suite. See `docs/SPA-REWRITE-PLAN.md`. |
| **v3.19 Custom Domain** | `v3.19-custom-domain` | `2d86888` | Serve the SPA at https://threescoreyearsandten.org/ (Vite base `/`, CNAME, sitemap/canonical). Inert `sw.js` stays fetch-free; pages purge leftover registrations and never register a worker. Merged with accommodation audit `e8ad05f`. Not on `main` until the Pages custom domain is set. |

## Check out a version

```bash
# List tags
git tag -l 'v*'

# Switch working tree to a tagged version
git switch --detach v1-editorial
git switch --detach v2-southwark-ordinariate
git switch --detach v3-accommodations-and-gallery
git switch --detach v3.1-route-ux-performance
git switch --detach v3.2-qa-mobile-hero-tagline
git switch --detach v3.2.1-footer-accordion-cues
git switch --detach v3.2.2-clean-map-toolbar
git switch --detach v3.3-navigation-breadcrumbs
git switch --detach v3.4-performance-and-qa-suite
git switch --detach v3.4.1-photo-credits-page
git switch --detach v3.4.2-ci-qa-fix
git switch --detach v3.5-sw-refresh-splash-fr-nicholas
git switch --detach v3.5.1-home-map-context
git switch --detach v3.6-local-images-pins-and-planner-map
git switch --detach v3.7-accommodations-eavf-dates-and-pins
git switch --detach v3.7.1-newman-letter-portrait
git switch --detach v3.7.2-steep-slope-colours
git switch --detach v3.7.3-map-expand-and-compact-attribution
git switch --detach v3.8-verified-booking-links
git switch --detach v3.8.1-route-map-stays-toggle
git switch --detach v3.8.2-verified-websites-and-map-button-polish
git switch --detach v3.8.3-fast-sw-no-image-precache
git switch --detach v3.9-clean-stays-and-pilgrimage-history
git switch --detach v3.9.1-history-copy
git switch --detach v3.10-route-sidebar-and-stage-header
git switch --detach v3.11-eavf-pdf-stays
git switch --detach v3.11.1-mobile-route-footer-fix
git switch --detach v3.12-accommodation-sorting
git switch --detach v3.12.1-recommended-stay-sort
git switch --detach v3.12.2-single-map-popup
git switch --detach v3.13-google-sheet-accommodations-sync
git switch --detach v3.13.1-mobile-load-speed
git switch --detach v3.14-sitewide-perf-audit-and-tests
git switch --detach v3.15-fix-sw-and-real-perf-tests
git switch --detach v3.16-instant-sw-and-fast-stages
git switch --detach v3.16.1-offline-precache-and-stage-lcp
git switch --detach v3.17-home-section-order
git switch --detach v3.17.1-fr-nicholas-under-map
git switch --detach v3.18-accommodations-enrichment
git switch --detach v3.18.1-fast-stage-and-route-loads
git switch --detach v3.18.2-remove-sw-and-instant-stage-stays
git switch --detach v3.19-content-shell-runtime
git switch --detach v4.0.0-spa
git switch --detach v3.19-custom-domain

# Return to main
git switch main
```

## Preview any tagged version

```bash
git switch --detach <tag>
npm install
npm run build
npm run preview
# open http://127.0.0.1:4173/
```

## Theme edits (v2+)

Recolour the whole site by editing the `:root` block in:

`src/styles/theme.css`

Brand references: [rcaos.org.uk](https://rcaos.org.uk/), [ordinariate.org.uk](https://www.ordinariate.org.uk/).

## Accommodation data (v3+)

Edit `src/data/accommodations.csv` then run `npm run sync:accommodations`. See `DATA-UPDATING.md`.
