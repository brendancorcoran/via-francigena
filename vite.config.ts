import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: "./",
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        route: resolve(root, "route.html"),
        stage: resolve(root, "stage.html"),
        join: resolve(root, "join.html"),
        alpineHome: resolve(root, "alpine/index.html"),
        alpineRoute: resolve(root, "alpine/route.html"),
        alpineStage: resolve(root, "alpine/stage.html"),
        alpineJoin: resolve(root, "alpine/join.html"),
        journeyHome: resolve(root, "journey/index.html"),
        journeyRoute: resolve(root, "journey/route.html"),
        journeyStage: resolve(root, "journey/stage.html"),
        journeyJoin: resolve(root, "journey/join.html"),
        journeyPlanner: resolve(root, "journey/planner.html"),
      },
    },
    target: "es2022",
    sourcemap: true,
    chunkSizeWarningLimit: 1600,
  },
  plugins: [
    VitePWA({
      registerType: "autoUpdate",
      // Nested concept pages break relative registerSW injection — register manually via chrome.ts
      injectRegister: false,
      includeAssets: ["favicon.svg", "robots.txt", "sitemap.xml", "og-image.svg", "data/**/*"],
      manifest: {
        name: "Via Francigena 2027 — Aigle to Rome",
        short_name: "Via Francigena",
        description:
          "Pilgrimage to Rome 2027 along the Via Francigena: 50 walking stages and 10 rest days from Aigle to St Peter's.",
        theme_color: "#3d1f28",
        background_color: "#f3e8d8",
        display: "standalone",
        start_url: "./",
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
        globPatterns: ["**/*.{js,css,html,svg,png,ico,json,geojson,gpx,webmanifest}"],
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
