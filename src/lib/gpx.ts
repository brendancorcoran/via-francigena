import { dataUrl } from "./paths";
import { isArrivalDay, isRestDay } from "./stage-kind";
import type { Stage } from "./types";

export interface LegStats {
  stages: Stage[];
  walking: Stage[];
  /** Mid-route rest days only (excludes Arrival). */
  restDays: number;
  arrivalDays: number;
  days: number;
  totalKm: number;
  totalMiles: number;
  totalAscent: number;
  totalDescent: number;
  start: Stage;
  end: Stage;
}

export function computeLeg(stages: Stage[], startId: string, endId: string): LegStats | null {
  const i0 = stages.findIndex((s) => String(s.id) === String(startId));
  const i1 = stages.findIndex((s) => String(s.id) === String(endId));
  if (i0 < 0 || i1 < 0 || i1 < i0) return null;
  const slice = stages.slice(i0, i1 + 1);
  const walking = slice.filter((s) => !s.rest);
  const totalKm = walking.reduce((n, s) => n + (s.distance || 0), 0);
  return {
    stages: slice,
    walking,
    restDays: slice.filter(isRestDay).length,
    arrivalDays: slice.filter(isArrivalDay).length,
    days: slice.length,
    totalKm: Math.round(totalKm * 10) / 10,
    totalMiles: Math.round(totalKm * 0.621371 * 10) / 10,
    totalAscent: Math.round(walking.reduce((n, s) => n + (s.ascent || 0), 0)),
    totalDescent: Math.round(walking.reduce((n, s) => n + (s.descent || 0), 0)),
    start: slice[0],
    end: slice[slice.length - 1],
  };
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Merge per-stage GPX track files into one downloadable GPX. */
export async function buildLegGpx(leg: LegStats): Promise<Blob> {
  const walking = leg.walking;
  const parts: string[] = [];
  for (const stage of walking) {
    const url = dataUrl(`data/gpx/stage-${stage.id}.gpx`);
    const res = await fetch(url);
    if (!res.ok) continue;
    const text = await res.text();
    const pts = [...text.matchAll(/<trkpt\b[^>]*>[\s\S]*?<\/trkpt>/gi)].map((m) => m[0]);
    if (!pts.length) continue;
    parts.push(
      `<trk><name>${escapeXml(stage.title)}</name><trkseg>\n${pts.join("\n")}\n</trkseg></trk>`,
    );
  }
  const name = `Via Francigena ${leg.start.title} → ${leg.end.title}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Via Francigena 2027 Pilgrimage Planner" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${escapeXml(name)}</name></metadata>
${parts.join("\n")}
</gpx>`;
  return new Blob([xml], { type: "application/gpx+xml" });
}

export function downloadBlob(blob: Blob, filename: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
