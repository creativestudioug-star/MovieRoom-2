import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  mobileJson,
  mobileOptions,
  resolveMobileBearerUser,
  verifyMobileDeviceHeader,
} from "@/lib/mobile-auth.server";
import { resolveCachedCloudflareImageUrl } from "@/lib/cloudflare-images.server";
import { parseStrictJsonBody } from "@/lib/validation.server";
import {
  clearUserWatchHistory,
  getServerBatchTitleProgress,
  getServerContinueWatching,
  markUserWatchHistoryFinished,
  unhideUserWatchHistoryItem,
  updateUserWatchHistoryRemoval,
} from "@/lib/watch-history.server";
import { getUserContentPreference } from "@/lib/content-preference.server";
import { formatEpisodeCode } from "@/lib/watch-history";

const MobileContinuePostSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("batch-status"),
      titles: z
        .array(
          z
            .object({
              key: z.string().trim().min(1).max(220),
              contentId: z.string().trim().max(120).nullable().optional(),
              slug: z.string().trim().max(180).nullable().optional(),
              detailPath: z.string().trim().max(220).nullable().optional(),
              seriesSlug: z.string().trim().max(180).nullable().optional(),
              mediaType: z.enum(["movie", "series", "episode"]).optional(),
            })
            .strict(),
        )
        .max(200),
    })
    .strict(),
  z
    .object({
      action: z.literal("remove"),
      itemKey: z.string().trim().min(1).max(220),
      scope: z.enum(["continue", "history"]).default("continue"),
    })
    .strict(),
  z
    .object({
      action: z.literal("unhide"),
      itemKey: z.string().trim().min(1).max(220),
    })
    .strict(),
  z
    .object({
      action: z.literal("mark-watched"),
      itemKey: z.string().trim().min(1).max(220),
    })
    .strict(),
  z
    .object({
      action: z.literal("clear-all"),
    })
    .strict(),
]);

export const Route = createFileRoute("/api/mobile/continue-watching")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),

      /**
       * GET /api/mobile/continue-watching?type=all|movie|series&limit=20
       * Returns ready-to-draw Continue Watching items in one batched query.
       * SECURITY: Never returns video or playback URLs.
       */
      GET: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return mobileJson({ error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const url = new URL(request.url);
        const typeParam = (url.searchParams.get("type") ?? "all").toLowerCase();
        const mediaType =
          typeParam === "movie" ? "movie" : typeParam === "series" || typeParam === "episode" ? "episode" : "all";
        const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "20", 10);
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, limitRaw)) : 20;

        let catalog: "translated" | "non_translated" | "all" = "all";
        try {
          const pref = await getUserContentPreference(authUser.userId);
          if (pref === "translated" || pref === "non_translated") {
            catalog = pref;
          }
        } catch {
          // Leave "all" if preference check fails
        }

        const entries = await getServerContinueWatching(authUser.userId, {
          catalog,
          mediaType,
          limit,
        });

        const items = entries.map((e) => {
          const epCode = formatEpisodeCode(e.seasonNumber, e.episodeNumber);
          const subtitle =
            e.mediaType === "episode"
              ? [e.isNextEpisodeOffer ? "Up next" : null, epCode, e.episodeTitle].filter(Boolean).join(" · ")
              : e.remainingLabel || `${e.progressPercent}% watched`;

          return {
            item_key: e.itemKey,
            source_item_key: e.sourceItemKey,
            media_type: e.mediaType,
            catalog: e.catalog,
            movie_id: e.mediaType === "movie" ? (e.contentId ?? null) : null,
            episode_id: e.episodeId ?? (e.mediaType === "episode" ? (e.contentId ?? null) : null),
            slug: e.slug ?? e.seriesSlug ?? "",
            series_slug: e.seriesSlug ?? null,
            detail_path: e.detailPath ?? null,
            title: e.mediaType === "episode" ? e.seriesTitle || e.title : e.title,
            episode_title: e.episodeTitle ?? null,
            episode_code: epCode,
            season_number: e.seasonNumber ?? null,
            episode_number: e.episodeNumber ?? null,
            subtitle,
            poster_url: e.posterUrl
              ? resolveCachedCloudflareImageUrl(e.posterUrl, request, "poster")
              : "",
            backdrop_url: e.thumbnailUrl || e.posterUrl
              ? resolveCachedCloudflareImageUrl(e.thumbnailUrl || e.posterUrl || "", request, "banner")
              : "",
            position_seconds: e.positionSeconds,
            resume_position_seconds: e.resumePositionSeconds,
            duration_seconds: e.durationSeconds,
            progress_percent: e.progressPercent,
            remaining_seconds: e.remainingSeconds,
            remaining_label: e.remainingLabel,
            is_next_episode: e.isNextEpisodeOffer,
            is_new_episode_return: Boolean(e.isNewEpisodeReturn),
            watch_url: e.watchUrl,
            detail_url: e.detailUrl,
            last_watched_at: e.lastWatchedAt ?? new Date(e.updatedAtMs).toISOString(),
            aria_label: e.ariaLabel,
          };
        });

        return mobileJson({ ok: true, items }, 200, request);
      },

      /** POST /api/mobile/continue-watching -> Batch status lookup or row actions (remove/unhide/mark-watched/clear-all). */
      POST: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return mobileJson({ error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const parsed = await parseStrictJsonBody(request, MobileContinuePostSchema, {
          maxBytes: 128_000,
        });
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        if (body.action === "batch-status") {
          const statuses = await getServerBatchTitleProgress(authUser.userId, body.titles);
          return mobileJson({ ok: true, statuses }, 200, request);
        }
        if (body.action === "remove") {
          await updateUserWatchHistoryRemoval(authUser.userId, body.itemKey, body.scope, Date.now());
          return mobileJson({ ok: true }, 200, request);
        }
        if (body.action === "unhide") {
          await unhideUserWatchHistoryItem(authUser.userId, body.itemKey, Date.now());
          return mobileJson({ ok: true }, 200, request);
        }
        if (body.action === "mark-watched") {
          await markUserWatchHistoryFinished(authUser.userId, body.itemKey, Date.now());
          return mobileJson({ ok: true }, 200, request);
        }
        if (body.action === "clear-all") {
          await clearUserWatchHistory(authUser.userId);
          return mobileJson({ ok: true }, 200, request);
        }

        return mobileJson({ error: "Unsupported action" }, 400, request);
      },
    },
  },
});
