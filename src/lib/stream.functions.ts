import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { Database } from "@/integrations/supabase/types";
import {
  DIRECT_LINKS_DISCONNECTED,
  HIDE_ALL_PUBLIC_CATALOG,
  HIDE_MUNOWATCH_CATALOG,
  HIDE_YOCINEMA_CATALOG,
  MUNOWATCH_API_DISCONNECTED,
  isVisiblePublicCatalogRecord,
} from "./catalog";
import { FREE_PREVIEW_SECONDS } from "./subscription-rules";

export type StreamAudioSource = {
  id: string;
  label: string;
  url: string;
};

export type StreamResult =
  | {
      ok: true;
      url: string;
      /** Official Bunny Stream Media Player embed URL (signed when BUNNY_STREAM_TOKEN_AUTH_KEY is set). */
      embedUrl?: string | null;
      bunnyLibraryId?: string | null;
      bunnyVideoId?: string | null;
      /** Signed server-proxy fallback URL (when `url` is a direct HTTPS CDN link) for automatic failover. */
      fallbackUrl?: string | null;
      /** Ordered list of authorized alternative direct CDN URLs (never randomly rotated). */
      fallbackUrls?: string[];
      /** CDN host serving the primary direct playback URL. */
      cdnDomain?: string | null;
      /** Stable external movie ID matched from movieslinks.txt / munowatch_id. */
      externalMovieId?: string | null;
      /** Alternate server-authorized audio sources (e.g. Original vs Translated) for audio track switching / silent-track recovery. */
      alternateAudioSources?: StreamAudioSource[];
      subtitleUrl: string | null;
      subtitleLabel: string | null;
      /** null for premium users; seconds of free preview left for everyone else */
      previewRemaining: number | null;
      /** Server-fetched resume position in seconds so the watch route avoids an extra client DB round-trip. */
      resumePosition?: number;
      provider?: "yocinema" | "munowatch" | "bunny" | "storage" | "direct";
      /** Server-side time taken to resolve stream URL and verify entitlement (ms). */
      resolveMs?: number;
      /** Non-sensitive detected video container format (never includes URL or token). */
      videoFormat?: "mp4" | "hls" | "webm" | "mkv" | "unknown";
      /** Non-sensitive quality label if provided by upstream (e.g. 1080p, 720p). */
      videoQuality?: string | null;
      /** Non-sensitive backend link cache status for telemetry. */
      cacheStatus?: "hit-l1" | "hit-redis" | "deduped" | "miss" | "refreshed" | "bypass";
      /** Resolved movie ID & title so the watch page can mount VideoPlayer immediately before movie details finish loading. */
      movieId?: string;
      title?: string;
    }
  | { ok: false; reason: "preview-used" | "promo-expired" | "not-found" | "provider-error"; message?: string };

export type WarmStreamResult = {
  ok: boolean;
  /** Safe public HTTPS origin (scheme + host only, never a playable URL) for `<link rel="preconnect">`. */
  preconnectOrigin: string | null;
  /** True when playback will use HLS (.m3u8) so the client can eagerly warm `hls.js`. */
  isHls: boolean;
};

export type ViewingAccessStatus = {
  hasUnlimitedAccess: boolean;
  reason: "admin" | "active" | "promotional" | "expired" | "promo-expired" | "unconfirmed-payment" | "none";
  accessType?: "admin" | "paid" | "promotional" | "none";
  expiresAt: string | null;
  previewRemaining: number | null;
  previewLimitSeconds: number;
};

const PAID_SIGNED_URL_TTL_SECONDS = 60 * 30; // 30-minute short-lived signed playback URL

const target = z.union([
  z
    .object({
      movieId: z.string().uuid(),
      movieSlug: z
        .string()
        .trim()
        .min(1)
        .max(160)
        .regex(/^[a-zA-Z0-9_-]+$/)
        .optional(),
    })
    .strict(),
  z.object({ episodeId: z.string().uuid() }).strict(),
]);

const streamTarget = z.union([
  z
    .object({
      movieId: z.string().uuid(),
      movieSlug: z
        .string()
        .trim()
        .min(1)
        .max(160)
        .regex(/^[a-zA-Z0-9_-]+$/)
        .optional(),
      forceRefresh: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      movieSlug: z
        .string()
        .trim()
        .min(1)
        .max(160)
        .regex(/^[a-zA-Z0-9_-]+$/),
      forceRefresh: z.boolean().optional(),
    })
    .strict(),
  z.object({ episodeId: z.string().uuid(), forceRefresh: z.boolean().optional() }).strict(),
]);

const beatInput = z
  .object({
    movieId: z.string().uuid().optional(),
    episodeId: z.string().uuid().optional(),
    action: z.enum(["start", "tick", "pause"]).optional(),
  })
  .strict();

function computeResumeSeconds(
  row: { position_seconds?: number | null; duration_seconds?: number | null } | null | undefined,
): number {
  if (!row || typeof row.position_seconds !== "number" || row.position_seconds <= 0) return 0;
  if (row.duration_seconds && row.position_seconds > row.duration_seconds - 30) return 0;
  return Math.floor(row.position_seconds);
}

/**
 * Public, read-only stream pre-warmer called while a user views a movie/series detail page or
 * hovers/touches Watch Now. Populates the server-side YoCinema Hop-1 CDN redirect cache (4m TTL)
 * and returns ONLY the public HTTPS CDN origin (`https://host`) + `isHls` flag for `<link rel="preconnect">`
 * and `hls.js` preloading.
 *
 * SECURITY: Never returns playable URLs, signed tokens, or tickets; never modifies view counts or
 * starts/touches the 2-minute free-preview timer.
 */
export const warmStreamSource = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => target.parse(d))
  .handler(async ({ data }): Promise<WarmStreamResult> => {
    if (HIDE_ALL_PUBLIC_CATALOG || MUNOWATCH_API_DISCONNECTED) {
      return { ok: false, preconnectOrigin: null, isHls: false };
    }
    try {
      const { assertProviderAccessForCurrentRequest } = await import("./content-preference.server");
      await assertProviderAccessForCurrentRequest("translated", {
        contextLabel: "warmStreamSource",
      });
    } catch {
      return { ok: false, preconnectOrigin: null, isHls: false };
    }
    try {
      const yo = await import("./yocinema.server");
      const { getServerEnv } = await import("./env.server");
      const { loadCachedEpisodeStreamBundle, loadCachedMovieStreamBundleById } = await import(
        "./storage-stream.server"
      );

      let src: Database["public"]["Tables"]["media_sources"]["Row"] | null = null;
      let fallbackData: Record<string, unknown> | null = null;
      const isLiveMovieSlugWarm = Boolean(
        "movieId" in data &&
          !HIDE_MUNOWATCH_CATALOG &&
          data.movieSlug &&
          /-mw-\d+$/i.test(data.movieSlug),
      );
      if ("movieId" in data) {
        if (!isLiveMovieSlugWarm) {
          const bundle = await loadCachedMovieStreamBundleById(data.movieId);
          src = bundle.mediaSource;
          fallbackData = bundle.movie as Record<string, unknown> | null;
        }
      } else {
        const bundle = await loadCachedEpisodeStreamBundle(data.episodeId);
        src = bundle.mediaSource;
        fallbackData = bundle.episode as Record<string, unknown> | null;
      }
      const fallbackRes = { data: fallbackData };
      const { BUNNY_EMBED_ORIGIN, getBunnyServerConfig, resolveBunnySourceFromMediaRow } = await import(
        "./bunny-stream.server"
      );
      const bunnyCfg = getBunnyServerConfig();
      const bunnyRef = resolveBunnySourceFromMediaRow(
        src,
        bunnyCfg.defaultLibraryId ?? undefined,
        bunnyCfg.cdnHostname ?? undefined,
      );

      if (bunnyRef) {
        return {
          ok: true,
          preconnectOrigin: BUNNY_EMBED_ORIGIN,
          isHls: false,
        };
      }

      const cdn = bunnyCfg.cdnHostname ?? getServerEnv("BUNNY_STREAM_CDN_HOSTNAME")?.replace(/^https?:\/\//, "").replace(/\/$/, "");
      if (src?.bunny_video_id && cdn) {
        return {
          ok: true,
          preconnectOrigin: yo.extractSafePreconnectOrigin(`https://${cdn}`),
          isHls: true,
        };
      }

      let yocinemaMovieId: string | null = src?.yocinema_movie_id ?? null;
      let yocinemaSeason: number | null = src?.yocinema_season ?? null;
      let yocinemaEpisode: number | null = src?.yocinema_episode ?? null;

      if (!yocinemaMovieId && fallbackRes.data) {
        if ("movieId" in data) {
          yocinemaMovieId = (fallbackRes.data as { yocinema_id?: string | null }).yocinema_id ?? null;
        } else {
          const ep = fallbackRes.data as {
            season_number?: number | null;
            episode_number?: number | null;
            series?: { yocinema_id?: string | null } | null;
          };
          if (ep.series?.yocinema_id) {
            yocinemaMovieId = ep.series.yocinema_id;
            yocinemaSeason = ep.season_number ?? 1;
            yocinemaEpisode = ep.episode_number ?? 1;
          }
        }
      }

      if (yocinemaMovieId && !HIDE_YOCINEMA_CATALOG && yo.yocinemaConfigured()) {
        const resolved = await yo
          .resolveYocinemaPlayRedirect({
            yocinemaId: yocinemaMovieId,
            season: yocinemaSeason,
            episode: yocinemaEpisode,
            audioType: "translated",
          })
          .catch(() => null);
        const preconnectOrigin = yo.extractSafePreconnectOrigin(resolved?.cdnUrl);
        const isHls = Boolean(resolved?.cdnUrl && /\.m3u8($|\?)/i.test(resolved.cdnUrl));
        return { ok: true, preconnectOrigin, isHls };
      }

      const munoMod = await import("./munowatch.server");
      const munoUrlRef = munoMod.parseMunowatchRefFromVideoUrl(src?.video_url);
      let munowatchId: string | null =
        src?.munowatch_movie_id ??
        (munoUrlRef && munoUrlRef.kind !== "series" ? munoUrlRef.id : null) ??
        null;
      let munowatchSeriesCode: string | null =
        src?.munowatch_series_code ??
        (munoUrlRef && munoUrlRef.kind === "series" ? munoUrlRef.code : null) ??
        null;
      let munowatchSeasonNum = 1;
      let munowatchEpisodeNum = 1;

      if (!munowatchId && fallbackRes.data) {
        if ("movieId" in data) {
          munowatchId = (fallbackRes.data as { munowatch_id?: string | null }).munowatch_id ?? null;
        } else {
          const epFallback = fallbackRes.data as {
            season_number?: number | null;
            episode_number?: number | null;
            munowatch_episode_id?: string | null;
            series?: { munowatch_series_code?: string | null } | null;
          };
          munowatchId = epFallback.munowatch_episode_id ?? null;
          if (!munowatchSeriesCode && epFallback.series?.munowatch_series_code) {
            munowatchSeriesCode = epFallback.series.munowatch_series_code;
          }
          munowatchSeasonNum = epFallback.season_number ?? 1;
          munowatchEpisodeNum = epFallback.episode_number ?? 1;
        }
      }

      // Live MunoWatch catalog lookup when movie/episode is served directly from MunoWatch API (not in Supabase DB)
      let livePreconnectUrl: string | null = null;
      if (!munowatchId && !munowatchSeriesCode && !HIDE_MUNOWATCH_CATALOG) {
        const { lookupLiveMunowatchStreamRef } = await import("./munowatch-live.server");
        const liveRef =
          "movieId" in data
            ? await lookupLiveMunowatchStreamRef({
                movieId: data.movieId,
                ...(data.movieSlug ? { movieSlug: data.movieSlug } : {}),
              })
            : await lookupLiveMunowatchStreamRef({ episodeId: data.episodeId });
        if (liveRef?.munowatchId) {
          munowatchId = liveRef.munowatchId;
        }
        if (liveRef?.playingurl && munoMod.isSafeMunowatchMediaUrl(liveRef.playingurl)) {
          livePreconnectUrl = liveRef.playingurl;
        }
      }

      // Dedicated Backblaze B2 SoftWatch backup preconnect fast-path (only when B2 playback is enabled)
      if (munowatchId) {
        const {
          buildSoftwatchBackblazePlayback,
          isSoftwatchBackblazePlaybackEnabled,
          lookupReadySoftwatchBackblazeMirror,
        } = await import("./softwatch-backblaze.server");
        if (isSoftwatchBackblazePlaybackEnabled()) {
          const b2Mirror = await lookupReadySoftwatchBackblazeMirror(
            munowatchId,
            "movieId" in data ? "movie" : "episode",
          );
          if (b2Mirror) {
            const b2Playback = await buildSoftwatchBackblazePlayback(b2Mirror, {
              expiresInSeconds: 120,
            });
            if (b2Playback) {
              return {
                ok: true,
                preconnectOrigin: b2Playback.preconnectOrigin,
                isHls: b2Playback.isHls,
              };
            }
          }
        }
      }

      // Dedicated Bunny Stream mirror preconnect fast-path (only when Bunny playback is explicitly enabled)
      if (munowatchId) {
        const {
          buildBunnyMirrorPlayback,
          isBunnyMirrorPlaybackEnabled,
          lookupReadyBunnyMirror,
        } = await import("./bunny-mirror.server");
        if (isBunnyMirrorPlaybackEnabled()) {
          const mirror = await lookupReadyBunnyMirror(
            munowatchId,
            "movieId" in data ? "movie" : "episode",
          );
          if (mirror) {
            const mirrorPlayback = buildBunnyMirrorPlayback(mirror, {
              expiresUnixSec: Math.floor(Date.now() / 1000) + 60,
            });
            if (mirrorPlayback) {
              return {
                ok: true,
                preconnectOrigin: mirrorPlayback.preconnectOrigin,
                isHls: mirrorPlayback.isHls,
              };
            }
          }
        }
      }

      if (livePreconnectUrl) {
        return {
          ok: true,
          preconnectOrigin: yo.extractSafePreconnectOrigin(livePreconnectUrl),
          isHls: /\.m3u8($|\?)/i.test(livePreconnectUrl),
        };
      }

      // Direct CDN preconnect fast-path (movies.playback_url, media_sources.video_url, or verified movieslinks.txt ID)
      const { classifyStreamingUrl, doesDirectRecordMatchMovie } = await import("./direct-cdn");
      const { lookupDirectCdnMovieByIdOrSlug, lookupDirectCdnRecordByExternalId } = await import(
        "./direct-cdn.server"
      );
      const directMovieUrl =
        fallbackRes.data && "playback_url" in fallbackRes.data
          ? (fallbackRes.data as { playback_url?: string | null }).playback_url
          : null;
      const directCatalogHit =
        !fallbackRes.data && "movieId" in data && !HIDE_MUNOWATCH_CATALOG
          ? lookupDirectCdnMovieByIdOrSlug(data.movieId)
          : null;
      const rawDirectById = munowatchId ? lookupDirectCdnRecordByExternalId(munowatchId) : null;
      const verifiedDirectById =
        rawDirectById &&
        (!fallbackRes.data ||
          !("movieId" in data) ||
          !rawDirectById.record ||
          doesDirectRecordMatchMovie(
            {
              title: (fallbackRes.data as { title?: string | null }).title,
              vj_name: (fallbackRes.data as { vj_name?: string | null }).vj_name,
              slug: (fallbackRes.data as { slug?: string | null }).slug,
              munowatch_id: munowatchId,
            },
            rawDirectById.record,
          ))
          ? rawDirectById
          : null;
      const directCandidate =
        (directMovieUrl && classifyStreamingUrl(directMovieUrl).isPlayableDirect ? directMovieUrl : null) ??
        (src?.video_url && classifyStreamingUrl(src.video_url).isPlayableDirect ? src.video_url : null) ??
        verifiedDirectById?.playbackUrl ??
        directCatalogHit?.playbackUrl ??
        null;
      if (directCandidate) {
        return {
          ok: true,
          preconnectOrigin: yo.extractSafePreconnectOrigin(directCandidate),
          isHls: /\.m3u8($|\?)/i.test(directCandidate),
        };
      }

      if (munowatchId) {
        const resolvedUrl = await munoMod.resolveMunowatchPlayUrl(munowatchId).catch(() => null);
        return {
          ok: true,
          preconnectOrigin: yo.extractSafePreconnectOrigin(resolvedUrl),
          isHls: Boolean(resolvedUrl && /\.m3u8($|\?)/i.test(resolvedUrl)),
        };
      }

      if (munowatchSeriesCode) {
        const resolvedSeries = await munoMod
          .resolveMunowatchSeriesPlayUrl(munowatchSeriesCode, munowatchSeasonNum, munowatchEpisodeNum)
          .catch(() => null);
        return {
          ok: true,
          preconnectOrigin: yo.extractSafePreconnectOrigin(resolvedSeries?.cdnUrl),
          isHls: Boolean(resolvedSeries?.cdnUrl && /\.m3u8($|\?)/i.test(resolvedSeries.cdnUrl)),
        };
      }

      if (src?.video_url && !src.video_url.startsWith("munowatch://")) {
        return {
          ok: true,
          preconnectOrigin: yo.extractSafePreconnectOrigin(src.video_url),
          isHls: /\.m3u8($|\?)/i.test(src.video_url),
        };
      }

      return { ok: false, preconnectOrigin: null, isHls: false };
    } catch {
      return { ok: false, preconnectOrigin: null, isHls: false };
    }
  });

/** Server-verified viewing access & remaining free-preview allowance (never trusts client storage). */
export const getViewingAccessStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<ViewingAccessStatus> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { verifyActiveSubscription, getRemainingPreviewSeconds } = await import("./access.server");
    const [verification, remaining] = await Promise.all([
      verifyActiveSubscription(supabaseAdmin, context.userId),
      getRemainingPreviewSeconds(supabaseAdmin, context.userId),
    ]);
    const previewRemaining = verification.hasUnlimitedAccess ? null : remaining;

    return {
      hasUnlimitedAccess: verification.hasUnlimitedAccess,
      reason: verification.reason,
      accessType: verification.accessType ?? (verification.hasUnlimitedAccess ? "paid" : "none"),
      expiresAt: verification.expiresAt,
      previewRemaining,
      previewLimitSeconds: FREE_PREVIEW_SECONDS,
    };
  });

/** Premium users get the full stream; free users get a cumulative 2-minute preview tracked on the server. */
export const getStream = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => streamTarget.parse(d))
  .handler(async ({ data, context }): Promise<StreamResult> => {
    if (HIDE_ALL_PUBLIC_CATALOG || MUNOWATCH_API_DISCONNECTED) {
      return {
        ok: false,
        reason: "not-found",
        message: "Movie streaming is currently unavailable.",
      };
    }
    const streamStartedAt = Date.now();
    const [
      { supabaseAdmin },
      { verifyActiveSubscription, getRemainingPreviewSeconds },
    ] = await Promise.all([
      import("@/integrations/supabase/client.server"),
      import("./access.server"),
    ]);

    // Start read-only subscription & preview checks immediately in parallel with stream lookup
    const accessPromise = verifyActiveSubscription(supabaseAdmin, context.userId);
    const previewPromise = getRemainingPreviewSeconds(supabaseAdmin, context.userId);

    // Resolve slug or ID & published state in parallel with subscription, preview, media_sources, and watch_history checks
    let resolvedMovieId: string | null = "movieId" in data ? data.movieId : null;
    let moviePublished: boolean | null = null;
    let movieSlugFallback: string | null = "movieSlug" in data ? (data.movieSlug ?? null) : null;
    let movieYocinemaFallback: string | null = null;
    let movieMunowatchFallback: string | null = null;
    let movieMunowatchSeriesFallback: string | null = null;
    const episodeId: string | null = "episodeId" in data ? data.episodeId : null;

    type SlimMovieMeta = {
      id: string;
      published: boolean | null;
      slug: string | null;
      title?: string | null;
      vj_name?: string | null;
      yocinema_id: string | null;
      munowatch_id?: string | null;
      munowatch_series_code?: string | null;
    };

    type SlimEpisodeMeta = {
      id: string;
      season_number: number | null;
      episode_number: number | null;
      series: {
        published?: boolean | null;
        title?: string | null;
        vj_name?: string | null;
        yocinema_id?: string | null;
        munowatch_series_code?: string | null;
      } | null;
    };

    const {
      loadCachedEpisodeStreamBundle,
      loadCachedMovieStreamBundleById,
      loadCachedMovieStreamBundleBySlug,
      resolveSupabaseStorageStreamUrl,
    } = await import("./storage-stream.server");
    const forceRefresh = Boolean(data.forceRefresh);
    let movieMeta: SlimMovieMeta | null = null;
    let isLiveMunowatchTarget = false;
    let liveDirectPlayingUrl: string | null = null;
    let epMeta: SlimEpisodeMeta | null = null;
    type MediaSourceRow = Database["public"]["Tables"]["media_sources"]["Row"] & {
      munowatch_movie_id?: string | null;
      munowatch_series_code?: string | null;
    };
    let srcRes: { data: MediaSourceRow | null };
    let historyRes: { data: { position_seconds?: number | null; duration_seconds?: number | null } | null };
    let verification: Awaited<typeof accessPromise>;
    let rawPreviewRemaining: number;

    if (resolvedMovieId) {
      const isLiveSlugHint = Boolean(
        !HIDE_MUNOWATCH_CATALOG && movieSlugFallback && /-mw-\d+$/i.test(movieSlugFallback),
      );
      // Fast path: run live MunoWatch/SoftWatch lookup in parallel with per-user auth/resume checks.
      // For live `-mw-<id>` slugs, skip redundant Supabase movies/media_sources lookups (0ms vs 2 DB round-trips).
      const liveLookupPromise = !HIDE_MUNOWATCH_CATALOG
        ? import("./munowatch-live.server")
            .then(({ lookupLiveMunowatchStreamRef }) =>
              lookupLiveMunowatchStreamRef({
                movieId: resolvedMovieId,
                movieSlug: movieSlugFallback,
              }),
            )
            .catch(() => null)
        : Promise.resolve(null);
      const historyPromise = Promise.race([
        Promise.resolve(
          supabaseAdmin
            .from("watch_history")
            .select("position_seconds, duration_seconds")
            .eq("user_id", context.userId)
            .eq("movie_id", resolvedMovieId)
            .maybeSingle(),
        ).catch(() => ({ data: null })),
        new Promise<{ data: null }>((resolve) => setTimeout(() => resolve({ data: null }), 400)),
      ]);
      const unpublishedModPromise = !HIDE_MUNOWATCH_CATALOG
        ? import("./unpublished-movies.server")
            .then(async (m) => ({
              snap: await m.getUnpublishedMoviesSnapshot(),
              isLiveMovieUnpublished: m.isLiveMovieUnpublished,
            }))
            .catch(() => null)
        : Promise.resolve(null);
      const [acc, prev, bundle, histRes, liveHit, unpublishedData] = await Promise.all([
        accessPromise,
        previewPromise,
        isLiveSlugHint
          ? Promise.resolve({ movie: null, mediaSource: null })
          : loadCachedMovieStreamBundleById(resolvedMovieId, forceRefresh),
        historyPromise,
        liveLookupPromise,
        unpublishedModPromise,
      ]);
      verification = acc;
      rawPreviewRemaining = prev;
      movieMeta = (bundle.movie as SlimMovieMeta | null) ?? null;
      srcRes = { data: bundle.mediaSource };
      historyRes = histRes;
      if (!movieMeta && liveHit) {
        isLiveMunowatchTarget = true;
        liveDirectPlayingUrl = liveHit.playingurl ?? null;
        const isUnpublishedLive = unpublishedData
          ? unpublishedData.isLiveMovieUnpublished(
              { munowatch_id: liveHit.munowatchId, slug: liveHit.slug },
              unpublishedData.snap,
            )
          : false;
        movieMeta = {
          id: resolvedMovieId,
          published: !isUnpublishedLive,
          slug: liveHit.slug,
          title: liveHit.title,
          yocinema_id: null,
          munowatch_id: liveHit.munowatchId,
          munowatch_series_code: null,
        };
      }
      if (!movieMeta && isLiveSlugHint) {
        const dbFallback = await loadCachedMovieStreamBundleById(resolvedMovieId, forceRefresh);
        movieMeta = (dbFallback.movie as SlimMovieMeta | null) ?? null;
        srcRes = { data: dbFallback.mediaSource };
      }
      if (!movieMeta) {
        return { ok: false, reason: "not-found" };
      }
    } else if ("movieSlug" in data && data.movieSlug) {
      const targetMovieSlug = data.movieSlug;
      const isLiveSlugHint = /-mw-\d+$/i.test(targetMovieSlug);
      const liveLookupPromise = !HIDE_MUNOWATCH_CATALOG
        ? import("./munowatch-live.server")
            .then(async ({ lookupLiveMunowatchStreamRef, munowatchMovieUuid }) => {
              const hit = await lookupLiveMunowatchStreamRef({ movieSlug: targetMovieSlug });
              return hit ? { hit, uuid: munowatchMovieUuid(hit.munowatchId) } : null;
            })
            .catch(() => null)
        : Promise.resolve(null);
      const unpublishedModPromise = !HIDE_MUNOWATCH_CATALOG
        ? import("./unpublished-movies.server")
            .then(async (m) => ({
              snap: await m.getUnpublishedMoviesSnapshot(),
              isLiveMovieUnpublished: m.isLiveMovieUnpublished,
            }))
            .catch(() => null)
        : Promise.resolve(null);
      const [acc, prev, bundle, liveResolved, unpublishedData] = await Promise.all([
        accessPromise,
        previewPromise,
        isLiveSlugHint
          ? Promise.resolve({ movie: null, mediaSource: null })
          : loadCachedMovieStreamBundleBySlug(targetMovieSlug, forceRefresh),
        liveLookupPromise,
        unpublishedModPromise,
      ]);
      verification = acc;
      rawPreviewRemaining = prev;
      if (bundle.movie) {
        movieMeta = bundle.movie as SlimMovieMeta;
        resolvedMovieId = movieMeta.id;
        srcRes = { data: bundle.mediaSource };
        historyRes = await Promise.race([
          supabaseAdmin
            .from("watch_history")
            .select("position_seconds, duration_seconds")
            .eq("user_id", context.userId)
            .eq("movie_id", resolvedMovieId)
            .maybeSingle(),
          new Promise<{ data: null }>((resolve) => setTimeout(() => resolve({ data: null }), 450)),
        ]);
      } else if (liveResolved) {
        isLiveMunowatchTarget = true;
        liveDirectPlayingUrl = liveResolved.hit.playingurl ?? null;
        const isUnpublishedLive = unpublishedData
          ? unpublishedData.isLiveMovieUnpublished(
              { munowatch_id: liveResolved.hit.munowatchId, slug: liveResolved.hit.slug },
              unpublishedData.snap,
            )
          : false;
        movieMeta = {
          id: liveResolved.uuid,
          published: !isUnpublishedLive,
          slug: liveResolved.hit.slug,
          title: liveResolved.hit.title,
          yocinema_id: null,
          munowatch_id: liveResolved.hit.munowatchId,
          munowatch_series_code: null,
        };
        resolvedMovieId = movieMeta.id;
        srcRes = { data: null };
        historyRes = { data: null };
      } else {
        return { ok: false, reason: "not-found" };
      }
    } else {
      // Episode path: run live MunoWatch episode lookup in parallel with Supabase DB & per-user auth/resume checks
      const liveEpPromise =
        !HIDE_MUNOWATCH_CATALOG && episodeId
          ? import("./munowatch-live.server")
              .then(({ lookupLiveMunowatchStreamRef }) => lookupLiveMunowatchStreamRef({ episodeId }))
              .catch(() => null)
          : Promise.resolve(null);
      const [acc, prev, bundle, histRes, liveEp] = await Promise.all([
        accessPromise,
        previewPromise,
        loadCachedEpisodeStreamBundle(episodeId!, forceRefresh),
        Promise.race([
          Promise.resolve(
            supabaseAdmin
              .from("watch_history")
              .select("position_seconds, duration_seconds")
              .eq("user_id", context.userId)
              .eq("episode_id", episodeId!)
              .maybeSingle(),
          ).catch(() => ({ data: null })),
          new Promise<{ data: null }>((resolve) => setTimeout(() => resolve({ data: null }), 400)),
        ]),
        liveEpPromise,
      ]);
      verification = acc;
      rawPreviewRemaining = prev;
      epMeta = (bundle.episode as SlimEpisodeMeta | null) ?? null;
      srcRes = { data: bundle.mediaSource };
      historyRes = histRes;
      if (!epMeta && liveEp && episodeId) {
        movieMunowatchFallback = liveEp.munowatchId;
        liveDirectPlayingUrl = liveEp.playingurl ?? null;
        epMeta = {
          id: episodeId,
          season_number: liveEp.seasonNumber ?? 1,
          episode_number: liveEp.episodeNumber ?? 1,
          series: {
            published: true,
            title: liveEp.seriesTitle ?? liveEp.title,
            vj_name: liveEp.vjName ?? null,
            yocinema_id: null,
            munowatch_series_code: liveEp.seriesAnchorId ?? null,
          },
        };
      }
    }

    if (movieMeta) {
      resolvedMovieId = movieMeta.id;
      moviePublished = movieMeta.published;
      movieSlugFallback = movieMeta.slug ?? movieSlugFallback;
      movieYocinemaFallback = movieMeta.yocinema_id ?? null;
      movieMunowatchFallback = movieMeta.munowatch_id ?? null;
      movieMunowatchSeriesFallback = movieMeta.munowatch_series_code ?? null;
    }

    const premium = verification.hasUnlimitedAccess;
    const isAdmin = verification.reason === "admin";
    const previewRemaining = premium ? null : rawPreviewRemaining;
    const resumePosition = computeResumeSeconds(historyRes.data);

    // Block unpublished/draft or hidden catalog media access for non-admin users
    if (!isAdmin) {
      if (
        resolvedMovieId &&
        (moviePublished === false ||
          !isVisiblePublicCatalogRecord({
            yocinema_id: movieYocinemaFallback,
            munowatch_id: movieMunowatchFallback,
            munowatch_series_code: movieMunowatchSeriesFallback,
            slug: movieSlugFallback,
          }))
      ) {
        const { logSecurityEvent } = await import("./security-log.server");
        logSecurityEvent({
          event: "video.entitlement_denied",
          severity: "warn",
          userId: context.userId,
          statusCode: 404,
          reason: "unpublished_movie_stream",
        });
        return { ok: false, reason: "not-found" };
      }
      if (episodeId) {
        const seriesPub = epMeta?.series as
          | { published?: boolean | null; yocinema_id?: string | null }
          | null
          | undefined;
        if (!epMeta || seriesPub?.published === false || !isVisiblePublicCatalogRecord(seriesPub)) {
          const { logSecurityEvent } = await import("./security-log.server");
          logSecurityEvent({
            event: "video.entitlement_denied",
            severity: "warn",
            userId: context.userId,
            statusCode: 404,
            reason: "unpublished_episode_stream",
          });
          return { ok: false, reason: "not-found" };
        }
      }
    }

    if (!premium && verification.reason === "promo-expired") {
      return { ok: false, reason: "promo-expired" };
    }

    if (!premium && (previewRemaining ?? 0) <= 0) {
      return { ok: false, reason: "preview-used" };
    }

    const src = srcRes.data;
    const {
      buildBunnyEmbedPlaybackUrl,
      buildBunnySignedCdnUrl,
      getBunnyServerConfig,
      resolveBunnySourceFromMediaRow,
    } = await import("./bunny-stream.server");
    const bunnyCfg = getBunnyServerConfig();
    const bunnyRef = resolveBunnySourceFromMediaRow(
      src,
      bunnyCfg.defaultLibraryId ?? undefined,
      bunnyCfg.cdnHostname ?? undefined,
    );
    const hasBunnyCdnFallback = Boolean(!bunnyRef && src?.bunny_video_id && bunnyCfg.cdnHostname);

    const munoMod = await import("./munowatch.server");
    const munoVideoRef = HIDE_MUNOWATCH_CATALOG
      ? null
      : munoMod.parseMunowatchRefFromVideoUrl(src?.video_url);
    let munowatchId: string | null = HIDE_MUNOWATCH_CATALOG
      ? null
      : src?.munowatch_movie_id ??
        (munoVideoRef && munoVideoRef.kind !== "series" ? munoVideoRef.id : null) ??
        movieMunowatchFallback ??
        null;
    let munowatchSeriesCode: string | null = HIDE_MUNOWATCH_CATALOG
      ? null
      : src?.munowatch_series_code ??
        (munoVideoRef && munoVideoRef.kind === "series" ? munoVideoRef.code : null) ??
        movieMunowatchSeriesFallback ??
        null;
    let munowatchSeasonNum: number | null = null;
    let munowatchEpisodeNum: number | null = null;

    if (!HIDE_MUNOWATCH_CATALOG && !bunnyRef && !hasBunnyCdnFallback && !munowatchId) {
      if (resolvedMovieId) {
        if (!munowatchId && !munowatchSeriesCode && movieSlugFallback) {
          const slugMwMatch = /-mw-(\d+)$/i.exec(movieSlugFallback.trim());
          if (slugMwMatch?.[1]) {
            munowatchId = slugMwMatch[1];
          }
        }
      } else if (episodeId) {
        const { data: epRow } = await supabaseAdmin
          .from("episodes")
          .select("*, series(*)")
          .eq("id", episodeId)
          .maybeSingle();
        const epAny = epRow as {
          season_number?: number | null;
          episode_number?: number | null;
          munowatch_episode_id?: string | null;
          munowatch_series_code?: string | null;
          series?: { munowatch_series_code?: string | null } | null;
        } | null;
        if (epAny?.munowatch_episode_id) munowatchId = epAny.munowatch_episode_id;
        if (!munowatchSeriesCode && (epAny?.munowatch_series_code || epAny?.series?.munowatch_series_code)) {
          munowatchSeriesCode = epAny.munowatch_series_code ?? epAny.series?.munowatch_series_code ?? null;
        }
        munowatchSeasonNum = epAny?.season_number ?? null;
        munowatchEpisodeNum = epAny?.episode_number ?? null;
      }
    }

    let yocinemaMovieId: string | null = src?.yocinema_movie_id ?? null;
    let yocinemaSeason: number | null = src?.yocinema_season ?? null;
    let yocinemaEpisode: number | null = src?.yocinema_episode ?? null;

    if (!bunnyRef && !hasBunnyCdnFallback && !munowatchId && !yocinemaMovieId) {
      yocinemaMovieId = movieYocinemaFallback ?? null;
      if (!yocinemaMovieId && episodeId) {
        const seriesMeta = epMeta?.series as { yocinema_id?: string | null } | null | undefined;
        if (seriesMeta?.yocinema_id) {
          yocinemaMovieId = seriesMeta.yocinema_id;
          yocinemaSeason = epMeta?.season_number ?? 1;
          yocinemaEpisode = epMeta?.episode_number ?? 1;
        }
      }
    }

    if (!src && !bunnyRef && !munowatchId && !munowatchSeriesCode && !yocinemaMovieId) {
      return { ok: false, reason: "not-found" };
    }

    let url = src?.video_url && !src.video_url.startsWith("munowatch://") ? src.video_url : "";
    let embedUrl: string | null = null;
    let bunnyLibraryId: string | null = null;
    let bunnyVideoId: string | null = null;
    let fallbackUrl: string | null = null;
    let fallbackUrls: string[] = [];
    let cdnDomain: string | null = null;
    let alternateAudioSources: StreamAudioSource[] | undefined;
    let provider: "yocinema" | "munowatch" | "bunny" | "storage" | "direct" = "direct";
    let videoFormat: "mp4" | "hls" | "webm" | "mkv" | "unknown" | undefined;
    let videoQuality: string | null | undefined;
    let cacheStatus: "hit-l1" | "hit-redis" | "deduped" | "miss" | "refreshed" | "bypass" | undefined;

    const isWorkersRuntime =
      typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

    // Direct CDN fast-path: check verified direct MP4/HLS/supported CDN URLs from DB or movieslinks.txt index
    const [{ classifyStreamingUrl, doesDirectRecordMatchMovie }, { isKnownOfflineBackupMediaUrl }] =
      await Promise.all([import("./direct-cdn"), import("./softwatch-backup.server")]);
    const directCandidates: string[] = [];
    const pushDirectCandidate = (candidate: string | null | undefined) => {
      if (!candidate) return;
      if (isKnownOfflineBackupMediaUrl(candidate)) return;
      const cls = classifyStreamingUrl(candidate);
      if (cls.isPlayableDirect && cls.normalizedUrl && !directCandidates.includes(cls.normalizedUrl)) {
        directCandidates.push(cls.normalizedUrl);
      }
    };
    const srcRecord = src as Record<string, unknown> | null;
    if (typeof srcRecord?.["playback_url"] === "string") {
      pushDirectCandidate(srcRecord["playback_url"]);
    }
    pushDirectCandidate(src?.video_url);
    const rawDirectIndexMatch =
      !DIRECT_LINKS_DISCONNECTED && munowatchId
        ? (await import("./direct-cdn.server")).lookupDirectCdnRecordByExternalId(munowatchId)
        : null;
    const directIndexMatch =
      rawDirectIndexMatch &&
      (!movieMeta ||
        !rawDirectIndexMatch.record ||
        doesDirectRecordMatchMovie(
          {
            title: movieMeta.title,
            vj_name: movieMeta.vj_name,
            slug: movieMeta.slug,
            munowatch_id: munowatchId,
          },
          rawDirectIndexMatch.record,
        ))
        ? rawDirectIndexMatch
        : null;
    pushDirectCandidate(directIndexMatch?.playbackUrl);
    if (Array.isArray(srcRecord?.["fallback_urls"])) {
      for (const fb of srcRecord["fallback_urls"] as unknown[]) {
        if (typeof fb === "string") pushDirectCandidate(fb);
      }
    }
    for (const fb of directIndexMatch?.alternativeUrls ?? []) {
      pushDirectCandidate(fb);
    }

    // Only take the raw direct CDN fast-path for paid users on CORS-friendly hosts;
    // free-preview users and Referer-blocking legacy hosts route via the signed proxy path.
    const rawDirectPrimary = directCandidates[0] ?? null;
    const directPrimaryUrl =
      rawDirectPrimary &&
      (premium || (!munowatchId && !munowatchSeriesCode)) &&
      (!munowatchId || !munoMod.shouldProxyMunowatchMediaUrl(rawDirectPrimary))
        ? rawDirectPrimary
        : null;

    // Keep automatic background Bunny Stream uploader running 24/7 on Node, while only switching live
    // viewer playback to Bunny Stream when BUNNY_MIRROR_PLAYBACK_ENABLED=true is explicitly set.
    // On Cloudflare Workers, skip importing the heavy mirror module unless playback is enabled.
    const { getServerEnv } = await import("./env.server");
    const bunnyMirrorPlaybackFlag =
      (getServerEnv("BUNNY_MIRROR_PLAYBACK_ENABLED") ?? "").trim().toLowerCase() === "true";
    let mirrorPlayback: ReturnType<
      (typeof import("./bunny-mirror.server"))["buildBunnyMirrorPlayback"]
    > = null;
    if (!bunnyRef && !hasBunnyCdnFallback && munowatchId && (!isWorkersRuntime || bunnyMirrorPlaybackFlag)) {
      const {
        buildBunnyMirrorDedupeKey,
        buildBunnyMirrorPlayback,
        ensureBunnyMirrorAutoScheduler,
        isBunnyMirrorPlaybackEnabled,
        lookupReadyBunnyMirror,
      } = await import("./bunny-mirror.server");
      if (!isWorkersRuntime) {
        ensureBunnyMirrorAutoScheduler();
      }
      if (isBunnyMirrorPlaybackEnabled()) {
        const mediaKind: "movie" | "episode" = episodeId ? "episode" : "movie";
        const seriesForLookup = epMeta?.series as
          | { title?: string | null; vj_name?: string | null }
          | null
          | undefined;
        const lookupDedupeKey =
          mediaKind === "movie" && movieMeta?.title
            ? buildBunnyMirrorDedupeKey({
                mediaType: "movie",
                title: movieMeta.title,
                vjName: movieMeta.vj_name ?? null,
              })
            : mediaKind === "episode" && seriesForLookup?.title
              ? buildBunnyMirrorDedupeKey({
                  mediaType: "episode",
                  title: seriesForLookup.title,
                  seriesTitle: seriesForLookup.title,
                  seasonNumber: munowatchSeasonNum ?? epMeta?.season_number ?? 1,
                  episodeNumber: munowatchEpisodeNum ?? epMeta?.episode_number ?? 1,
                  vjName: seriesForLookup.vj_name ?? null,
                })
              : null;
        const readyBunnyMirror = await lookupReadyBunnyMirror(
          munowatchId,
          mediaKind,
          lookupDedupeKey,
        );
        if (readyBunnyMirror) {
          const ttlSeconds = premium
            ? PAID_SIGNED_URL_TTL_SECONDS
            : Math.max(
                30,
                Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
              );
          mirrorPlayback = buildBunnyMirrorPlayback(readyBunnyMirror, {
            expiresUnixSec: Math.floor(Date.now() / 1000) + ttlSeconds,
            resumeSeconds: resumePosition,
          });
        }
      }
    }

    // Keep automatic SoftWatch -> Backblaze B2 archiver running in background on Node;
    // only serve live viewers directly from B2 when B2_SOFTWATCH_PLAYBACK_ENABLED=true.
    // On Cloudflare Workers, skip importing the heavy B2 module unless playback is enabled.
    const b2PlaybackFlag =
      (getServerEnv("B2_SOFTWATCH_PLAYBACK_ENABLED") ?? "").trim().toLowerCase() === "true";
    let backblazePlayback: Awaited<
      ReturnType<(typeof import("./softwatch-backblaze.server"))["buildSoftwatchBackblazePlayback"]>
    > = null;
    if (
      !bunnyRef &&
      !hasBunnyCdnFallback &&
      !mirrorPlayback &&
      munowatchId &&
      (!isWorkersRuntime || b2PlaybackFlag)
    ) {
      const {
        buildSoftwatchB2DedupeKey,
        buildSoftwatchBackblazePlayback,
        ensureSoftwatchBackblazeAutoScheduler,
        isSoftwatchBackblazePlaybackEnabled,
        lookupReadySoftwatchBackblazeMirror,
      } = await import("./softwatch-backblaze.server");
      if (!isWorkersRuntime) {
        ensureSoftwatchBackblazeAutoScheduler();
      }
      if (isSoftwatchBackblazePlaybackEnabled()) {
        const mediaKind: "movie" | "episode" = episodeId ? "episode" : "movie";
        const seriesForLookup = epMeta?.series as
          | { title?: string | null; vj_name?: string | null }
          | null
          | undefined;
        const b2DedupeKey =
          mediaKind === "movie" && movieMeta?.title
            ? buildSoftwatchB2DedupeKey({
                mediaType: "movie",
                title: movieMeta.title,
                vjName: movieMeta.vj_name ?? null,
              })
            : mediaKind === "episode" && seriesForLookup?.title
              ? buildSoftwatchB2DedupeKey({
                  mediaType: "episode",
                  title: seriesForLookup.title,
                  seriesTitle: seriesForLookup.title,
                  seasonNumber: munowatchSeasonNum ?? epMeta?.season_number ?? 1,
                  episodeNumber: munowatchEpisodeNum ?? epMeta?.episode_number ?? 1,
                  vjName: seriesForLookup.vj_name ?? null,
                })
              : null;
        const readyB2Mirror = await lookupReadySoftwatchBackblazeMirror(
          munowatchId,
          mediaKind,
          b2DedupeKey,
        );
        if (readyB2Mirror) {
          const ttlSeconds = premium
            ? PAID_SIGNED_URL_TTL_SECONDS
            : Math.max(
                60,
                Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
              );
          backblazePlayback = await buildSoftwatchBackblazePlayback(readyB2Mirror, {
            expiresInSeconds: ttlSeconds,
          });
        }
      }
    }

    if (bunnyRef) {
      provider = "bunny";
      bunnyLibraryId = bunnyRef.libraryId;
      bunnyVideoId = bunnyRef.videoId;
      const ttlSeconds = premium
        ? PAID_SIGNED_URL_TTL_SECONDS
        : Math.max(30, Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20));
      const expiresUnixSec = Math.floor(Date.now() / 1000) + ttlSeconds;
      embedUrl = buildBunnyEmbedPlaybackUrl({
        libraryId: bunnyRef.libraryId,
        videoId: bunnyRef.videoId,
        tokenAuthKey: bunnyCfg.tokenAuthKey,
        expiresUnixSec,
        resumeSeconds: resumePosition,
        autoplay: true,
        preload: false,
        responsive: true,
      });
      const signedHls = bunnyCfg.cdnHostname
        ? buildBunnySignedCdnUrl({
            cdnHostname: bunnyCfg.cdnHostname,
            videoId: bunnyRef.videoId,
            fileName: "playlist.m3u8",
            tokenAuthKey: bunnyCfg.tokenAuthKey,
            expiresUnixSec,
          })
        : null;
      url = signedHls ?? embedUrl;
      fallbackUrl = signedHls ? embedUrl : null;
    } else if (hasBunnyCdnFallback && src?.bunny_video_id && bunnyCfg.cdnHostname) {
      provider = "bunny";
      const trimmedBunnyId = src.bunny_video_id.trim();
      bunnyVideoId = trimmedBunnyId;
      const ttlSeconds = premium
        ? PAID_SIGNED_URL_TTL_SECONDS
        : Math.max(30, Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20));
      const expiresUnixSec = Math.floor(Date.now() / 1000) + ttlSeconds;
      url =
        buildBunnySignedCdnUrl({
          cdnHostname: bunnyCfg.cdnHostname,
          videoId: trimmedBunnyId,
          fileName: "playlist.m3u8",
          tokenAuthKey: bunnyCfg.tokenAuthKey,
          expiresUnixSec,
        }) ?? `https://${bunnyCfg.cdnHostname}/${trimmedBunnyId}/playlist.m3u8`;
    } else if (mirrorPlayback) {
      provider = "bunny";
      url = mirrorPlayback.url;
      embedUrl = mirrorPlayback.embedUrl;
      fallbackUrl = mirrorPlayback.fallbackUrl;
      bunnyLibraryId = mirrorPlayback.bunnyLibraryId;
      bunnyVideoId = mirrorPlayback.bunnyVideoId;
      cdnDomain = mirrorPlayback.cdnDomain;
      videoFormat = mirrorPlayback.videoFormat;
      videoQuality = mirrorPlayback.isHls ? "Auto HLS" : "Bunny Stream";
      cacheStatus = "hit-l1";
    } else if (backblazePlayback) {
      provider = "direct";
      url = backblazePlayback.url;
      cdnDomain = backblazePlayback.cdnDomain;
      videoFormat = backblazePlayback.videoFormat;
      videoQuality = "Backblaze B2";
      cacheStatus = "hit-l1";
    } else if (directPrimaryUrl) {
      // Stream directly from the authorized CDN (MP4 progressive / HTTP Range / HLS) — zero backend byte proxying,
      // while attaching a signed Referer-stripped proxy fallback so browsers/WebViews that send Referer never hit 403.
      provider = "direct";
      url = directPrimaryUrl;
      fallbackUrls = directCandidates.slice(1);
      if (munoMod.isSafeMunowatchMediaUrl(directPrimaryUrl)) {
        const directTicketTtl = premium
          ? PAID_SIGNED_URL_TTL_SECONDS
          : Math.max(25, Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20));
        const directProxyTicket = munoMod.signMunowatchTicket({
          kind: episodeId ? "episode" : "movie",
          munowatchId: munowatchId ?? resolvedMovieId ?? episodeId ?? "direct",
          season: munowatchSeasonNum,
          episode: munowatchEpisodeNum,
          userId: context.userId,
          isFreePreview: !premium,
          sealedUrl: munoMod.sealMunowatchUpstreamUrl(directPrimaryUrl),
          exp: Math.floor(Date.now() / 1000) + directTicketTtl,
        });
        const directProxyUrl = `/api/munowatch/play?ticket=${encodeURIComponent(directProxyTicket)}`;
        if (!fallbackUrls.includes(directProxyUrl)) {
          fallbackUrls.push(directProxyUrl);
        }
      }
      fallbackUrl = fallbackUrls[0] ?? null;
      cdnDomain = classifyStreamingUrl(directPrimaryUrl).cdnDomain;
    } else if (munowatchId || munowatchSeriesCode) {
      provider = "munowatch";
      const {
        detectStreamFormat,
        isStreamUrlExpiredOrExpiring,
        logStreamDiagnostic,
      } = await import("./stream-link-cache.server");
      const contentKind: "movie" | "episode" | "series" = munowatchId
        ? episodeId
          ? "episode"
          : "movie"
        : "series";
      const targetContentId = munowatchId ?? munowatchSeriesCode!;
      let resolvedUpstream: string | null = null;
      let resolvedExpiresAtMs: number | undefined;
      let resolvedFormat: "mp4" | "hls" | "webm" | "mkv" | "unknown" | undefined;
      let resolvedQuality: string | null | undefined;
      let resolvedCacheStatus: "hit-l1" | "hit-redis" | "deduped" | "miss" | "refreshed" | undefined;
      let diagUpstreamStatus: number | null = null;
      let diagFailureReason: string | null = null;
      let diagApiFetchMs: number | null = null;
      let diagResolutionMs: number | null = null;
      let diagUrlExpired = false;
      let diagAttempts = 0;

      // 0ms fast-path when live catalog/backup registry already holds a valid, healthy, unexpired CDN URL
      if (
        munowatchId &&
        !forceRefresh &&
        liveDirectPlayingUrl &&
        munoMod.isSafeMunowatchMediaUrl(liveDirectPlayingUrl) &&
        !isKnownOfflineBackupMediaUrl(liveDirectPlayingUrl) &&
        !isStreamUrlExpiredOrExpiring(liveDirectPlayingUrl)
      ) {
        resolvedUpstream = liveDirectPlayingUrl;
        resolvedFormat = detectStreamFormat(liveDirectPlayingUrl);
        resolvedQuality = "1080p";
        resolvedCacheStatus = "hit-l1";
        diagResolutionMs = Math.max(0, Date.now() - streamStartedAt);
        void munoMod
          .seedMunowatchPlayUrlCache(munowatchId, liveDirectPlayingUrl, { memoryOnly: true })
          .catch(() => {});
      } else if (munowatchId) {
        const playRecord = await munoMod
          .resolveMunowatchPlayRecord(munowatchId, { forceRefresh })
          .catch((err) => ({
            entry: null,
            cacheStatus: "failed" as const,
            resolutionMs: Math.max(0, Date.now() - streamStartedAt),
            apiFetchMs: null,
            upstreamStatus: 0,
            failureReason: err instanceof Error ? err.message : "Unexpected resolver error",
            urlExpired: false,
            attempts: 1,
          }));
        resolvedUpstream = playRecord?.entry?.resolvedUrl ?? null;
        resolvedExpiresAtMs = playRecord?.entry?.expiresAtMs;
        resolvedFormat = playRecord?.entry?.format;
        resolvedQuality = playRecord?.entry?.quality ?? null;
        diagUpstreamStatus = playRecord?.upstreamStatus ?? null;
        diagFailureReason = playRecord?.failureReason ?? null;
        diagApiFetchMs = playRecord?.apiFetchMs ?? null;
        diagResolutionMs = playRecord?.resolutionMs ?? null;
        diagUrlExpired = Boolean(playRecord?.urlExpired);
        diagAttempts = playRecord?.attempts ?? 0;
        if (playRecord && playRecord.cacheStatus !== "failed") {
          resolvedCacheStatus = playRecord.cacheStatus;
        }
      } else if (munowatchSeriesCode) {
        const seriesRes = await munoMod
          .resolveMunowatchSeriesPlayUrl(
            munowatchSeriesCode,
            munowatchSeasonNum ?? 1,
            munowatchEpisodeNum ?? 1,
            { forceRefresh },
          )
          .catch(() => null);
        resolvedUpstream = seriesRes?.cdnUrl ?? null;
        resolvedExpiresAtMs = seriesRes?.expiresAtMs ?? undefined;
        diagResolutionMs = Math.max(0, Date.now() - streamStartedAt);
        if (!resolvedUpstream) {
          diagFailureReason = "Failed to resolve series episode playback URL";
        }
      }

      // Title-based SoftWatch rescue when a DB row holds a legacy MunoWatch ID absent on SoftWatch,
      // OR when the resolved URL points to a known offline legacy server (503/NXDOMAIN).
      if (
        (!resolvedUpstream || isKnownOfflineBackupMediaUrl(resolvedUpstream)) &&
        munoMod.isSoftwatchBackupAvailable()
      ) {
        const seriesMeta = epMeta?.series as { title?: string | null; vj_name?: string | null } | null | undefined;
        const rescueTitle =
          contentKind === "movie"
            ? movieMeta?.title?.trim() || ""
            : seriesMeta?.title?.trim() || "";
        const rescueVj =
          contentKind === "movie"
            ? movieMeta?.vj_name ?? null
            : seriesMeta?.vj_name ?? null;
        if (rescueTitle) {
          const { resolveSoftwatchBackupPlayUrlByTitle } = await import("./softwatch-backup.server");
          const titleHit = await resolveSoftwatchBackupPlayUrlByTitle({
            title: rescueTitle,
            vjName: rescueVj,
            mediaType: contentKind,
            seasonNumber: munowatchSeasonNum ?? epMeta?.season_number ?? 1,
            episodeNumber: munowatchEpisodeNum ?? epMeta?.episode_number ?? 1,
            validateUrl: munoMod.isSafeMunowatchMediaUrl,
          }).catch(() => null);
          if (
            titleHit &&
            !isKnownOfflineBackupMediaUrl(titleHit.resolvedUrl) &&
            !isStreamUrlExpiredOrExpiring(titleHit.resolvedUrl)
          ) {
            resolvedUpstream = titleHit.resolvedUrl;
            resolvedFormat = detectStreamFormat(titleHit.resolvedUrl);
            resolvedQuality = titleHit.quality ?? "1080p";
            resolvedCacheStatus = "miss";
            diagResolutionMs = Math.max(0, Date.now() - streamStartedAt);
            void munoMod
              .seedMunowatchPlayUrlCache(targetContentId, titleHit.resolvedUrl, { memoryOnly: true })
              .catch(() => {});
          }
        }
      }

      logStreamDiagnostic({
        stage: "resolve",
        contentId: targetContentId,
        kind: contentKind,
        cacheStatus: resolvedCacheStatus ?? "failed",
        upstreamStatus: diagUpstreamStatus,
        apiFetchMs: diagApiFetchMs,
        resolutionMs: diagResolutionMs ?? Math.max(0, Date.now() - streamStartedAt),
        urlExpired: diagUrlExpired,
        attempts: diagAttempts,
        failureReason: resolvedUpstream ? null : (diagFailureReason ?? "No playable URL returned"),
      });

      if (!resolvedUpstream) {
        if (munoMod.isSoftwatchBackupPrimaryMode()) {
          return {
            ok: false,
            reason: "provider-error",
            message:
              "This stream is temporarily unavailable on the backup server while MunoWatch is offline. Please try another title or retry shortly.",
          };
        }
        if (!munoMod.isMunowatchApiKeyConfigured()) {
          return {
            ok: false,
            reason: "provider-error",
            message: "Streaming service is temporarily unavailable. Please try again shortly.",
          };
        }
        const authOrQuotaErr = munoMod.getRecentMunowatchAuthOrQuotaError();
        if (authOrQuotaErr) {
          return {
            ok: false,
            reason: "provider-error",
            message: "Streaming service is temporarily busy. Please try again shortly.",
          };
        }
        if (diagUpstreamStatus === 502 || diagUpstreamStatus === 503 || diagUpstreamStatus === 504) {
          return {
            ok: false,
            reason: "provider-error",
            message: `Streaming service is temporarily unavailable (HTTP ${diagUpstreamStatus}). Please retry shortly.`,
          };
        }
        if (diagUpstreamStatus === 408) {
          return {
            ok: false,
            reason: "provider-error",
            message: "Streaming server took too long to respond. Please tap retry to try again.",
          };
        }
        if (diagUpstreamStatus === 404 || diagUpstreamStatus === 410) {
          return {
            ok: false,
            reason: "provider-error",
            message: "This title is currently unavailable for streaming.",
          };
        }
        return {
          ok: false,
          reason: "provider-error",
          message: "This stream is currently unavailable. Please try again shortly.",
        };
      }

      // Automatic play-triggered mirroring: queue actively watched titles to the dedicated
      // Bunny Stream library in the background on Node (skip on Cloudflare Workers where
      // unawaited background work is terminated on response return and wastes cold-start CPU).
      if (!isWorkersRuntime && munowatchId && resolvedUpstream) {
        const seriesMetaForAuto = epMeta?.series as
          | { title?: string | null; vj_name?: string | null }
          | null
          | undefined;
        const autoMediaType: "movie" | "episode" = episodeId ? "episode" : "movie";
        const autoSeason =
          autoMediaType === "episode" ? munowatchSeasonNum ?? epMeta?.season_number ?? 1 : null;
        const autoEpisode =
          autoMediaType === "episode" ? munowatchEpisodeNum ?? epMeta?.episode_number ?? 1 : null;
        const autoTitle =
          autoMediaType === "movie"
            ? movieMeta?.title?.trim() || `Movie #${munowatchId}`
            : seriesMetaForAuto?.title?.trim()
              ? `${seriesMetaForAuto.title.trim()} Episode ${autoEpisode ?? 1}`
              : `Episode #${munowatchId}`;
        const autoVj =
          autoMediaType === "movie" ? movieMeta?.vj_name ?? null : seriesMetaForAuto?.vj_name ?? null;
        void import("./bunny-mirror.server")
          .then(({ triggerAutoBunnyMirrorOnPlay }) => {
            triggerAutoBunnyMirrorOnPlay({
              externalId: munowatchId,
              mediaType: autoMediaType,
              title: autoTitle,
              seriesTitle: autoMediaType === "episode" ? seriesMetaForAuto?.title ?? null : null,
              seasonNumber: autoSeason,
              episodeNumber: autoEpisode,
              vjName: autoVj,
              posterUrl: null,
              sourceUrl: resolvedUpstream,
            });
          })
          .catch(() => {});
      }

      const ticketTtl = premium
        ? PAID_SIGNED_URL_TTL_SECONDS
        : Math.max(25, Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20));
      const ticket = munoMod.signMunowatchTicket({
        kind: contentKind,
        munowatchId: targetContentId,
        season: munowatchSeasonNum,
        episode: munowatchEpisodeNum,
        userId: context.userId,
        isFreePreview: !premium,
        sealedUrl: munoMod.sealMunowatchUpstreamUrl(resolvedUpstream),
        ...(resolvedExpiresAtMs ? { sealedUrlExpMs: resolvedExpiresAtMs } : {}),
        exp: Math.floor(Date.now() / 1000) + ticketTtl,
      });
      const proxyUrl = `/api/munowatch/play?ticket=${encodeURIComponent(ticket)}`;

      // Paid subscribers stream directly from BunnyCDN edge PoPs (`.b-cdn.net`) with our signed
      // Referer-stripped proxy kept as an instant automatic fallbackUrl if any browser/WebView still
      // sends a Referer header. Legacy non-BunnyCDN hosts (e.g. mybluehost.me, labamuno.com,
      // munotech3.com, munoserver12.co) omit CORS or return HTTP 403 on Referer, so they stream
      // through the Referer-stripped proxy FIRST (with direct URL as fallback for paid users).
      // Free-preview users ALWAYS stay strictly on the server-enforced proxy.
      const isDirectEligible =
        premium &&
        munoMod.isSafeMunowatchMediaUrl(resolvedUpstream) &&
        !munoMod.isMunowatchApiOriginUrl(resolvedUpstream);
      const preferProxyFirst = munoMod.shouldProxyMunowatchMediaUrl(resolvedUpstream);

      if (isDirectEligible && !preferProxyFirst) {
        url = resolvedUpstream;
        fallbackUrl = proxyUrl;
        cdnDomain = classifyStreamingUrl(resolvedUpstream).cdnDomain;
      } else if (isDirectEligible && preferProxyFirst) {
        url = proxyUrl;
        fallbackUrl = resolvedUpstream;
        cdnDomain = classifyStreamingUrl(resolvedUpstream).cdnDomain;
      } else {
        url = proxyUrl;
        fallbackUrl = null;
      }
      videoFormat = resolvedFormat;
      videoQuality = resolvedQuality;
      cacheStatus = resolvedCacheStatus;
    } else if (yocinemaMovieId) {
      if (HIDE_YOCINEMA_CATALOG && !isAdmin) {
        return { ok: false, reason: "not-found" };
      }
      const yo = await import("./yocinema.server");
      if (!yo.yocinemaConfigured()) {
        return {
          ok: false,
          reason: "provider-error",
          message: "Streaming provider is not configured on the server.",
        };
      }
      provider = "yocinema";

      if (!premium) {
        // Non-subscribers ALWAYS stream through our server-enforced proxy ticket so
        // raw upstream URLs cannot be copied and every range request re-checks allowance.
        const { signPlaybackTicket } = await import("@/routes/api/yocinema/play");
        const ticketTtl = Math.max(
          25,
          Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
        );
        const exp = Math.floor(Date.now() / 1000) + ticketTtl;
        const ticket = signPlaybackTicket({
          yocinemaId: yocinemaMovieId,
          season: yocinemaSeason,
          episode: yocinemaEpisode,
          audioType: "translated",
          userId: context.userId,
          isFreePreview: true,
          exp,
        });
        const altTicket = signPlaybackTicket({
          yocinemaId: yocinemaMovieId,
          season: yocinemaSeason,
          episode: yocinemaEpisode,
          audioType: "original",
          userId: context.userId,
          isFreePreview: true,
          exp,
        });
        url = `/api/yocinema/play?ticket=${encodeURIComponent(ticket)}`;
        alternateAudioSources = [
          {
            id: "original",
            label: "Original Audio",
            url: `/api/yocinema/play?ticket=${encodeURIComponent(altTicket)}`,
          },
        ];

        // On Node.js, pre-warm the Hop-1 CDN redirect in the background while the ticket is in flight
        // to the browser so the very first video Range request hits the warm cache immediately.
        const isWorkersRuntime =
          typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
        if (!isWorkersRuntime) {
          void yo
            .resolveYocinemaPlayRedirect({
              yocinemaId: yocinemaMovieId,
              season: yocinemaSeason,
              episode: yocinemaEpisode,
              audioType: "translated",
            })
            .catch(() => {});
        }
      } else {
        // Fast path for premium: resolve the direct HTTPS video CDN URL once on the server
        // (cached 4m, typically already hot from warmStreamSource) so the browser streams straight
        // from the CDN (~160ms/Range) with our signed proxy URL as an automatic fallback.
        const [{ signPlaybackTicket }, resolved] = await Promise.all([
          import("@/routes/api/yocinema/play"),
          yo
            .resolveYocinemaPlayRedirect({
              yocinemaId: yocinemaMovieId,
              season: yocinemaSeason,
              episode: yocinemaEpisode,
              audioType: "translated",
              forceRefresh: data.forceRefresh,
            })
            .catch(() => null),
        ]);

        const primaryAudio: "translated" | "original" = resolved?.audioType ?? "translated";
        const secondaryAudio: "translated" | "original" =
          primaryAudio === "translated" ? "original" : "translated";
        const exp = Math.floor(Date.now() / 1000) + PAID_SIGNED_URL_TTL_SECONDS;

        const proxyTicket = signPlaybackTicket({
          yocinemaId: yocinemaMovieId,
          season: yocinemaSeason,
          episode: yocinemaEpisode,
          audioType: primaryAudio,
          userId: context.userId,
          isFreePreview: false,
          exp,
        });
        const altTicket = signPlaybackTicket({
          yocinemaId: yocinemaMovieId,
          season: yocinemaSeason,
          episode: yocinemaEpisode,
          audioType: secondaryAudio,
          userId: context.userId,
          isFreePreview: false,
          exp,
        });
        const proxyUrl = `/api/yocinema/play?ticket=${encodeURIComponent(proxyTicket)}`;
        alternateAudioSources = [
          {
            id: secondaryAudio,
            label: secondaryAudio === "original" ? "Original Audio" : "Translated Audio",
            url: `/api/yocinema/play?ticket=${encodeURIComponent(altTicket)}`,
          },
        ];

        if (resolved?.cdnUrl && resolved.cdnUrl.startsWith("https://")) {
          url = resolved.cdnUrl;
          fallbackUrl = proxyUrl;
        } else {
          url = proxyUrl;
          fallbackUrl = null;
        }
      }
    } else if (src) {
      const { getServerEnv } = await import("./env.server");
      const cdn = getServerEnv("BUNNY_STREAM_CDN_HOSTNAME")?.replace(/^https?:\/\//, "").replace(/\/$/, "");
      if (src.bunny_video_id && cdn) {
        url = `https://${cdn}/${src.bunny_video_id}/playlist.m3u8`;
        provider = "bunny";
      }
      if (src.video_path && !src.bunny_video_id) {
        const storageStream = await resolveSupabaseStorageStreamUrl({
          videoPath: src.video_path,
          isPremium: premium,
          previewRemainingSeconds: previewRemaining,
          forceRefresh,
        });
        if (storageStream?.url) {
          url = storageStream.url;
          fallbackUrl = storageStream.fallbackUrl;
          cdnDomain = storageStream.cdnDomain;
          provider = "storage";
        }
      }
    }

    if (!url && !embedUrl) return { ok: false, reason: "not-found" };

    // Increment view_count asynchronously for DB movies on Node (skip unawaited background fetches on Cloudflare Workers)
    if (resolvedMovieId && premium && !isLiveMunowatchTarget && !isWorkersRuntime) {
      const movieIdToBump = resolvedMovieId;
      void Promise.resolve(
        supabaseAdmin.from("movies").select("view_count").eq("id", movieIdToBump).single(),
      )
        .then(({ data: m }) => {
          if (m) {
            return supabaseAdmin
              .from("movies")
              .update({ view_count: m.view_count + 1 })
              .eq("id", movieIdToBump);
          }
          return null;
        })
        .catch(() => {});
    }

    return {
      ok: true,
      url,
      embedUrl,
      bunnyLibraryId,
      bunnyVideoId,
      fallbackUrl,
      ...(fallbackUrls.length > 0 ? { fallbackUrls } : {}),
      ...(cdnDomain ? { cdnDomain } : {}),
      ...(munowatchId ? { externalMovieId: munowatchId } : {}),
      ...(alternateAudioSources?.length ? { alternateAudioSources } : {}),
      subtitleUrl: src?.subtitle_url ?? null,
      subtitleLabel: src?.subtitle_label ?? null,
      previewRemaining,
      resumePosition,
      provider,
      resolveMs: Math.max(0, Date.now() - streamStartedAt),
      ...(videoFormat ? { videoFormat } : {}),
      ...(videoQuality !== undefined ? { videoQuality } : {}),
      ...(cacheStatus ? { cacheStatus } : {}),
      ...(resolvedMovieId ? { movieId: resolvedMovieId } : {}),
      ...(movieMeta?.title ? { title: movieMeta.title } : {}),
    };
  });

/**
 * Free-preview heartbeat. The server counts real elapsed time across the user's account,
 * so refreshing, switching titles, or reopening the browser never resets the 2-minute limit.
 */
export const previewHeartbeat = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => beatInput.parse(d))
  .handler(async ({ data, context }): Promise<{ remaining: number; unlimited: boolean }> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { recordPreviewBeat } = await import("./access.server");
    return recordPreviewBeat(supabaseAdmin, context.userId, data.action ?? "tick");
  });

export type DownloadResult =
  | { ok: true; url: string; filename: string; sizeBytes: number | null; resumable?: boolean }
  | { ok: false; reason: "premium-required" | "not-available" | "source-unavailable"; message?: string };

/** Download link for premium users only (checked on the server every time). */
export const getDownload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => target.parse(d))
  .handler(async ({ data, context }): Promise<DownloadResult> => {
    if (HIDE_ALL_PUBLIC_CATALOG || MUNOWATCH_API_DISCONNECTED) {
      return {
        ok: false,
        reason: "not-available",
        message: "Movie downloads are currently unavailable.",
      };
    }
    try {
      const { assertProviderAccessForUserId } = await import("./content-preference.server");
      await assertProviderAccessForUserId(context.userId, "translated", {
        requireChosen: true,
        contextLabel: "getDownload",
      });
    } catch (err) {
      return {
        ok: false,
        reason: "not-available",
        message:
          err instanceof Error
            ? err.message
            : "Switch to Translated Movies in Settings to download this title.",
      };
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { resolveDownloadSource, signDownloadTicket } = await import("./download.server");

    const resolved = await resolveDownloadSource(supabaseAdmin, context.userId, data, {
      probeUpstream: true,
    });

    if (!resolved.ok) {
      return {
        ok: false,
        reason: resolved.reason,
        ...(resolved.message ? { message: resolved.message } : {}),
      };
    }

    const ticket = signDownloadTicket({
      userId: context.userId,
      ...("movieId" in data ? { movieId: data.movieId } : { episodeId: data.episodeId }),
      filename: resolved.filename,
      ...(resolved.yocinemaAudioType ? { audioType: resolved.yocinemaAudioType } : {}),
      ...(resolved.yocinemaEndpoint ? { endpoint: resolved.yocinemaEndpoint } : {}),
      ...(resolved.munowatchId ? { munowatchId: resolved.munowatchId } : {}),
      ...(resolved.munowatchSeriesCode
        ? { munowatchSeriesCode: resolved.munowatchSeriesCode }
        : {}),
      ...(resolved.seasonNumber != null ? { seasonNumber: resolved.seasonNumber } : {}),
      ...(resolved.episodeNumber != null ? { episodeNumber: resolved.episodeNumber } : {}),
      exp: Math.floor(Date.now() / 1000) + 60 * 60 * 6,
    });

    return {
      ok: true,
      url: `/api/download?ticket=${encodeURIComponent(ticket)}&attachment=1`,
      filename: resolved.filename,
      sizeBytes: resolved.sizeBytes,
      resumable: true,
    };
  });
