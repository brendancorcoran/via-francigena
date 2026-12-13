/* Via Francigena — no Service Worker on https://threescoreyearsandten.org/.
 *
 * This file exists only so any old registration pointing at /sw.js stops
 * intercepting fetches. It intentionally has NO install/activate/fetch
 * handlers. The site never calls navigator.serviceWorker.register().
 * Pages purge leftover registrations via an early inline script + runtime.
 */
