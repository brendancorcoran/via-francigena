#!/usr/bin/env node
/**
 * Stamp every static marketing total from stages.json (via route-totals).
 * Run from prebuild after stages.json is final; also safe to run alone.
 *
 * Tokens (journey-copy): {{ROUTE_KM}} {{ROUTE_MILES}} {{ROUTE_KM_ROUNDED}} {{WALKING}} {{SCHEDULE_CLAUSE}}
 * Fallback numbers in HTML/SVG/README are rewritten by regex so first paint matches.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeRouteTotals, rootDir } from "./lib/route-totals.mjs";

const root = rootDir();
const t = computeRouteTotals();

function write(path, next, label) {
  const prev = readFileSync(path, "utf8");
  if (prev === next) {
    console.log(`unchanged  ${label}`);
    return false;
  }
  writeFileSync(path, next);
  console.log(`stamped    ${label} → ${t.kmExact} km / ${t.miles} mi (≈${t.kmRounded})`);
  return true;
}

// --- journey-copy lede (placeholders or prior numbers) ---
{
  const path = join(root, "src/data/journey-copy.json");
  const copy = JSON.parse(readFileSync(path, "utf8"));
  // Keep placeholders in a sibling field so the next stamp/generate cycle can re-expand cleanly.
  copy.opening.ledeTemplate =
    "Fr Nicholas Leviseur is walking from Aigle to Rome from 29 May to 27 July 2027. The route is {{ROUTE_KM}} km ({{ROUTE_MILES}} miles), in {{WALKING}} walking stages across 8 regions. There are also an arrival day and 9 rest days.";
  let lede = String(copy.opening.ledeTemplate)
    .replaceAll("{{ROUTE_KM}}", t.kmExact)
    .replaceAll("{{ROUTE_MILES}}", t.miles)
    .replaceAll("{{ROUTE_KM_ROUNDED}}", t.kmRounded)
    .replaceAll("{{WALKING}}", String(t.walkingStages))
    .replaceAll("{{SCHEDULE_CLAUSE}}", t.scheduleClause);
  // If a prior expanded lede drifted, force the distance clause.
  lede = lede.replace(
    /The route is [0-9][0-9,]*(?:\.[0-9]+)? km \([0-9][0-9,]* miles\)/,
    `The route is ${t.kmExact} km (${t.miles} miles)`,
  );
  copy.opening.lede = lede;
  write(path, `${JSON.stringify(copy, null, 2)}\n`, "src/data/journey-copy.json");
}

// --- home hero / letter fallbacks ---
{
  const path = join(root, "src/views/templates/home.html");
  let html = readFileSync(path, "utf8");
  html = html.replace(
    /Fr Nicholas Leviseur is walking [0-9][0-9,]*(?:\.[0-9]+)? km to Rome/,
    `Fr Nicholas Leviseur is walking ${t.kmRounded} km to Rome`,
  );
  html = html.replace(
    /aria-label="The Route: about [0-9][0-9,]*(?:\.[0-9]+)? km in \d+ stages from Aigle to Rome"/,
    `aria-label="The Route: about ${t.kmRounded} km in ${t.walkingStages} stages from Aigle to Rome"`,
  );
  html = html.replace(
    /(<span class="home-hero__map-caption">)~[0-9][0-9,]*(?:\.[0-9]+)? km · \d+ stages(<\/span>)/,
    `$1${t.kmApprox} km · ${t.walkingStages} stages$2`,
  );
  html = html.replace(
    /(<strong id="stat-km">)[0-9][0-9,]*(?:\.[0-9]+)?(<\/strong>)/,
    `$1${t.kmExact}$2`,
  );
  html = html.replace(
    /(<strong id="stat-miles">)[0-9][0-9,]*(?:<\/strong>)/,
    `<strong id="stat-miles">${t.miles}</strong>`,
  );
  html = html.replace(
    /(<strong id="stat-rest">)\d+(<\/strong>)/,
    `$1${t.restDays}$2`,
  );
  write(path, html, "src/views/templates/home.html");
}

// --- letter page distance fallback ---
{
  const path = join(root, "src/views/templates/letter.html");
  if (existsSync(path)) {
    let html = readFileSync(path, "utf8");
    html = html.replace(
      /(<strong id="letter-distance">)[0-9][0-9,]*(?:\.[0-9]+)? kilometres \([0-9][0-9,]* miles\)(<\/strong>)/,
      `$1${t.kmExact} kilometres (${t.miles} miles)$2`,
    );
    write(path, html, "src/views/templates/letter.html");
  }
}

// --- index + journey meta descriptions ---
{
  const path = join(root, "index.html");
  let html = readFileSync(path, "utf8");
  const arrivalPart =
    t.arrivalDays === 1 ? "an arrival day" : `${t.arrivalDays} arrival days`;
  html = html.replace(
    /content="Walk the Via Francigena from Aigle to Rome: [^"]+"/,
    `content="Walk the Via Francigena from Aigle to Rome: ${t.kmExact} km across ${t.walkingStages} walking stages, ${arrivalPart} and ${t.restDays} rest days, 29 May – 27 July 2027."`,
  );
  write(path, html, "index.html");
}
{
  const path = join(root, "journey.html");
  let html = readFileSync(path, "utf8");
  const arrivalPart =
    t.arrivalDays === 1 ? "an arrival day" : `${t.arrivalDays} arrival days`;
  html = html.replace(
    /content="The Via Francigena from Aigle to Rome: [^"]+"/,
    `content="The Via Francigena from Aigle to Rome: ${t.kmRounded} km, 8 regions, ${t.walkingStages} walking stages, ${arrivalPart} and ${t.restDays} rest days."`,
  );
  write(path, html, "journey.html");
}

// --- OG image ---
{
  const path = join(root, "public/og-image.svg");
  let svg = readFileSync(path, "utf8");
  svg = svg.replace(
    /Aigle → Rome · [0-9][0-9,]*(?:\.[0-9]+)? km · \d+ stages/,
    `Aigle → Rome · ${t.kmExact} km · ${t.walkingStages} stages`,
  );
  write(path, svg, "public/og-image.svg");
}

// --- README ---
{
  const path = join(root, "README.md");
  let md = readFileSync(path, "utf8");
  md = md.replace(
    /\*\*[0-9][0-9,]*(?:\.[0-9]+)? km \(~[0-9][0-9,]* miles\)\*\*/,
    `**${t.kmExact} km (~${t.miles} miles)**`,
  );
  md = md.replace(
    /\*\*\d+ walking stages \+ \d+ rest days\*\*/,
    `**${t.walkingStages} walking stages, ${
      t.arrivalDays === 1 ? "an arrival day" : `${t.arrivalDays} arrival days`
    } and ${t.restDays} rest days**`,
  );
  write(path, md, "README.md");
}

// --- journey.css comment ---
{
  const path = join(root, "src/styles/journey.css");
  let css = readFileSync(path, "utf8");
  css = css.replace(
    /(\/\* ~22–26px; )[0-9][0-9,]*(?:\.[0-9]+)?( fits at 360 \*\/)/,
    `$1${t.kmExact}$2`,
  );
  write(path, css, "src/styles/journey.css");
}

console.log(
  `route totals: ${t.kmExact} km · ${t.miles} miles · rounded ${t.kmRounded} · ${t.walkingStages} stages · ${t.arrivalDays} arrival · ${t.restDays} rest · ${t.totalDays} days`,
);
