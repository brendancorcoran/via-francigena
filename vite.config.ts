import { defineConfig, type Plugin } from "vite";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));

/** GitHub Pages project site uses /via-francigena/; local preview keeps relative ./ */
const base = process.env.VF_BASE || "./";

/** Unique per build (debug / cache-bust breadcrumbs). */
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
      spawnSync("node", ["scripts/split-accommodations.mjs"], { cwd: root, stdio: "inherit" });
      writeFileSync(join(root, "public/build-id.txt"), BUILD_ID + "\n");
      ensureFragment();
    },
    closeBundle() {
      // GitHub Pages SPA fallback: unknown paths boot the same shell as index.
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
        join: resolve(root, "join.html"),
        planner: resolve(root, "planner.html"),
        credits: resolve(root, "credits.html"),
      },
    },
    target: "es2022",
    sourcemap: true,
    chunkSizeWarningLimit: 1600,
  },
  plugins: [injectCreditsFragment()],
});
