import { defineConfig, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));

/** GitHub Pages project site uses /via-francigena/; local preview keeps relative ./ */
const base = process.env.VF_BASE || "./";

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
      registerType: "autoUpdate",
      injectRegister: false,
      includeAssets: [
        "favicon.svg",
        "robots.txt",
        "sitemap.xml",
        "og-image.svg",
        "data/stages.json",
        "data/stage-images-bundle.json",
        "data/accommodations.json",
        "data/geojson/stages-overview.geojson",
      ],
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
        // App shell + core data only — MapLibre/elevation/stage GeoJSON/GPX cache at runtime.
        globPatterns: [
          "*.html",
          "assets/*.{js,css}",
          "favicon.svg",
          "manifest.webmanifest",
          "og-image.svg",
          "robots.txt",
          "sitemap.xml",
          "data/stages.json",
          "data/stage-images-bundle.json",
          "data/accommodations.json",
          "data/geojson/stages-overview.geojson",
          "assets/branding/*.{svg,png,webp}",
        ],
        globIgnores: [
          "**/*.map",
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
