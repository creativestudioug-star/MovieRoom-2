// Authenticated playback failure reporting endpoint: POST /api/movies/playback-failure
// Receives player diagnostics (expired/unavailable/invalid CDN URLs, decode errors)
// so administrators can inspect, recheck, and manually correct broken streams in /admin/streaming.

import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { recordPlaybackFailureServer } from "@/lib/direct-cdn.server";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { resolveMobileBearerUser } from "@/lib/mobile-auth.server";

const failureSchema = z
  .object({
    movieId: z.string().uuid().optional().nullable(),
    episodeId: z.string().uuid().optional().nullable(),
    externalMovieId: z.string().trim().max(64).optional().nullable(),
    title: z.string().trim().max(200).optional(),
    playbackUrl: z.string().trim().min(1).max(1000),
    provider: z.string().trim().max(40).optional(),
    errorCode: z.string().trim().min(1).max(64),
    errorMessage: z.string().trim().max(300).optional(),
    httpStatus: z.number().int().min(100).max(599).optional().nullable(),
    networkType: z.string().trim().max(32).optional(),
    platform: z.enum(["web", "mobile_web", "android"]).optional(),
    positionSeconds: z.number().min(0).max(86_400).optional(),
  })
  .strict();

function failureJson(body: unknown, status: number, request: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store, no-cache, must-revalidate",
      "CDN-Cache-Control": "no-store",
      ...buildStrictCorsHeaders(request, ["POST", "OPTIONS"]),
    },
  });
}

export const Route = createFileRoute("/api/movies/playback-failure")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) =>
        new Response(null, {
          status: 204,
          headers: buildStrictCorsHeaders(request, ["POST", "OPTIONS"]),
        }),
      POST: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return failureJson({ ok: false, error: "Authentication required." }, 401, request);
        }

        let rawBody: unknown;
        try {
          rawBody = await request.json();
        } catch {
          return failureJson({ ok: false, error: "Invalid JSON payload." }, 400, request);
        }

        const parsed = failureSchema.safeParse(rawBody);
        if (!parsed.success) {
          return failureJson({ ok: false, error: "Invalid playback failure payload." }, 400, request);
        }

        const { checkRateLimit } = await import("@/lib/rate-limit.server");
        const rl = await checkRateLimit("general_api", `playback_failure:${authUser.userId}`);
        if (!rl.allowed) {
          return failureJson({ ok: false, error: "Too many playback reports. Please wait." }, 429, request);
        }

        const data = parsed.data;
        const row = await recordPlaybackFailureServer({
          movieId: data.movieId ?? null,
          episodeId: data.episodeId ?? null,
          externalMovieId: data.externalMovieId ?? null,
          title: data.title,
          playbackUrl: data.playbackUrl,
          provider: data.provider,
          errorCode: data.errorCode,
          errorMessage: data.errorMessage,
          httpStatus: data.httpStatus ?? null,
          networkType: data.networkType,
          platform: data.platform ?? "web",
          positionSeconds: data.positionSeconds ?? 0,
          userId: authUser.userId,
        });

        return failureJson({ ok: true, id: row.id }, 201, request);
      },
    },
  },
});
