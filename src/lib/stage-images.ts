import { dataUrl } from "./paths";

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
}

export interface StageImagesBundle {
  _meta?: Record<string, unknown>;
  hero_highlights: number[];
  stages: StageImage[];
}

let cache: StageImagesBundle | null = null;

export async function getStageImages(): Promise<StageImagesBundle> {
  if (cache) return cache;
  const res = await fetch(dataUrl("data/stage-images-bundle.json"));
  if (!res.ok) throw new Error("Could not load stage-images-bundle.json");
  cache = (await res.json()) as StageImagesBundle;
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

/** Resize a Wikimedia Commons thumb URL to a target display width. */
export function wikiThumbUrl(url: string, width: number): string {
  if (!url) return url;
  const cleaned = url.replace(/[?&]utm_[^&]+/g, "");
  if (/\/\d+px-/.test(cleaned)) return cleaned.replace(/\/\d+px-/, `/${width}px-`);
  return cleaned;
}

export function wikiSrcset(url: string, widths: number[] = [500, 800, 1280]): string {
  return widths.map((w) => `${wikiThumbUrl(url, w)} ${w}w`).join(", ");
}
