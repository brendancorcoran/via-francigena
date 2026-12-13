/**
 * Service Worker policy (v3.19+): NEVER register a Service Worker.
 *
 * Previous versions installed Workbox, then a self-unregistering "cleanup" SW
 * that re-registered on every page — racing Android Chrome's SW lifecycle and
 * leaving returning visitors under a stale NetworkFirst controller (classic
 * intermittent ~10s HTML/JSON stalls).
 *
 * This module only unregisters existing registrations and deletes Cache Storage.
 * An identical early inline script in each HTML head starts the same purge
 * before any module runs.
 */

let purgeStarted = false;

export function purgeServiceWorkers(): void {
  if (purgeStarted) return;
  purgeStarted = true;
  if (!("serviceWorker" in navigator)) return;

  void (async () => {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((reg) => reg.unregister().catch(() => false)));
    } catch {
      /* ignore */
    }
    try {
      if (typeof caches !== "undefined" && caches.keys) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
      }
    } catch {
      /* ignore */
    }
  })();
}
