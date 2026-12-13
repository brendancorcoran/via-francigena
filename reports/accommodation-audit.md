# Accommodation quality audit

Audited **520** published stays on 2026-12-13.

## Source of truth

The live list is the Google Sheet **Via Francigena 2027 — Accommodations** (`1zjeQ-rusB463vkiwAHdm4z_nbd-mpT-Vd16an5e2vbY`), synced nightly at 04:00 UTC by `.github/workflows/sync-accommodations.yml`.

| File | Role |
| --- | --- |
| Google Sheet | **Source of truth** for organisers. This PR cannot write to it. |
| `data/accommodations-sheet.csv` | Last export / import snapshot (27-column sheet schema). |
| `data/accommodation-overrides.json` | Per-id overrides applied on every sync (survives a stale sheet). |
| `src/data/accommodations.json` | Full generated editor copy (audit fields kept). |
| `public/data/accommodations.json` | Slim runtime copy fetched by the site. |
| `public/data/accommodations/stage-*.json` | Per-stage sheets — never merged. |

Classification, star extraction, and note sanitization run inside `applySheetRowToStay` on **every** nightly sync. Sheet rows that still say `hostel` for Hostellerie du Cheval Blanc are reclassified to `hotel` from the name + stars, so these fixes are **not** overwritten. Pasting `reports/accommodation-audit.csv` into the sheet is still recommended so the spreadsheet matches the site.

## Issues found (before fixes)

| Category | Count |
| --- | ---: |
| type_classification | 32 |
| raw_stars | 28 |
| capitalisation | 9 |
| raw_field_leak | 3 |
| **Total** | **72** |

## Remaining after automated fixes

Blocking classes are clean. Advisory items (near-duplicate names across towns, missing coords) are listed below if any remain.

## Highest-impact corrections

- **Hotel Du Nord** (stage A, `vf-003`) · notes: `High` → `` — Leftover qualitative rating, not a guest-facing note
- **Hôtellerie Franciscaine** (stage 1, `vf-012`) · notes: `High` → `` — Leftover qualitative rating, not a guest-facing note
- **Auberge de Jeunesse Martigny** (stage 2, `vf-016`) · notes: `High` → `` — Leftover qualitative rating, not a guest-facing note
- **Hôtel Borsari** (stage 2, `vf-019`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Hostellerie du Cheval Blanc** (stage 7, `vf-052`) · category: `hostel` → `hotel` — Hostellerie is a hotel; 'host' substring must not map to hostel
- **Hostellerie du Cheval Blanc** (stage 7, `vf-052`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Case Appartamenti Vacanze Da Cien** (stage 7, `vf-053`) · category: `hostel` → `apartment` — Name/stars/website imply apartment
- **Hotel Le Verger** (stage 8, `vf-060`) · category: `hostel` → `hotel` — Name/stars/website imply hotel
- **Relais du Foyer** (stage 8, `vf-065`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **3T Boutique Hotel** (stage 11, `vf-089`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Albergo Luca** (stage 11, `vf-091`) · notes: `stars: 2` → `` — Raw 'stars: 2' should render as a 2-star rating
- **Casa per ferie La steiva** (stage 12, `vf-093`) · category: `hostel` → `religious` — Name/stars/website imply religious
- **La Barletta** (stage 13, `vf-102`) · notes: `stars: 2` → `` — Raw 'stars: 2' should render as a 2-star rating
- **Hotel Ristorante Vittoria** (stage 13, `vf-105`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Hotel Ristorante San Massimo** (stage 13, `vf-106`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Casabona 1910** (stage 14, `vf-109`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Minardi Apartments** (stage 14, `vf-111`) · category: `guesthouse_bnb` → `apartment` — Name/stars/website imply apartment
- **Appartamento Galileo Ferraris** (stage 14, `vf-112`) · category: `guesthouse_bnb` → `apartment` — Name/stars/website imply apartment
- **Vercelli Palace Hotel** (stage 14, `vf-113`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Hotel Il Giardinetto** (stage 14, `vf-114`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Agriturismo Pescarolo Molino Miradolo** (stage 15, `vf-116`) · category: `guesthouse_bnb` → `agriturismo` — Name/stars/website imply agriturismo
- **Hotel Aurora** (stage 18, `vf-131`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Hotel Moderno** (stage 18, `vf-132`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Agriturismo San Bruno** (stage 20, `vf-141`) · category: `guesthouse_bnb` → `agriturismo` — Name/stars/website imply agriturismo
- **B&B Caminata 415** (stage 22, `vf-156`) · category: `hotel` → `guesthouse_bnb` — Name/stars/website imply guesthouse_bnb
- **Albergo San Donnino** (stage 23, `vf-161`) · notes: `stars: 2` → `` — Raw 'stars: 2' should render as a 2-star rating
- **Hotel Cavalieri** (stage 24, `vf-165`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Hotel Napoleon** (stage 27, `vf-177`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Agriturismo Costa d'Orsola** (stage 27, `vf-178`) · category: `hotel` → `agriturismo` — Name/stars/website imply agriturismo
- **Hotel al Sant'Andrea** (stage 29, `vf-192`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Azienda Agricola Biologico Nico** (stage 31, `vf-202`) · category: `hostel` → `agriturismo` — Name/stars/website imply agriturismo
- **Hotel Other Dimension Escape Comics** (stage 33, `vf-223`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Hotel Le Cerbaie** (stage 33, `vf-224`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Hotel San Miniato** (stage 34, `vf-232`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Albergo Cisterna** (stage 36, `vf-247`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Hotel Monteriggioni** (stage 37, `vf-256`) · notes: `stars: 4` → `` — Raw 'stars: 4' should render as a 4-star rating
- **Casa per Ferie San Francesco** (stage 38, `vf-260`) · category: `hostel` → `religious` — Name/stars/website imply religious
- **Hotel Italia** (stage 38, `vf-263`) · notes: `stars: 3` → `` — Raw 'stars: 3' should render as a 3-star rating
- **Agriturismo Cantagalli** (stage 40, `vf-276`) · category: `guesthouse_bnb` → `agriturismo` — Name/stars/website imply agriturismo
- **Agriturismo Le Querciole** (stage 40, `vf-277`) · category: `guesthouse_bnb` → `agriturismo` — Name/stars/website imply agriturismo

Full list (72 rows): `reports/accommodation-audit.csv`.

Triggering example — **Hostellerie du Cheval Blanc**, Aosta, Via Clavalité 20 (`vf-052`, stage 7):

| Field | Before | After | Evidence |
| --- | --- | --- | --- |
| category | `hostel` | `hotel` | Word-boundary classification: *Hostellerie* ≠ hostel. Booking.com property page is a 4-star hotel: https://www.booking.com/hotel/it/hostellerie-du-cheval-blanc.html (HTTP 202). |
| notes | `stars: 4` | (empty; `stars: 4` JSON field) | Card now shows `★★★★☆ 4-star`, not a raw key/value. |

## Rest-day map vs list (Lucca and A–J)

**Rest day G — Lucca** (between Stage 32 Camaiore–Lucca and Stage 33 Lucca–Altopascio) showed a **B** pin for Piccolo Hotel Puccini (`vf-216`) while the list said **All (0)** / “No stays in this category for this stage yet.”

Cause: the list loaded `stage-G.json` (there is no such sheet, so `[]`). The map then added overnight stays from the previous walking stage within 250 m of the rest-day pin — a second, map-only source. “View details ↓” hashed to `#stay-vf-216` with no card to scroll to.

Fix: rest-day pages B–J list the inbound walking stage that ends in that town (G → 32, B → 7, …). Arrival A keeps `stage-A.json`. Walking-day maps no longer inject previous-stage start-town pins. List and map always use the same stay array. CI (`validate:accommodations`) asserts pin count == list count for every stage and rest day A–J.

## Advisory (not auto-changed)

These are real, but they are **not** the same class of error as Hostellerie-as-hostel. They stay in the data with a note for organisers:

| Topic | What we found |
| --- | --- |
| Coordinates | `vf-116` Agriturismo Pescarolo Molino Miradolo (Robbio, stage 15) had no lat/lon. Nominatim had no hit for the street address. Pinned to OpenStreetMap node [8261913389](https://www.openstreetmap.org/node/8261913389) “Cascina Miradolo” (45.2825888, 8.5920972), the isolated dwelling on Via Circonvallazione that matches the published directory coordinates for this agriturismo (~20 m). Stored in `data/accommodation-overrides.json` so a blank sheet cell cannot drop the pin. |
| Shared names, different places | Several *Casa del Pellegrino* / *Ospitale del Pellegrino* / *Hotel Italia* rows are **different buildings** in different towns (Garlasco vs Proceno vs Acquapendente; Grand-Saint-Bernard vs Siena). Not duplicates. |
| Nearby pins | Hospice du Grand-Saint-Bernard (`vf-352`) and Auberge de l’Hospice (`vf-039`) sit ~15 m apart — two official properties on the pass, both kept. |
| Dead-link crawl | Optional `npm run audit:accommodations` (network). CI validation is hermetic: it fails on malformed URLs, not on transient HTTP. Cheval Blanc Booking.com and Hotel Le Verger’s website responded 202/200 in this audit. |
| Distances | No negative or >50 km trail distances. No stay outside the Switzerland/Italy corridor. Stage assignment matches `stages.json` ids. |

## What still needs a sheet edit

**Yes.** Paste `data/accommodations-sheet.csv` (or the category/notes/name columns from `reports/accommodation-audit.csv`) back into the Google Sheet so organisers see the same values. Until that paste, nightly sync **still applies the same classification and sanitization in code**, so the live site will not regress to `HOSTEL` + `stars: 4`.

This agent cannot write to the Google Sheet.

