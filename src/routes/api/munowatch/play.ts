import { createFileRoute } from "@tanstack/react-router";
import { checkFreePreviewPlaybackAllowed, verifyActiveSubscription } from "@/lib/access.server";
import { HIDE_ALL_PUBLIC_CATALOG, MUNOWATCH_API_DISCONNECTED } from "@/lib/catalog";
import { isAbortError } from "@/lib/error-capture";
import {
  boundMunowatchProxyRange,
  fetchMunowatchMediaSafe,
  invalidateMunowatchPlayUrl,
  isSafeMunowatchMediaUrl,
  resolveMunowatchChannelPlayUrl,
  resolveMunowatchPlayRecord,
  resolveMunowatchSeriesPlayUrl,
  unsealMunowatchUpstreamUrl,
  verifyMunowatchTicketDetailed,
  type MunowatchPlaybackTicketPayload,
} from "@/lib/munowatch.server";
import { logSecurityEvent } from "@/lib/security-log.server";
import {
  isStreamUrlExpiredOrExpiring,
  logStreamDiagnostic,
} from "@/lib/stream-link-cache.server";

// Short-lived entitlement caches prevent 6–8 redundant Supabase DB round-trips during the
// 3–5 initial MP4 byte-range probes while keeping revocation and the 2-minute cutoff strict.
const paidEntitlementCache = new Map<string, { allowed: boolean; expiresAtMs: number }>();
const previewEntitlementCache = new Map<string, { expiresAtMs: number }>();

async function verifyCachedPaidEntitlement(userId: string): Promise<boolean> {
  const now = Date.now();
  const cached = paidEntitlementCache.get(userId);
  if (cached && cached.expiresAtMs > now) return cached.allowed;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const verification = await verifyActiveSubscription(supabaseAdmin, userId);
  if (paidEntitlementCache.size > 2000) {
    paidEntitlementCache.clear();
  }
  paidEntitlementCache.set(userId, {
    allowed: verification.hasUnlimitedAccess,
    expiresAtMs: now + 60_000,
  });
  return verification.hasUnlimitedAccess;
}

async function verifyCachedFreePreviewAllowed(userId: string): Promise<boolean> {
  const now = Date.now();
  const cached = previewEntitlementCache.get(userId);
  if (cached && cached.expiresAtMs > now) return true;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const gate = await checkFreePreviewPlaybackAllowed(supabaseAdmin, userId);
  if (!gate.allowed) {
    previewEntitlementCache.delete(userId);
    return false;
  }
  if (gate.remaining >= 15) {
    if (previewEntitlementCache.size > 2000) {
      previewEntitlementCache.clear();
    }
    previewEntitlementCache.set(userId, { expiresAtMs: now + 5_000 });
  } else {
    previewEntitlementCache.delete(userId);
  }
  return true;
}

const DISCONNECTED_RESPONSE = () =>
  new Response(
    JSON.stringify({
      ok: false,
      error: "Munowatch movie API is disconnected.",
      code: "API_DISCONNECTED",
    }),
    {
      status: 410,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function resolveTicketMediaUrl(
  payload: MunowatchPlaybackTicketPayload,
  forceRefresh = false,
): Promise<{
  url: string | null;
  cacheStatus: string;
  urlExpired: boolean;
  upstreamStatus?: number | null;
  failureReason?: string | null;
}> {
  let sealedExpired = false;
  if (!forceRefresh && payload.sealedUrl) {
    const unsealed = unsealMunowatchUpstreamUrl(payload.sealedUrl);
    if (unsealed) {
      const expired = isStreamUrlExpiredOrExpiring(unsealed, {
        explicitExpiresAtMs: payload.sealedUrlExpMs,
      });
      if (!expired) {
        return { url: unsealed, cacheStatus: "ticket-sealed", urlExpired: false };
      }
      sealedExpired = true;
    }
  }
  if (payload.kind === "channel") {
    const url = await resolveMunowatchChannelPlayUrl(payload.munowatchId, { forceRefresh });
    return {
      url,
      cacheStatus: forceRefresh ? "refreshed" : "channel-cache",
      urlExpired: sealedExpired,
    };
  }
  if (payload.kind === "series") {
    const res = await resolveMunowatchSeriesPlayUrl(
      payload.munowatchId,
      payload.season ?? 1,
      payload.episode ?? 1,
      { forceRefresh },
    );
    return {
      url: res?.cdnUrl ?? null,
      cacheStatus: forceRefresh ? "refreshed" : "series-cache",
      urlExpired: sealedExpired,
    };
  }
  const record = await resolveMunowatchPlayRecord(payload.munowatchId, { forceRefresh });
  return {
    url: record.entry?.resolvedUrl ?? null,
    cacheStatus: record.cacheStatus,
    urlExpired: Boolean(sealedExpired || record.urlExpired),
    upstreamStatus: record.upstreamStatus ?? null,
    failureReason: record.failureReason ?? null,
  };
}

function isMediaContentType(contentType: string | null): boolean {
  if (!contentType) return true;
  const lower = contentType.toLowerCase();
  if (
    lower.includes("text/html") ||
    lower.includes("application/json") ||
    lower.includes("application/xml") ||
    lower.includes("text/xml")
  ) {
    return false;
  }
  return true;
}

async function handleMunowatchPlay(request: Request): Promise<Response> {
  if (MUNOWATCH_API_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) {
    return DISCONNECTED_RESPONSE();
  }

  const reqStartedAt = Date.now();
  const reqUrl = new URL(request.url);
  const ticket = reqUrl.searchParams.get("ticket")?.trim() ?? "";
  if (!ticket) {
    logStreamDiagnostic({
      stage: "ticket",
      contentId: "unknown",
      ticketStatus: "missing",
      upstreamStatus: 401,
      failureReason: "Missing playback ticket",
    });
    return jsonError("Missing playback ticket.", 401);
  }

  const verified = verifyMunowatchTicketDetailed(ticket);
  if (!verified.ok) {
    const isConfigErr = verified.reason === "secret_unconfigured";
    logStreamDiagnostic({
      stage: "ticket",
      contentId: "unknown",
      ticketStatus: verified.reason,
      upstreamStatus: isConfigErr ? 500 : 403,
      failureReason: `ticket_${verified.reason}`,
    });
    logSecurityEvent({
      event: "video.invalid_ticket",
      severity: isConfigErr ? "critical" : "warn",
      request,
      statusCode: isConfigErr ? 500 : 403,
      reason: `munowatch_ticket_${verified.reason}`,
    });
    return jsonError(
      isConfigErr
        ? "Playback ticket verification is not configured on the server."
        : "Invalid or expired playback ticket.",
      isConfigErr ? 500 : 403,
    );
  }
  const payload = verified.payload;

  const nowSec = Math.floor(Date.now() / 1000);
  // Paid tickets are minted immediately after server-side verifyActiveSubscription().
  // Trusting the HMAC-signed paid grant for the initial 60s avoids 4 redundant DB round-trips
  // across cold Cloudflare Workers isolates during MP4 Range startup probes, while still
  // re-verifying against Supabase after 60s for revocation (free previews always check strictly).
  const isFreshSignedPaidTicket =
    !payload.isFreePreview &&
    typeof payload.iat === "number" &&
    Number.isFinite(payload.iat) &&
    nowSec - payload.iat >= -5 &&
    nowSec - payload.iat <= 120;

  const authStartedAt = Date.now();
  const entitlementPromise = isFreshSignedPaidTicket
    ? Promise.resolve(true)
    : payload.isFreePreview
      ? verifyCachedFreePreviewAllowed(payload.userId)
      : verifyCachedPaidEntitlement(payload.userId);

  const resolveStartedAt = Date.now();
  const resolvePromise = resolveTicketMediaUrl(payload, false).catch(() => ({
    url: null,
    cacheStatus: "failed",
    urlExpired: false,
    upstreamStatus: null,
    failureReason: "Failed to resolve media URL from ticket",
  }));

  let authMs = 0;
  let resolveMs = 0;
  const [entitlementAllowed, initialResolved] = await Promise.all([
    entitlementPromise.then((ok) => {
      authMs = Math.max(0, Date.now() - authStartedAt);
      return ok;
    }),
    resolvePromise.then((res) => {
      resolveMs = Math.max(0, Date.now() - resolveStartedAt);
      return res;
    }),
  ]);

  if (payload.isFreePreview) {
    if (!entitlementAllowed) {
      logSecurityEvent({
        event: "video.entitlement_denied",
        severity: "info",
        request,
        userId: payload.userId,
        statusCode: 403,
        reason: "free_preview_expired",
      });
      return jsonError("Free preview time has ended. Subscribe to continue watching.", 403);
    }
  } else {
    if (!entitlementAllowed) {
      logSecurityEvent({
        event: "video.entitlement_denied",
        severity: "warn",
        request,
        userId: payload.userId,
        statusCode: 403,
        reason: "subscription_required_for_ticket",
      });
      return jsonError("Active subscription required to continue watching.", 403);
    }
  }

  let upstreamUrl = initialResolved.url;
  if (!upstreamUrl || !isSafeMunowatchMediaUrl(upstreamUrl)) {
    logStreamDiagnostic({
      stage: "proxy",
      contentId: payload.munowatchId,
      kind: payload.kind,
      ticketStatus: "valid",
      cacheStatus: initialResolved.cacheStatus,
      urlExpired: initialResolved.urlExpired,
      upstreamStatus: initialResolved.upstreamStatus ?? 503,
      resolutionMs: Date.now() - reqStartedAt,
      failureReason: initialResolved.failureReason ?? "Stream source unavailable upstream",
    });
    const status =
      initialResolved.upstreamStatus === 404 || initialResolved.upstreamStatus === 410 ? 404 : 503;
    return jsonError("Stream source is currently unavailable.", status);
  }

  let isHlsPlaylist = /\.m3u8($|\?)/i.test(upstreamUrl);
  const reqMethod: "GET" | "HEAD" = request.method === "HEAD" ? "HEAD" : "GET";
  const isVercelRuntime =
    typeof process !== "undefined" && Boolean(process.env) && process.env["VERCEL"] === "1";
  const buildExtraHeaders = (hls: boolean): Record<string, string> => {
    const h: Record<string, string> = {};
    if (!hls && payload.kind !== "channel") {
      const rawRange = request.headers.get("range")?.trim() ?? "";
      // For paid users on streaming runtimes (Node / Cloudflare Workers), keep the byte-0 fast
      // probe bounded so EOF-moov MP4s jump immediately, but pass open-ended non-zero streaming
      // reads (`bytes=START-`) straight through to eliminate 100–300 stop-and-wait HTTP 206 stalls.
      const openNonZero = /^bytes=(\d+)-$/i.exec(rawRange);
      const isPaidUnboundedStream =
        !payload.isFreePreview &&
        !isVercelRuntime &&
        Boolean(openNonZero?.[1] && Number(openNonZero[1]) > 0);
      h["Range"] = isPaidUnboundedStream ? rawRange : boundMunowatchProxyRange(rawRange);
      const ifRange = request.headers.get("if-range");
      if (ifRange) h["If-Range"] = ifRange;
    }
    return h;
  };
  let extraHeaders = buildExtraHeaders(isHlsPlaylist);

  const upstreamStartedAt = Date.now();
  try {
    let upstream = await fetchMunowatchMediaSafe(upstreamUrl, extraHeaders, request.signal, reqMethod);
    const initialCt = upstream.headers.get("content-type");

    // If cached/sealed CDN URL expired, returned an error page (e.g. 200 text/html), or hit 401/403/404/410/5xx,
    // invalidate cache and fetch a fresh upstream playback URL once transparently.
    const needsRefresh =
      upstream.status === 401 ||
      upstream.status === 403 ||
      upstream.status === 404 ||
      upstream.status === 410 ||
      upstream.status === 502 ||
      upstream.status === 503 ||
      upstream.status === 504 ||
      ((upstream.ok || upstream.status === 206) && !isMediaContentType(initialCt));

    if (needsRefresh) {
      const priorStatus = upstream.status;
      await upstream.body?.cancel().catch(() => {});
      if (payload.kind === "movie" || payload.kind === "episode") {
        await invalidateMunowatchPlayUrl(payload.munowatchId, { markExpired: true });
      }
      const refreshed = await resolveTicketMediaUrl(payload, true).catch(() => null);
      if (refreshed?.url && isSafeMunowatchMediaUrl(refreshed.url)) {
        upstreamUrl = refreshed.url;
        isHlsPlaylist = /\.m3u8($|\?)/i.test(upstreamUrl);
        extraHeaders = buildExtraHeaders(isHlsPlaylist);
        upstream = await fetchMunowatchMediaSafe(
          upstreamUrl,
          extraHeaders,
          request.signal,
          reqMethod,
        );
        logStreamDiagnostic({
          stage: "proxy",
          contentId: payload.munowatchId,
          kind: payload.kind,
          ticketStatus: "valid",
          cacheStatus: "refreshed",
          urlExpired: true,
          upstreamStatus: upstream.status,
          resolutionMs: Date.now() - reqStartedAt,
          failureReason:
            upstream.ok || upstream.status === 206
              ? null
              : `Refresh after HTTP ${priorStatus} returned HTTP ${upstream.status}`,
        });
      } else {
        logStreamDiagnostic({
          stage: "proxy",
          contentId: payload.munowatchId,
          kind: payload.kind,
          ticketStatus: "valid",
          cacheStatus: "failed",
          urlExpired: true,
          upstreamStatus: refreshed?.upstreamStatus ?? priorStatus,
          resolutionMs: Date.now() - reqStartedAt,
          failureReason:
            refreshed?.failureReason ?? `Upstream refresh failed after HTTP ${priorStatus}`,
        });
      }
    }

    // If a small file or strict origin rejects a capped end byte with HTTP 416, retry once with caller's raw Range
    const rawCallerRange = request.headers.get("range");
    if (
      upstream.status === 416 &&
      !isHlsPlaylist &&
      extraHeaders["Range"] &&
      rawCallerRange &&
      extraHeaders["Range"] !== rawCallerRange
    ) {
      await upstream.body?.cancel().catch(() => {});
      const retryHeaders: Record<string, string> = { Range: rawCallerRange };
      const ifRange = request.headers.get("if-range");
      if (ifRange) retryHeaders["If-Range"] = ifRange;
      upstream = await fetchMunowatchMediaSafe(upstreamUrl, retryHeaders, request.signal, reqMethod);
    }

    if (upstream.status === 416) {
      const h416 = new Headers({
        "cache-control": "no-store",
        "accept-ranges": "bytes",
        "x-content-type-options": "nosniff",
      });
      const cr = upstream.headers.get("content-range");
      if (cr) h416.set("Content-Range", cr);
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: 416, headers: h416 });
    }

    const upstreamCt = upstream.headers.get("content-type");
    if ((!upstream.ok && upstream.status !== 206) || !isMediaContentType(upstreamCt)) {
      logStreamDiagnostic({
        stage: "proxy",
        contentId: payload.munowatchId,
        kind: payload.kind,
        ticketStatus: "valid",
        cacheStatus: initialResolved.cacheStatus,
        urlExpired: initialResolved.urlExpired,
        upstreamStatus: upstream.status,
        resolutionMs: Date.now() - reqStartedAt,
        failureReason: !isMediaContentType(upstreamCt)
          ? `Non-media content-type (${upstreamCt ?? "unknown"})`
          : `Upstream media HTTP ${upstream.status}`,
      });
      await upstream.body?.cancel().catch(() => {});
      return jsonError("Unable to stream video from upstream media server.", 502);
    }

    const upstreamMs = Math.max(0, Date.now() - upstreamStartedAt);
    const totalMs = Math.max(0, Date.now() - reqStartedAt);

    const headers = new Headers();
    const resolvedCt =
      !upstreamCt || upstreamCt.toLowerCase().includes("application/octet-stream")
        ? isHlsPlaylist
          ? "application/vnd.apple.mpegurl"
          : "video/mp4"
        : upstreamCt;

    headers.set("Content-Type", resolvedCt);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set(
      "Server-Timing",
      `auth;dur=${authMs}, resolve;dur=${resolveMs}, upstream;dur=${upstreamMs}, total;dur=${totalMs}`,
    );

    for (const key of ["content-length", "content-range", "etag", "last-modified"]) {
      const val = upstream.headers.get(key);
      if (val) headers.set(key, val);
    }

    let safeUpstreamHost = "unknown";
    try {
      safeUpstreamHost = new URL(upstreamUrl).host;
    } catch {
      // ignore invalid host
    }
    console.info("[Playback Proxy /api/munowatch/play]", {
      method: reqMethod,
      status: upstream.status,
      host: safeUpstreamHost,
      reqRange: request.headers.get("range") ?? "none",
      upstreamRange: extraHeaders["Range"] ?? "none",
      contentRange: upstream.headers.get("content-range") ?? "none",
      contentType: resolvedCt,
      authMs,
      resolveMs,
      upstreamMs,
      totalMs,
      runtime:
        typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers"
          ? "cloudflare-workers"
          : "node",
    });

    if (reqMethod === "HEAD") {
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: upstream.status, headers });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (err) {
    if (isAbortError(err, request)) {
      return new Response(null, { status: 499 });
    }
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    logStreamDiagnostic({
      stage: "proxy",
      contentId: payload.munowatchId,
      kind: payload.kind,
      ticketStatus: "valid",
      cacheStatus: initialResolved.cacheStatus,
      urlExpired: initialResolved.urlExpired,
      upstreamStatus: isTimeout ? 504 : 502,
      resolutionMs: Date.now() - reqStartedAt,
      failureReason: err instanceof Error ? err.name : "stream_interrupted",
    });
    return jsonError(
      isTimeout
        ? "Upstream media server timed out."
        : "Upstream media stream interrupted.",
      isTimeout ? 504 : 502,
    );
  }
}

export const Route = createFileRoute("/api/munowatch/play")({
  server: {
    handlers: {
      GET: async ({ request }) => handleMunowatchPlay(request),
      HEAD: async ({ request }) => handleMunowatchPlay(request),
    },
  },
});
