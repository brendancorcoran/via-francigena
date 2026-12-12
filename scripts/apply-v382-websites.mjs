#!/usr/bin/env node
/**
 * v3.8.2: remove dead websites, update canonical URLs, sync JSON/CSV.
 */
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REMOVE = [
  "vf-055",
  "vf-075",
  "vf-078",
  "vf-080",
  "vf-105",
  "vf-114",
  "vf-191",
  "vf-193",
  "vf-195",
  "vf-205",
  "vf-208",
  "vf-216",
  "vf-223",
  "vf-234",
  "vf-244",
  "vf-267",
  "vf-277",
  "vf-288",
  "vf-313",
  "vf-324",
  "vf-326",
  "vf-335",
  "vf-342",
  "vf-347",
  "vf-350",
];
const UPDATE = {
  "vf-221": "http://www.hotelpaolalucca.it/",
  "vf-280": "https://www.garibaldisteakhouse.com/",
  "vf-332": "https://www.ostellocampagnano.eu/",
  "vf-218": "https://www.bblaloggia.it/",
  "vf-110": "https://www.ilcortilevercelli.com/",
  "vf-545": "https://www.comune.medesano.pr.it/",
};

const jsonPath = join(root, "src/data/accommodations.json");
const data = JSON.parse(readFileSync(jsonPath, "utf8"));
const byId = new Map(data.accommodations.map((s) => [s.id, s]));

let removed = 0;
for (const id of REMOVE) {
  const stay = byId.get(id);
  if (!stay) {
    console.warn("missing remove id", id);
    continue;
  }
  if (stay.website) {
    stay.website = "";
    removed += 1;
  }
}

let updated = 0;
for (const [id, url] of Object.entries(UPDATE)) {
  const stay = byId.get(id);
  if (!stay) {
    console.warn("missing update id", id);
    continue;
  }
  stay.website = url;
  updated += 1;
}

const accommodations = data.accommodations;
const withWebsite = accommodations.filter((s) => String(s.website || "").trim());
const badScheme = withWebsite.filter((s) => !/^https?:\/\//i.test(String(s.website).trim()));
const stillPresent = REMOVE.filter((id) => String(byId.get(id)?.website || "").trim());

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
      removed,
      updated,
      withWebsite: withWebsite.length,
      badScheme: badScheme.map((s) => s.id),
      stillPresent,
    },
    null,
    2,
  ),
);

if (removed !== 25 || updated !== 6 || withWebsite.length !== 196 || badScheme.length || stillPresent.length) {
  console.error("Sanity failed");
  process.exit(1);
}
