import { createFileRoute } from "@tanstack/react-router";
import { YOCINEMA_ONLY_CATALOG } from "@/lib/catalog";
import { isDrizzleDatabaseConfigured } from "@/lib/db.server";
import { getBunnyCdnOriginServer } from "@/lib/env.server";
import { createServerAuthClient, mobileJson, mobileOptions } from "@/lib/mobile-auth.server";
import { marzpayConfigured } from "@/lib/marzpay.server";
import { yocinemaConfigured } from "@/lib/yocinema.server";

let cachedHealthCounts: {
  expiresAt: number;
  counts: { movies: number; series: number; plans: number; genres: number };
} | null = null;

export const Route = createFileRoute("/api/mobile/health")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),
      GET: async ({ request }) => {
        const startedAt = Date.now();
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const authClient = await createServerAuthClient();
        const bunnyCdnConfigured = Boolean(getBunnyCdnOriginServer());

        const now = Date.now();
        if (cachedHealthCounts && cachedHealthCounts.expiresAt > now) {
          return mobileJson(
            {
              ok: true,
              databaseConnected: true,
              authConfigured: Boolean(authClient),
              drizzleDbConfigured: isDrizzleDatabaseConfigured(),
              yocinemaConfigured: yocinemaConfigured(),
              marzpayConfigured: marzpayConfigured(),
              bunnyCdnConfigured,
              counts: cachedHealthCounts.counts,
              latencyMs: Date.now() - startedAt,
              serverTime: new Date().toISOString(),
            },
            200,
            request,
          );
        }

        try {
          let moviesCountQuery = supabaseAdmin
            .from("movies")
            .select("id", { count: "exact", head: true })
            .eq("published", true);
          let seriesCountQuery = supabaseAdmin
            .from("series")
            .select("id", { count: "exact", head: true })
            .eq("published", true);
          if (YOCINEMA_ONLY_CATALOG) {
            moviesCountQuery = moviesCountQuery.not("yocinema_id", "is", null).neq("yocinema_id", "");
            seriesCountQuery = seriesCountQuery.not("yocinema_id", "is", null).neq("yocinema_id", "");
          }

          const [moviesRes, seriesRes, plansRes, genresRes] = await Promise.all([
            moviesCountQuery,
            seriesCountQuery,
            supabaseAdmin
              .from("subscription_plans")
              .select("id", { count: "exact", head: true })
              .eq("active", true),
            supabaseAdmin.from("genres").select("id", { count: "exact", head: true }),
          ]);

          const dbError =
            moviesRes.error || seriesRes.error || plansRes.error || genresRes.error;
          const counts = {
            movies: moviesRes.count ?? 0,
            series: seriesRes.count ?? 0,
            plans: plansRes.count ?? 0,
            genres: genresRes.count ?? 0,
          };
          if (!dbError) {
            cachedHealthCounts = { expiresAt: Date.now() + 15_000, counts };
          }

          return mobileJson(
            {
              ok: !dbError,
              databaseConnected: !dbError,
              authConfigured: Boolean(authClient),
              drizzleDbConfigured: isDrizzleDatabaseConfigured(),
              yocinemaConfigured: yocinemaConfigured(),
              marzpayConfigured: marzpayConfigured(),
              bunnyCdnConfigured,
              counts,
              latencyMs: Date.now() - startedAt,
              serverTime: new Date().toISOString(),
            },
            dbError ? 503 : 200,
            request,
          );
        } catch {
          return mobileJson(
            {
              ok: false,
              databaseConnected: false,
              authConfigured: Boolean(authClient),
              drizzleDbConfigured: isDrizzleDatabaseConfigured(),
              yocinemaConfigured: yocinemaConfigured(),
              marzpayConfigured: marzpayConfigured(),
              bunnyCdnConfigured,
              counts: { movies: 0, series: 0, plans: 0, genres: 0 },
              latencyMs: Date.now() - startedAt,
              serverTime: new Date().toISOString(),
            },
            503,
            request,
          );
        }
      },
    },
  },
});
