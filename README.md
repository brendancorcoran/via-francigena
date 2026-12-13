# Via Francigena 2027 — Aigle to Rome

Static, mobile-first pilgrimage website for the Friends of the Ordinariate of Our Lady of Walsingham walk from **Aigle to Rome**: **50 walking stages + 10 rest days**, **1,104.8 km (~686 miles)**, **29 May – 27 July 2027**.

No backend. Deploys to GitHub Pages.

## Features

- Real Via Francigena walking geometry from OpenStreetMap hiking relations (not straight lines)
- MapLibre route explorer with editorial + OpenTopoMap basemaps
- Per-stage GeoJSON tracks, elevation profiles, and GPX downloads
- Home letter, stage sheets (print-friendly), and joining info (email + WhatsApp)
- WCAG 2.1 AA-oriented UI (skip link, landmarks, ≥44px targets, AA contrast bronze)
- Content-shell runtime: no Service Worker, self-hosted fonts, timed data fetches, MapLibre destroyed on navigate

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

## Contact

- Email: [OLWViaFrancigena@proton.me](mailto:OLWViaFrancigena@proton.me)
- WhatsApp: invite link on the Join page
