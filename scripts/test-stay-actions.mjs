#!/usr/bin/env node
/**
 * Contract checks for stay card action order:
 * Call → WhatsApp → Website → Email → Directions → Show on map
 * (skip missing data; first shown is primary; Directions/Show on map need coords).
 *
 * Also asserts src/lib/stay-actions.ts encodes the same order so the UI cannot drift.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

let failed = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const CONFIRMED_ORDER = ["call", "whatsapp", "website", "email", "directions", "show_on_map"];

const src = readFileSync(join(root, "src/lib/stay-actions.ts"), "utf8");
check(
  "stay-actions.ts STAY_ACTION_ORDER matches confirmed order",
  /STAY_ACTION_ORDER\s*=\s*\[([\s\S]*?)\]\s*as const/.test(src) &&
    (src.match(/STAY_ACTION_ORDER\s*=\s*\[([\s\S]*?)\]\s*as const/) || [])[1]
      .match(/"([a-z_]+)"/g)
      .map((s) => s.slice(1, -1))
      .join(",") === CONFIRMED_ORDER.join(","),
);

check(
  "stay-actions.ts does not render Booking.com on cards",
  !/Booking\.com/i.test(src),
);

check(
  "stage view uses shared stay-actions renderer",
  /renderStayActionsHtml/.test(readFileSync(join(root, "src/views/stage.ts"), "utf8")),
);

/** Minimal mirrors of the runtime helpers used by listStayActions (keep in sync with accommodations.ts). */
function websiteHref(raw) {
  const url = String(raw || "").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (/^\/\//.test(url)) return `https:${url}`;
  return `https://${url}`;
}
function splitPhoneNumbers(raw) {
  return String(raw || "")
    .split(/[;|/]|[–—-]{1}|\s{2,}|\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
}
function telHref(raw) {
  for (const part of splitPhoneNumbers(raw)) {
    let cleaned = part.replace(/[^\d+]/g, "");
    cleaned = cleaned.replace(/(?!^)\+/g, "");
    if (!cleaned) continue;
    const digits = cleaned.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    if (!/^\+?\d{8,15}$/.test(cleaned)) continue;
    return `tel:${cleaned}`;
  }
  return null;
}
function waHref(raw) {
  for (const part of splitPhoneNumbers(raw)) {
    const digits = part.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    return `https://wa.me/${digits}`;
  }
  return null;
}
function stayHasCoords(stay) {
  return stay.lat != null && stay.lon != null && Number.isFinite(stay.lat) && Number.isFinite(stay.lon);
}

/** Contract implementation — must match src/lib/stay-actions.ts listStayActions. */
function listStayActions(stay, links = {}) {
  const actions = [];
  const call = telHref(stay.phone) || telHref(stay.mobile_phone);
  if (call) actions.push({ kind: "call", label: "Call", href: call });

  const waConfirmed = stay.whatsapp ? waHref(stay.whatsapp) : null;
  const waTry = !waConfirmed && stay.mobile_phone ? waHref(stay.mobile_phone) : null;
  if (waConfirmed) actions.push({ kind: "whatsapp", label: "WhatsApp", href: waConfirmed });
  else if (waTry) {
    actions.push({
      kind: "whatsapp",
      label: "Try WhatsApp",
      href: waTry,
      title: "Mobile number — not yet confirmed on WhatsApp",
    });
  }

  const site = websiteHref(stay.website);
  if (site) actions.push({ kind: "website", label: "Website", href: site });
  if (stay.email) actions.push({ kind: "email", label: "Email", href: `mailto:${stay.email}` });

  const hasCoords = stayHasCoords(stay);
  const directions = hasCoords ? links.directionsUrl || "" : "";
  if (directions) actions.push({ kind: "directions", label: "Directions", href: directions });
  if (hasCoords) {
    actions.push({ kind: "show_on_map", label: "Show on map", href: null, stayMapId: stay.id });
  }
  return actions;
}

function kinds(actions) {
  return actions.map((a) => a.kind);
}

const base = {
  id: "vf-test",
  phone: "",
  mobile_phone: "",
  whatsapp: "",
  email: "",
  website: "",
  lat: null,
  lon: null,
};

{
  const ostello = {
    ...base,
    id: "vf-169",
    phone: "+39 3534735874",
    email: "ostello@bercetonova.it",
    website: "https://www.bercetonova.it/ostello",
    lat: 44.479537,
    lon: 9.94963,
  };
  const actions = listStayActions(ostello, { directionsUrl: "https://maps.example" });
  check(
    "Ostello-shaped stay: Call, Website, Email, Directions, Show on map",
    kinds(actions).join(",") === "call,website,email,directions,show_on_map",
    kinds(actions).join(","),
  );
}

{
  const ca = {
    ...base,
    id: "vf-171",
    phone: "+39 0525 60165",
    email: "cadelvento2004@libero.it",
    website: "https://www.cadelvento.org/",
    lat: 44.504393,
    lon: 9.951108,
  };
  const actions = listStayActions(ca, { directionsUrl: "https://maps.example" });
  check(
    "Cà del Vento–shaped stay uses the same order (Call first, not Website)",
    kinds(actions).join(",") === "call,website,email,directions,show_on_map",
    kinds(actions).join(","),
  );
}

{
  const full = {
    ...base,
    phone: "+39 011 1111111",
    whatsapp: "+393331112233",
    email: "stay@example.com",
    website: "example.com",
    lat: 45,
    lon: 7,
  };
  check(
    "full stay: Call, WhatsApp, Website, Email, Directions, Show on map",
    kinds(listStayActions(full, { directionsUrl: "https://maps.example" })).join(",") ===
      CONFIRMED_ORDER.join(","),
  );
}

{
  // mobile_phone feeds both Call (tel:) and Try WhatsApp when `whatsapp` is blank.
  const tryWa = { ...base, mobile_phone: "+393331112233", lat: 45, lon: 7 };
  const actions = listStayActions(tryWa, { directionsUrl: "https://maps.example" });
  check(
    "Try WhatsApp from mobile when whatsapp blank",
    kinds(actions).join(",") === "call,whatsapp,directions,show_on_map" &&
      actions[1].label === "Try WhatsApp",
    `${kinds(actions).join(",")} / ${actions.map((a) => a.label).join(",")}`,
  );
}

{
  const noGeo = { ...base, phone: "+39 011 1111111", website: "https://example.com" };
  check(
    "missing coords skips Directions and Show on map",
    kinds(listStayActions(noGeo)).join(",") === "call,website",
  );
}

{
  // Relative-order invariant: whenever two kinds both appear, they respect CONFIRMED_ORDER.
  const samples = [
    listStayActions({ ...base, phone: "+390111111111", website: "https://a.com", email: "a@b.c" }),
    listStayActions({
      ...base,
      whatsapp: "+393331112233",
      website: "https://a.com",
      lat: 1,
      lon: 2,
    }, { directionsUrl: "https://maps" }),
    listStayActions({
      ...base,
      phone: "+390111111111",
      mobile_phone: "+393339998877",
      email: "a@b.c",
      lat: 1,
      lon: 2,
    }, { directionsUrl: "https://maps" }),
  ];
  let ok = true;
  for (const actions of samples) {
    const idxs = kinds(actions).map((k) => CONFIRMED_ORDER.indexOf(k));
    for (let i = 1; i < idxs.length; i += 1) {
      if (idxs[i] <= idxs[i - 1]) ok = false;
    }
  }
  check("every sample respects confirmed relative order", ok);
}

if (failed) {
  console.error(`\n${failed} stay-actions check(s) failed`);
  process.exit(1);
}
console.log("\nAll stay-actions checks passed");
