/**
 * Document-level lifetime (true pagehide) + helpers.
 * SPA views use their own AbortController from the router; this remains for
 * rare full-document unloads (tab close / hard refresh).
 */

let controller = new AbortController();
let armed = false;
const teardownHooks: Array<() => void> = [];

export function pageSignal(): AbortSignal {
  return controller.signal;
}

export function onPageTeardown(fn: () => void): void {
  teardownHooks.push(fn);
}

function runTeardown(): void {
  for (const fn of teardownHooks.splice(0)) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
  try {
    controller.abort();
  } catch {
    /* ignore */
  }
}

export function armPageLifetime(): void {
  if (armed) return;
  armed = true;
  window.addEventListener("pagehide", runTeardown, { capture: true });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      controller = new AbortController();
    }
  });
}
