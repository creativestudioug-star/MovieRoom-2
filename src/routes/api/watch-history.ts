import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { parseStrictJsonBody } from "@/lib/validation.server";
import {
  clearUserWatchHistory,
  listUserWatchHistory,
  markUserWatchHistoryFinished,
  unhideUserWatchHistoryItem,
  updateUserWatchHistoryRemoval,
  upsertUserWatchHistoryItems,
} from "@/lib/watch-history.server";
import { normalizeWatchHistoryItem, type WatchHistoryItem } from "@/lib/watch-history";

const NextEpisodeSchema = z
  .object({
    watchUrl: z.string().trim().min(1).max(600),
    title: z.string().trim().max(220).default(""),
    seasonNumber: z.number().int().min(1).max(200),
    episodeNumber: z.number().int().min(1).max(5000),
    episodeId: z.string().trim().max(120).nullable().optional(),
    thumbnailUrl: z.string().trim().max(1200).nullable().optional(),
  })
  .strict();

const WatchHistoryItemSchema = z
  .object({
    itemKey: z.string().trim().min(1).max(220),
    mediaType: z.enum(["movie", "episode"]),
    catalog: z.enum(["translated", "non_translated"]).default("translated"),
    contentId: z.string().trim().max(120).nullable().optional(),
    episodeId: z.string().trim().max(120).nullable().optional(),
    slug: z.string().trim().max(180).nullable().optional(),
    detailPath: z.string().trim().max(220).nullable().optional(),
    seriesKey: z.string().trim().max(220).nullable().optional(),
    seriesSlug: z.string().trim().max(180).nullable().optional(),
    seriesTitle: z.string().trim().max(220).nullable().optional(),
    title: z.string().trim().min(1).max(220),
    episodeTitle: z.string().trim().max(220).nullable().optional(),
    posterUrl: z.string().trim().max(1200).nullable().optional(),
    thumbnailUrl: z.string().trim().max(1200).nullable().optional(),
    watchUrl: z.string().trim().min(1).max(600),
    detailUrl: z.string().trim().min(1).max(600),
    seasonNumber: z.number().int().min(1).max(200).nullable().optional(),
    episodeNumber: z.number().int().min(1).max(5000).nullable().optional(),
    nextEpisode: NextEpisodeSchema.nullable().optional(),
    positionSeconds: z.number().min(0).max(864_000),
    durationSeconds: z.number().min(0).max(864_000),
    watchedSeconds: z.number().min(0).max(864_000).optional(),
    creditsStartSeconds: z.number().min(0).max(864_000).nullable().optional(),
    finished: z.boolean().optional(),
    finishedAt: z.string().trim().max(64).nullable().optional(),
    lastWatchedAt: z.string().trim().max(64).nullable().optional(),
    updatedAtMs: z.number().int().min(1).max(4_102_444_800_000),
    removedFromContinue: z.boolean().optional(),
    hiddenFromRow: z.boolean().optional(),
    removedFromHistory: z.boolean().optional(),
  })
  .strict();

const WatchHistoryPostBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("upsert"),
      item: WatchHistoryItemSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("merge"),
      items: z.array(WatchHistoryItemSchema).max(200),
    })
    .strict(),
  z
    .object({
      action: z.literal("remove"),
      itemKey: z.string().trim().min(1).max(220),
      scope: z.enum(["continue", "history"]),
      updatedAtMs: z.number().int().min(1).max(4_102_444_800_000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("unhide"),
      itemKey: z.string().trim().min(1).max(220),
      updatedAtMs: z.number().int().min(1).max(4_102_444_800_000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("mark-watched"),
      itemKey: z.string().trim().min(1).max(220),
      updatedAtMs: z.number().int().min(1).max(4_102_444_800_000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("clear-all"),
    })
    .strict(),
]);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

async function resolveBearerUserId(request: Request): Promise<string | null> {
  const authHeader = request.headers.get("authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token || token.split(".").length !== 3) return null;

  const { resolveServerSupabaseConfig } = await import("@/lib/supabase-url.server");
  const { createDirectSupabaseFetch } = await import("@/lib/supabase-config");
  const config = resolveServerSupabaseConfig();
  if (!config.url || !config.publishableKey) {
    const { verifyLocalToken } = await import("@/integrations/supabase/local-store.server");
    const claims = verifyLocalToken(token);
    return claims?.sub ?? null;
  }

  const { createClient } = await import("@supabase/supabase-js");
  const sb = createClient(config.url, config.publishableKey, {
    global: {
      fetch: createDirectSupabaseFetch(config.publishableKey),
    },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const claimsRes = await sb.auth.getClaims(token).catch(() => null);
  if (claimsRes?.data?.claims?.sub) return claimsRes.data.claims.sub;
  const userRes = await sb.auth.getUser(token).catch(() => null);
  return userRes?.data?.user?.id ?? null;
}

export const Route = createFileRoute("/api/watch-history")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const userId = await resolveBearerUserId(request);
        if (!userId) {
          return jsonResponse({ error: "Authentication required" }, 401);
        }
        const items = await listUserWatchHistory(userId);
        return jsonResponse({ ok: true, items }, 200);
      },

      POST: async ({ request }) => {
        const userId = await resolveBearerUserId(request);
        if (!userId) {
          return jsonResponse({ error: "Authentication required" }, 401);
        }

        const parsed = await parseStrictJsonBody(request, WatchHistoryPostBodySchema, {
          maxBytes: 256_000,
        });
        if (!parsed.ok) return parsed.response;

        const body = parsed.data;
        if (body.action === "remove") {
          const items = await updateUserWatchHistoryRemoval(
            userId,
            body.itemKey,
            body.scope,
            body.updatedAtMs ?? Date.now(),
          );
          return jsonResponse({ ok: true, items }, 200);
        }
        if (body.action === "unhide") {
          const items = await unhideUserWatchHistoryItem(
            userId,
            body.itemKey,
            body.updatedAtMs ?? Date.now(),
          );
          return jsonResponse({ ok: true, items }, 200);
        }
        if (body.action === "mark-watched") {
          const items = await markUserWatchHistoryFinished(
            userId,
            body.itemKey,
            body.updatedAtMs ?? Date.now(),
          );
          return jsonResponse({ ok: true, items }, 200);
        }
        if (body.action === "clear-all") {
          const items = await clearUserWatchHistory(userId);
          return jsonResponse({ ok: true, items }, 200);
        }

        const rawItems: WatchHistoryItem[] =
          body.action === "upsert"
            ? [body.item as WatchHistoryItem]
            : (body.items as WatchHistoryItem[]);

        const sanitized = rawItems
          .map((it) => normalizeWatchHistoryItem(it))
          .filter((it): it is WatchHistoryItem => it !== null);

        const items = await upsertUserWatchHistoryItems(userId, sanitized);
        return jsonResponse({ ok: true, items }, 200);
      },
    },
  },
});
