// Scrp HD Provider Configuration API Endpoint: GET & POST /api/scrphd/config
//
// - GET: Returns non-sensitive provider availability (enabled, movieEnabled, tvEnabled, apiKeyConfigured, providers).
// - POST: Admin-only mutation to update Scrp HD settings in Supabase `playback_provider_settings`.
//         Enforces Bearer JWT auth, admin role/MFA checks, CSRF origin check, and audit logging.

import { createFileRoute } from "@tanstack/react-router";
import { logAdminAction, requireAdminAccess } from "@/lib/admin-auth.server";
import { buildStrictCorsHeaders, verifyCsrfOrigin } from "@/lib/http-security.server";
import { resolveMobileBearerUser } from "@/lib/mobile-auth.server";
import {
  getScrpHdConfig,
  toPublicScrpHdConfig,
  updateScrpHdConfig,
} from "@/lib/scrphd.server";

function configJson(body: unknown, status: number, request: Request, cachePublic = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cachePublic
        ? "public, max-age=15, stale-while-revalidate=30"
        : "private, no-store, no-cache, must-revalidate",
      ...buildStrictCorsHeaders(request, ["GET", "POST", "OPTIONS"]),
    },
  });
}

export async function handleScrpHdConfigRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildStrictCorsHeaders(request, ["GET", "POST", "OPTIONS"]),
    });
  }

  if (request.method === "GET") {
    const cfg = await getScrpHdConfig();
    return configJson(
      {
        success: true,
        ...toPublicScrpHdConfig(cfg),
      },
      200,
      request,
      true,
    );
  }

  if (request.method === "POST") {
    const csrf = verifyCsrfOrigin(request);
    if (!csrf.ok) {
      return configJson(
        { success: false, code: "FORBIDDEN", error: csrf.reason },
        403,
        request,
      );
    }

    const authUser = await resolveMobileBearerUser(request);
    if (!authUser) {
      return configJson(
        { success: false, code: "UNAUTHORIZED", error: "Authentication required." },
        401,
        request,
      );
    }

    let admin;
    try {
      admin = await requireAdminAccess({
        userId: authUser.userId,
        claims: { email: authUser.email ?? undefined },
      });
    } catch {
      return configJson(
        { success: false, code: "FORBIDDEN", error: "Administrator access required." },
        403,
        request,
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed = (await request.json()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return configJson(
          { success: false, code: "VALIDATION_ERROR", error: "Body must be a JSON object." },
          400,
          request,
        );
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return configJson(
        { success: false, code: "VALIDATION_ERROR", error: "Invalid JSON body." },
        400,
        request,
      );
    }

    for (const boolField of ["enabled", "movieEnabled", "tvEnabled", "downloadsEnabled"] as const) {
      if (body[boolField] !== undefined && typeof body[boolField] !== "boolean") {
        return configJson(
          { success: false, code: "VALIDATION_ERROR", error: `${boolField} must be a boolean.` },
          400,
          request,
        );
      }
    }
    if (
      body["baseUrl"] !== undefined &&
      body["baseUrl"] !== null &&
      typeof body["baseUrl"] !== "string"
    ) {
      return configJson(
        { success: false, code: "VALIDATION_ERROR", error: "baseUrl must be a string or null." },
        400,
        request,
      );
    }

    let updated;
    try {
      updated = await updateScrpHdConfig({
        ...(typeof body["enabled"] === "boolean" ? { enabled: body["enabled"] } : {}),
        ...(typeof body["movieEnabled"] === "boolean"
          ? { movieEnabled: body["movieEnabled"] }
          : {}),
        ...(typeof body["tvEnabled"] === "boolean" ? { tvEnabled: body["tvEnabled"] } : {}),
        ...(typeof body["downloadsEnabled"] === "boolean"
          ? { downloadsEnabled: body["downloadsEnabled"] }
          : {}),
        ...(body["baseUrl"] !== undefined
          ? { baseUrl: body["baseUrl"] as string | null }
          : {}),
        updatedBy: admin.userId,
      });
    } catch (err) {
      return configJson(
        {
          success: false,
          code: "INVALID_DOMAIN",
          error: err instanceof Error ? err.message : "Invalid base URL.",
        },
        400,
        request,
      );
    }

    await logAdminAction({
      actor: admin,
      action: "scrphd.config.update",
      targetType: "playback_provider_settings",
      targetId: "scrphd",
      metadata: {
        enabled: updated.enabled,
        movieEnabled: updated.movieEnabled,
        tvEnabled: updated.tvEnabled,
        downloadsEnabled: updated.downloadsEnabled,
        baseUrl: updated.baseUrl,
      },
    });

    return configJson({ success: true, config: updated }, 200, request);
  }

  return configJson(
    { success: false, code: "METHOD_NOT_ALLOWED", error: "Method not allowed." },
    405,
    request,
  );
}

export const Route = createFileRoute("/api/scrphd/config")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => handleScrpHdConfigRequest(request),
      GET: async ({ request }) => handleScrpHdConfigRequest(request),
      POST: async ({ request }) => handleScrpHdConfigRequest(request),
    },
  },
});
