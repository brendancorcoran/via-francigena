#!/usr/bin/env node
/**
 * v3.9: remove 56 bare / unnamed / closed accommodation entries → 498 stays.
 */
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REMOVE = new Set([
  "vf-008",
  "vf-009",
  "vf-023",
  "vf-028",
  "vf-031",
  "vf-041",
  "vf-043",
  "vf-063",
  "vf-072",
  "vf-073",
  "vf-092",
  "vf-108",
  "vf-119",
  "vf-120",
  "vf-121",
  "vf-122",
  "vf-135",
  "vf-136",
  "vf-137",
  "vf-138",
  "vf-139",
  "vf-140",
  "vf-143",
  "vf-144",
  "vf-154",
  "vf-158",
  "vf-160",
  "vf-164",
  "vf-167",
  "vf-168",
  "vf-170",
  "vf-172",
  "vf-181",
  "vf-186",
  "vf-188",
  "vf-190",
  "vf-197",
  "vf-203",
  "vf-204",
  "vf-206",
  "vf-208",
  "vf-228",
  "vf-230",
  "vf-235",
  "vf-236",
  "vf-238",
  "vf-239",
  "vf-253",
  "vf-303",
  "vf-306",
  "vf-307",
  "vf-313",
  "vf-322",
  "vf-323",
  "vf-336",
  "vf-340",
]);

const jsonPath = join(root, "src/data/accommodations.json");
const data = JSON.parse(readFileSync(jsonPath, "utf8"));
const before = data.accommodations.length;
const accommodations = data.accommodations.filter((s) => !REMOVE.has(s.id));
const removed = before - accommodations.length;

function hasActionableContact(s) {
  return Boolean(
    String(s.phone || "").trim() ||
      String(s.mobile_phone || "").trim() ||
      String(s.email || "").trim() ||
      String(s.website || "").trim() ||
      String(s.booking_url || "").trim() ||
      String(s.address || "").trim(),
  );
}

function isBareName(name) {
  const n = String(name || "").trim();
  if (!n) return true;
  if (/^unnamed\b/i.test(n)) return true;
  if (/\(chiuso\)/i.test(n)) return true;
  if (/^bed\s*&\s*breakfast$/i.test(n)) return true;
  if (/^b\s*&\s*b$/i.test(n)) return true;
  return false;
}

const bareLeft = accommodations.filter((s) => isBareName(s.name) || !hasActionableContact(s));

const out = { ...data, accommodations };
writeFileSync(jsonPath, `${JSON.stringify(out, null, 2)}\n`);
copyFileSync(jsonPath, join(root, "public/data/accommodations.json"));

const fields = data.fields || [];
function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}
const csvRows = [fields.join(",")];
for (const stay of accommodations) {
  csvRows.push(
    fields
      .map((f) => {
        let v = stay[f];
        if (f === "stage_ids") v = Array.isArray(v) ? v.join("|") : v;
        if (v == null) v = "";
        return csvEscape(v);
      })
      .join(","),
  );
}
const csvPath = join(root, "src/data/accommodations.csv");
writeFileSync(csvPath, `${csvRows.join("\n")}\n`);
copyFileSync(csvPath, join(root, "public/data/accommodations.csv"));

console.log(
  JSON.stringify(
    {
      ok: true,
      before,
      removed,
      total: accommodations.length,
      bareLeft: bareLeft.map((s) => s.id),
      bookingLeft: accommodations.filter((s) => s.booking_url).length,
    },
    null,
    2,
  ),
);

if (removed !== 56 || accommodations.length !== 498 || bareLeft.length) {
  console.error("Sanity failed");
  process.exit(1);
}
