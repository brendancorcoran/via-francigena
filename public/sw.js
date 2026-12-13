/* Via Francigena — one-shot Workbox cleanup Service Worker.
 *
 * Replaces any prior Workbox SW: activates immediately, deletes every Cache
 * Storage entry for this origin, then unregisters itself. There is intentionally
 * NO fetch handler — native HTTP caching (GitHub Pages / Fastly) serves assets.
 * Scope is the site origin (https://threescoreyearsandten.org/), not a project path.
 */
self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(Promise.resolve());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.map((key) => caches.delete(key)));
      } catch (_) {
        /* ignore */
      }
      try {
        await self.registration.unregister();
      } catch (_) {
        /* ignore */
      }
    })(),
  );
});
