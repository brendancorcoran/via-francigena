#!/usr/bin/env node
/**
 * Build a tiny static GeoJSON of the 8 Via Francigena geographic regions.
 *
 * Source: Eurostat GISCO NUTS (Nuts2json 2021, EPSG:4326, 1:10M) — CC BY 4.0.
 * Switzerland uses NUTS-3 Vaud (CH011) + Valais (CH012) so the fill matches the
 * scale of the Italian NUTS-2 regions on the Aigle–Rome overview.
 *
 * Output: public/data/geojson/regions.geojson (~10–20 KB).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const NUTS2 =
  "https://raw.githubusercontent.com/eurostat/Nuts2json/master/pub/v2/2021/4326/10M/nutsrg_2.json";
const NUTS3 =
  "https://raw.githubusercontent.com/eurostat/Nuts2json/master/pub/v2/2021/4326/10M/nutsrg_3.json";

const ITALY = [
  ["aosta", "Aosta Valley", "ITC2"],
  ["piedmont", "Piedmont", "ITC1"],
  ["lombardy", "Lombardy", "ITC4"],
  ["emilia", "Emilia-Romagna", "ITH5"],
  ["liguria", "Liguria", "ITC3"],
  ["tuscany", "Tuscany", "ITI1"],
  ["lazio", "Lazio", "ITI4"],
];

function byId(fc) {
  const map = new Map();
  for (const f of fc.features) map.set(f.properties.id, f);
  return map;
}

function roundRing(ring, nd) {
  return ring.map((p) => [Number(p[0].toFixed(nd)), Number(p[1].toFixed(nd))]);
}

function stripDupes(ring) {
  const out = [];
  for (const p of ring) {
    const prev = out[out.length - 1];
    if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) out.push(p);
  }
  if (out.length >= 2 && (out[0][0] !== out[out.length - 1][0] || out[0][1] !== out[out.length - 1][1])) {
    out.push(out[0]);
  }
  return out.length >= 4 ? out : null;
}

function perpDist(a, b, p) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  if (dx === 0 && dy === 0) {
    return Math.hypot(p[0] - a[0], p[1] - a[1]);
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function douglasPeucker(ring, eps) {
  if (ring.length <= 4) return ring;
  const closed = ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
  const body = closed ? ring.slice(0, -1) : ring.slice();
  const rec = (pts) => {
    if (pts.length <= 2) return pts;
    const a = pts[0];
    const b = pts[pts.length - 1];
    let dMax = -1;
    let idx = 0;
    for (let i = 1; i < pts.length - 1; i += 1) {
      const d = perpDist(a, b, pts[i]);
      if (d > dMax) {
        dMax = d;
        idx = i;
      }
    }
    if (dMax > eps) {
      const left = rec(pts.slice(0, idx + 1));
      const right = rec(pts.slice(idx));
      return left.slice(0, -1).concat(right);
    }
    return [a, b];
  };
  const simp = rec(body);
  if (closed) {
    if (simp[0][0] !== simp[simp.length - 1][0] || simp[0][1] !== simp[simp.length - 1][1]) {
      simp.push(simp[0]);
    }
    if (simp.length < 4) return ring;
  }
  return simp;
}

function mapRings(coords, fn) {
  if (typeof coords[0][0] === "number") return fn(coords);
  return coords.map((c) => mapRings(c, fn)).filter(Boolean);
}

function tidyGeom(geom, eps, nd) {
  const simplified = mapRings(geom.coordinates, (ring) => douglasPeucker(ring, eps));
  const rounded = mapRings(simplified, (ring) => stripDupes(roundRing(ring, nd)));
  return { type: geom.type, coordinates: rounded };
}

function mergeMulti(...geoms) {
  const polys = [];
  for (const g of geoms) {
    if (g.type === "Polygon") polys.push(g.coordinates);
    else polys.push(...g.coordinates);
  }
  return { type: "MultiPolygon", coordinates: polys };
}

const [nuts2, nuts3] = await Promise.all([
  fetch(NUTS2).then((r) => {
    if (!r.ok) throw new Error(`NUTS2 ${r.status}`);
    return r.json();
  }),
  fetch(NUTS3).then((r) => {
    if (!r.ok) throw new Error(`NUTS3 ${r.status}`);
    return r.json();
  }),
]);

const n2 = byId(nuts2);
const n3 = byId(nuts3);
const vaud = n3.get("CH011");
const valais = n3.get("CH012");
if (!vaud || !valais) throw new Error("Missing Vaud / Valais NUTS-3 features");

const features = [
  {
    type: "Feature",
    id: "switzerland",
    properties: { id: "switzerland", name: "Switzerland" },
    geometry: tidyGeom(mergeMulti(vaud.geometry, valais.geometry), 0.004, 4),
  },
];

for (const [id, name, nutsId] of ITALY) {
  const feat = n2.get(nutsId);
  if (!feat) throw new Error(`Missing NUTS-2 ${nutsId}`);
  features.push({
    type: "Feature",
    id,
    properties: { id, name },
    geometry: tidyGeom(feat.geometry, 0.004, 4),
  });
}

const fc = { type: "FeatureCollection", features };
const out = join(root, "public/data/geojson/regions.geojson");
writeFileSync(out, JSON.stringify(fc));
console.log(`wrote ${out} (${Buffer.byteLength(JSON.stringify(fc))} bytes, ${features.length} features)`);
