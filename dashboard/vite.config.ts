import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const SPA_ROUTES = [
  "/",
  "/index.html",
  "/nodes",
  "/nodes/*",
  "/users",
  "/users/*",
  "/settings",
];

const STATIC_ROOT_ASSETS = [
  "/favicon.ico",
  "/favicon.svg",
  "/site.webmanifest",
  "/apple-touch-icon.png",
  "/icon-32.png",
  "/icon-192.png",
  "/icon-512.png",
];

function cloudflareHeadersPlugin(): Plugin {
  return {
    name: "orrery-cloudflare-headers",
    apply: "build",
    generateBundle(_options, bundle) {
      const earlyHints: string[] = [];

      for (const item of Object.values(bundle)) {
        if (item.type === "asset" && item.fileName.endsWith(".css") && item.fileName.includes("/index-")) {
          earlyHints.push(`  Link: </${item.fileName}>; rel=preload; as=style; crossorigin`);
        } else if (item.type === "chunk" && item.isEntry) {
          earlyHints.push(`  Link: </${item.fileName}>; rel=preload; as=script; crossorigin`);
        } else if (item.type === "chunk" && item.name === "react-vendor") {
          earlyHints.push(`  Link: </${item.fileName}>; rel=preload; as=script; crossorigin`);
        }
      }

      earlyHints.push(
        "  Link: <https://fonts.googleapis.com>; rel=preconnect",
        "  Link: <https://fonts.gstatic.com>; rel=preconnect; crossorigin",
      );

      const lines: string[] = [
        "/*",
        "  X-Content-Type-Options: nosniff",
        "  Referrer-Policy: strict-origin-when-cross-origin",
        "  X-Frame-Options: DENY",
        "",
      ];

      for (const route of SPA_ROUTES) {
        lines.push(route, "  Cache-Control: no-cache", ...earlyHints, "");
      }

      lines.push(
        "/assets/*",
        "  Cache-Control: public, max-age=31536000, immutable",
        "",
      );

      for (const asset of STATIC_ROOT_ASSETS) {
        lines.push(asset, "  Cache-Control: public, max-age=3600", "");
      }

      this.emitFile({
        type: "asset",
        fileName: "_headers",
        source: lines.join("\n"),
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "VITE_");
  return {
    plugins: [react(), tailwindcss(), cloudflareHeadersPlugin()],
    build: {
      outDir: "dist",
      target: "es2022",
      sourcemap: env.VITE_SOURCEMAP === "1",
      cssMinify: "lightningcss",
      modulePreload: { polyfill: false },
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (
              id.includes("node_modules/react/") ||
              id.includes("node_modules/react-dom/") ||
              id.includes("node_modules/scheduler/")
            ) {
              return "react-vendor";
            }
            if (id.includes("node_modules/uplot/")) {
              return "uplot";
            }
          },
        },
      },
    },
  };
});
