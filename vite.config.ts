import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, type Plugin } from "vite";

const LIBAV_DEV_FILES: Record<string, string> = {
  "/libav/avbridge/libav-avbridge.mjs": "text/javascript; charset=utf-8",
  "/libav/avbridge/libav-6.8.8.0-avbridge.wasm.mjs": "text/javascript; charset=utf-8",
  "/libav/avbridge/libav-6.8.8.0-avbridge.wasm.wasm": "application/wasm",
};

function servePublicLibavDevPlugin(): Plugin {
  return {
    name: "meetshield-serve-public-libav-dev",
    apply: "serve",
    configureServer(server) {
      // Serve unmodified LGPL libav.js files directly during dev so dynamic browser
      // imports bypass Vite's /public transform restriction identically to production.
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url?.split("?")[0] ?? "";
        const contentType = LIBAV_DEV_FILES[rawUrl];
        if (!contentType || (req.method !== "GET" && req.method !== "HEAD")) {
          next();
          return;
        }
        const filePath = path.resolve(process.cwd(), "public", rawUrl.slice(1));
        try {
          const stat = statSync(filePath);
          res.statusCode = 200;
          res.setHeader("Content-Type", contentType);
          res.setHeader("Content-Length", String(stat.size));
          res.setHeader("Cache-Control", "no-cache");
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(filePath).pipe(res);
        } catch {
          next();
        }
      });
    },
  };
}

function loadDotEnvLocalPlugin(): Plugin {
  return {
    name: "meetshield-load-dotenv-local",
    apply: "serve",
    config() {
      // Load non-VITE server overrides (e.g., DATABASE_URL, GOOGLE_CLIENT_*, BETTER_AUTH_*)
      // from gitignored .env.local into Node process.env during local dev without overriding
      // explicit shell/test variables or exposing secrets to browser bundles.
      const envPath = path.resolve(process.cwd(), ".env.local");
      if (!existsSync(envPath)) return;
      const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (key && process.env[key] === undefined) {
          process.env[key] = val;
        }
      }
    },
  };
}

export default defineConfig(({ command }) => {
  const nitroPreset = process.env["NITRO_PRESET"] || "node-server";
  return {
    plugins: [
      loadDotEnvLocalPlugin(),
      servePublicLibavDevPlugin(),
      tailwindcss(),
      tanstackStart({
        server: { entry: "server" },
      }),
      viteReact(),
      ...(command === "build" ? [nitro({ preset: nitroPreset })] : []),
    ],
    resolve: {
      tsconfigPaths: true,
      alias: {
        "@": path.resolve(process.cwd(), "src"),
      },
      dedupe: ["react", "react-dom", "@tanstack/react-query", "@tanstack/react-router"],
    },
    optimizeDeps: {
      // Pre-bundle lazily loaded panel and worker dependencies so Vite dev does not
      // trigger mid-analysis full page reloads when they are first imported.
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "@mediapipe/tasks-vision",
        "@radix-ui/react-alert-dialog",
        "@radix-ui/react-avatar",
        "@radix-ui/react-dialog",
        "@radix-ui/react-dropdown-menu",
        "@radix-ui/react-label",
        "@radix-ui/react-progress",
        "@radix-ui/react-select",
        "@radix-ui/react-slider",
        "@radix-ui/react-switch",
        "@radix-ui/react-tabs",
        "onnxruntime-web",
        "onnxruntime-web/wasm",
        "@tanstack/react-query",
        "@tanstack/react-router",
        "@tanstack/router-core",
        "@tanstack/router-core/ssr/client",
        "@tanstack/start-fn-stubs",
        "cookie-es",
        "jspdf",
        "lucide-react",
        "recharts",
        "seroval",
        "seroval-plugins",
        "seroval-plugins/web",
        "sonner",
        "zod",
      ],
    },
    server: {
      host: "127.0.0.1",
      port: 8080,
      warmup: {
        // Prime only the critical entry routes at boot so cold startup stays fast
        // without blocking requests while compiling lazy panels.
        clientFiles: ["./src/routes/__root.tsx", "./src/routes/index.tsx"],
      },
      watch: {
        ignored: [
          "**/datasets/**",
          "**/research/**",
          "**/ml_pipeline/**",
          "**/test-results/**",
          "**/playwright-report/**",
          "**/.output/**",
          "**/.nitro/**",
          "**/.vercel/**",
          "**/.tanstack/**",
          "**/.wrangler/**",
          "**/dist/**",
        ],
      },
    },
  };
});
