# Updating accommodation data

The live stay list is maintained in the Google Sheet **Via Francigena 2027 — Accommodations**
(ID `1zjeQ-rusB463vkiwAHdm4z_nbd-mpT-Vd16an5e2vbY`). A nightly workflow at 04:00 UTC
publishes that sheet to the site.

Do **not** hand-edit `public/data/accommodations.json` — the next sheet sync will overwrite it.

## Source of truth vs generated files

| File | Role |
| --- | --- |
| Google Sheet | **Source of truth** for organisers |
| `data/accommodations-sheet.csv` | Sheet import/export snapshot (27 columns). Use this to paste back into the sheet. |
| `data/accommodation-overrides.json` | Per-id overrides applied on every sync (coords, stubborn field fixes). Survives a stale sheet. |
| `src/data/accommodations.json` | Full generated copy (audit fields kept). Do not hand-edit. |
| `src/data/accommodations.csv` | Generated mirror of the JSON. |
| `public/data/accommodations.json` | Slim runtime copy the Stage / Route views fetch. |
| `public/data/accommodations/stage-*.json` | Per-stage sheets (walking days 1–50 and Arrival A). Rest days B–J reuse the inbound walking stage’s sheet at runtime — do not add `stage-G.json` copies. These stay separate — never merge stages. |
| `public/data/accommodations.csv` | Downloadable copy served with the site. |

Photo gallery data lives in `src/data/stage-images-bundle.json` (and `public/data/`).

## Edit in Google Sheets

1. Edit the published sheet (or start from `data/accommodations-sheet.csv`).
2. Keep the header row unchanged.
3. Useful columns:
   - `publish` — `Yes` / `No`
   - `stage` — stage id (`1`–`50` or `A`–`J`)
   - `category` — `pilgrim_hostel`, `religious`, `hostel`, `alpine_hut`, `guesthouse_bnb`, `hotel`, `agriturismo`, `apartment`, `campsite` (aliases like `HOSTEL` / `Camping` are normalised on sync)
   - `lat` / `lon` — decimal degrees (leave blank if unknown; those stays won’t appear on the map layer)
   - `beds` — person capacity (beds + mattresses/places). Shown as **Sleeps N**; leave blank when unknown. Free-text bed counts in `notes` / `price_tier` are stripped on sync so they do not appear on cards.
   - `price_tier` — shown on the card as Cost
   - `open_season` — shown as Hours
   - `booking_url` — Booking.com **property** page (`/hotel/…`), not a search URL
   - `last_checked` — ISO date `YYYY-MM-DD`
4. Sync:

```bash
npm run sync:accommodations -- --file data/accommodations-sheet.csv --no-geocode
```

Or, with the published CSV URL:

```bash
npm run sync:accommodations -- --url "$ACCOMMODATIONS_SHEET_CSV_URL" --no-geocode
```

Sync always re-runs classification (so “Hostellerie” is never tagged hostel because of the substring “host”), extracts star ratings from notes, and strips raw `key: value` leaks from cards.

Then rebuild / preview:

```bash
npm run build
npm run preview
```

## Quality checks

```bash
npm run test:stay-quality
npm run validate:accommodations
```

`validate:accommodations` is part of `npm test` and PR CI. It fails on bad type tags, raw `stars: N` notes, nullish display fields, out-of-corridor coordinates, malformed URLs, any stay without lat/lon, and map-pin vs stay-list count mismatches (every walking stage, Arrival A, and rest days B–J). Rest days B–J have no `stage-B.json` files; they list the inbound walking stage that ends in that town (Lucca rest day G uses stage 32). Arrival A keeps its own sheet and is labelled Arrival (not a rest day) in site copy. `vf-116` (Agriturismo Pescarolo, Robbio) is pinned from OpenStreetMap node 8261913389 via `data/accommodation-overrides.json`.

## Tips

- Prefer updating `whatsapp` only when confirmed; otherwise leave it blank and put the mobile in `mobile_phone` — the UI will offer **Try WhatsApp** with a clear note.
- Never invent coordinates. If a stay isn’t geocoded yet, leave `lat`/`lon` empty, or add them in `data/accommodation-overrides.json`.
- Keep `id` values unique (`vf-001`, `vf-002`, …).
- Star ratings belong in the `stars` JSON field (filled from `stars: 4` notes). Cards show `★★★★☆ 4-star`, never the raw key.
