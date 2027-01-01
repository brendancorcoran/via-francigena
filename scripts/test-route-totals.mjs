#!/usr/bin/env node
/**
 * Guard: marketing totals in stamped files match stages.json (no 1,105 / 686 drift).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeRouteTotals, rootDir } from "./lib/route-totals.mjs";

const root = rootDir();
const t = computeRouteTotals();
let failed = 0;

function check(name, cond, detail = "") {
  if (cond) console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

check("totalKm is finite and > 0", Number.isFinite(t.totalKm) && t.totalKm > 1000, String(t.totalKm));
check("walkingStages is 50", t.walkingStages === 50, String(t.walkingStages));
check("arrivalDays is 1", t.arrivalDays === 1, String(t.arrivalDays));
check("restDays is 9", t.restDays === 9, String(t.restDays));
check("totalDays is 60", t.totalDays === 60, String(t.totalDays));
check(
  "scheduleClause names arrival and 9 rest days",
  /an arrival day/.test(t.scheduleClause) &&
    /9 rest days/.test(t.scheduleClause) &&
    /50 walking stages/.test(t.scheduleClause) &&
    !/10 rest days/.test(t.scheduleClause),
  t.scheduleClause,
);

const credits = JSON.parse(readFileSync(join(root, "public/data/journey-credits.json"), "utf8"));
check(
  "journey-credits.totalKm matches stages",
  credits.stats?.totalKm === t.totalKm,
  `${credits.stats?.totalKm} vs ${t.totalKm}`,
);
check(
  "journey-credits.totalMiles matches stages",
  credits.stats?.totalMiles === t.totalMiles,
  `${credits.stats?.totalMiles} vs ${t.totalMiles}`,
);
check(
  "journey-credits rest/arrival counts",
  credits.stats?.restDays === t.restDays && credits.stats?.arrivalDays === t.arrivalDays,
  JSON.stringify({
    creditsRest: credits.stats?.restDays,
    creditsArrival: credits.stats?.arrivalDays,
  }),
);

const home = readFileSync(join(root, "src/views/templates/home.html"), "utf8");
check(`home map caption has ${t.kmApprox} km`, home.includes(`${t.kmApprox} km`));
check(`home tagline has ${t.kmRounded} km`, home.includes(`walking ${t.kmRounded} km to Rome`));
const letterBody = readFileSync(
  join(root, "src/views/templates/partials/fr-nicholas-letter-body.html"),
  "utf8",
);
check(
  `letter body (home + letter.html) has ${t.kmExact}`,
  letterBody.includes(`${t.kmExact} kilometres (${t.miles} miles)`),
);

const indexHtml = readFileSync(join(root, "index.html"), "utf8");
check(`index meta has ${t.kmExact} km`, indexHtml.includes(`${t.kmExact} km`));

const journeyHtml = readFileSync(join(root, "journey.html"), "utf8");
check(`journey meta has ${t.kmRounded} km`, journeyHtml.includes(`${t.kmRounded} km`));
check(
  "journey meta names arrival day and 9 rest days",
  /an arrival day/.test(journeyHtml) &&
    /9 rest days/.test(journeyHtml) &&
    !/10 rest days/.test(journeyHtml),
);

const og = readFileSync(join(root, "public/og-image.svg"), "utf8");
check(`og-image has ${t.kmExact} km`, og.includes(`${t.kmExact} km`));

const copy = JSON.parse(readFileSync(join(root, "src/data/journey-copy.json"), "utf8"));
check("journey-copy has ledeTemplate", Boolean(copy.opening?.ledeTemplate));
check(
  "journey-copy ledeTemplate uses ROUTE_KM and WALKING",
  String(copy.opening?.ledeTemplate || "").includes("{{ROUTE_KM}}") &&
    String(copy.opening?.ledeTemplate || "").includes("{{WALKING}}"),
);
check(
  `journey-copy lede has ${t.kmExact} km (${t.miles} miles)`,
  String(copy.opening?.lede || "").includes(`${t.kmExact} km (${t.miles} miles)`),
);
check(
  "journey-copy lede has arrival day and 9 rest days",
  /an arrival day/.test(String(copy.opening?.lede || "")) &&
    /9 rest days/.test(String(copy.opening?.lede || "")) &&
    !/10 rest days/.test(String(copy.opening?.lede || "")),
  String(copy.opening?.lede || ""),
);

const frag = readFileSync(join(root, "public/data/journey-content.fragment.html"), "utf8");
check(`journey fragment lede has ${t.kmExact}`, frag.includes(`${t.kmExact} km (${t.miles} miles)`));
check(
  "journey fragment day-A is Arrival not Rest day",
  /id="day-A"[^>]*>[\s\S]*?<strong>Arrival<\/strong>/.test(frag) &&
    !/id="day-A"[^>]*aria-label="Rest day"/.test(frag),
);
check(
  "journey fragment day-B remains Rest day",
  /id="day-B"[^>]*>[\s\S]*?<strong>Rest day<\/strong>/.test(frag),
);
check(
  "journey fragment close meta has arrival day and 9 rest days",
  /an arrival day/.test(frag) &&
    /9 rest days/.test(frag) &&
    !/10 rest days/.test(frag),
);

// Old brochure totals must not linger in marketing surfaces.
const ban = [
  join(root, "src/views/templates/home.html"),
  join(root, "index.html"),
  join(root, "journey.html"),
  join(root, "README.md"),
  join(root, "public/og-image.svg"),
  join(root, "src/data/journey-copy.json"),
];
for (const path of ban) {
  const text = readFileSync(path, "utf8");
  check(
    `${path.slice(root.length + 1)} has no 1,104.8 / 1,105 / 686-mile brochure totals`,
    !/1,?104\.8/.test(text) &&
      !/~1,105\b/.test(text) &&
      !/walking 1,105 km/.test(text) &&
      !/\(686 miles\)/.test(text) &&
      !/~686 miles/.test(text),
  );
}

if (failed) {
  console.error(`\n${failed} route-total check(s) failed`);
  process.exit(1);
}
console.log("\nAll route-total checks passed.");
