# Via Francigena v4.0 — SPA Rewrite Plan

**Status:** Iterated technical plan (Phase 1 complete)  
**Target version:** `v4.0.0-spa`  
**Base path:** `/via-francigena/` (GitHub Pages project site)  
**Constraint:** 100% preserve existing UI, CSS tokens, bespoke controls, and separate `data/accommodations/stage-N.json` sheets.

---

## 0. Executive summary

Replace the six-document Vite multi-page app with a **single long-lived document** and an in-memory client router. Navigation between Home ↔ Route Map ↔ Leg Planner ↔ Stage ↔ Join ↔ Credits must never unload the document, never race MapLibre WebGL teardown, and never register a Service Worker.

The Fairphone 5 private-tab hang on Leg Planner (post-v3.19) is caused by **MapLibre destroy colliding with multi-document navigation mid-gesture**, not by cache or SW. An SPA removes that failure mode entirely.

---

## 1. Feature audit inventory (preserved)

### 1.1 Views (former HTML pages)

| View ID | Legacy URL | Role |
| --- | --- | --- |
| `home` | `index.html` | Brand hero, gallery, overview map, Fr Nicholas letter, stats, join band, history, regions |
| `route` | `route.html` | Full-route MapLibre explorer, stage list, Stays, 2D/3D, elevation dock |
| `stage` | `stage.html?id=` | Stage sheet: hero, map, elev, notes, stays from `stage-N.json` |
| `planner` | `planner.html` | Leg start/end, chapter cards, stats, map, GPX download |
| `join` | `join.html` | How to join + contact + copy-email |
| `credits` | `credits.html` | Photo attribution (build-injected fragment) |

### 1.2 Bespoke interactive controls (must not regress)

**Site chrome**
- Hamburger `#nav-toggle` / `#site-nav` (open, Escape, outside-tap close)
- Regions submenu `#nav-regions-toggle` → soft region focus on Route
- Footer accordion (mobile) / forced-open columns (desktop)
- Active `aria-current` nav state per view
- Skip link → `#main`

**Route Map**
- Zoom +/−, Locate, Expand/Close
- **Stays** toggle (`#toggle-stays`) — markers on/off, stay popup, deep-link `?stay=`
- **2D ▴** tools panel → `2D` | `3D Terrain` + slope legend (`gentle` / `moderate` / `steep`)
- Stage list cards: **⌖ On map** (focus + popup, stay on Route) vs **View stage ›** (navigate)
- Stage map popup → **Open Stage N →**
- Region filter pills + Filters ▾ (search / type / difficulty)
- Elevation dock scrub ↔ map scrub-dot; × closes
- Rest-day cards (A–J) focus without GeoJSON 404s

**Stage**
- Prev / jump `<select>` / next; bottom pager
- 2D/3D + slope legend; Locate; Expand
- Elev scrub ↔ map scrub-dot; stay connector line
- Stay filters + sort; Call / WhatsApp / Website / Booking.com / Show on map
- `#stay-…` hash highlight; hero `naturalWidth > 0`
- Separate sheet fetch: `data/accommodations/stage-{id}.json`

**Planner**
- Chapter cards set start/end; selects update stats + map; Download leg GPX

**Home / Join / Credits**
- Gallery prev/next; lazy overview map; region cards; copy-email; credits list

### 1.3 Data (unchanged on disk)

- `public/data/stages.json` (60 days)
- `public/data/geojson/stage-{1…50}.geojson`, `full-route.geojson`, `stages-overview.geojson`, `stage-markers.geojson`
- `public/data/accommodations/stage-{A,1…50}.json` — **untouched files**, on-demand fetch + in-memory cache
- `public/data/hero-strip-v2.json`, `stage-images-bundle.json`, GPX, images, branding

### 1.4 Explicit non-goals

- No visual redesign / token changes
- No consolidating accommodation sheets into one blob
- No Service Worker / Workbox / Google Fonts CDN
- No MapLibre destroy on `pointerdown` of nav links

---

## 2. Root-cause finding: Leg Planner hang on fresh private Android tab (v3.19)

### 2.1 What is *not* the cause

Private-tab Fairphone 5 Chrome (zero cache, no leftover SW) rules out Workbox / NetworkFirst HTML stalls fixed in v3.18.2–v3.19.

### 2.2 Exact mechanism

1. Route (or Home after overview map intersects) holds a live MapLibre map (`trackMap` in `src/runtime/map-registry.ts`).
2. User opens hamburger and taps **Leg Planner** (`./planner.html`) — a normal `<a>` full-document navigation.
3. v3.19 `armMapNavigationTeardown()` runs **`destroyAllMaps()` synchronously in capture-phase `pointerdown`** *before* the browser synthesizes `click` / starts navigation (`map-registry.ts` L86–98).
4. `map.remove()` tears down the WebGL context, MapLibre worker, and in-flight tiles on the main thread while the finger is still down.
5. On Android Chrome this can delay/suppress the synthetic click **or** leave GPU/worker teardown still racing the next document’s parse/exec — perceived as “Leg Planner stalled / failed to load”.
6. Soft-nav bug amplifies the same teardown: `isInternalHtmlNavigation` treats same-path **query** changes (`route.html?region=tuscany`) as “real navigation” and destroys the map; `wireRegionLinks` then `preventDefault`s and calls `highlightRegionStages` on a removed map → `Cannot read properties of undefined (reading 'getLayer')`.

### 2.3 SPA avoidance contract

| Rule | Why |
| --- | --- |
| One document for all views | No cross-document nav racing WebGL |
| Never `map.remove()` inside nav `pointerdown`/`touchstart` | Gesture must complete; click must fire |
| Destroy maps only inside view `unmount()` after the router has already committed the new URL / started mounting the next view | Teardown is sequenced, not competing with HTML load |
| Guard all `map.getLayer` / style ops with `mapLoaded()` / style-present checks | Survive mid-basemap-switch and unmount races |
| Keep SW purge; never `register()` | Returning users must not regain Workbox |

---

## 3. Architecture

### 3.1 Routing (GitHub Pages)

**Strategy:** History API + pathname/query/hash mirroring today’s URLs.

| Incoming URL | View | State |
| --- | --- | --- |
| `/via-francigena/` · `/via-francigena/index.html` | `home` | optional `#history`, `#fr-nicholas`, … |
| `/via-francigena/route.html` | `route` | `?region=` · `?id=` · `?stay=` · `?accommodations=1` |
| `/via-francigena/planner.html` | `planner` | — |
| `/via-francigena/stage.html?id=9` | `stage` | `id` + optional `#stay-…` |
| `/via-francigena/join.html` | `join` | — |
| `/via-francigena/credits.html` | `credits` | — |

**Base path:** Vite `base = process.env.VF_BASE \|\| "./"` (CI: `/via-francigena/`). Router normalizes with `import.meta.env.BASE_URL`.

**SPA fallback:** Build copies the SPA shell to `404.html` so unknown paths under the project site still boot the app (defensive; primary routes keep `.html` names).

**Legacy shims:** `route.html`, `planner.html`, `stage.html`, `join.html`, `credits.html` remain first-class build inputs but become **thin identical SPA shells** (same `#app` + `src/app.ts` entry) — not meta-redirects — so a hard refresh on `stage.html?id=42#stay-…` boots correctly with query/hash intact. `index.html` is the same shell with home default.

**Link interception:** Capture-phase `click` on same-origin in-app anchors → `preventDefault` → `history.pushState` → `navigate()`. Ignore modified clicks, `target=_blank`, `download`, `mailto:`, `tel:`. Popstate → `navigate({ replace: true })`.

**Scroll restoration:** Manual — save `scrollY` per history key on leave; restore on Back/Forward; new navigations scroll to top (or to `#stay-…` / `#history` targets).

### 3.2 App shell & view lifecycle

```
index.html / *.html shells
  └─ #app
       ├─ #app-chrome-header   (persistent; re-bind active nav only)
       ├─ #app-view            (view root — innerHTML replaced per route)
       └─ #app-chrome-footer   (persistent)
```

Each view module:

```ts
export type ViewContext = {
  signal: AbortSignal;       // aborted on unmount
  params: URLSearchParams;
  hash: string;
  go: (href: string, opts?: { replace?: boolean }) => void;
};

export async function mount(root: HTMLElement, ctx: ViewContext): Promise<void>;
export function unmount(): void; // sync; abort signal + destroy maps/charts/listeners
```

**Navigation sequence (critical):**

1. Parse next route from URL.
2. Call current `unmount()` (aborts fetches, destroys that view’s maps/charts, clears listeners).
3. Update chrome `aria-current`, close hamburger/regions.
4. Inject view template into `#app-view`.
5. `await mount(...)` with a fresh `AbortController`.
6. Restore scroll if popstate; else scroll to hash/top.

No global `pointerdown` map teardown.

### 3.3 Shared in-memory data store

`src/spa/store.ts` (singleton):

| Resource | Load policy | Cache |
| --- | --- | --- |
| `stages.json` | Once on first need | memory |
| `stages-overview.geojson` / `full-route.geojson` | Once on first Route/Home/Planner need | memory |
| `stage-{id}.geojson` | On demand; **skip if `stage.rest`** | `Map<id, Feature>` |
| `accommodations/stage-{id}.json` | On demand per stage (Stage view + Route Stays may use full catalog path already used) | `Map<id, Stay[]>` with abortable 8s timeout |
| hero strip / stage image bundle | On demand | memory |

Reuse `runtime/fetch.ts` timed fetch, but bind to **view `AbortSignal`** (store still keeps successful payloads).

**Rest-day fix:** `loadStageFeature(stage)` returns `null` immediately when `stage.rest` — never requests `stage-A.geojson`. Callers pan to `[lon,lat]` and skip slope/elev.

### 3.4 MapLibre lifecycle decision

**Choice: view-scoped map hosts (not one immortal shared map).**

| Option | Pros | Cons | Decision |
| --- | --- | --- | --- |
| Single persistent map moved between views | Fastest Route↔Stage | Container/layout mismatch (Route sidebar vs Stage grid vs Planner vs Home); style/layer thrash; hard expand/locate ownership | Rejected |
| **View-scoped create in `mount` / `remove` in `unmount`** | Clean ownership; matches today’s four distinct map UIs; leak-free with AbortController | Brief recreate cost on re-entry | **Selected** |

Why this is still “instant” on Android: SPA navigation does not load a new HTML/JS document; MapLibre chunk stays in memory after first import; recreate is local WebGL init (~hundreds of ms), not a 10s multi-document stall. Route ↔ Planner no longer destroys a map *during* the tap that leaves Route — destroy runs in `unmount` after the router has already swapped the view shell (Planner markup paints first; Route map teardown follows off the critical tap path).

**Guards (fix region `getLayer` quirk):**
- `safeGetLayer(map, id)` → try/catch + `map.style` presence
- `highlightStageLine` / `highlightRegionStages` / terrain ops use the guard
- Region submenu links call router → Route `mount`/`applyRegion` only when map style is ready; never destroy mid soft-nav

**Preserved map features:** editorial + alpine styles, slope colouring, Stays markers/popups, locate, zoom, expand, collapsible 2D/3D tools, elevation scrub-dot, progressive markers.

### 3.5 Chrome, fonts, SW

- Port `headerHTML` / `footerHTML` / hamburger logic; links become SPA-routed.
- Keep early inline SW unregister + cache purge in every shell head.
- `public/sw.js` remains inert stub; **zero** `serviceWorker.register()`; `purgeServiceWorkers()` on boot.
- Fonts: existing `@fontsource/lora` + `@fontsource/nunito` via `fonts.css` — **zero Google Fonts CDN**.

### 3.6 Build

- Vite: primary input `index.html`; also `route.html`, `planner.html`, `stage.html`, `join.html`, `credits.html`, and generate `404.html` (plugin copy of SPA shell).
- All shells load `src/app.ts`.
- Credits fragment: inject into credits **view template** at build time (or fetch `credits-list.fragment.html` once) — preserve current credits content.
- `npm run build` with `VF_BASE=/via-francigena/` produces Pages-ready `dist/`.
- Keep accommodations split plugin + build-id.

### 3.7 Module layout (new)

```
src/app.ts                 # boot: chrome, router, SW purge
src/spa/router.ts          # parse, push/replace, intercept links, popstate
src/spa/store.ts           # stages / geo / stays caches
src/spa/lifecycle.ts       # view AbortController helper (replaces pagehide-centric lifetime for views)
src/views/home.ts
src/views/route.ts         # port of route-page.ts
src/views/stage.ts         # port of stage-page.ts
src/views/planner.ts
src/views/join.ts
src/views/credits.ts
src/views/templates/*.ts   # HTML strings extracted from current pages
src/lib/*                  # largely kept (map-app, accommodations, …)
src/runtime/*              # fetch kept; map-registry simplified (track + destroy for unmount only; no pointerdown nav destroy)
```

Legacy `*-page.ts` / `main.ts` become thin re-exports or are deleted once views land.

---

## 4. Known quirk fixes (in scope)

1. **Rest-day On map 404s:** Skip GeoJSON fetch when `stage.rest`; pan to coordinates; open rest popup; no network 404.
2. **Regions submenu `getLayer` crash:** Caused by pointerdown map destroy + soft-nav. SPA removes destroy-on-pointerdown; add `safeGetLayer` guards; region links use router → `applyRegion` after style ready.

---

## 5. Regression test suite (Phase 2)

New Playwright suite `tests/spa-regression.spec.mjs` (plus keep/adapt SW/perf assertions from `qa-and-perf.spec.mjs`).

**Matrix:** mobile `412×915` `hasTouch: true` **and** desktop `1366×900`.

**Coverage checklist (every item asserted):**

1. All six views render; Lora/Nunito loaded from same origin; 0 Google Fonts requests; 0 console/page errors; 0 failed same-origin requests.
2. Route: Stays toggle on/off; stay popup; `?stay=` deep-link.
3. Route: 2D/3D panel open/switch/close + slope legend labels.
4. Route: **On map** → popup + stay on Route; **Open Stage N →** → Stage view; **View stage ›** → Stage view.
5. Route: region pills + reset; header Regions submenu.
6. Route: rest days A & B On map → 0 `stage-A/B.geojson` requests / 0 404s.
7. Stage 1, 9, 42, and one rest day: hero `naturalWidth > 0`, caption, stays sheet counts (9→8, 42→18), action buttons, filters/sort, `#stay-` highlight.
8. Stage elev scrub moves scrub-dot; Prev/Next in-SPA (no full reload).
9. Planner: from Home, from Route hamburger **touch tap**, from `planner.html` direct URL; start/end/stats/map/GPX/open stage.
10. Join + Credits content + nav.
11. Legacy URLs: `route.html`, `planner.html`, `stage.html?id=9`, `stage.html?id=42#stay-…`, `route.html?stay=`, `route.html?region=switzerland`, `join.html`, `credits.html`.
12. Fresh-context stress: 50+ mobile hops (Route↔Planner hamburger, regions, Stays, Stage 1/9/42, Back/Forward) under 4× CPU + 10s stalled external tiles — every in-SPA transition **&lt; 1s**, zero hops **≥ 3s**, 0 errors, 0 404s, 0 SW registrations.

### Interaction matrix (exhaustive — `tests/spa-regression.spec.mjs`)

| Surface | Interactions covered |
| --- | --- |
| **Global chrome** | Brand link; nav links + `aria-current`; hamburger open/close via toggle, backdrop, Escape, link tap (mobile+desktop); Regions submenu open/close + Escape + region links |
| **Home** | Hero CTAs; gallery prev/next; region cards → Route `?region=` |
| **Route map** | Expand/collapse (desktop+mobile) with height/`is-map-expanded`/`map-expanded-lock`; tools `2D▾` open + outside click + Escape; `2D`/`3D Terrain` layers+DEM+pitch+legend; Stays on→off→on; zoom +/−; locate (mocked GPS + denial); On map popup × + Open Stage; View stage ›; region pills URL `pushState` + re-click clear (All); Filters ▾ / search / type; rest-day On map 0 geo 404s |
| **Stage** | Expand/collapse + Escape; 2D/3D; elev scrub (mousemove + pointer); stay filters/sort/`#stay-` highlight; pager prev/next; GPX `download` href; rest-day A/B clean loads |
| **Planner** | Start/end selects (incl. start>end); chapter presets; GPX download event/status; map expand/collapse |
| **Join / Credits** | Copy email status; mailto; credits breadcrumb → Home |
| **History** | Multi-step Back/Forward across Home→Route→region→Stage→Next→Planner→Join→Credits; stage `?id=` + region `?region=` Back/Forward; On map→Open Stage→Back (Route still responsive); `#stay-` hash; rapid Back/Forward bursts (0 race errors, settled view) |

---

## 6. Implementation phases (execution order)

1. Land this plan; scaffold `src/app.ts` + router + empty views + SPA shells + `404.html` plugin.
2. Port chrome + Home/Join/Credits (no map complexity).
3. Port store + Route view (all bespoke controls) + quirk fixes.
4. Port Stage + Planner views.
5. Remove MPA page entries / pointerdown teardown; simplify map-registry.
6. Write + run full regression suite; fix until green.
7. Update `VERSIONS.md` → `v4.0.0`; open PR with screenshots + timings.

---

## 7. Self-critique iteration log

### Iteration 1 → 2: Shared immortal map vs view-scoped

**Critique:** A single immortal MapLibre instance sounded ideal for “instant” Route↔Planner, but Route’s `#map-layout` + RHS dock, Stage’s photo+map grid, Planner’s form+map, and Home’s lazy overview cannot share one container without major DOM surgery and visual risk.  
**Resolution:** View-scoped maps. Instantness comes from **no document reload** + cached JS module + post-gesture unmount, not from zero WebGL init. Accept short recreate; forbid mid-tap destroy.

### Iteration 2 → 3: Meta-redirect shims vs SPA shells

**Critique:** `location.replace('index.html#/route')` breaks bookmark parity for `stage.html?id=` and double-loads. Hash routing fights existing `#stay-` / `#history` hashes.  
**Resolution:** Keep real `.html` pathnames as History API routes; every legacy file is an identical SPA shell loading `src/app.ts`. Hashes stay for in-view targets only.

### Iteration 3 → 4: `pagehide` lifetime vs view AbortController

**Critique:** `armPageLifetime()` on `pagehide` is nearly meaningless in an SPA (page rarely hides). View fetches would leak across navigations.  
**Resolution:** Per-navigation `AbortController` passed as `ctx.signal`. Keep a document-level controller only for true pagehide/SW purge. Timed fetch merges view signal + timeout.

### Iteration 4 → 5: Soft-nav region destroy race

**Critique:** Even inside SPA, calling `map.remove()` when clicking `route.html?region=` while already on Route would recreate the whole Route view unnecessarily or race highlights.  
**Resolution:** Router treats **same-view query-only** changes as `update` not full remount where cheap: Route exposes `applyQuery(params)` for `region` / `stay` / `id` without tearing down the map. Full remount only when `viewId` changes.

### Iteration 5 → 6: Credits fragment & build

**Critique:** Credits HTML is build-injected into `credits.html` today; SPA credits view needs the fragment without a second HTML pipeline.  
**Resolution:** Build plugin writes `public/data/credits-list.fragment.html` (already) and credits view fetches it once (or plugin also emits `src/views/credits-fragment.html?raw`). Prefer fetch of static fragment for simplicity + cache in store.

### Iteration 6 → 7: Test migration risk

**Critique:** Existing `tests/qa-and-perf.spec.mjs` (~4k lines) assumes multi-page loads and SW/perf budgets. Blind rewrite could lose coverage.  
**Resolution:** Add `tests/spa-regression.spec.mjs` for SPA/bespoke/mobile-stress; adapt qa suite assertions that still apply (inert SW, no Google Fonts, image counts, axe where stable). CI runs both until qa is fully updated.

### Iteration 7 → 8: Rest-day IDs beyond A/B

**Critique:** Spec calls out A & B; IDs C–J are also rest days without geojson.  
**Resolution:** Generic `if (stage.rest) skip track fetch` covers all rest days; tests at least A & B plus one letter rest day on Stage view.

### Iteration 8 → 9: Credits CLS vs stage Slow4G budgets

**Critique:** Prerendering full chrome (header+footer) into every shell fixed desktop credits CLS (0.24→0.06) but pushed stage `readyMs` / stay cards over the 1500ms Slow4G+4×CPU budget (~1150→~1560).  
**Resolution:** Build-time prerender (1) view HTML into `#app-view` for all shells, (2) **header chrome only on `credits.html`**, (3) credits breadcrumb + fragment in the credits template. Footer stays runtime-injected (below fold). Abort in-flight map boots **before** DOM teardown; null-check map containers.

### Iteration 9 → 10: Cold stage Slow4G waterfall (CI flake)

**Critique:** CI (slightly slower than local) failed `Slow4G stage19/50 stay cards < 1500ms` at 1625–1698ms while local sat ~1.2–1.3s. Waterfall culprits: (1) ~100KB hero JPEG `preload` + `fetchPriority=high` competing with `app.js`/JSON; (2) `stage-images-bundle.json` (~50KB) and geojson kicked off before stay cards painted; (3) stages/stays fetched only after module parse.  
**Resolution:** Inline `<head>` `fetch()` bootstrap for `stages.json` + `stage-N.json` into `window.__vfEarly` (consumed by store/`getStages`); drop high-priority hero preload; defer image-bundle + geojson until after stay cards render; `Promise.all` stages+stays on the critical path. Target &lt;1100ms local stays so CI stays under 1500ms without relaxing the budget.

### Iteration 10 → 11: First Route → Planner hop under 4× CPU

**Critique:** SPA stress: first `route→planner hamburger ×1` hit 1102ms (budget 1000) while ×2…×8 all passed. Deferred `map.remove()` did not fix CI (still 1141ms).  
**Profile (4× CPU, stalled tiles):** hop wait for `#start-stage` was ~18ms; **hamburger toggle tap alone was ~407ms on ×1** vs ~70–240ms later. Cause: Route `requestIdleCallback(initMap)` fired as soon as the stage list painted and began parsing/booting MapLibre (~1MB) on the main thread, so the first nav gesture janked. ×2+ were warm. Secondary: Stays tap started `ensureStaysLoaded()` (parse **~444KB** `accommodations.json`) and/or MapLibre, blocking `stays toggle ×2`; Planner IO also cold-started MapLibre during rapid hops.  
**Resolution:** Defer Route **and** Planner auto map boot by a fixed **1600ms** settle (cancel on unmount). Wire 2D▾ tools UI without MapLibre (`map-tools-ui.ts`). Stays toggle only flips `aria-pressed` / `staysVisible` synchronously — markers apply after deferred boot. Eager map still for `?stay=`, On map, zoom/locate/tools/`pointerdown`. Hide route `map-loading` until boot starts (axe contrast).

### Iteration 11 → 12: Exhaustive interaction + history audit

**Critique:** Brendan asked for 100% interaction coverage including map expand/collapse, tools Escape/outside, locate GPS, elev scrub, and thorough Back/Forward. Gaps found in audit: (1) map tools panel ignored Escape/outside click; (2) region pills used `history.replaceState` so Back could not undo `?region=`; (3) rapid `popstate` could interleave `activate()`; (4) Stage 3D `fitToFeature` reset pitch to 0 after terrain enable; (5) Chart.js console.errored when elev canvas unmounted mid-import.  
**Resolution:** Close tools on Escape/outside + `destroy()` on unmount; region URL `pushState` for Back/Forward; serialize/coalesce router activations; re-`jumpTo` pitch after Stage 3D fit; guard `renderElevationChart` when canvas detached. Expanded `tests/spa-regression.spec.mjs` with exhaustive + history + mobile interaction suites.

---

## 8. Success criteria

- [x] `docs/SPA-REWRITE-PLAN.md` merged with iterations above
- [x] SPA navigations never full-document reload for in-app links
- [x] Fairphone-class failure mode eliminated (no pointerdown map destroy; no cross-document planner hop)
- [x] All bespoke controls preserved visually and functionally
- [x] `data/accommodations/stage-N.json` files untouched; still fetched on demand
- [x] Rest-day On map: 0 geojson 404s
- [x] Regions submenu on Route: 0 `getLayer` errors
- [x] `npm run build` + full regression: **100% pass**, 0 console/page errors, 0 same-origin 404s
- [x] `VERSIONS.md` records `v4.0.0`
- [ ] PR includes plan link, root cause, pass counts, mobile timings, screenshots
