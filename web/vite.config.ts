import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { stylex } from "./vite-stylex.js";
import { seo } from "./seo.js";

export default defineConfig({
  // stylex first: it runs at enforce "pre" and strips types, leaving the JSX
  // for the react plugin exactly as it found it.
  plugins: [stylex(), react(), tailwindcss(), seo()],
  build: {
    // Hono serves these index files directly, including on a hard refresh.
    rolldownOptions: {
      input: {
        app: path.resolve(import.meta.dirname, "index.html"),
        docs: path.resolve(import.meta.dirname, "docs/index.html"),
        api: path.resolve(import.meta.dirname, "api/index.html"),
      },
    },
    // Emit .map files for PostHog error tracking; production Docker builds and CI
    // run `posthog-cli sourcemap process --delete-after` to inject chunk IDs,
    // upload maps, and strip .map files + sourceMappingURL comments before serving.
    sourcemap: true,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    proxy: {
      "/v1": "http://localhost:8787",
      "/health": "http://localhost:8787",
      "/skills": "http://localhost:8787",
      "/pulse": "http://localhost:8787",
    },
  },
});
