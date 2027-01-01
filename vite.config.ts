import { defineConfig, type Plugin } from "vite";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));

/** Apex custom domain (threescoreyearsandten.org) is served at /. */
const base = process.env.VF_BASE || "/";

/** Unique per build (debug / cache-bust breadcrumbs). */
const BUILD_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Cookieless GoatCounter — injected once into every HTML shell (incl. 404 copy of index). */
const GOATCOUNTER_SNIPPET = `<script data-goatcounter="https://threescoreyearsandten.goatcounter.com/count" async src="https://gc.zgo.at/count.js"></script>`;

function injectGoatCounter(html: string): string {
  if (html.includes("gc.zgo.at/count.js") || html.includes("data-goatcounter=")) return html;
  if (html.includes("</head>")) {
    return html.replace("</head>", `    ${GOATCOUNTER_SNIPPET}\n  </head>`);
  }
  if (html.includes("</body>")) {
    return html.replace("</body>", `    ${GOATCOUNTER_SNIPPET}\n  </body>`);
  }
  return html;
}

const SHELL_VIEWS: Record<string, string> = {
  "index.html": "home",
  "route.html": "route",
  "stage.html": "stage",
  "stages.html": "stages",
  "planner.html": "planner",
  "join.html": "join",
  "travel.html": "travel",
  "walking-and-preparation.html": "walking-and-preparation",
  "pray.html": "pray",
  "request-a-prayer.html": "request-a-prayer",
  "prayer-calendar.html": "prayer-calendar",
  "follow.html": "follow",
  "about.html": "about",
  "letter.html": "letter",
  "history.html": "history",
  "credits.html": "credits",
  "information-sources.html": "information-sources",
};

/** Inject chrome header/footer into a standalone (non-SPA) HTML shell. */
function injectStandaloneChrome(html: string): string {
  const header = readFileSync(join(root, "src/views/templates/chrome-header.html"), "utf8");
  const footer = readFileSync(join(root, "src/views/templates/chrome-footer.html"), "utf8");
  let out = html.replace(
    '<div id="app-chrome-header"></div>',
    `<div id="app-chrome-header" data-ready="1">${header}</div>`,
  );
  out = out.replace(
    '<div id="app-chrome-footer"></div>',
    `<div id="app-chrome-footer" data-ready="1">${footer}</div>`,
  );
  return out;
}

/** Standalone guidebook page — not a SPA view; fragment injected at build time. */
function injectJourneyPage(html: string): string {
  const fragPath = join(root, "public/data/journey-content.fragment.html");
  if (!existsSync(fragPath)) {
    spawnSync("node", ["scripts/generate-journey-assets.mjs"], { cwd: root, stdio: "inherit" });
  }
  const frag = existsSync(fragPath) ? readFileSync(fragPath, "utf8") : "";
  const out = html.replace(
    '<div id="journey-fragment"></div>',
    `<div id="journey-fragment">${frag}</div>`,
  );
  return injectStandaloneChrome(out);
}

/** Companion photo-credits page for the journey guidebook. */
function injectPhotoCreditsPage(html: string): string {
  const fragPath = join(root, "public/data/photo-credits.fragment.html");
  if (!existsSync(fragPath)) {
    spawnSync("node", ["scripts/generate-journey-assets.mjs"], { cwd: root, stdio: "inherit" });
  }
  const frag = existsSync(fragPath) ? readFileSync(fragPath, "utf8") : "";
  const out = html.replace(
    '<div id="photo-credits-fragment"></div>',
    `<div id="photo-credits-fragment">${frag}</div>`,
  );
  return injectStandaloneChrome(out);
}

function readViewHtml(viewId: string): string {
  const path = join(root, "src/views/templates", `${viewId}.html`);
  let html = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (viewId === "credits") {
    const fragPath = join(root, "public/data/credits-list.fragment.html");
    const frag = existsSync(fragPath) ? readFileSync(fragPath, "utf8") : "";
    html = html.replace('<div id="credits-fragment"></div>', `<div id="credits-fragment">${frag}</div>`);
  }
  return html;
}

function spaShellPlugin(): Plugin {
  const ensureFragment = () => {
    const fragPath = join(root, "public/data/credits-list.fragment.html");
    if (!existsSync(fragPath)) {
      spawnSync("node", ["scripts/generate-credits-html.mjs"], { cwd: root, stdio: "inherit" });
    }
    return existsSync(fragPath) ? readFileSync(fragPath, "utf8") : "";
  };

  return {
    name: "vf-spa-shell",
    buildStart() {
      spawnSync("node", ["scripts/generate-credits-html.mjs"], { cwd: root, stdio: "inherit" });
      spawnSync("node", ["scripts/split-accommodations.mjs"], { cwd: root, stdio: "inherit" });
      spawnSync("node", ["scripts/generate-journey-assets.mjs"], { cwd: root, stdio: "inherit" });
      writeFileSync(join(root, "public/build-id.txt"), BUILD_ID + "\n");
      ensureFragment();
    },
    transformIndexHtml: {
      order: "pre",
      handler(html, ctx) {
        const baseName = (ctx.filename || "").split(/[/\\]/).pop() || "";
        if (baseName === "journey.html") return injectGoatCounter(injectJourneyPage(html));
        if (baseName === "photo-credits.html") return injectGoatCounter(injectPhotoCreditsPage(html));
        const viewId = SHELL_VIEWS[baseName];
        if (!viewId) return injectGoatCounter(html);
        const viewHtml = readViewHtml(viewId);
        if (!viewHtml) return injectGoatCounter(html);
        // Prerender view markup for first paint. Inline chrome header on pages
        // where crest decode under virtual-time screenshots matters (follow /
        // credits / home). Stage shells stay empty so Slow4G stay budgets hold.
        let out = html.replace(
          '<div id="app-view"></div>',
          `<div id="app-view" data-spa-ssr="${viewId}">${viewHtml}</div>`,
        );
        if (!out.includes("/assets/branding/ordinariate-crest.png")) {
          out = out.replace(
            '<link rel="preload" href="/data/stages.json" as="fetch" crossorigin />',
            `<link rel="preload" href="/assets/branding/ordinariate-crest.png" as="image" type="image/png" fetchpriority="high" />\n    <link rel="preload" href="/data/stages.json" as="fetch" crossorigin />`,
          );
        }
        if (
          viewId === "credits" ||
          viewId === "follow" ||
          viewId === "home" ||
          viewId === "information-sources" ||
          viewId === "about" ||
          viewId === "letter"
        ) {
          const header = readFileSync(join(root, "src/views/templates/chrome-header.html"), "utf8");
          out = out.replace(
            '<div id="app-chrome-header"></div>',
            `<div id="app-chrome-header" data-ready="1">${header}</div>`,
          );
        }
        return injectGoatCounter(out);
      },
    },
    closeBundle() {
      const indexPath = join(root, "dist/index.html");
      const notFoundPath = join(root, "dist/404.html");
      if (existsSync(indexPath)) {
        copyFileSync(indexPath, notFoundPath);
      }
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
        stages: resolve(root, "stages.html"),
        join: resolve(root, "join.html"),
        travel: resolve(root, "travel.html"),
        walkingAndPreparation: resolve(root, "walking-and-preparation.html"),
        planner: resolve(root, "planner.html"),
        pray: resolve(root, "pray.html"),
        requestPrayer: resolve(root, "request-a-prayer.html"),
        prayerCalendar: resolve(root, "prayer-calendar.html"),
        follow: resolve(root, "follow.html"),
        about: resolve(root, "about.html"),
        letter: resolve(root, "letter.html"),
        history: resolve(root, "history.html"),
        credits: resolve(root, "credits.html"),
        informationSources: resolve(root, "information-sources.html"),
        journey: resolve(root, "journey.html"),
        photoCredits: resolve(root, "photo-credits.html"),
      },
    },
    target: "es2022",
    sourcemap: true,
    chunkSizeWarningLimit: 1600,
  },
  plugins: [spaShellPlugin()],
});
