#!/usr/bin/env node
/**
 * Split public/data/accommodations.json into per-stage files under
 * public/data/accommodations/stage-<id>.json (~2–5 KB each).
 * Run from prebuild / slim / sheet sync so files stay in lockstep.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pubPath = join(root, "public/data/accommodations.json");
const outDir = join(root, "public/data/accommodations");

if (!existsSync(pubPath)) {
  console.error("Missing public/data/accommodations.json — run slim:accommodations first");
  process.exit(1);
}

const doc = JSON.parse(readFileSync(pubPath, "utf8"));
const stays = Array.isArray(doc.accommodations) ? doc.accommodations : [];
mkdirSync(outDir, { recursive: true });

/** @type {Map<string, object[]>} */
const byStage = new Map();
for (const stay of stays) {
  const ids = Array.isArray(stay.stage_ids) ? stay.stage_ids : [];
  for (const raw of ids) {
    const id = String(raw);
    if (!byStage.has(id)) byStage.set(id, []);
    byStage.get(id).push(stay);
  }
}

// Remove stale stage-*.json from a previous split.
for (const name of readdirSync(outDir)) {
  if (/^stage-.+\.json$/i.test(name)) unlinkSync(join(outDir, name));
}

let files = 0;
let bytes = 0;
for (const [id, list] of [...byStage.entries()].sort((a, b) =>
  String(a[0]).localeCompare(String(b[0]), undefined, { numeric: true }),
)) {
  const body = `${JSON.stringify({ accommodations: list })}\n`;
  const dest = join(outDir, `stage-${id}.json`);
  writeFileSync(dest, body);
  files += 1;
  bytes += Buffer.byteLength(body);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      stages: files,
      stays: stays.length,
      total_bytes: bytes,
      out: "public/data/accommodations/stage-*.json",
    },
    null,
    2,
  ),
);
