// Secure Scrp HD Stream Extraction Endpoint: GET & POST /api/scrphd/play
//
// - Verifies authenticated MovieStream user (Bearer JWT) and active device header.
// - Enforces Scrp HD enabled status, content-type toggles, active subscription & free-preview limits.
// - Resolves streams on demand via server-held SCRAPERAPI_KEY (Castel TMDB, NetMirror, or allowlisted extractors).

import { createFileRoute } from "@tanstack/react-router";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { resolveMobileBearerUser, verifyMobileDeviceHeader } from "@/lib/mobile-auth.server";
import { logSecurityEvent } from "@/lib/security-log.server";
import { authorizeAndResolveScrpHdPlayback } from "@/lib/scrphd.server";

function playJson(body: unknown, status: number, request: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store, no-cache, must-revalidate",
      "CDN-Cache-Control": "no-store",
      Pragma: "no-cache",
      ...buildStrictCorsHeaders(request, ["GET", "POST", "OPTIONS"]),
    },
  });
}

export async function handleScrpHdPlayRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildStrictCorsHeaders(request, ["GET", "POST", "OPTIONS"]),
    });
  }

  const authUser = await resolveMobileBearerUser(request);
  if (!authUser) {
    logSecurityEvent({
      event: "video.entitlement_denied",
      severity: "info",
      request,
      statusCode: 401,
      reason: "unauthenticated_scrphd_request",
    });
    return playJson(
      {
        success: false,
        provider: "scrphd",
        code: "UNAUTHORIZED",
        error: "Authentication required to start Scrp HD playback.",
      },
      401,
      request,
    );
  }

  const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
  if (deviceDenied) return deviceDenied;

  let rawParams: Record<string, unknown> = {};
  if (request.method === "POST") {
    try {
      const parsed = (await request.json()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return playJson(
          {
            success: false,
            provider: "scrphd",
            code: "VALIDATION_ERROR",
            error: "Request body must be a JSON object.",
          },
          400,
          request,
        );
      }
      rawParams = parsed as Record<string, unknown>;
    } catch {
      return playJson(
        {
          success: false,
          provider: "scrphd",
          code: "VALIDATION_ERROR",
          error: "Invalid JSON request body.",
        },
        400,
        request,
      );
    }
  } else {
    const url = new URL(request.url);
    rawParams = {
      provider: url.searchParams.get("provider") ?? undefined,
      type: url.searchParams.get("type") ?? undefined,
      tmdbId: url.searchParams.get("tmdbId") ?? url.searchParams.get("tmdb") ?? undefined,
      season: url.searchParams.get("season") ?? undefined,
      episode: url.searchParams.get("episode") ?? undefined,
      id: url.searchParams.get("id") ?? undefined,
      url: url.searchParams.get("url") ?? undefined,
      extractor: url.searchParams.get("extractor") ?? undefined,
      title: url.searchParams.get("title") ?? undefined,
    };
  }

  const result = await authorizeAndResolveScrpHdPlayback({
    userId: authUser.userId,
    provider: rawParams["provider"],
    type: rawParams["type"],
    tmdbId: rawParams["tmdbId"],
    season: rawParams["season"],
    episode: rawParams["episode"],
    id: rawParams["id"],
    url: rawParams["url"],
    extractor: rawParams["extractor"],
    title: rawParams["title"],
  });

  return playJson(result, result.success ? 200 : result.status, request);
}

export const Route = createFileRoute("/api/scrphd/play")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => handleScrpHdPlayRequest(request),
      GET: async ({ request }) => handleScrpHdPlayRequest(request),
      POST: async ({ request }) => handleScrpHdPlayRequest(request),
    },
  },
});
