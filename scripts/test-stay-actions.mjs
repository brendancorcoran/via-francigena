#!/usr/bin/env node
/**
 * Contract checks for stay card action order:
 * Call → WhatsApp → Website → Email → Directions → Show on map
 * (skip missing data; first shown is primary; Directions/Show on map need coords).
 *
 * Also asserts src/lib/stay-actions.ts encodes the same order so the UI cannot drift,
 * and walks EVERY published stay asserting link href invariants.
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

/** Mirrors of the runtime helpers (keep in sync with src/lib/accommodations.ts). */
const HTTPS_UPGRADE_HOSTS = new Set(["www.cavalierideltau.it", "cavalierideltau.it"]);

function websiteHref(raw) {
  const url = String(raw || "").trim();
  if (!url) return "";
  let href = url;
  if (/^https?:\/\//i.test(href)) {
    /* keep */
  } else if (/^\/\//.test(href)) {
    href = `https:${href}`;
  } else {
    href = `https://${href}`;
  }
  try {
    const u = new URL(href);
    if (u.protocol === "http:" && HTTPS_UPGRADE_HOSTS.has(u.hostname.toLowerCase())) {
      u.protocol = "https:";
      return u.toString();
    }
  } catch {
    /* keep */
  }
  return href;
}

function splitPhoneNumbers(raw) {
  return String(raw || "")
    .split(/;|\||\s+\/\s+|\s+[–—-]\s+|\s{2,}|\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
}

function stripPhoneNotes(part) {
  return String(part || "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeItalianMobileDigits(digits) {
  const d = String(digits || "");
  if (/^3\d{8,9}$/.test(d)) return `39${d}`;
  return d;
}

function hasWhatsAppCountryCode(digits) {
  const d = String(digits || "");
  const codes = [
    "39",
    "41",
    "33",
    "44",
    "49",
    "43",
    "34",
    "31",
    "32",
    "351",
    "352",
    "353",
    "358",
    "36",
    "30",
    "48",
    "420",
    "421",
    "1",
  ];
  return codes.some((cc) => d.startsWith(cc) && d.length >= cc.length + 7);
}

function firstPhoneCandidate(raw) {
  for (const part of splitPhoneNumbers(raw)) {
    const stripped = stripPhoneNotes(part);
    let cleaned = stripped.replace(/[^\d+]/g, "");
    cleaned = cleaned.replace(/(?!^)\+/g, "");
    if (!cleaned) continue;
    let digits = cleaned.replace(/\D/g, "");
    digits = normalizeItalianMobileDigits(digits);
    if (digits.length < 8 || digits.length > 15) continue;
    return { digits };
  }
  return null;
}

function telHref(raw) {
  const hit = firstPhoneCandidate(raw);
  if (!hit) return null;
  const e164 = `+${hit.digits.replace(/^\+/, "")}`;
  if (!/^\+\d{8,15}$/.test(e164)) return null;
  return `tel:${e164}`;
}

function waHref(raw) {
  const hit = firstPhoneCandidate(raw);
  if (!hit) return null;
  const digits = hit.digits.replace(/\D/g, "");
  if (!hasWhatsAppCountryCode(digits)) return null;
  if (digits.length < 8 || digits.length > 15) return null;
  return `https://wa.me/${digits}`;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function firstEmail(raw) {
  const m = String(raw || "").match(EMAIL_RE);
  return m ? m[0] : null;
}

function emailHref(raw) {
  const email = firstEmail(raw);
  return email ? `mailto:${email}` : null;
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

  const mail = emailHref(stay.email);
  if (mail) actions.push({ kind: "email", label: "Email", href: mail });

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
  const collegiata = {
    ...base,
    id: "vf-068",
    phone: "+39 0125 929093 (12:30-13:30, or WhatsApp)",
    email: "francigenaverres@gmail.com",
    website: "https://www.francigenaverres.it/",
    lat: 45.6688,
    lon: 7.691869,
  };
  const call = listStayActions(collegiata, { directionsUrl: "https://maps.example" }).find(
    (a) => a.kind === "call",
  );
  check(
    "vf-068 Collegiata: Call survives hours note with hyphen",
    call?.href === "tel:+390125929093",
    call?.href || "missing",
  );
}

{
  const bare = { ...base, mobile_phone: "388.6333865", lat: 45, lon: 8 };
  const actions = listStayActions(bare, { directionsUrl: "https://maps.example" });
  const call = actions.find((a) => a.kind === "call");
  const wa = actions.find((a) => a.kind === "whatsapp");
  check(
    "Italian bare mobile normalises to +39 for tel: and wa.me",
    call?.href === "tel:+393886333865" && wa?.href === "https://wa.me/393886333865",
    `${call?.href} / ${wa?.href}`,
  );
}

{
  const multi = {
    ...base,
    email: "monteriggioni.caseaccoglienza@gmail.com; casaferiesma@yahoo.it",
  };
  const mail = listStayActions(multi).find((a) => a.kind === "email");
  check(
    "multi-email cell uses first valid address only",
    mail?.href === "mailto:monteriggioni.caseaccoglienza@gmail.com",
    mail?.href || "missing",
  );
}

{
  check(
    "vf-222 Cavalieri del Tau upgrades http→https",
    websiteHref("http://www.cavalierideltau.it/") === "https://www.cavalierideltau.it/",
  );
  check(
    "dead http sites are not upgraded",
    websiteHref("http://www.hotelpaolalucca.it/") === "http://www.hotelpaolalucca.it/" &&
      websiteHref("http://www.affittacameremartelli.it/") ===
        "http://www.affittacameremartelli.it/" &&
      websiteHref("http://www.ilcrocifisso.com/") === "http://www.ilcrocifisso.com/",
  );
}

{
  const samples = [
    listStayActions({ ...base, phone: "+390111111111", website: "https://a.com", email: "a@b.c" }),
    listStayActions(
      {
        ...base,
        whatsapp: "+393331112233",
        website: "https://a.com",
        lat: 1,
        lon: 2,
      },
      { directionsUrl: "https://maps" },
    ),
    listStayActions(
      {
        ...base,
        phone: "+390111111111",
        mobile_phone: "+393339998877",
        email: "a@b.c",
        lat: 1,
        lon: 2,
      },
      { directionsUrl: "https://maps" },
    ),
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

// ---------------------------------------------------------------------------
// ALL published stays — link href invariants
// ---------------------------------------------------------------------------
{
  const doc = JSON.parse(readFileSync(join(root, "src/data/accommodations.json"), "utf8"));
  const stays = doc.accommodations || [];
  check("published stay set is non-empty", stays.length > 0, String(stays.length));

  const telBad = [];
  const waBad = [];
  const mailBad = [];
  const webBad = [];
  const orderBad = [];

  for (const stay of stays) {
    const actions = listStayActions(stay, {
      directionsUrl: stayHasCoords(stay) ? "https://maps.example" : "",
    });

    const idxs = kinds(actions).map((k) => CONFIRMED_ORDER.indexOf(k));
    for (let i = 0; i < idxs.length; i += 1) {
      if (idxs[i] < 0 || (i > 0 && idxs[i] <= idxs[i - 1])) {
        orderBad.push(`${stay.id}:${kinds(actions).join(",")}`);
        break;
      }
    }

    for (const action of actions) {
      if (action.kind === "call") {
        if (!/^tel:\+\d+$/.test(action.href || "")) {
          telBad.push(`${stay.id}:${action.href}`);
        }
      } else if (action.kind === "whatsapp") {
        const m = String(action.href || "").match(/^https:\/\/wa\.me\/(\d+)$/);
        if (!m || !hasWhatsAppCountryCode(m[1])) {
          waBad.push(`${stay.id}:${action.href}`);
        }
      } else if (action.kind === "email") {
        const m = String(action.href || "").match(/^mailto:(.+)$/);
        const addr = m?.[1] || "";
        const emails = addr.match(EMAIL_RE) || [];
        if (emails.length !== 1 || addr !== emails[0]) {
          mailBad.push(`${stay.id}:${action.href}`);
        }
      } else if (action.kind === "website") {
        if (!/^https?:\/\//i.test(action.href || "")) {
          webBad.push(`${stay.id}:${action.href}`);
        }
      }
    }
  }

  check(
    "ALL stays: tel: hrefs are +digits only",
    telBad.length === 0,
    telBad.slice(0, 8).join(" | "),
  );
  check(
    "ALL stays: wa.me hrefs are digits-only with a country code",
    waBad.length === 0,
    waBad.slice(0, 8).join(" | "),
  );
  check(
    "ALL stays: mailto has exactly one valid address",
    mailBad.length === 0,
    mailBad.slice(0, 8).join(" | "),
  );
  check(
    "ALL stays: website links are http(s)",
    webBad.length === 0,
    webBad.slice(0, 8).join(" | "),
  );
  check(
    "ALL stays: button order matches Call, WhatsApp, Website, Email, Directions, Show on map",
    orderBad.length === 0,
    orderBad.slice(0, 8).join(" | "),
  );

  // Spot-check the audited stays against the live data set.
  const byId = new Map(stays.map((s) => [s.id, s]));
  const vf068 = byId.get("vf-068");
  check(
    "live vf-068 has a Call button",
    Boolean(
      listStayActions(vf068, { directionsUrl: "https://maps.example" }).find((a) => a.kind === "call"),
    ),
  );
  for (const id of ["vf-100", "vf-101", "vf-107"]) {
    const stay = byId.get(id);
    const wa = listStayActions(stay, { directionsUrl: "https://maps.example" }).find(
      (a) => a.kind === "whatsapp",
    );
    check(
      `live ${id} WhatsApp includes Italian country code 39`,
      Boolean(wa?.href?.startsWith("https://wa.me/39")),
      wa?.href || "missing",
    );
  }
  const vf249 = byId.get("vf-249");
  check(
    "live vf-249 mailto is the first address only",
    listStayActions(vf249).find((a) => a.kind === "email")?.href ===
      "mailto:monteriggioni.caseaccoglienza@gmail.com",
  );
  const vf222 = byId.get("vf-222");
  check(
    "live vf-222 Website uses https",
    listStayActions(vf222).find((a) => a.kind === "website")?.href?.startsWith("https://") === true,
    listStayActions(vf222).find((a) => a.kind === "website")?.href || "missing",
  );
}

if (failed) {
  console.error(`\n${failed} stay-actions check(s) failed`);
  process.exit(1);
}
console.log("\nAll stay-actions checks passed");
