import { createFileRoute } from "@tanstack/react-router";
import {
  executeLocalAuth,
  executeLocalQuery,
  executeLocalRpc,
  verifyLocalToken,
  type QueryOp,
} from "@/integrations/supabase/local-store.server";
import { resolveServerSupabaseConfig } from "@/lib/supabase-url.server";

function isLocalMode() {
  if (process.env["NODE_ENV"] === "production") return false;
  const cfg = resolveServerSupabaseConfig();
  return !cfg.url || !cfg.publishableKey;
}

const PUBLIC_READ_TABLES = new Set([
  "genres",
  "categories",
  "movies",
  "movie_genres",
  "movie_categories",
  "series",
  "seasons",
  "episodes",
  "subscription_plans",
  "android_app_releases",
]);

const SERVER_ONLY_MUTATION_TABLES = new Set([
  "user_roles",
  "subscriptions",
  "payments",
  "free_previews",
  "subscription_plans",
  "admin_audit_logs",
  "device_settings",
  "user_devices",
  "device_events",
  "android_app_releases",
  "android_apk_downloads",
  "referral_settings",
  "referral_codes",
  "referrals",
  "referral_rewards",
  "referral_withdrawals",
  "referral_audit_logs",
  "promo_codes",
  "promo_code_redemptions",
  "promo_redemption_attempts",
  "user_promo_onboarding",
]);

const USER_OWNED_WRITE_TABLES: Record<string, string> = {
  watch_history: "user_id",
  watchlist: "user_id",
  profiles: "id",
};

const ADMIN_ONLY_READ_TABLES = new Set([
  "media_sources",
  "admin_audit_logs",
  "device_events",
  "android_apk_downloads",
  "referral_audit_logs",
  "promo_codes",
  "promo_redemption_attempts",
  "yocinema_sync_logs",
  "yocinema_error_logs",
  "yocinema_api_config",
  "munowatch_sync_logs",
]);

const USER_OWNED_READ_TABLES: Record<string, string> = {
  profiles: "id",
  subscriptions: "user_id",
  payments: "user_id",
  watch_history: "user_id",
  watchlist: "user_id",
  free_previews: "user_id",
  user_devices: "user_id",
  user_roles: "user_id",
  referral_codes: "user_id",
  referrals: "referrer_user_id",
  referral_rewards: "referrer_user_id",
  referral_withdrawals: "user_id",
  promo_code_redemptions: "user_id",
  user_promo_onboarding: "user_id",
};

function isLocalAdmin(userId: string | null): boolean {
  if (!userId) return false;
  const res = executeLocalRpc("has_role", { _user_id: userId, _role: "admin" });
  return res.data === true;
}

function authorizeLocalQuery(query: QueryOp, userId: string | null): { allowed: true } | { allowed: false; message: string } {
  const table = String(query.table);
  const action = query.action;
  const admin = isLocalAdmin(userId);

  if (action === "select") {
    if (PUBLIC_READ_TABLES.has(table)) return { allowed: true };
    if (!userId) return { allowed: false, message: "Authentication required" };
    if (ADMIN_ONLY_READ_TABLES.has(table)) {
      return admin ? { allowed: true } : { allowed: false, message: "Forbidden" };
    }
    if (admin) return { allowed: true };
    const readOwnerCol = USER_OWNED_READ_TABLES[table];
    if (readOwnerCol) {
      const scopedToSelf = query.filters.some(
        (f) => f.op === "eq" && f.col === readOwnerCol && f.val === userId,
      );
      return scopedToSelf ? { allowed: true } : { allowed: false, message: "Forbidden" };
    }
    return { allowed: false, message: "Forbidden" };
  }

  if (!userId) {
    return { allowed: false, message: "Authentication required" };
  }

  // Never permit direct client writes to server-managed billing/role/security tables
  if (SERVER_ONLY_MUTATION_TABLES.has(table)) {
    return { allowed: false, message: "Forbidden: direct client mutation not permitted" };
  }

  const ownerCol = USER_OWNED_WRITE_TABLES[table];
  if (ownerCol) {
    if (table === "profiles" && action !== "update") {
      return { allowed: false, message: "Forbidden" };
    }
    if (action === "insert" || action === "upsert") {
      const items = Array.isArray(query.payload) ? query.payload : [query.payload];
      const allOwned = items.every(
        (item) => item && typeof item === "object" && (item as Record<string, unknown>)[ownerCol] === userId,
      );
      return allOwned ? { allowed: true } : { allowed: false, message: "Forbidden" };
    }
    const scopedToSelf = query.filters.some(
      (f) => f.op === "eq" && f.col === ownerCol && f.val === userId,
    );
    return scopedToSelf ? { allowed: true } : { allowed: false, message: "Forbidden" };
  }

  // All remaining tables (catalog management, etc.) require admin role
  return admin ? { allowed: true } : { allowed: false, message: "Forbidden" };
}

export const Route = createFileRoute("/api/local-db")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!isLocalMode()) {
          const isProd = process.env["NODE_ENV"] === "production";
          return new Response(
            JSON.stringify({
              error: isProd
                ? "Local DB fallback is disabled in production."
                : "Local DB disabled when Supabase is configured",
            }),
            {
              status: isProd ? 503 : 404,
              headers: { "content-type": "application/json" },
            },
          );
        }
        const body = (await request.json().catch(() => ({}))) as {
          kind?: "query" | "rpc" | "auth";
          query?: QueryOp;
          fn?: string;
          args?: Record<string, unknown>;
          action?: string;
          payload?: Record<string, unknown>;
        };
        const authHeader = request.headers.get("authorization") ?? "";
        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
        const verified = token ? verifyLocalToken(token) : null;
        const callerUserId = verified?.sub ?? null;

        let result: unknown;
        if (body.kind === "query" && body.query) {
          const authz = authorizeLocalQuery(body.query, callerUserId);
          if (!authz.allowed) {
            return new Response(
              JSON.stringify({ data: null, error: { message: authz.message, code: "42501" } }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }
          result = executeLocalQuery(body.query);
        } else if (body.kind === "rpc" && body.fn) {
          result = executeLocalRpc(body.fn, body.args ?? {}, callerUserId);
        } else if (body.kind === "auth" && body.action) {
          result = executeLocalAuth(body.action, body.payload ?? {}, token);
        } else {
          return new Response(JSON.stringify({ error: "Invalid request" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  },
});
