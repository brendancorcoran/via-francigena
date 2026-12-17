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

const home = readFileSync(join(root, "src/views/templates/home.html"), "utf8");
check(`home map caption has ${t.kmApprox} km`, home.includes(`${t.kmApprox} km`));
check(`home tagline has ${t.kmRounded} km`, home.includes(`walking ${t.kmRounded} km to Rome`));
check(`home letter has ${t.kmExact}`, home.includes(`${t.kmExact} kilometres (${t.miles} miles)`));

const indexHtml = readFileSync(join(root, "index.html"), "utf8");
check(`index meta has ${t.kmExact} km`, indexHtml.includes(`${t.kmExact} km`));

const journeyHtml = readFileSync(join(root, "journey.html"), "utf8");
check(`journey meta has ${t.kmRounded} km`, journeyHtml.includes(`${t.kmRounded} km`));

const og = readFileSync(join(root, "public/og-image.svg"), "utf8");
check(`og-image has ${t.kmExact} km`, og.includes(`${t.kmExact} km`));

const copy = JSON.parse(readFileSync(join(root, "src/data/journey-copy.json"), "utf8"));
check("journey-copy has ledeTemplate", Boolean(copy.opening?.ledeTemplate));
check(
  `journey-copy lede has ${t.kmExact} km (${t.miles} miles)`,
  String(copy.opening?.lede || "").includes(`${t.kmExact} km (${t.miles} miles)`),
);

const frag = readFileSync(join(root, "public/data/journey-content.fragment.html"), "utf8");
check(`journey fragment lede has ${t.kmExact}`, frag.includes(`${t.kmExact} km (${t.miles} miles)`));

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
