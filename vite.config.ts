import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

/** GitHub Pages project site uses /via-francigena/; local preview keeps relative ./ */
const base = process.env.VF_BASE || "./";

export default defineConfig({
  base,
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        route: resolve(root, "route.html"),
        stage: resolve(root, "stage.html"),
        join: resolve(root, "join.html"),
        planner: resolve(root, "planner.html"),
      },
    },
    target: "es2022",
    sourcemap: true,
    chunkSizeWarningLimit: 1600,
  },
  plugins: [
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      includeAssets: ["favicon.svg", "robots.txt", "sitemap.xml", "og-image.svg", "data/**/*"],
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
        globPatterns: ["**/*.{js,css,html,svg,png,ico,json,geojson,gpx,csv,webmanifest}"],
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.includes("/data/"),
            handler: "CacheFirst",
            options: {
              cacheName: "vf-route-data",
              expiration: { maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 90 },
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
