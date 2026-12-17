#!/usr/bin/env node
/**
 * Unit checks for stay classification + card sanitization.
 */
import {
  EXPECTED_REST_STAY_SOURCE,
  extractStars,
  formatSleepsLabel,
  formatStarLabel,
  improveStay,
  inferStayCategory,
  looksLikeRawKv,
  normalizeSheetCategory,
  parseBedsCapacity,
  sanitizeCostNote,
  sanitizeStayNotes,
  stayHasCoords,
  staySourceStageId,
  stripBedCountPhrases,
  textHasBedCount,
  titleCaseName,
} from "./lib/stay-quality.mjs";
import { loadStages } from "./lib/accommodations-sheet.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let failed = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

check(
  "Hostellerie is hotel, not hostel (no substring 'host')",
  inferStayCategory({ name: "Hostellerie du Cheval Blanc", category: "hostel", notes: "stars: 4" }) ===
    "hotel",
);
check(
  "accented Hôtellerie is hotel",
  inferStayCategory({ name: "Hôtellerie Franciscaine", category: "hostel" }) === "hotel",
);
check(
  "Hotel Le Verger is hotel",
  inferStayCategory({ name: "Hotel Le Verger", category: "hostel" }) === "hotel",
);
check(
  "Auberge de Jeunesse stays hostel",
  inferStayCategory({ name: "Auberge de Jeunesse Montreux", category: "hostel" }) === "hostel",
);
check(
  "Ostello del Canoa stays hostel",
  inferStayCategory({ name: "Ostello del Canoa", category: "hostel" }) === "hostel",
);
check(
  "B&B Ostello della Gioventù stays hostel (youth hostel wins)",
  inferStayCategory({ name: 'B&B Ostello della Gioventù "Il Casello"', category: "hostel" }) ===
    "hostel",
);
check(
  "Case Appartamenti Vacanze is apartment",
  inferStayCategory({ name: "Case Appartamenti Vacanze Da Cien", category: "hostel" }) ===
    "apartment",
);
check(
  "Agriturismo Costa d'Orsola is agriturismo not hotel",
  inferStayCategory({ name: "Agriturismo Costa d'Orsola", category: "hotel" }) === "agriturismo",
);
check(
  "Azienda Agricola is agriturismo not hostel",
  inferStayCategory({
    name: "Azienda Agricola Biologico Nico",
    category: "hostel",
    notes: "Organic farm stay (agriturismo)",
  }) === "agriturismo",
);
check(
  "stars: 4 + hostel name without ostello → hotel",
  inferStayCategory({ name: "Relais du Foyer", category: "hostel", notes: "stars: 4" }) === "hotel",
);
check(
  "HOSTEL alias normalizes",
  normalizeSheetCategory("HOSTEL") === "hostel" && normalizeSheetCategory("Camping") === "campsite",
);
check("extractStars from 'stars: 4'", extractStars("stars: 4") === 4);
check("formatStarLabel 4", formatStarLabel(4) === "★★★★☆ 4-star");
check("looksLikeRawKv stars", looksLikeRawKv("stars: 4") === true);
check("sanitize strips stars kv", sanitizeStayNotes("stars: 4") === "");
check("sanitize keeps real notes", sanitizeStayNotes("Book ahead; Donation-based") === "Book ahead; Donation-based");
check("sanitize drops High leftover", sanitizeStayNotes("High") === "");
check(
  "titleCase ALL CAPS Italian name",
  titleCaseName("CASA DEI FICHI") === "Casa dei Fichi",
);
check(
  "albergo website reclassifies hostel",
  inferStayCategory({
    name: "da Benedetta",
    category: "hostel",
    website: "https://www.albergodabenedetta.it/",
  }) === "hotel",
);
check(
  "genuine hostel not flipped by 'host' in Hostellerie-free name",
  inferStayCategory({ name: "Lucca Hostel & Rooms", category: "hostel" }) === "hostel",
);
check(
  "B&B Il Monastero stays B&B (not religious)",
  inferStayCategory({ name: "B&B Il Monastero del Lago", category: "guesthouse_bnb" }) ===
    "guesthouse_bnb",
);
check(
  "Casa per ferie is religious",
  inferStayCategory({ name: "Casa per Ferie San Francesco", category: "hostel" }) === "religious",
);

check("stayHasCoords true", stayHasCoords({ lat: 43.84, lon: 10.5 }) === true);
check("stayHasCoords false for null", stayHasCoords({ lat: null, lon: 10.5 }) === false);

const stages = loadStages(join(dirname(fileURLToPath(import.meta.url)), ".."));
for (const [restId, expected] of Object.entries(EXPECTED_REST_STAY_SOURCE)) {
  const stage = stages.find((s) => String(s.id) === restId);
  check(
    `staySourceStageId(${restId}) → ${expected}`,
    Boolean(stage) && staySourceStageId(stage, stages) === expected,
    stage ? staySourceStageId(stage, stages) : "missing stage",
  );
}
check(
  "staySourceStageId walking day is itself",
  staySourceStageId({ id: "32", rest: false }, stages) === "32",
);
const pinned = improveStay(
  { id: "vf-116", name: "Agriturismo Pescarolo Molino Miradolo", category: "agriturismo", lat: null, lon: null },
  {
    overrides: {
      "vf-116": { lat: 45.2825888, lon: 8.5920972, osm_url: "https://www.openstreetmap.org/node/8261913389" },
    },
  },
);
check(
  "vf-116 override pins Cascina Miradolo over a blank sheet",
  pinned.lat === 45.2825888 &&
    pinned.lon === 8.5920972 &&
    pinned.osm_url.endsWith("/node/8261913389"),
);

check("formatSleepsLabel 10", formatSleepsLabel("10") === "Sleeps 10");
check("formatSleepsLabel blank when unknown", formatSleepsLabel("") === "");
check("formatSleepsLabel blank when ?", formatSleepsLabel("?") === "");
check("parseBedsCapacity sums 4 + 1", parseBedsCapacity("4 + 1") === "5");
{
  const stripped = stripBedCountPhrases("Municipal Hostel, 8 beds. Possibility of using the kitchen");
  check(
    "stripBedCountPhrases removes Municipal Hostel, 8 beds",
    !textHasBedCount(stripped) && /Municipal Hostel/i.test(stripped) && /Possibility of using the kitchen/i.test(stripped),
  );
}
check(
  "stripBedCountPhrases removes N° Beds: 21",
  !textHasBedCount(stripBedCountPhrases("N° Beds: 21 Free Wi-Fi")),
);
check(
  "stripBedCountPhrases keeps bedrooms / rooms",
  /2 bedrooms/.test(stripBedCountPhrases("2 bedrooms with private bathrooms")) &&
    /30 rooms/.test(stripBedCountPhrases("30 rooms (22 with private bathroom)")),
);
check(
  "sanitizeStayNotes strips 10 places total",
  !textHasBedCount(sanitizeStayNotes("10 places total")) &&
    sanitizeStayNotes("10 places total") === "",
);
check(
  "sanitizeCostNote strips N° Beds from price line",
  !textHasBedCount(
    sanitizeCostNote("N° Beds: 8. Price per night: Visit the following link: https://example.com"),
  ),
);
check(
  "vf-024 override forces Sleeps 10 capacity",
  improveStay(
    {
      id: "vf-024",
      name: "Gîte Accueil St-Bernard",
      beds: "2",
      notes: "10 places total",
      category: "hostel",
    },
    { overrides: { "vf-024": { beds: "10" } } },
  ).beds === "10",
);
check(
  "explicit blank beds override is not refilled from notes",
  improveStay(
    {
      id: "vf-107",
      name: "Hospitale Sancti Eusebi",
      beds: "23",
      notes: "25 beds",
      category: "pilgrim_hostel",
    },
    { overrides: { "vf-107": { beds: "" } } },
  ).beds === "",
);
check(
  "mobile_phone override survives improveStay (nightly sync path)",
  improveStay(
    {
      id: "vf-100",
      name: "Ostello Amici",
      category: "pilgrim_hostel",
      mobile_phone: "388.6333865",
      beds: "25",
    },
    { overrides: { "vf-100": { mobile_phone: "+39 388 6333865", beds: "25" } } },
  ).mobile_phone === "+39 388 6333865",
);
check(
  "website https override survives improveStay",
  improveStay(
    {
      id: "vf-222",
      name: "Cavalieri del Tau",
      category: "hotel",
      website: "http://www.cavalierideltau.it/",
    },
    { overrides: { "vf-222": { website: "https://www.cavalierideltau.it/" } } },
  ).website === "https://www.cavalierideltau.it/",
);
check(
  "textHasBedCount ignores bedrooms",
  textHasBedCount("2 bedrooms with private bathrooms") === false,
);
check(
  "textHasBedCount catches 8 beds",
  textHasBedCount("Municipal Hostel, 8 beds") === true,
);
check(
  "textHasBedCount ignores bed-type layout",
  textHasBedCount("1 double bed") === false &&
    textHasBedCount("2 single beds") === false &&
    textHasBedCount("sofa bed") === false &&
    textHasBedCount("a 5-bed room") === false &&
    textHasBedCount("extra bed €15") === false,
);
{
  const keep = [
    "1 double bed",
    "1 single bed",
    "2 single beds",
    "double bed or 2 twin beds",
    "a double bed and a single bed",
    "sofa bed",
    "bunk beds",
    "a 5-bed room",
    "2 bedrooms",
    "1 bedroom",
    "extra bed €15",
  ];
  const keepOk = keep.every((s) => {
    const out = sanitizeStayNotes(s);
    return out === s || out.includes(s) || (s === "a 5-bed room" && /5-bed room/i.test(out));
  });
  check("sanitize keeps bed-type / room-layout phrases", keepOk, keep.map((s) => `${s}=>${sanitizeStayNotes(s)}`).join(" | "));
}
{
  const remove = [
    ["No. of beds available 3", ""],
    ["Number of beds: 4", ""],
    ["20 beds", ""],
    ["16 dormitory beds", ""],
    ["beds: 12", ""],
    ["12 posti letto", ""],
    ["posti letto: 8", ""],
    ["8 lits", ""],
    ["dortoir de 10 lits", ""],
    ["sleeps 6", ""],
    ["sleeps up to 10", ""],
    ["capacity 20", ""],
    ["N° Beds: 8", ""],
    ["No. of places available: 16", ""],
    ["Max 6 people", ""],
    ["peut accueillir jusqu'à 6 personnes", ""],
  ];
  const bad = remove.filter(([s]) => textHasBedCount(sanitizeStayNotes(s)) || /beds?\s*[:=]?\s*\d+|posti letto|dormitory beds|sleeps?\s+\d+|capacity\s+\d+|max\s+\d+\s+people|accueillir/i.test(sanitizeStayNotes(s)));
  check(
    "sanitize removes total-capacity phrases (EN/IT/FR)",
    bad.length === 0,
    bad.map(([s]) => `${s}=>${sanitizeStayNotes(s)}`).join(" | "),
  );
}
check(
  "stripBedCountPhrases removes No. of beds available N",
  sanitizeStayNotes("No. of beds available 3 Washing machine Wifi") === "Washing machine Wifi" &&
    !textHasBedCount(sanitizeStayNotes("No. of beds available 3 Washing machine Wifi")),
);
check(
  "layout sentence keeps beds after capacity strip",
  /1 double bed/.test(
    sanitizeStayNotes(
      "1 bedroom with 1 double bed, 1 single bed, 1 kitchen, 1 bathroom with shower",
    ),
  ) &&
    /1 single bed/.test(
      sanitizeStayNotes(
        "1 bedroom with 1 double bed, 1 single bed, 1 kitchen, 1 bathroom with shower",
      ),
    ) &&
    !/with;/.test(
      sanitizeStayNotes(
        "1 bedroom with 1 double bed, 1 single bed, 1 kitchen, 1 bathroom with shower",
      ),
    ),
);
check(
  "each with layout does not leave with: and",
  /1 double bed/.test(
    sanitizeStayNotes("2 rooms, each with: 1 double bed and 1 single bed Breakfast included"),
  ) &&
    !/with:\s*and/i.test(
      sanitizeStayNotes("2 rooms, each with: 1 double bed and 1 single bed Breakfast included"),
    ),
);
check(
  "stripBedCountPhrases removes Sleeps up to N and trailing places",
  sanitizeStayNotes("Sleeps up to 10, washing machine") === "washing machine" &&
    sanitizeStayNotes("No. of beds available 4 places Enclosed bike parking") ===
      "Enclosed bike parking",
);

if (failed) {
  console.error(`\n${failed} stay-quality unit test(s) failed`);
  process.exit(1);
}
console.log("\nAll stay-quality unit tests passed");
