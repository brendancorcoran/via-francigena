# Via Francigena 2027 — Aigle to Rome

Static, mobile-first pilgrimage website for the Friends of the Ordinariate of Our Lady of Walsingham walk from **Aigle to Rome**: **50 walking stages, an arrival day and 9 rest days**, **1,085.8 km (~675 miles)**, **29 May – 27 July 2027**.

No backend. Deploys to GitHub Pages.

## Features

- Real Via Francigena walking geometry from OpenStreetMap hiking relations (not straight lines)
- MapLibre route explorer with editorial + OpenTopoMap basemaps
- Per-stage GeoJSON tracks, elevation profiles, and GPX downloads
- Home letter, Join hub, Pray calendar, Follow-the-walk map, History, and stage sheets
- WCAG 2.1 AA-oriented UI (skip link, landmarks, ≥44px targets, AA contrast bronze)
- Content-shell runtime: no Service Worker, self-hosted fonts, timed data fetches, MapLibre destroyed on navigate

## Site config (sponsorship + contact)

Single source of truth: `src/lib/site-config.ts`

| Constant | Purpose |
| --- | --- |
| `SPONSOR_URL` | TotalGiving fundraising page (`https://www.totalgiving.co.uk/mypage/threescoreyearsandten`). Every Sponsor / give link (header, hero, footer, letter) reads this and opens in a new tab with `rel="noopener"`. |
| `CONTACT_EMAIL` | General pilgrimage contact used by Join and footer mailto CTAs (currently `OLWViaFrancigena@proton.me`). |
| `PRAYER_EMAIL` | Fr Nicholas’s private prayer-intention mailbox (`70prayers@gmail.com`) — Pray page and related CTAs only. |
| `WHATSAPP_URL` | WhatsApp invite for companions. |
| `EXTERNAL_LINK_CHECK_EXCLUDES` | Hosts that block bots (TotalGiving returns 403). Link checkers must skip these rather than fail CI. |

## Develop

```bash
npm install
npm run dev
```

## Build route geometry

Route GeoJSON/GPX is already committed under `public/data/`. To regenerate from an Overpass dump:

```bash
# expects /tmp/vf-route/vf_raw.json (see scripts/build-route.py header)
npm run fetch-route
```

OSM relations used (ODbL): Switzerland `124582`, Valle d'Aosta `2458709`, Piemonte `1471008`, Lombardia `2452848`, Emilia-Romagna `1471005`, Liguria `334891`, Toscana `12554842`, Lazio `6201614`. Elevation sampled via OpenTopoData SRTM30m at build time.

## Production build

```bash
npm run build
npm run preview
```

GitHub Pages: the workflow in `.github/workflows/deploy-pages.yml` builds with base `/` and deploys `dist/` on pushes to `main`. Live site: https://threescoreyearsandten.org/

## Live verification (real time — no virtual-time-budget)

Headless Chrome `--virtual-time-budget` is **not** a reliable map harness: it advances timers without waiting for the MapLibre GeoJSON worker. Use Playwright against **wall-clock** time instead:

```bash
# System Chrome (Brendan's box)
export VF_CHROME_PATH=/usr/bin/google-chrome
export VF_BASE_URL=https://threescoreyearsandten.org
export VF_OUT_DIR=/tmp/vf-verify-live

npm run verify:live
# equivalent:
# node scripts/verify-live.mjs https://threescoreyearsandten.org
```

The script loads `route.html` (All / `?region=aosta` / `?region=aosta&id=7`), `stage.html?id=6`, `planner.html?from=6&to=12`, and `follow.html` at **1440×1000** and **390×844** (iPhone UA, DPR 2). It waits for map idle, asserts the loading veil is gone, the canvas is non-blank with route pixels, slope colours at region zoom, crest `naturalWidth>0`, and no horizontal overflow; writes screenshots + a PASS/FAIL table under `VF_OUT_DIR` (default `/opt/cursor/artifacts/verify-live`).

## Contact

- Email: [OLWViaFrancigena@proton.me](mailto:OLWViaFrancigena@proton.me) (`CONTACT_EMAIL` in `src/lib/site-config.ts`)
- Prayer intentions: [70prayers@gmail.com](mailto:70prayers@gmail.com) (`PRAYER_EMAIL` — Fr Nicholas only)
- WhatsApp: invite link on the Join page (`WHATSAPP_URL`)
