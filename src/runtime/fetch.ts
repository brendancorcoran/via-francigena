/**
 * Timed, abortable fetch helpers. Never hang the UI on a stalled CDN/edge.
 */
import { pageSignal } from "./lifetime";

export class FetchTimeoutError extends Error {
  constructor(url: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms: ${url}`);
    this.name = "FetchTimeoutError";
  }
}

export type TimedFetchInit = RequestInit & {
  /** Default 8000 — long enough for Slow 4G JSON, short enough to beat "dead UI". */
  timeoutMs?: number;
  /** Extra abort signals (e.g. component unmount). Always also bound to page lifetime. */
  signal?: AbortSignal;
};

function mergeSignals(signals: AbortSignal[]): AbortSignal {
  const live = signals.filter((s) => s && !s.aborted);
  if (live.length === 0) return pageSignal();
  if (live.length === 1) return live[0];
  const merged = new AbortController();
  const onAbort = () => merged.abort();
  for (const s of live) {
    if (s.aborted) {
      merged.abort();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
  }
  return merged.signal;
}

export async function timedFetch(url: string, init: TimedFetchInit = {}): Promise<Response> {
  const { timeoutMs = 8000, signal: extra, ...rest } = init;
  const timeout = new AbortController();
  const timer = window.setTimeout(() => timeout.abort(), timeoutMs);
  const signal = mergeSignals([pageSignal(), timeout.signal, ...(extra ? [extra] : [])]);
  try {
    return await fetch(url, { ...rest, signal });
  } catch (err) {
    if (timeout.signal.aborted && !pageSignal().aborted && !extra?.aborted) {
      throw new FetchTimeoutError(url, timeoutMs);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function fetchJson<T>(url: string, init: TimedFetchInit = {}): Promise<T> {
  const res = await timedFetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return (await res.json()) as T;
}

export async function fetchJsonOrNull<T>(url: string, init: TimedFetchInit = {}): Promise<T | null> {
  try {
    const res = await timedFetch(url, init);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}
