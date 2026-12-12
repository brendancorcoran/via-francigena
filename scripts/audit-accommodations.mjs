#!/usr/bin/env node
/**
 * Optional re-check of accommodation website / Booking URLs + coordinate sanity.
 *
 * Usage: npm run audit:accommodations
 * Writes:
 *   data/accommodations-audit.csv
 *   data/accommodations-audit-report.json
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTrailIndex,
  haversineM,
  isDirectBookingUrl,
  isHttpUrl,
  loadAccommodationsDoc,
  loadStages,
  stageDestinationCoords,
  toCsv,
} from "./lib/accommodations-sheet.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const TODAY = new Date().toISOString().slice(0, 10);
const USER_AGENT =
  process.env.VF_NOMINATIM_UA ||
  "ViaFrancigena2027Bot/1.0 (accommodations audit; https://github.com/brendancorcoran/via-francigena)";
const CONCURRENCY = Number(process.env.VF_AUDIT_CONCURRENCY || 6);
const TIMEOUT_MS = Number(process.env.VF_AUDIT_TIMEOUT_MS || 12000);
const MAX_DEST_KM = Number(process.env.VF_AUDIT_MAX_DEST_KM || 40);

async function probeUrl(url) {
  if (!url || !isHttpUrl(url)) return { status: "none", http: null, detail: "no url" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "*/*" },
    });
    // Some hosts reject HEAD — fall back to GET.
    if (res.status === 405 || res.status === 501) {
      res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*" },
      });
    }
    const code = res.status;
    if (code >= 200 && code < 400) {
      return { status: "live", http: code, detail: `HTTP ${code}` };
    }
    if (code === 403 || code === 429) {
      return { status: "bot_blocked_live", http: code, detail: `HTTP ${code} (likely bot block)` };
    }
    if (code === 404 || code >= 500) {
      return { status: "dead", http: code, detail: `HTTP ${code}` };
    }
    return { status: "unchecked", http: code, detail: `HTTP ${code}` };
  } catch (err) {
    const msg = err?.name === "AbortError" ? "timeout" : String(err?.message || err);
    return { status: "dead", http: null, detail: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i;
      i += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  const doc = loadAccommodationsDoc(root);
  const stages = loadStages(root);
  const stagesById = new Map(stages.map((s) => [String(s.id), s]));
  const stays = doc.accommodations || [];
  const trailIndex = createTrailIndex(root, stages);

  const probed = await mapPool(stays, CONCURRENCY, async (stay) => {
    const website = await probeUrl(String(stay.website || "").trim());
    const bookingRaw = String(stay.booking_url || "").trim();
    const booking = bookingRaw
      ? await probeUrl(bookingRaw)
      : { status: "none", http: null, detail: "no url" };

    const stage = stagesById.get(String(stay.primary_stage));
    const dest = stageDestinationCoords(stage);
    let destKm = null;
    let trailKm = null;
    let coordFlag = "";
    if (stay.lat != null && stay.lon != null && dest) {
      destKm = Math.round((haversineM([stay.lon, stay.lat], [dest.lon, dest.lat]) / 1000) * 100) / 100;
      if (destKm > MAX_DEST_KM) coordFlag = `far_from_destination_${destKm}km`;
      const line = trailIndex.resolveLineForStay(stay);
      if (line) {
        // Cheap sample: nearest vertex distance via haversine to each 20th point
        let best = Infinity;
        for (let i = 0; i < line.length; i += Math.max(1, Math.floor(line.length / 200))) {
          best = Math.min(best, haversineM([stay.lon, stay.lat], line[i]));
        }
        trailKm = Math.round((best / 1000) * 100) / 100;
      }
    } else {
      coordFlag = "missing_coords";
    }

    const bookingStatus = isDirectBookingUrl(bookingRaw)
      ? booking.status === "dead"
        ? "dead_direct"
        : "verified_direct"
      : "none";

    let verification = "verified";
    const notes = [];
    if (website.status === "dead") {
      verification = "needs_review";
      notes.push(`website dead (${website.detail})`);
    } else if (website.status === "bot_blocked_live") {
      notes.push(`website bot-blocked (${website.detail})`);
    } else if (website.status === "live") {
      notes.push("website live");
    } else if (website.status === "none") {
      notes.push("no website");
    }

    if (bookingRaw && booking.status === "dead") {
      verification = "needs_review";
      notes.push(`booking dead (${booking.detail})`);
    } else if (isDirectBookingUrl(bookingRaw)) {
      notes.push("Booking.com direct");
    }

    if (coordFlag) {
      verification = "needs_review";
      notes.push(coordFlag);
    } else if (destKm != null) {
      notes.push(`dest ${destKm} km`);
    }

    return {
      id: stay.id,
      name: stay.name,
      stage: stay.primary_stage,
      town: stay.town,
      website: stay.website || "",
      booking_url: bookingRaw,
      last_checked: TODAY,
      website_status: website.status,
      website_http: website.http,
      booking_status: bookingStatus,
      booking_http: booking.http,
      verification_status: verification,
      distance_to_destination_km: destKm ?? "",
      distance_to_trail_km: trailKm ?? "",
      check_notes: notes.join("; "),
      anomaly: verification === "needs_review",
    };
  });

  const anomalies = probed.filter((r) => r.anomaly);
  const report = {
    generated: TODAY,
    total: probed.length,
    anomalies: anomalies.length,
    website_dead: probed.filter((r) => r.website_status === "dead").length,
    website_bot_blocked: probed.filter((r) => r.website_status === "bot_blocked_live").length,
    booking_dead: probed.filter((r) => String(r.booking_status).startsWith("dead")).length,
    missing_coords: probed.filter((r) => /missing_coords/.test(r.check_notes)).length,
    far_from_destination: probed.filter((r) => /far_from_destination/.test(r.check_notes)).length,
    anomaly_ids: anomalies.map((r) => r.id),
  };

  mkdirSync(join(root, "data"), { recursive: true });
  const auditCsv = join(root, "data/accommodations-audit.csv");
  const auditReport = join(root, "data/accommodations-audit-report.json");
  writeFileSync(
    auditCsv,
    toCsv(
      [
        "id",
        "stage",
        "name",
        "town",
        "website",
        "booking_url",
        "last_checked",
        "website_status",
        "website_http",
        "booking_status",
        "booking_http",
        "verification_status",
        "distance_to_destination_km",
        "distance_to_trail_km",
        "check_notes",
      ],
      probed,
      { bom: true },
    ),
  );
  writeFileSync(auditReport, `${JSON.stringify(report, null, 2)}\n`);

  console.log(JSON.stringify({ ok: true, ...report, csv: "data/accommodations-audit.csv", report: "data/accommodations-audit-report.json" }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
