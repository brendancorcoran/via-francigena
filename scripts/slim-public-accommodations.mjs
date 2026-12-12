#!/usr/bin/env node
/**
 * Rewrite public/data/accommodations.json as a slim minified runtime copy
 * from the full src/data/accommodations.json (audit fields stay in src only).
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  buildPublicAccommodationsDoc,
  loadAccommodationsDoc,
} from "./lib/accommodations-sheet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const doc = loadAccommodationsDoc(root);
const publicDoc = buildPublicAccommodationsDoc(doc);
const pubPath = join(root, "public/data/accommodations.json");
const before = Buffer.byteLength(JSON.stringify(doc));
const after = Buffer.byteLength(JSON.stringify(publicDoc));
writeFileSync(pubPath, `${JSON.stringify(publicDoc)}\n`);
const split = spawnSync("node", ["scripts/split-accommodations.mjs"], {
  cwd: root,
  encoding: "utf8",
});
if (split.status !== 0) {
  console.error(split.stderr || split.stdout || "split-accommodations failed");
  process.exit(split.status || 1);
}
console.log(
  JSON.stringify(
    {
      ok: true,
      stays: publicDoc.accommodations.length,
      before_bytes: before,
      after_bytes: after,
      saved_bytes: before - after,
      public: "public/data/accommodations.json",
      split: "public/data/accommodations/stage-*.json",
    },
    null,
    2,
  ),
);
