/**
 * Page lifetime — one AbortController for the document, torn down on pagehide.
 * All data fetches and deferred map boots should honour pageSignal().
 */

let controller = new AbortController();
const teardownHooks = new Set<() => void>();

export function pageSignal(): AbortSignal {
  return controller.signal;
}

export function onPageTeardown(hook: () => void): () => void {
  teardownHooks.add(hook);
  return () => teardownHooks.delete(hook);
}

export function isPageAlive(): boolean {
  return !controller.signal.aborted;
}

function runTeardown(): void {
  if (controller.signal.aborted) return;
  controller.abort();
  for (const hook of [...teardownHooks]) {
    try {
      hook();
    } catch {
      /* ignore */
    }
  }
  teardownHooks.clear();
  controller = new AbortController();
}

let armed = false;

/** Call once from chrome bootstrap. Safe to call repeatedly. */
export function armPageLifetime(): void {
  if (armed) return;
  armed = true;
  window.addEventListener("pagehide", runTeardown, { capture: true });
  // iOS/Android bfcache restore — reset so a new visit gets a fresh signal.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      controller = new AbortController();
    }
  });
}
