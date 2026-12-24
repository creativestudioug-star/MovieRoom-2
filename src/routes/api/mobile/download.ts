import { createFileRoute } from "@tanstack/react-router";
import { verifyActiveSubscription } from "@/lib/access.server";
import { HIDE_MUNOWATCH_CATALOG, isVisiblePublicCatalogRecord } from "@/lib/catalog";
import {
  resolveDownloadSource,
  signDownloadTicket,
  type DownloadTarget,
} from "@/lib/download.server";
import {
  mobileJson,
  mobileOptions,
  resolveMobileAssetUrl,
  resolveMobileBearerUser,
  verifyMobileDeviceHeader,
} from "@/lib/mobile-auth.server";
import { logSecurityEvent } from "@/lib/security-log.server";
import { MobileMediaTargetSchema, parseStrictJsonBody } from "@/lib/validation.server";

const DOWNLOAD_TICKET_TTL_SECONDS = 60 * 60 * 6; // 6-hour signed download ticket for large mobile files

export const Route = createFileRoute("/api/mobile/download")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),
      POST: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          logSecurityEvent({
            event: "auth.unauthorized",
            severity: "warn",
            request,
            statusCode: 401,
            reason: "missing_or_invalid_bearer_token",
          });
          return mobileJson({ ok: false, error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const parsed = await parseStrictJsonBody(request, MobileMediaTargetSchema);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const access = await verifyActiveSubscription(supabaseAdmin, authUser.userId);
        const isAdmin = access.reason === "admin";

        // Non-Translated & Nigerian titles use direct self-authorizing media links (no gateway video proxying)
        if (
          (body.movieId && body.movieId.startsWith("axis_m_")) ||
          (body.episodeId && body.episodeId.startsWith("axis_e_"))
        ) {
          if (!access.hasUnlimitedAccess) {
            const isPromoExpired = access.reason === "promo-expired";
            logSecurityEvent({
              event: "video.entitlement_denied",
              severity: "warn",
              request,
              userId: authUser.userId,
              statusCode: 403,
              reason: isPromoExpired ? "promo_expired_download" : "premium_required_download",
            });
            return mobileJson(
              {
                ok: false,
                reason: isPromoExpired ? "promo-expired" : "premium-required",
                error: isPromoExpired
                  ? "Your promotional access has expired."
                  : "Active premium subscription required for downloads",
                message: isPromoExpired
                  ? "Your promotional access has expired. Subscribe to continue downloading movies and episodes on Movie Stream."
                  : "Subscribe to a Movie Stream plan to download movies and episodes for offline viewing.",
              },
              403,
              request,
            );
          }

          const { resolveAxisMobileDownload } = await import("@/lib/mobile-axis-catalog.server");
          const resolvedAxis = await resolveAxisMobileDownload({
            movieId: body.movieId ?? null,
            episodeId: body.episodeId ?? null,
            forceRefresh: Boolean(body.forceRefresh),
          });
          if (!resolvedAxis.ok || !resolvedAxis.url) {
            return mobileJson(
              {
                ok: false,
                reason: "not-found",
                message: resolvedAxis.message ?? "Download is not available for this title.",
                error: resolvedAxis.message ?? "Download is not available for this title.",
              },
              404,
              request,
            );
          }

          const brandedMod = await import("@/lib/branded-download.server").catch(() => null);
          const useBrandedProxy = Boolean(brandedMod?.canRunBrandedDownloadTranscode());
          let finalUrl = resolvedAxis.url;
          if (useBrandedProxy) {
            const filename = resolvedAxis.filename ?? "MovieStream.mp4";
            const rawEp = body.episodeId ?? "";
            const isTvEp = rawEp.startsWith("axis_e_");
            let axisDetailPath = "";
            let axisSeason: number | undefined;
            let axisEpisode: number | undefined;
            if (isTvEp) {
              const epMod = await import("@/lib/mobile-axis-catalog.server");
              const parsedEp = epMod.parseAxisMobileEpisodeId(rawEp);
              if (parsedEp) {
                axisDetailPath = parsedEp.detailPath;
                axisSeason = parsedEp.season;
                axisEpisode = parsedEp.episode;
              }
            } else if (body.movieId) {
              const mMod = await import("@/lib/mobile-axis-catalog.server");
              axisDetailPath = mMod.parseAxisMobileMovieSlug(body.movieId) ?? "";
            }
            if (axisDetailPath) {
              const ticket = signDownloadTicket({
                userId: authUser.userId,
                axisDetailPath,
                axisType: isTvEp ? "tv" : "movie",
                ...(axisSeason != null ? { axisSeason } : {}),
                ...(axisEpisode != null ? { axisEpisode } : {}),
                filename,
                exp: Math.floor(Date.now() / 1000) + DOWNLOAD_TICKET_TTL_SECONDS,
              });
              finalUrl = resolveMobileAssetUrl(
                `/api/download?ticket=${encodeURIComponent(ticket)}&attachment=1`,
                request,
              );
            }
          }

          return mobileJson(
            {
              ok: true,
              url: finalUrl,
              resumable: !useBrandedProxy,
              supportsRange: !useBrandedProxy,
              filename: resolvedAxis.filename ?? "MovieStream.mp4",
              sizeBytes: useBrandedProxy ? null : resolvedAxis.sizeBytes ?? null,
              retryPolicy: {
                treatNetworkIoAsPaused: true,
                maxAutoRetries: 5,
                initialBackoffMs: 2000,
                androidNetworkConstraint: "CONNECTED",
              },
            },
            200,
            request,
          );
        }

        let resolvedMovieId = body.movieId ?? null;
        if (resolvedMovieId) {
          const isUuid = /^[0-9a-f-]{36}$/i.test(resolvedMovieId);
          const { data: movieRow } = await supabaseAdmin
            .from("movies")
            .select("id, published, yocinema_id")
            .eq(isUuid ? "id" : "slug", resolvedMovieId)
            .maybeSingle();

          if (movieRow) {
            if (!isAdmin && (movieRow.published === false || !isVisiblePublicCatalogRecord(movieRow))) {
              logSecurityEvent({
                event: "video.entitlement_denied",
                severity: "warn",
                request,
                userId: authUser.userId,
                statusCode: 404,
                reason: "unpublished_or_missing_movie_download",
              });
              return mobileJson(
                { ok: false, reason: "not-found", error: "Download is not available for this title." },
                404,
                request,
              );
            }
            resolvedMovieId = movieRow.id;
          } else if (!HIDE_MUNOWATCH_CATALOG) {
            const { lookupLiveMunowatchStreamRef, munowatchMovieUuid } = await import(
              "@/lib/munowatch-live.server"
            );
            const liveHit = await lookupLiveMunowatchStreamRef(
              isUuid ? { movieId: resolvedMovieId } : { movieSlug: resolvedMovieId },
            );
            if (!liveHit) {
              logSecurityEvent({
                event: "video.entitlement_denied",
                severity: "warn",
                request,
                userId: authUser.userId,
                statusCode: 404,
                reason: "unpublished_or_missing_movie_download",
              });
              return mobileJson(
                { ok: false, reason: "not-found", error: "Download is not available for this title." },
                404,
                request,
              );
            }
            if (!isAdmin) {
              const { getUnpublishedMoviesSnapshot, isLiveMovieUnpublished } = await import(
                "@/lib/unpublished-movies.server"
              );
              const unpublishedSnap = await getUnpublishedMoviesSnapshot();
              if (
                isLiveMovieUnpublished(
                  { munowatch_id: liveHit.munowatchId, slug: liveHit.slug },
                  unpublishedSnap,
                )
              ) {
                logSecurityEvent({
                  event: "video.entitlement_denied",
                  severity: "warn",
                  request,
                  userId: authUser.userId,
                  statusCode: 404,
                  reason: "unpublished_or_missing_movie_download",
                });
                return mobileJson(
                  { ok: false, reason: "not-found", error: "Download is not available for this title." },
                  404,
                  request,
                );
              }
            }
            resolvedMovieId = munowatchMovieUuid(liveHit.munowatchId);
          } else {
            logSecurityEvent({
              event: "video.entitlement_denied",
              severity: "warn",
              request,
              userId: authUser.userId,
              statusCode: 404,
              reason: "unpublished_or_missing_movie_download",
            });
            return mobileJson(
              { ok: false, reason: "not-found", error: "Download is not available for this title." },
              404,
              request,
            );
          }
        } else if (body.episodeId && !isAdmin) {
          const { data: epRow } = await supabaseAdmin
            .from("episodes")
            .select("id, series(published, yocinema_id)")
            .eq("id", body.episodeId)
            .maybeSingle();
          const seriesPub = epRow?.series as
            | { published?: boolean; yocinema_id?: string | null }
            | null
            | undefined;
          let liveEpisodeAllowed = false;
          if (!epRow && !HIDE_MUNOWATCH_CATALOG) {
            const { lookupLiveMunowatchStreamRef } = await import("@/lib/munowatch-live.server");
            const liveEp = await lookupLiveMunowatchStreamRef({ episodeId: body.episodeId });
            liveEpisodeAllowed = Boolean(liveEp);
          }
          if (
            !liveEpisodeAllowed &&
            (!epRow ||
              seriesPub?.published === false ||
              !isVisiblePublicCatalogRecord(seriesPub))
          ) {
            logSecurityEvent({
              event: "video.entitlement_denied",
              severity: "warn",
              request,
              userId: authUser.userId,
              statusCode: 404,
              reason: "unpublished_or_missing_episode_download",
            });
            return mobileJson(
              { ok: false, reason: "not-found", error: "Download is not available for this episode." },
              404,
              request,
            );
          }
        }

        const target: DownloadTarget = resolvedMovieId
          ? { movieId: resolvedMovieId }
          : { episodeId: body.episodeId! };

        const resolved = await resolveDownloadSource(supabaseAdmin, authUser.userId, target, {
          probeUpstream: true,
          signal: request.signal,
        });

        if (!resolved.ok) {
          if (resolved.reason === "premium-required") {
            const isPromoExpired = access.reason === "promo-expired";
            logSecurityEvent({
              event: "video.entitlement_denied",
              severity: "warn",
              request,
              userId: authUser.userId,
              statusCode: 403,
              reason: isPromoExpired ? "promo_expired_download" : "premium_required_download",
            });
            return mobileJson(
              {
                ok: false,
                reason: isPromoExpired ? "promo-expired" : "premium-required",
                error: isPromoExpired
                  ? "Your promotional access has expired."
                  : "Active premium subscription required for downloads",
                message: isPromoExpired
                  ? "Your promotional access has expired. Subscribe to continue downloading movies and episodes on Movie Stream."
                  : "Subscribe to a Movie Stream plan to download movies and episodes for offline viewing.",
              },
              403,
              request,
            );
          }
          return mobileJson(
            {
              ok: false,
              reason: resolved.reason,
              message: resolved.message ?? "Download is not available for this title.",
              error: resolved.message ?? "Download is not available for this title.",
            },
            404,
            request,
          );
        }

        const ticket = signDownloadTicket({
          userId: authUser.userId,
          ...(resolvedMovieId ? { movieId: resolvedMovieId } : { episodeId: body.episodeId! }),
          filename: resolved.filename,
          ...(resolved.yocinemaAudioType ? { audioType: resolved.yocinemaAudioType } : {}),
          ...(resolved.yocinemaEndpoint ? { endpoint: resolved.yocinemaEndpoint } : {}),
          ...(resolved.munowatchId ? { munowatchId: resolved.munowatchId } : {}),
          ...(resolved.munowatchSeriesCode
            ? { munowatchSeriesCode: resolved.munowatchSeriesCode }
            : {}),
          ...(resolved.seasonNumber != null ? { seasonNumber: resolved.seasonNumber } : {}),
          ...(resolved.episodeNumber != null ? { episodeNumber: resolved.episodeNumber } : {}),
          exp: Math.floor(Date.now() / 1000) + DOWNLOAD_TICKET_TTL_SECONDS,
        });

        const brandedMod = await import("@/lib/branded-download.server").catch(() => null);
        const useBrandedProxy = Boolean(brandedMod?.canRunBrandedDownloadTranscode());

        return mobileJson(
          {
            ok: true,
            url: resolveMobileAssetUrl(
              `/api/download?ticket=${encodeURIComponent(ticket)}&attachment=1`,
              request,
            ),
            resumable: !useBrandedProxy,
            supportsRange: !useBrandedProxy,
            filename: resolved.filename,
            sizeBytes: useBrandedProxy ? null : resolved.sizeBytes,
            retryPolicy: {
              treatNetworkIoAsPaused: true,
              maxAutoRetries: 5,
              initialBackoffMs: 2000,
              androidNetworkConstraint: "CONNECTED",
            },
          },
          200,
          request,
        );
      },
    },
  },
});
