import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

/**
 * `@pierre/diffs` can lazy-load every Shiki grammar and ~100 themes. The diff
 * view uses its WASM highlighter with two themes, so swap those catalogs for
 * stubs; otherwise they all ship in the published CLI.
 */
function slimDiffHighlighter(): Plugin {
  const stubs: Record<string, string> = {
    "shiki/langs": "empty-shiki.ts",
    "shiki/wasm": "empty-shiki.ts",
    "shiki/engine/javascript": "empty-shiki.ts",
    "shiki/engine/oniguruma": "empty-shiki.ts",
    "@pierre/theming/themes": "empty-shiki.ts",
    "@pierre/highlights/themes/loader": "diff-themes.ts",
  };
  return {
    name: "slim-diff-highlighter",
    enforce: "pre",
    resolveId(source, importer) {
      const stub = importer?.includes("@pierre/diffs") ? stubs[source] : undefined;
      return stub ? resolve(import.meta.dirname, "src/lib/diff-highlighter", stub) : null;
    },
  };
}

export default defineConfig({
  plugins: [slimDiffHighlighter(), react(), tailwindcss()],
  resolve: {
    alias: { "@": resolve(import.meta.dirname, "src") },
  },
  server: {
    // Frontend iteration against a running `devintern dashboard` server.
    // DASHBOARD_API_PORT points the proxy at a source-run server (e.g. 4401).
    proxy: { "/api": `http://127.0.0.1:${process.env.DASHBOARD_API_PORT || "4400"}` },
  },
  build: { outDir: "dist" },
});
