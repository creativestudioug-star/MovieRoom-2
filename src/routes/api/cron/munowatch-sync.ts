import crypto from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { MUNOWATCH_API_DISCONNECTED } from "@/lib/catalog";
import { getServerEnv } from "@/lib/env.server";
import { syncMunowatchCatalog } from "@/lib/munowatch-sync.server";
import { scrubMunowatchSecrets } from "@/lib/munowatch.server";
import { logSecurityEvent } from "@/lib/security-log.server";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyCronAuthorization(request: Request): { ok: true } | { ok: false; status: number; error: string } {
  const activeSecrets = [
    getServerEnv("CRON_SECRET"),
    getServerEnv("CRON_SECRET_PREVIOUS"),
  ].filter((s): s is string => Boolean(s && s.trim().length > 0));

  if (activeSecrets.length === 0) {
    return { ok: false, status: 503, error: "CRON_SECRET is not configured on the server." };
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? "";
  const headerSecret = request.headers.get("x-cron-secret")?.trim() ?? "";
  const candidate = bearer || headerSecret;

  if (!candidate) {
    return { ok: false, status: 401, error: "Missing cron authorization token." };
  }

  const matched = activeSecrets.some((secret) => timingSafeEquals(candidate, secret));
  if (!matched) {
    return { ok: false, status: 401, error: "Invalid cron authorization token." };
  }

  return { ok: true };
}

async function handleCronSync(request: Request): Promise<Response> {
  if (MUNOWATCH_API_DISCONNECTED) {
    return jsonResponse(
      {
        ok: false,
        error: "Munowatch API is disconnected.",
        code: "API_DISCONNECTED",
      },
      410,
    );
  }

  const auth = verifyCronAuthorization(request);
  if (!auth.ok) {
    logSecurityEvent({
      event: "auth.unauthorized",
      severity: "warn",
      request,
      statusCode: auth.status,
      reason: "munowatch_cron_sync_unauthorized",
    });
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }

  try {
    const url = new URL(request.url);
    const discoverViaSearch = url.searchParams.get("search") === "1";
    const includeSeriesDetails = url.searchParams.get("series") !== "0";
    const rawMaxMovies = Number.parseInt(url.searchParams.get("maxMovies") ?? "", 10);
    const rawMaxSeries = Number.parseInt(url.searchParams.get("maxSeries") ?? "", 10);
    const maxMovies = Number.isFinite(rawMaxMovies) && rawMaxMovies > 0 ? Math.min(rawMaxMovies, 60) : 25;
    const maxSeries = Number.isFinite(rawMaxSeries) && rawMaxSeries > 0 ? Math.min(rawMaxSeries, 25) : 10;

    const result = await syncMunowatchCatalog({
      triggerType: "scheduled",
      discoverViaSearch,
      includeSeriesDetails,
      maxMovies,
      maxSeries,
    });

    return jsonResponse({ ok: true, result }, 200);
  } catch (err) {
    const message = scrubMunowatchSecrets(
      err instanceof Error ? err.message : "Munowatch cron sync failed.",
    );
    return jsonResponse({ ok: false, error: message }, 500);
  }
}

export const Route = createFileRoute("/api/cron/munowatch-sync")({
  server: {
    handlers: {
      POST: async ({ request }) => handleCronSync(request),
      GET: async ({ request }) => handleCronSync(request),
    },
  },
});
