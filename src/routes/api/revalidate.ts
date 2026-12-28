import crypto from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { getServerEnv } from "@/lib/env.server";
import {
  isAllowedRevalidationTag,
  revalidateMovieIsrTags,
} from "@/lib/movie-isr.server";
import { logSecurityEvent } from "@/lib/security-log.server";

const revalidateBodySchema = z.object({
  tag: z.string().trim().min(1).max(180).optional(),
  tags: z.array(z.string().trim().min(1).max(180)).min(1).max(50).optional(),
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store, no-cache, must-revalidate",
      "cdn-cache-control": "no-store",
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

function verifyRevalidateAuthorization(
  request: Request,
): { ok: true } | { ok: false; status: number; error: string } {
  const activeSecrets = [
    getServerEnv("CRON_SECRET"),
    getServerEnv("CRON_SECRET_PREVIOUS"),
  ].filter((s): s is string => Boolean(s && s.trim().length > 0));

  if (activeSecrets.length === 0) {
    return {
      ok: false,
      status: 503,
      error: "CRON_SECRET is not configured on the server.",
    };
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? "";
  const headerSecret = request.headers.get("x-revalidate-secret")?.trim() ?? "";
  const cronSecret = request.headers.get("x-cron-secret")?.trim() ?? "";
  const candidate = bearer || headerSecret || cronSecret;

  if (!candidate) {
    return { ok: false, status: 401, error: "Missing revalidation authorization token." };
  }

  const matched = activeSecrets.some((secret) => timingSafeEquals(candidate, secret));
  if (!matched) {
    return { ok: false, status: 401, error: "Invalid revalidation authorization token." };
  }

  return { ok: true };
}

async function handleRevalidate(request: Request): Promise<Response> {
  const auth = verifyRevalidateAuthorization(request);
  if (!auth.ok) {
    logSecurityEvent({
      event: "auth.unauthorized",
      severity: "warn",
      request,
      statusCode: auth.status,
      reason: "isr_revalidate_unauthorized",
    });
    return jsonResponse({ ok: false, error: auth.error }, auth.status);
  }

  let rawBody: unknown;
  try {
    const text = await request.text();
    rawBody = text.trim() ? JSON.parse(text) : {};
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON request body." }, 400);
  }

  const parsed = revalidateBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonResponse(
      { ok: false, error: "Request body must include `tag` or `tags`." },
      400,
    );
  }

  const requestedTags = [
    ...(parsed.data.tag ? [parsed.data.tag] : []),
    ...(parsed.data.tags ?? []),
  ];

  if (requestedTags.length === 0) {
    return jsonResponse(
      { ok: false, error: "Provide at least one cache tag (e.g. `home-rows` or `movie-<id>`)." },
      400,
    );
  }

  const invalid = requestedTags.filter((t) => !isAllowedRevalidationTag(t));
  if (invalid.length > 0) {
    return jsonResponse(
      {
        ok: false,
        error: "Unsupported cache tag. Allowed tags: `home-rows`, `movie-<id>`.",
        invalidTags: invalid.slice(0, 10),
      },
      400,
    );
  }

  const result = revalidateMovieIsrTags(requestedTags);
  return jsonResponse(
    {
      ok: true,
      revalidatedAt: new Date().toISOString(),
      ...result,
    },
    200,
  );
}

export const Route = createFileRoute("/api/revalidate")({
  server: {
    handlers: {
      POST: async ({ request }) => handleRevalidate(request),
    },
  },
});
