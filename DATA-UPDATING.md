# Updating accommodation data

The live stay list is maintained as a spreadsheet-friendly CSV, then synced to JSON for the site.

## Files

| File | Purpose |
| --- | --- |
| `src/data/accommodations.csv` | **Edit this** in Excel or Google Sheets |
| `src/data/accommodations.json` | Generated for the website (do not hand-edit unless you know why) |
| `public/data/accommodations.csv` | Downloadable copy served with the site |
| `public/data/accommodations.json` | Runtime copy fetched by Stage Detail / Route Map |

Photo gallery data lives in `src/data/stage-images-bundle.json` (and `public/data/`).

## Edit in Google Sheets / Excel

1. Open `src/data/accommodations.csv` (or download it from the built site: `/data/accommodations.csv`).
2. Add or edit rows. Keep the header row unchanged.
3. Useful columns:
   - `stage_ids` — stage id(s), pipe- or comma-separated (e.g. `5` or `38|39`)
   - `category` — one of: `pilgrim_hostel`, `religious`, `hostel`, `alpine_hut`, `guesthouse_bnb`, `hotel`, `campsite`
   - `lat` / `lon` — decimal degrees (leave blank if unknown; those stays won’t appear on the map layer)
   - `distance_from_trail_m` — metres from the OSM Via Francigena line (`0` = on route)
   - `phone`, `mobile_phone`, `whatsapp`, `email`, `website`
   - `booking_search_url` — Booking.com search link
   - `cost_note`, `beds`, `opening_hours`, `notes`
   - `last_checked` — ISO date `YYYY-MM-DD` (e.g. `2026-12-12`)
4. Export / save as CSV (UTF-8) back to `src/data/accommodations.csv`.

## Sync after editing

```bash
npm run sync:accommodations
```

This regenerates `src/data/accommodations.json` and copies both CSV + JSON into `public/data/`.

Then rebuild / preview:

```bash
npm run build
npm run preview
```

## Tips

- Prefer updating `whatsapp` only when confirmed; otherwise leave it blank and put the mobile in `mobile_phone` — the UI will offer **Try WhatsApp** with a clear note.
- Never invent coordinates. If a stay isn’t geocoded yet, leave `lat`/`lon` empty.
- Keep `id` values unique (`vf-001`, `vf-002`, …).
