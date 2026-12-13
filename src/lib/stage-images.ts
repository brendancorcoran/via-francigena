import { dataUrl } from "./paths";
import { fetchJson, fetchJsonOrNull } from "../runtime/fetch";

export interface StageImage {
  stage_number: number;
  town: string;
  landmark_name: string;
  category: string;
  caption: string;
  thumb_url: string;
  full_url: string;
  commons_url: string;
  width: number;
  height: number;
  author: string;
  license: string;
  license_url: string;
  local_url?: string;
}

export interface StageImagesBundle {
  _meta?: Record<string, unknown>;
  hero_highlights: number[];
  stages: StageImage[];
}

let cache: StageImagesBundle | null = null;

export async function getStageImages(): Promise<StageImagesBundle> {
  if (cache) return cache;
  cache = await fetchJson<StageImagesBundle>(dataUrl("data/stage-images-bundle.json"));
  return cache;
}

export function imageForStage(
  bundle: StageImagesBundle,
  stageId: string | number,
): StageImage | undefined {
  const n = Number(stageId);
  if (!Number.isFinite(n)) return undefined;
  return bundle.stages.find((s) => s.stage_number === n);
}

export function heroImages(bundle: StageImagesBundle): StageImage[] {
  const ids = bundle.hero_highlights || [];
  return ids
    .map((n) => bundle.stages.find((s) => s.stage_number === n))
    .filter((s): s is StageImage => Boolean(s));
}

/** Optional curated home-strip list (subset of stages). */
export async function getHeroStrip(): Promise<StageImage[]> {
  const data = await fetchJsonOrNull<StageImage[]>(dataUrl("data/hero-strip-v2.json"));
  return Array.isArray(data) ? data : [];
}

/** Deduplicate photo credits by Commons file URL (fallback: stage + author). */
export function dedupePhotoCredits(images: StageImage[]): StageImage[] {
  const seen = new Set<string>();
  const out: StageImage[] = [];
  for (const img of images) {
    const key = (img.commons_url || `${img.stage_number}:${img.author}:${img.landmark_name}`).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(img);
  }
  return out.sort((a, b) => a.stage_number - b.stage_number || a.landmark_name.localeCompare(b.landmark_name));
}

function isLocalImagePath(url: string): boolean {
  return /^(\.\/)?images\//i.test(url) || /^\/via-francigena\/images\//i.test(url);
}

/** Resolve a display URL — local repo paths preferred; Wikimedia thumbs only as fallback. */
export function imageUrl(url: string, width = 960): string {
  if (!url) return url;
  if (isLocalImagePath(url)) {
    return dataUrl(url.replace(/^\.\//, ""));
  }
  return wikiThumbUrl(url, width);
}

/** Resize a Wikimedia Commons thumb URL to a target display width. */
export function wikiThumbUrl(url: string, width: number): string {
  if (!url) return url;
  if (isLocalImagePath(url)) return imageUrl(url, width);
  const cleaned = url.replace(/[?&]utm_[^&]+/g, "");
  if (/\/\d+px-/.test(cleaned)) return cleaned.replace(/\/\d+px-/, `/${width}px-`);
  return cleaned;
}

export function wikiSrcset(url: string, widths: number[] = [500, 800, 1280]): string {
  if (!url || isLocalImagePath(url)) return "";
  return widths.map((w) => `${wikiThumbUrl(url, w)} ${w}w`).join(", ");
}

/** Preferred local path for a Home strip slide (hero/ folder). */
export function heroLocalPath(stageNumber: number): string {
  return `images/hero/stage-${String(stageNumber).padStart(2, "0")}.jpg`;
}

/** Preferred local path for a Stage detail hero. */
export function stageLocalPath(stageNumber: number): string {
  return `images/stages/stage-${String(stageNumber).padStart(2, "0")}.jpg`;
}
