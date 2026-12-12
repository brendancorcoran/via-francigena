import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));

/** GitHub Pages project site uses /via-francigena/; local preview keeps relative ./ */
const base = process.env.VF_BASE || "./";

/** Unique per build so browsers always see a changed SW / precache revision. */
const BUILD_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function injectCreditsFragment(): Plugin {
  const ensureFragment = () => {
    const fragPath = join(root, "public/data/credits-list.fragment.html");
    if (!existsSync(fragPath)) {
      spawnSync("node", ["scripts/generate-credits-html.mjs"], { cwd: root, stdio: "inherit" });
    }
    return existsSync(fragPath) ? readFileSync(fragPath, "utf8") : "";
  };
  return {
    name: "inject-credits-fragment",
    buildStart() {
      spawnSync("node", ["scripts/generate-credits-html.mjs"], { cwd: root, stdio: "inherit" });
      // Content change alone stamps the Workbox revision — do NOT also list this
      // file in additionalManifestEntries (conflicting revisions crash SW install).
      writeFileSync(join(root, "public/build-id.txt"), BUILD_ID + "\n");
    },
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        if (!ctx.filename?.endsWith("credits.html")) return html;
        return html.replace("<!--CREDITS_FRAGMENT-->", ensureFragment());
      },
    },
  };
}

export default defineConfig({
  base,
  define: {
    __VF_BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        route: resolve(root, "route.html"),
        stage: resolve(root, "stage.html"),
        join: resolve(root, "join.html"),
        planner: resolve(root, "planner.html"),
        credits: resolve(root, "credits.html"),
      },
    },
    target: "es2022",
    sourcemap: true,
    chunkSizeWarningLimit: 1600,
  },
  plugins: [
    injectCreditsFragment(),
    VitePWA({
      registerType: "prompt",
      injectRegister: false,
      // Do NOT list files also covered by workbox.globPatterns — duplicate
      // precache entries (esp. build-id.txt with differing revisions) crash SW
      // install with add-to-cache-list-conflicting-entries.
      includeAssets: [],
      manifest: {
        name: "Via Francigena 2027 — Aigle to Rome",
        short_name: "Via Francigena",
        description:
          "Pilgrimage to Rome 2027 along the Via Francigena: 50 walking stages and 10 rest days from Aigle to St Peter's.",
        theme_color: "#08131d",
        background_color: "#ede6d4",
        display: "standalone",
        start_url: "./",
        scope: "./",
        lang: "en",
        icons: [
          {
            src: "favicon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any maskable",
          },
        ],
      },
      workbox: {
        // No additionalManifestEntries — build-id.txt is already in includeAssets /
        // globPatterns; a second entry with a different revision crashes install with
        // add-to-cache-list-conflicting-entries (empty Cache Storage on live site).
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // Do NOT precache HTML or mutable JSON — HTML uses NetworkFirst (fresh shell
        // + hashed assets stay consistent). Images/data stay runtime-cached.
        // Omit favicon.svg + manifest.webmanifest here — vite-plugin-pwa already
        // injects them from the Web App Manifest (duplicate same-URL entries).
        globPatterns: [
          "assets/*.{js,css}",
          "og-image.svg",
          "robots.txt",
          "sitemap.xml",
          "build-id.txt",
          "assets/branding/*.{svg,png,webp}",
        ],
        globIgnores: [
          "**/*.map",
          "images/**",
          "images/**/*.{jpg,jpeg,png,webp,gif}",
          "data/**",
          "data/**/*.{json,geojson,gpx,csv}",
          "assets/map-app-*",
          "assets/maplibre-gl-csp-worker-*",
          "assets/elevation-*",
          "assets/stage-*",
          "assets/route-*",
          "assets/planner-*",
          "assets/accommodations-*",
          "assets/terrain-*",
          "assets/geo-*",
          "assets/milestones-*",
          "assets/map-*.css",
        ],
        navigateFallback: null,
        runtimeCaching: [
          {
            // Fresh HTML for online users (avoids stale HTML → deleted hashed JS/CSS).
            // Offline / flaky: fall back to cache within 2s. ignoreSearch so all
            // stage.html?id=N share one cached shell.
            urlPattern: ({ request }) => request.mode === "navigate",
            handler: "NetworkFirst",
            options: {
              cacheName: "vf-html",
              networkTimeoutSeconds: 2,
              matchOptions: { ignoreSearch: true },
              expiration: { maxEntries: 24, maxAgeSeconds: 60 * 60 * 24 * 7 },
            },
          },
          {
            urlPattern: ({ url }) => /\.html(\?|$)/i.test(url.pathname),
            handler: "NetworkFirst",
            options: {
              cacheName: "vf-html",
              networkTimeoutSeconds: 2,
              matchOptions: { ignoreSearch: true },
              expiration: { maxEntries: 24, maxAgeSeconds: 60 * 60 * 24 * 7 },
            },
          },
          {
            // Mutable JSON / GeoJSON — serve cached instantly, refresh in background.
            urlPattern: ({ url }) =>
              url.pathname.includes("/data/") && /\.(json|geojson)(\?|$)/i.test(url.pathname),
            handler: "StaleWhileRevalidate",
            options: {
              cacheName: "vf-route-data",
              expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 * 30 },
            },
          },
          {
            urlPattern: ({ url }) =>
              url.pathname.includes("/data/") && /\.(gpx|csv)(\?|$)/i.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "vf-route-files",
              expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 90 },
            },
          },
          {
            urlPattern: ({ url }) =>
              url.pathname.includes("/images/") && /\.(jpg|jpeg|png|webp)(\?|$)/i.test(url.pathname),
            handler: "CacheFirst",
            options: {
              cacheName: "vf-local-images",
              expiration: { maxEntries: 80, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
          {
            // Cache Google Fonts CSS + woff2 so refresh never waits on fonts.googleapis.com.
            urlPattern: ({ url }) =>
              url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com",
            handler: "CacheFirst",
            options: {
              cacheName: "vf-google-fonts",
              expiration: { maxEntries: 30, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
          {
            urlPattern: ({ url }) =>
              /arcgisonline\.com|tile\.opentopomap\.org|openfreemap\.org|openstreetmap\.org|amazonaws\.com\/elevation-tiles-prod/.test(
                url.hostname + url.pathname,
              ) || /elevation-tiles-prod/.test(url.href),
            handler: "CacheFirst",
            options: {
              cacheName: "vf-map-tiles",
              expiration: { maxEntries: 500, maxAgeSeconds: 60 * 60 * 24 * 14 },
            },
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
});
