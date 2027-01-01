import { createFileRoute } from "@tanstack/react-router";
import {
  getRemainingPreviewSeconds,
  peekCachedActiveSubscription,
  primePreviewGateCache,
  recordPreviewStreamIssued,
  verifyActiveSubscription,
} from "@/lib/access.server";
import {
  AXIS_NON_TRANSLATED_ENABLED,
  HIDE_ALL_PUBLIC_CATALOG,
  HIDE_MUNOWATCH_CATALOG,
  HIDE_YOCINEMA_CATALOG,
  MUNOWATCH_API_DISCONNECTED,
  isVisiblePublicCatalogRecord,
} from "@/lib/catalog";
import { FREE_PREVIEW_SECONDS } from "@/lib/subscription-rules";
import {
  mobileJson,
  mobileOptions,
  resolveMobileAssetUrl,
  resolveMobileBearerUser,
  verifyMobileDeviceHeader,
} from "@/lib/mobile-auth.server";
import { logSecurityEvent } from "@/lib/security-log.server";
import { MobileMediaTargetSchema, parseStrictJsonBody } from "@/lib/validation.server";

const PAID_SIGNED_URL_TTL_SECONDS = 60 * 30; // 30 minutes (short-lived signed playback URLs)

export const Route = createFileRoute("/api/mobile/stream")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),

      /** GET /api/mobile/stream -> Server-verified viewing access status & remaining preview seconds. */
      GET: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return mobileJson({ error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const [verification, rawRemaining] = await Promise.all([
          verifyActiveSubscription(supabaseAdmin, authUser.userId),
          getRemainingPreviewSeconds(supabaseAdmin, authUser.userId),
        ]);
        const previewRemaining = verification.hasUnlimitedAccess ? null : rawRemaining;

        return mobileJson(
          {
            hasUnlimitedAccess: verification.hasUnlimitedAccess,
            reason: verification.reason,
            accessType: verification.accessType ?? "none",
            planName: verification.planName,
            promoCode: verification.promoCode ?? null,
            expiresAt: verification.expiresAt,
            previewRemaining,
            previewLimitSeconds: FREE_PREVIEW_SECONDS,
          },
          200,
          request,
        );
      },

      /** POST /api/mobile/stream -> Authorize movie or episode stream with server-enforced 2-minute rule. */
      POST: async ({ request }) => {
        if (HIDE_ALL_PUBLIC_CATALOG) {
          return mobileJson(
            {
              error: "Movie streaming APIs are disconnected.",
              code: "API_DISCONNECTED",
            },
            410,
            request,
          );
        }
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          logSecurityEvent({
            event: "auth.unauthorized",
            severity: "warn",
            request,
            statusCode: 401,
            reason: "missing_or_invalid_bearer_token",
          });
          return mobileJson({ error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const parsed = await parseStrictJsonBody(request, MobileMediaTargetSchema);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const {
          loadCachedEpisodeStreamBundle,
          loadCachedMovieStreamBundleById,
          loadCachedMovieStreamBundleBySlug,
          resolveSupabaseStorageStreamUrl,
        } = await import("@/lib/storage-stream.server");

        // Fast-path L1 subscription check to avoid redundant DB roundtrips for active subscribers
        const cachedAccess = peekCachedActiveSubscription(authUser.userId);
        const accessPromise = cachedAccess
          ? Promise.resolve(cachedAccess)
          : verifyActiveSubscription(supabaseAdmin, authUser.userId);
        const previewPromise = cachedAccess?.hasUnlimitedAccess
          ? Promise.resolve(FREE_PREVIEW_SECONDS)
          : getRemainingPreviewSeconds(supabaseAdmin, authUser.userId);

        // Non-Translated (Original-Language) title playback with full entitlement & preview checks
        if (
          (body.movieId && body.movieId.startsWith("axis_m_")) ||
          (body.episodeId && body.episodeId.startsWith("axis_e_"))
        ) {
          if (!AXIS_NON_TRANSLATED_ENABLED) {
            return mobileJson(
              {
                error: "Non-Translated streaming API is disabled.",
                code: "API_DISCONNECTED",
              },
              410,
              request,
            );
          }
          const [verification, rawPreviewRemaining] = await Promise.all([
            accessPromise,
            previewPromise,
          ]);
          const premium = verification.hasUnlimitedAccess;
          const previewRemaining = premium ? null : rawPreviewRemaining;
          if (!premium && (previewRemaining ?? 0) <= 0) {
            const isPromoExpired = verification.reason === "promo-expired";
            return mobileJson(
              {
                ok: false,
                reason: isPromoExpired ? "promo-expired" : "preview-ended",
                previewRemaining: 0,
                message: isPromoExpired
                  ? "Your promotional access has expired. Subscribe to continue watching."
                  : "Your 2-minute free preview has ended. Subscribe for unlimited streaming.",
              },
              402,
              request,
            );
          }
          const previewRemainingAfterCharge = premium
            ? null
            : await recordPreviewStreamIssued(supabaseAdmin, authUser.userId);
          if (!premium && (previewRemainingAfterCharge ?? 0) <= 0) {
            return mobileJson(
              {
                ok: false,
                reason: "preview-ended",
                previewRemaining: 0,
                message: "Your 2-minute free preview has ended. Subscribe for unlimited streaming.",
              },
              402,
              request,
            );
          }
          const { resolveAxisMobileStream } = await import("@/lib/mobile-axis-catalog.server");
          const resolved = await resolveAxisMobileStream({
            movieId: body.movieId ?? null,
            episodeId: body.episodeId ?? null,
            premium,
            forceRefresh: Boolean(body.forceRefresh),
          });
          if (!resolved.ok || !resolved.url) {
            return mobileJson(
              {
                ok: false,
                reason: "stream-unavailable",
                message: resolved.message ?? "No playable source is currently available.",
              },
              404,
              request,
            );
          }
          return mobileJson(
            {
              ok: true,
              url: resolved.url,
              fallbackUrl: resolved.fallbackUrl ?? null,
              qualities: resolved.qualities ?? [],
              captions: resolved.captions ?? [],
              subtitleUrl: resolved.subtitleUrl ?? null,
              subtitleLabel: resolved.subtitleLabel ?? null,
              previewRemaining: previewRemainingAfterCharge,
              resumePosition: 0,
              provider: "moviestream",
            },
            200,
            request,
          );
        }

        if (MUNOWATCH_API_DISCONNECTED) {
          return mobileJson(
            {
              error: "Movie streaming APIs are disconnected.",
              code: "API_DISCONNECTED",
            },
            410,
            request,
          );
        }

        // Resolve movie UUID defensively even if a client passes a slug, and check published status
        let resolvedMovieId = body.movieId ?? null;
        let movieRowFallback: {
          id: string;
          slug?: string | null;
          published?: boolean | null;
          yocinema_id: string | null;
          munowatch_id?: string | null;
          munowatch_series_code?: string | null;
        } | null = null;
        let cachedSrcRow: Awaited<ReturnType<typeof loadCachedMovieStreamBundleById>>["mediaSource"] = null;

        let isLiveMunowatchTarget = false;
        let liveMunowatchEpisodeId: string | null = null;
        let liveDirectPlayingUrl: string | null = null;
        let cachedEpRow: Awaited<ReturnType<typeof loadCachedEpisodeStreamBundle>>["episode"] = null;

        if (resolvedMovieId) {
          const isUuid = /^[0-9a-f-]{36}$/i.test(resolvedMovieId);
          const bundle = isUuid
            ? await loadCachedMovieStreamBundleById(resolvedMovieId)
            : await loadCachedMovieStreamBundleBySlug(resolvedMovieId);
          if (bundle.movie) {
            resolvedMovieId = bundle.movie.id;
            movieRowFallback = bundle.movie;
            cachedSrcRow = bundle.mediaSource;
          } else if (!HIDE_MUNOWATCH_CATALOG) {
            const { lookupLiveMunowatchStreamRef, munowatchMovieUuid } = await import(
              "@/lib/munowatch-live.server"
            );
            const liveHit = await lookupLiveMunowatchStreamRef(
              isUuid ? { movieId: resolvedMovieId } : { movieSlug: resolvedMovieId },
            );
            if (liveHit) {
              isLiveMunowatchTarget = true;
              resolvedMovieId = munowatchMovieUuid(liveHit.munowatchId);
              if (liveHit.playingurl) {
                liveDirectPlayingUrl = liveHit.playingurl;
              }
              const { getUnpublishedMoviesSnapshot, isLiveMovieUnpublished } = await import(
                "@/lib/unpublished-movies.server"
              );
              const unpublishedSnap = await getUnpublishedMoviesSnapshot();
              const isUnpublishedLive = isLiveMovieUnpublished(
                { munowatch_id: liveHit.munowatchId, slug: liveHit.slug },
                unpublishedSnap,
              );
              movieRowFallback = {
                id: resolvedMovieId,
                slug: liveHit.slug,
                published: !isUnpublishedLive,
                yocinema_id: null,
                munowatch_id: liveHit.munowatchId,
                munowatch_series_code: null,
              };
            }
          }
        } else if (body.episodeId) {
          const epBundle = await loadCachedEpisodeStreamBundle(body.episodeId);
          cachedSrcRow = epBundle.mediaSource;
          cachedEpRow = epBundle.episode;
          if (!epBundle.episode && !HIDE_MUNOWATCH_CATALOG) {
            const { lookupLiveMunowatchStreamRef } = await import("@/lib/munowatch-live.server");
            const liveEp = await lookupLiveMunowatchStreamRef({ episodeId: body.episodeId });
            if (liveEp) {
              isLiveMunowatchTarget = true;
              liveMunowatchEpisodeId = liveEp.munowatchId;
              if (liveEp.playingurl) {
                liveDirectPlayingUrl = liveEp.playingurl;
              }
            }
          }
        }

        const historyQuery = supabaseAdmin
          .from("watch_history")
          .select("position_seconds, duration_seconds")
          .eq("user_id", authUser.userId);
        const historyPromise = Promise.race([
          Promise.resolve(
            (resolvedMovieId
              ? historyQuery.eq("movie_id", resolvedMovieId)
              : historyQuery.eq("episode_id", body.episodeId!)
            ).maybeSingle(),
          ).catch(() => ({ data: null })),
          new Promise<{ data: null }>((resolve) => setTimeout(() => resolve({ data: null }), 180)),
        ]);
        const [verification, rawPreviewRemaining, historyRes] = await Promise.all([
          accessPromise,
          previewPromise,
          historyPromise,
        ]);
        const srcRes = { data: cachedSrcRow };

        const premium = verification.hasUnlimitedAccess;
        const isAdmin = verification.reason === "admin";
        let previewRemaining = premium ? null : rawPreviewRemaining;
        const historyRow = historyRes.data;
        if (!premium && typeof previewRemaining === "number") {
          primePreviewGateCache(authUser.userId, previewRemaining, false);
        }

        // Block unauthorized streaming of unpublished/draft or hidden catalog movies/episodes
        if (!isAdmin) {
          if (
            resolvedMovieId &&
            (!movieRowFallback ||
              movieRowFallback.published === false ||
              !isVisiblePublicCatalogRecord(movieRowFallback))
          ) {
            logSecurityEvent({
              event: "video.entitlement_denied",
              severity: "warn",
              request,
              userId: authUser.userId,
              statusCode: 404,
              reason: "unpublished_or_missing_movie",
            });
            return mobileJson(
              { ok: false, reason: "not-found", message: "This title is not currently available." },
              404,
              request,
            );
          }
          if (body.episodeId && !liveMunowatchEpisodeId) {
            const epPub =
              cachedEpRow ??
              (
                await supabaseAdmin
                  .from("episodes")
                  .select("id, series(published, yocinema_id)")
                  .eq("id", body.episodeId)
                  .maybeSingle()
              ).data;
            const seriesPub = epPub?.series as
              | { published?: boolean; yocinema_id?: string | null }
              | null
              | undefined;
            if (
              !epPub ||
              seriesPub?.published === false ||
              !isVisiblePublicCatalogRecord(seriesPub)
            ) {
              logSecurityEvent({
                event: "video.entitlement_denied",
                severity: "warn",
                request,
                userId: authUser.userId,
                statusCode: 404,
                reason: "unpublished_or_missing_episode",
              });
              return mobileJson(
                { ok: false, reason: "not-found", message: "This episode is not currently available." },
                404,
                request,
              );
            }
          }
        }

        const resumePosition =
          historyRow &&
          typeof historyRow.position_seconds === "number" &&
          historyRow.position_seconds > 0 &&
          !(historyRow.duration_seconds && historyRow.position_seconds > historyRow.duration_seconds - 30)
            ? Math.floor(historyRow.position_seconds)
            : 0;
        if (!premium && verification.reason === "promo-expired") {
          logSecurityEvent({
            event: "video.entitlement_denied",
            severity: "info",
            request,
            userId: authUser.userId,
            statusCode: 200,
            reason: "promo_expired",
          });
          return mobileJson(
            {
              ok: false,
              reason: "promo-expired",
              previewRemaining: 0,
              message:
                "Your promotional access has expired. Subscribe to continue enjoying premium movies and exclusive content on Movie Stream.",
            },
            200,
            request,
          );
        }
        if (!premium && (previewRemaining ?? 0) <= 0) {
          logSecurityEvent({
            event: "video.entitlement_denied",
            severity: "info",
            request,
            userId: authUser.userId,
            statusCode: 200,
            reason: "preview_used",
          });
          return mobileJson(
            {
              ok: false,
              reason: "preview-used",
              previewRemaining: 0,
            },
            200,
            request,
          );
        }

        if (!premium) {
          previewRemaining = await recordPreviewStreamIssued(supabaseAdmin, authUser.userId);
          if (previewRemaining <= 0) {
            return mobileJson(
              {
                ok: false,
                reason: "preview-used",
                previewRemaining: 0,
              },
              200,
              request,
            );
          }
          primePreviewGateCache(authUser.userId, previewRemaining, false);
        }

        const src = srcRes.data;
        const munoMod = await import("@/lib/munowatch.server");
        const munoVideoRef = HIDE_MUNOWATCH_CATALOG
          ? null
          : munoMod.parseMunowatchRefFromVideoUrl(src?.video_url);
        let munowatchId: string | null = HIDE_MUNOWATCH_CATALOG
          ? null
          : src?.munowatch_movie_id ??
            (munoVideoRef && munoVideoRef.kind !== "series" ? munoVideoRef.id : null) ??
            movieRowFallback?.munowatch_id ??
            liveMunowatchEpisodeId ??
            null;
        let munowatchSeriesCode: string | null = HIDE_MUNOWATCH_CATALOG
          ? null
          : src?.munowatch_series_code ??
            (munoVideoRef && munoVideoRef.kind === "series" ? munoVideoRef.code : null) ??
            movieRowFallback?.munowatch_series_code ??
            null;
        let munowatchSeasonNum: number | null = null;
        let munowatchEpisodeNum: number | null = null;

        if (!HIDE_MUNOWATCH_CATALOG && !munowatchId) {
          if (resolvedMovieId) {
            if (!munowatchId && !munowatchSeriesCode && movieRowFallback?.slug) {
              const slugMwMatch = /-mw-(\d+)$/i.exec(movieRowFallback.slug.trim());
              if (slugMwMatch?.[1]) {
                munowatchId = slugMwMatch[1];
              }
            }
          } else if (body.episodeId) {
            const { data: epRow } = await supabaseAdmin
              .from("episodes")
              .select("*, series(*)")
              .eq("id", body.episodeId)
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

        if (!munowatchId && !yocinemaMovieId) {
          yocinemaMovieId = movieRowFallback?.yocinema_id ?? null;
          if (!yocinemaMovieId && resolvedMovieId) {
            const { data: movieRow } = await supabaseAdmin
              .from("movies")
              .select("yocinema_id")
              .eq("id", resolvedMovieId)
              .maybeSingle();
            if (movieRow?.yocinema_id) {
              yocinemaMovieId = movieRow.yocinema_id;
            }
          } else if (!yocinemaMovieId && body.episodeId) {
            const { data: epRow } = await supabaseAdmin
              .from("episodes")
              .select("season_number, episode_number, series(yocinema_id)")
              .eq("id", body.episodeId)
              .maybeSingle();
            const seriesMeta = epRow?.series as { yocinema_id?: string | null } | null | undefined;
            if (seriesMeta?.yocinema_id) {
              yocinemaMovieId = seriesMeta.yocinema_id;
              yocinemaSeason = epRow?.season_number ?? 1;
              yocinemaEpisode = epRow?.episode_number ?? 1;
            }
          }
        }

        if (!src && !munowatchId && !munowatchSeriesCode && !yocinemaMovieId) {
          return mobileJson(
            { ok: false, reason: "not-found", message: "No playable stream found for this title." },
            404,
            request,
          );
        }

        let url = src?.video_url && !src.video_url.startsWith("munowatch://") ? src.video_url : "";
        let fallbackUrl: string | null = null;
        let fallbackUrls: string[] = [];
        let cdnDomain: string | null = null;
        let provider: "yocinema" | "munowatch" | "storage" | "direct" = "direct";

        const [{ classifyStreamingUrl }, { lookupDirectCdnRecordByExternalId }, { isKnownOfflineBackupMediaUrl }] =
          await Promise.all([
            import("@/lib/direct-cdn"),
            import("@/lib/direct-cdn.server"),
            import("@/lib/softwatch-backup.server"),
          ]);
        const directCandidates: string[] = [];
        const pushDirectCandidate = (candidate: string | null | undefined) => {
          if (!candidate || isKnownOfflineBackupMediaUrl(candidate)) return;
          const cls = classifyStreamingUrl(candidate);
          if (cls.isPlayableDirect && cls.normalizedUrl && !directCandidates.includes(cls.normalizedUrl)) {
            directCandidates.push(cls.normalizedUrl);
          }
        };
        const movieAny = movieRowFallback as Record<string, unknown> | null;
        if (typeof movieAny?.["playback_url"] === "string") {
          pushDirectCandidate(movieAny["playback_url"]);
        }
        const srcAny = src as Record<string, unknown> | null;
        if (typeof srcAny?.["playback_url"] === "string") {
          pushDirectCandidate(srcAny["playback_url"]);
        }
        pushDirectCandidate(src?.video_url);
        const directIndexMatch = munowatchId ? lookupDirectCdnRecordByExternalId(munowatchId) : null;
        pushDirectCandidate(directIndexMatch?.playbackUrl);
        for (const fb of directIndexMatch?.alternativeUrls ?? []) {
          pushDirectCandidate(fb);
        }
        const rawDirectPrimary = directCandidates[0] ?? null;
        const directPrimaryUrl =
          rawDirectPrimary &&
          (!munowatchId || !munoMod.shouldProxyMunowatchMediaUrl(rawDirectPrimary))
            ? rawDirectPrimary
            : null;

        if (directPrimaryUrl) {
          provider = "direct";
          url = directPrimaryUrl;
          fallbackUrls = directCandidates.slice(1);
          if (munoMod.isSafeMunowatchMediaUrl(directPrimaryUrl)) {
            const directTicketTtl = premium
              ? PAID_SIGNED_URL_TTL_SECONDS
              : Math.max(
                  25,
                  Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
                );
            const directProxyTicket = munoMod.signMunowatchTicket({
              kind: body.episodeId ? "episode" : "movie",
              munowatchId: munowatchId ?? resolvedMovieId ?? body.episodeId ?? "direct",
              season: munowatchSeasonNum,
              episode: munowatchEpisodeNum,
              userId: authUser.userId,
              isFreePreview: !premium,
              sealedUrl: munoMod.sealMunowatchUpstreamUrl(directPrimaryUrl),
              exp: Math.floor(Date.now() / 1000) + directTicketTtl,
            });
            const directProxyUrl = resolveMobileAssetUrl(
              `/api/munowatch/play?ticket=${encodeURIComponent(directProxyTicket)}`,
              request,
            );
            if (!fallbackUrls.includes(directProxyUrl)) {
              fallbackUrls.push(directProxyUrl);
            }
          }
          fallbackUrl = fallbackUrls[0] ?? null;
          cdnDomain = classifyStreamingUrl(directPrimaryUrl).cdnDomain;
        } else if (munowatchId || munowatchSeriesCode) {
          provider = "munowatch";
          const { isStreamUrlExpiredOrExpiring, logStreamDiagnostic } = await import(
            "@/lib/stream-link-cache.server"
          );
          const contentKind: "movie" | "episode" | "series" = munowatchId
            ? body.episodeId
              ? "episode"
              : "movie"
            : "series";
          const targetContentId = munowatchId ?? munowatchSeriesCode!;
          let directCdnUrl: string | null = null;
          let resolvedExpiresAtMs: number | undefined;
          let diagStatus: number | null = null;
          let diagReason: string | null = null;
          let diagCacheStatus = "failed";

          // 0ms fast-path when live catalog already holds a valid, healthy, unexpired CDN URL
          if (
            munowatchId &&
            !body.forceRefresh &&
            liveDirectPlayingUrl &&
            munoMod.isSafeMunowatchMediaUrl(liveDirectPlayingUrl) &&
            !isKnownOfflineBackupMediaUrl(liveDirectPlayingUrl) &&
            !isStreamUrlExpiredOrExpiring(liveDirectPlayingUrl)
          ) {
            directCdnUrl = liveDirectPlayingUrl;
            diagCacheStatus = "hit-l1";
            void munoMod
              .seedMunowatchPlayUrlCache(munowatchId, liveDirectPlayingUrl, { memoryOnly: true })
              .catch(() => {});
          } else if (munowatchId) {
            const playRecord = await munoMod
              .resolveMunowatchPlayRecord(munowatchId, { forceRefresh: Boolean(body.forceRefresh) })
              .catch(() => null);
            directCdnUrl = playRecord?.entry?.resolvedUrl ?? null;
            resolvedExpiresAtMs = playRecord?.entry?.expiresAtMs;
            diagStatus = playRecord?.upstreamStatus ?? null;
            diagReason = playRecord?.failureReason ?? null;
            diagCacheStatus = playRecord?.cacheStatus ?? "failed";
          } else if (munowatchSeriesCode) {
            const seriesRes = await munoMod
              .resolveMunowatchSeriesPlayUrl(
                munowatchSeriesCode,
                munowatchSeasonNum ?? 1,
                munowatchEpisodeNum ?? 1,
                { forceRefresh: Boolean(body.forceRefresh) },
              )
              .catch(() => null);
            directCdnUrl = seriesRes?.cdnUrl ?? null;
            resolvedExpiresAtMs = seriesRes?.expiresAtMs ?? undefined;
            diagCacheStatus = directCdnUrl ? "series-cache" : "failed";
          }

          logStreamDiagnostic({
            stage: "resolve",
            contentId: targetContentId,
            kind: contentKind,
            cacheStatus: diagCacheStatus,
            upstreamStatus: diagStatus,
            failureReason: directCdnUrl ? null : (diagReason ?? "No playable URL returned"),
          });

          const ticketTtl = premium
            ? PAID_SIGNED_URL_TTL_SECONDS
            : Math.max(
                25,
                Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
              );
          const ticket = munoMod.signMunowatchTicket({
            kind: contentKind,
            munowatchId: targetContentId,
            season: munowatchSeasonNum,
            episode: munowatchEpisodeNum,
            userId: authUser.userId,
            isFreePreview: !premium,
            ...(directCdnUrl ? { sealedUrl: munoMod.sealMunowatchUpstreamUrl(directCdnUrl) } : {}),
            ...(resolvedExpiresAtMs ? { sealedUrlExpMs: resolvedExpiresAtMs } : {}),
            exp: Math.floor(Date.now() / 1000) + ticketTtl,
          });
          const proxyUrl = resolveMobileAssetUrl(
            `/api/munowatch/play?ticket=${encodeURIComponent(ticket)}`,
            request,
          );
          const isDirectEligible =
            premium &&
            Boolean(directCdnUrl) &&
            munoMod.isSafeMunowatchMediaUrl(directCdnUrl) &&
            !munoMod.isMunowatchApiOriginUrl(directCdnUrl);
          const preferProxyFirst = directCdnUrl
            ? munoMod.shouldProxyMunowatchMediaUrl(directCdnUrl)
            : true;

          if (isDirectEligible && directCdnUrl && !preferProxyFirst) {
            url = directCdnUrl;
            fallbackUrl = proxyUrl;
            cdnDomain = classifyStreamingUrl(directCdnUrl).cdnDomain;
          } else if (isDirectEligible && directCdnUrl && preferProxyFirst) {
            url = proxyUrl;
            fallbackUrl = directCdnUrl;
            cdnDomain = classifyStreamingUrl(directCdnUrl).cdnDomain;
          } else {
            url = proxyUrl;
            fallbackUrl = null;
          }
        } else if (yocinemaMovieId) {
          if (HIDE_YOCINEMA_CATALOG && !isAdmin) {
            return mobileJson(
              { ok: false, reason: "not-found", message: "This title is not currently available." },
              404,
              request,
            );
          }
          const yo = await import("@/lib/yocinema.server");
          if (!yo.yocinemaConfigured()) {
            return mobileJson(
              {
                ok: false,
                reason: "provider-error",
                message: "Streaming provider API key is not configured on the server.",
              },
              503,
              request,
            );
          }
          provider = "yocinema";
          const { signPlaybackTicket } = await import("@/routes/api/yocinema/play");

          if (!premium) {
            const ticketTtl = Math.max(
              25,
              Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
            );
            const ticket = signPlaybackTicket({
              yocinemaId: yocinemaMovieId,
              season: yocinemaSeason,
              episode: yocinemaEpisode,
              audioType: "translated",
              userId: authUser.userId,
              isFreePreview: true,
              exp: Math.floor(Date.now() / 1000) + ticketTtl,
            });
            url = resolveMobileAssetUrl(
              `/api/yocinema/play?ticket=${encodeURIComponent(ticket)}`,
              request,
            );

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
            const buildProxyUrl = (chosenAudio: "translated" | "original") => {
              const ticket = signPlaybackTicket({
                yocinemaId: yocinemaMovieId!,
                season: yocinemaSeason,
                episode: yocinemaEpisode,
                audioType: chosenAudio,
                userId: authUser.userId,
                isFreePreview: false,
                exp: Math.floor(Date.now() / 1000) + PAID_SIGNED_URL_TTL_SECONDS,
              });
              return resolveMobileAssetUrl(
                `/api/yocinema/play?ticket=${encodeURIComponent(ticket)}`,
                request,
              );
            };

            const resolved = await yo
              .resolveYocinemaPlayRedirect({
                yocinemaId: yocinemaMovieId,
                season: yocinemaSeason,
                episode: yocinemaEpisode,
                audioType: "translated",
              })
              .catch(() => null);

            const audioType = resolved?.audioType ?? "translated";
            const proxyUrl = buildProxyUrl(audioType);

            // Android network_security_config forbids cleartext http:// streams.
            // Prefer the resolved direct HTTPS CDN URL (~160ms/Range) with our signed HTTPS proxy as fallbackUrl.
            if (resolved?.cdnUrl && resolved.cdnUrl.startsWith("https://")) {
              url = resolved.cdnUrl;
              fallbackUrl = proxyUrl;
            } else {
              url = proxyUrl;
              fallbackUrl = null;
            }
          }
        } else if (src?.video_path) {
          const storageStream = await resolveSupabaseStorageStreamUrl({
            videoPath: src.video_path,
            isPremium: premium,
            previewRemainingSeconds: previewRemaining,
          });
          if (storageStream?.url) {
            url = storageStream.url;
            fallbackUrl = storageStream.fallbackUrl;
            provider = "storage";
          }
        }

        if (!url) {
          return mobileJson(
            { ok: false, reason: "not-found", message: "No playable stream found for this title." },
            404,
            request,
          );
        }

        const isWorkersRuntime =
          typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
        if (resolvedMovieId && premium && !isWorkersRuntime && !isLiveMunowatchTarget) {
          const movieIdToBump = resolvedMovieId;
          void Promise.resolve(
            supabaseAdmin
              .from("movies")
              .select("view_count")
              .eq("id", movieIdToBump)
              .maybeSingle(),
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

        return mobileJson(
          {
            ok: true,
            url: resolveMobileAssetUrl(url, request),
            fallbackUrl: fallbackUrl ? resolveMobileAssetUrl(fallbackUrl, request) : null,
            fallbackUrls: fallbackUrls.map((u) => resolveMobileAssetUrl(u, request)),
            cdnDomain,
            externalMovieId: munowatchId ?? null,
            supportsRangeRequests: true,
            subtitleUrl: src?.subtitle_url ? resolveMobileAssetUrl(src.subtitle_url, request) : null,
            subtitleLabel: src?.subtitle_label ?? null,
            previewRemaining,
            resumePosition,
            provider,
          },
          200,
          request,
        );
      },
    },
  },
});
