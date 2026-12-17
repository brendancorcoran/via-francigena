#!/usr/bin/env node
/**
 * Unit checks for the bundled Route map region polygons.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const path = join(root, "public/data/geojson/regions.geojson");
let failed = 0;

function check(name, cond, detail = "") {
  if (cond) console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const EXPECTED = [
  "switzerland",
  "aosta",
  "piedmont",
  "lombardy",
  "emilia",
  "liguria",
  "tuscany",
  "lazio",
];

const bytes = statSync(path).size;
check("regions.geojson exists and is lightweight", bytes > 4 * 1024 && bytes <= 60 * 1024, `${bytes} bytes`);

const fc = JSON.parse(readFileSync(path, "utf8"));
check("FeatureCollection", fc.type === "FeatureCollection");
const ids = (fc.features || []).map((f) => f.properties?.id || f.id);
check("exactly 8 region features", ids.length === 8, String(ids.length));
check(
  "region ids match Route chapters",
  EXPECTED.every((id) => ids.includes(id)),
  ids.join(","),
);
for (const f of fc.features || []) {
  const t = f.geometry?.type;
  check(
    `${f.properties?.id} is Polygon/MultiPolygon`,
    t === "Polygon" || t === "MultiPolygon",
    t,
  );
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function hexToOklab(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map(srgbToLinear);
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  const L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
  const b2 = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;
  const C = Math.hypot(a, b2);
  let H = (Math.atan2(b2, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { L, C, H, a, b: b2 };
}
function hueDelta(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

const regionsSrc = readFileSync(join(root, "src/lib/regions.ts"), "utf8");
const accents = [...regionsSrc.matchAll(/id:\s*"([^"]+)"[\s\S]*?accent:\s*"(#[0-9a-fA-F]{6})"/g)].map(
  (m) => ({ id: m[1], hex: m[2].toLowerCase() }),
);
check("regions.ts declares 8 accents", accents.length === 8, String(accents.length));
check(
  "accent ids follow the Aigle→Rome order",
  accents.map((a) => a.id).join(",") === EXPECTED.join(","),
  accents.map((a) => a.id).join(","),
);
check("accents are unique", new Set(accents.map((a) => a.hex)).size === 8);
const mapAppSrc = readFileSync(join(root, "src/lib/map-app.ts"), "utf8");
check(
  "map polygons use REGIONS[].accent",
  /for \(const region of REGIONS\)/.test(mapAppSrc) && /region\.accent/.test(mapAppSrc),
);
const routeSrc = readFileSync(join(root, "src/views/route.ts"), "utf8");
const stagesListSrc = readFileSync(join(root, "src/lib/stages-list.ts"), "utf8");
check(
  "RHS bars + region sections use region.accent",
  /setProperty\("--region-accent", region\.accent\)/.test(routeSrc) &&
    /--region-accent:\$\{escapeHtml\(region\.accent\)\}/.test(stagesListSrc) &&
    /background:\$\{escapeHtml\(r\.accent\)\}/.test(routeSrc),
);

const labs = accents.map((a) => ({ ...a, ...hexToOklab(a.hex) }));
check(
  "Switzerland is the lightest (OKLCH L 0.72–0.78)",
  labs[0].L >= 0.72 && labs[0].L <= 0.78,
  `L=${labs[0].L.toFixed(3)}`,
);
check(
  "Lazio is the darkest (OKLCH L 0.32–0.38)",
  labs[labs.length - 1].L >= 0.32 && labs[labs.length - 1].L <= 0.38,
  `L=${labs[labs.length - 1].L.toFixed(3)}`,
);
for (let i = 0; i < labs.length - 1; i += 1) {
  const A = labs[i];
  const B = labs[i + 1];
  check(
    `${A.id} → ${B.id} lightness decreases`,
    A.L > B.L,
    `L ${A.L.toFixed(3)} → ${B.L.toFixed(3)}`,
  );
  const dH = hueDelta(A.H, B.H);
  const dE = Math.hypot(A.L - B.L, A.a - B.a, A.b - B.b);
  check(
    `${A.id} ↔ ${B.id} neighbour contrast`,
    dH >= 90 && dE >= 0.1,
    `Δh=${dH.toFixed(0)}° ΔE=${dE.toFixed(3)}`,
  );
}

if (failed) {
  console.error(`\n${failed} region GeoJSON check(s) failed`);
  process.exit(1);
}
console.log("\nAll region GeoJSON checks passed.");
