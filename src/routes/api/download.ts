import { createFileRoute } from "@tanstack/react-router";
import {
  AXIS_NON_TRANSLATED_ENABLED,
  HIDE_ALL_PUBLIC_CATALOG,
  MUNOWATCH_API_DISCONNECTED,
} from "@/lib/catalog";
import {
  serveAxisDownloadRequest,
  serveDownloadRequest,
  verifyDownloadTicket,
  type DownloadTarget,
} from "@/lib/download.server";
import { resolveMobileBearerUser } from "@/lib/mobile-auth.server";
import { logSecurityEvent } from "@/lib/security-log.server";
import {
  assertProviderAccessForUserId,
  buildProviderDeniedJsonResponse,
  isProviderAccessDeniedError,
} from "@/lib/content-preference.server";
import { StrictUuidSchema } from "@/lib/validation.server";

async function handleDownload(request: Request): Promise<Response> {
  if (HIDE_ALL_PUBLIC_CATALOG) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "Movie downloads are disconnected.",
        code: "API_DISCONNECTED",
      }),
      { status: 410, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }
  const u = new URL(request.url);
  const ticket = u.searchParams.get("ticket");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  if (ticket) {
    const payload = verifyDownloadTicket(ticket);
    if (!payload) {
      logSecurityEvent({
        event: "video.invalid_ticket",
        severity: "warn",
        request,
        statusCode: 403,
        reason: "Invalid or expired download ticket",
      });
      return new Response(
        JSON.stringify({ error: "Invalid or expired download link. Please tap Download again." }),
        { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
    if (payload.axisDetailPath) {
      if (!AXIS_NON_TRANSLATED_ENABLED) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "Non-translated downloads are disconnected.",
            code: "API_DISCONNECTED",
          }),
          { status: 410, headers: { "content-type": "application/json", "cache-control": "no-store" } },
        );
      }
      try {
        await assertProviderAccessForUserId(payload.userId, "non_translated", {
          requireChosen: true,
          request,
          contextLabel: "api.download.axis_ticket",
        });
      } catch (err) {
        if (isProviderAccessDeniedError(err)) return buildProviderDeniedJsonResponse(err);
        throw err;
      }
      return serveAxisDownloadRequest(request, supabaseAdmin, payload);
    }
    if (MUNOWATCH_API_DISCONNECTED) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: "Movie downloads are disconnected.",
          code: "API_DISCONNECTED",
        }),
        { status: 410, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
    try {
      await assertProviderAccessForUserId(payload.userId, "translated", {
        requireChosen: true,
        request,
        contextLabel: "api.download.ticket",
      });
    } catch (err) {
      if (isProviderAccessDeniedError(err)) return buildProviderDeniedJsonResponse(err);
      throw err;
    }
    const target: DownloadTarget = payload.movieId
      ? { movieId: payload.movieId }
      : { episodeId: payload.episodeId! };
    return serveDownloadRequest(request, supabaseAdmin, payload.userId, target, {
      overrideFilename: payload.filename,
      ...(payload.audioType ? { preferredAudioType: payload.audioType } : {}),
      ...(payload.endpoint ? { preferredEndpoint: payload.endpoint } : {}),
      ...(payload.munowatchId ? { hintMunowatchId: payload.munowatchId } : {}),
      ...(payload.munowatchSeriesCode
        ? { hintMunowatchSeriesCode: payload.munowatchSeriesCode }
        : {}),
      ...(payload.seasonNumber != null ? { hintSeasonNumber: payload.seasonNumber } : {}),
      ...(payload.episodeNumber != null ? { hintEpisodeNumber: payload.episodeNumber } : {}),
    });
  }

  if (MUNOWATCH_API_DISCONNECTED) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "Movie downloads are disconnected.",
        code: "API_DISCONNECTED",
      }),
      { status: 410, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }

  // Fallback: Bearer JWT + movieId/episodeId query params
  const authUser = await resolveMobileBearerUser(request);
  if (!authUser) {
    logSecurityEvent({
      event: "auth.unauthorized",
      severity: "warn",
      request,
      statusCode: 401,
      reason: "Unauthenticated download attempt",
    });
    return new Response(JSON.stringify({ error: "Authentication required" }), {
      status: 401,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  const { verifyMobileDeviceHeader } = await import("@/lib/mobile-auth.server");
  const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
  if (deviceDenied) return deviceDenied;

  const rawMovieId = u.searchParams.get("movieId");
  const rawEpisodeId = u.searchParams.get("episodeId");
  const movieId = rawMovieId ? StrictUuidSchema.safeParse(rawMovieId) : null;
  const episodeId = rawEpisodeId ? StrictUuidSchema.safeParse(rawEpisodeId) : null;
  if ((!movieId || !movieId.success) && (!episodeId || !episodeId.success)) {
    return new Response(JSON.stringify({ error: "Valid movieId or episodeId UUID is required" }), {
      status: 400,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  try {
    await assertProviderAccessForUserId(authUser.userId, "translated", {
      requireChosen: true,
      request,
      contextLabel: "api.download.bearer",
    });
  } catch (err) {
    if (isProviderAccessDeniedError(err)) return buildProviderDeniedJsonResponse(err);
    throw err;
  }

  const target: DownloadTarget =
    movieId && movieId.success ? { movieId: movieId.data } : { episodeId: episodeId!.data! };
  return serveDownloadRequest(request, supabaseAdmin, authUser.userId, target);
}

export const Route = createFileRoute("/api/download")({
  server: {
    handlers: {
      GET: async ({ request }) => handleDownload(request),
      HEAD: async ({ request }) => handleDownload(request),
    },
  },
});
