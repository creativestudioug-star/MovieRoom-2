import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";

const DEV_RUNTIME_ENV_KEYS = [
  "SUPABASE_PROJECT_ID",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "VITE_SUPABASE_PROJECT_ID",
  "VITE_SUPABASE_URL",
  "VITE_SUPABASE_PUBLISHABLE_KEY",
  "DATABASE_URL",
  "YOCINEMA_API_KEY",
  "YOCINEMA_API_BASE_URL",
  "YOCINEMA_AXIS_API_BASE_URL",
  "YOCINEMA_AXIS_API_KEY",
  "YOCINEMA_SPORTS_API_KEY",
  "MUNOWATCH_API_BASE_URL",
  "MUNOWATCH_API_KEY",
  "MUNOWATCH_SYNC_INTERVAL_MINUTES",
  "MUNOWATCH_USE_BACKUP_ONLY",
  "MUNOWATCH_TICKET_SECRET",
  "PLAYBACK_TICKET_SECRET",
  "DOWNLOAD_TICKET_SECRET",
  "MARZPAY_API_KEY",
  "MARZPAY_API_SECRET",
  "BUNNY_CDN_URL",
  "BUNNY_STREAM_LIBRARY_ID",
  "BUNNY_STREAM_API_KEY",
  "BUNNY_STREAM_CDN_HOSTNAME",
  "BUNNY_STREAM_TOKEN_AUTH_KEY",
  "BUNNY_MIRROR_PLAYBACK_ENABLED",
  "B2_SOFTWATCH_PLAYBACK_ENABLED",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "R2_PUBLIC_URL",
  "PUBLIC_SITE_URL",
  "CRON_SECRET",
  "CRON_SECRET_PREVIOUS",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "TRUSTED_PROXY_COUNT",
  "AUTH_LOCKOUT_MAX_ATTEMPTS",
  "AUTH_LOCKOUT_BASE_MINUTES",
  "RIVESTREAM_BASE_URL",
  "SCRAPERAPI_BASE_URL",
  "SCRAPERAPI_KEY",
  "REAWAP_API_BASE_URL",
  "REAWAP_API_KEY",
  "TMDB_API_KEY",
  "TMDB_READ_ACCESS_TOKEN",
] as const;

const isViteDevCommand =
  process.argv.includes("dev") && !process.argv.includes("build") && !process.argv.includes("preview");

function getDevRuntimeVars(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const key of DEV_RUNTIME_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (val) vars[key] = val;
  }
  return vars;
}

export default defineConfig({
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },
      ...(isViteDevCommand
        ? {
            config: (workerConfig) => ({
              vars: {
                ...workerConfig.vars,
                ...getDevRuntimeVars(),
              },
            }),
          }
        : {}),
    }),
    tailwindcss(),
    tsConfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart({
      client: { entry: "client" },
      server: { entry: "server" },
      ...(isViteDevCommand
        ? {
            router: {
              // Keep full route code-splitting in production builds, but avoid fragile
              // `?tsr-split=component` virtual module fetches in dev mode where HMR is disabled.
              codeSplittingOptions: {
                defaultBehavior: [],
                addHmr: false,
              },
            },
          }
        : {}),
      importProtection: {
        behavior: "error",
        client: {
          files: ["**/server/**"],
          specifiers: ["server-only"],
        },
      },
    }),
    viteReact(),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
    dedupe: [
      "react",
      "react-dom",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "@tanstack/react-query",
      "@tanstack/query-core",
    ],
  },
  optimizeDeps: {
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "@tanstack/react-query",
      "@tanstack/react-router",
      "@tanstack/router-core",
      "@tanstack/history",
      "@supabase/supabase-js",
      "lucide-react",
      "sonner",
      "clsx",
      "tailwind-merge",
      "class-variance-authority",
      "zod",
      "@radix-ui/react-alert-dialog",
      "@radix-ui/react-checkbox",
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-label",
      "@radix-ui/react-progress",
      "@radix-ui/react-slider",
      "@radix-ui/react-slot",
      "@radix-ui/react-select",
      "@radix-ui/react-switch",
      "@radix-ui/react-tabs",
      "recharts",
      "tus-js-client",
      "hls.js",
    ],
    exclude: [
      "@tanstack/react-start",
      "@tanstack/react-start/client",
      "@tanstack/start-client-core",
      "@tanstack/start-storage-context",
      "drizzle-orm",
      "postgres",
      "h3-v2",
    ],
    ignoreOutdatedRequests: true,
  },
  server: {
    host: "0.0.0.0",
    port: 3000,
    allowedHosts: true,
    hmr: false,
  },
});
