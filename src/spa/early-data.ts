/**
 * Consume JSON kicked off by the inline <head> bootstrap on stage.html
 * (window.__vfEarly). Lets stages + stay sheets download in parallel with
 * app.js / CSS instead of waiting for module parse on Slow 4G.
 */
import type { Stage } from "../lib/types";
import type { Stay } from "../lib/accommodations";

export type EarlyStaysPayload = { accommodations?: Stay[] } | null;

export type EarlyCache = {
  stages?: Promise<Stage[]>;
  staysById?: Record<string, Promise<EarlyStaysPayload>>;
};

declare global {
  interface Window {
    __vfEarly?: EarlyCache;
  }
}

export function earlyStagesPromise(): Promise<Stage[]> | null {
  return window.__vfEarly?.stages ?? null;
}

export function earlyStaysPromise(stageId: string): Promise<EarlyStaysPayload> | null {
  return window.__vfEarly?.staysById?.[String(stageId)] ?? null;
}
