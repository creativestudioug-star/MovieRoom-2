import crypto from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { checkFreePreviewPlaybackAllowed, verifyActiveSubscription } from "@/lib/access.server";
import { getServerEnv } from "@/lib/env.server";
import { isAbortError } from "@/lib/error-capture";
import { logSecurityEvent } from "@/lib/security-log.server";
import {
  buildEpisodePlayUrl,
  buildPlayUrl,
  fetchYocinemaAsset,
  invalidateYocinemaPlayRedirect,
  resolveYocinemaPlayRedirect,
} from "@/lib/yocinema.server";

let ephemeralPlaybackSecret: string | null = null;

function isWorkersOrProdRuntime(): boolean {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return true;
  }
  if (typeof process === "undefined" || !process.env) return false;
  if (process.env["VITEST"]) return false;
  return (
    process.env["VERCEL"] === "1" ||
    process.env["VERCEL_ENV"] === "production" ||
    process.env["VERCEL_ENV"] === "preview" ||
    process.env["NODE_ENV"] === "production"
  );
}

function getPlaybackTicketSecret(): Buffer {
  const baseSecret =
    getServerEnv("PLAYBACK_TICKET_SECRET") ||
    getServerEnv("MUNOWATCH_TICKET_SECRET") ||
    getServerEnv("SUPABASE_SERVICE_ROLE_KEY") ||
    getServerEnv("MUNOWATCH_API_KEY");
  if (baseSecret) {
    return crypto
      .createHmac("sha256", baseSecret)
      .update("moviestream:playback-ticket:v2")
      .digest();
  }
  if (isWorkersOrProdRuntime()) {
    throw new Error(
      "PLAYBACK_TICKET_SECRET (or SUPABASE_SERVICE_ROLE_KEY) must be configured in production/Cloudflare Workers.",
    );
  }
  if (!ephemeralPlaybackSecret) {
    ephemeralPlaybackSecret = crypto.randomBytes(32).toString("hex");
  }
  return crypto
    .createHmac("sha256", ephemeralPlaybackSecret)
    .update("moviestream:playback-ticket:v2")
    .digest();
}

// Fast 30s entitlement cache so continuous Range requests never stall while expired/revoked access is promptly blocked
const paidEntitlementCache = new Map<string, { allowed: boolean; expiresAtMs: number }>();

async function verifyCachedPaidEntitlement(userId: string): Promise<boolean> {
  const now = Date.now();
  const cached = paidEntitlementCache.get(userId);
  if (cached && cached.expiresAtMs > now) return cached.allowed;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const access = await verifyActiveSubscription(supabaseAdmin, userId);
  if (paidEntitlementCache.size > 2000) {
    paidEntitlementCache.clear();
  }
  paidEntitlementCache.set(userId, { allowed: access.hasUnlimitedAccess, expiresAtMs: now + 30_000 });
  return access.hasUnlimitedAccess;
}

// Short 5s cache for allowed free-preview Range probes (browsers issue 3–5 Range requests
// in the first second to parse MP4 headers). Never caches denials, and bypasses caching
// once <15s remain so the 2-minute cutoff stays strictly enforced.
const previewEntitlementCache = new Map<string, { expiresAtMs: number }>();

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

export type PlaybackTicketPayload = {
  yocinemaId: string;
  season?: number | null;
  episode?: number | null;
  audioType?: "translated" | "original";
  userId?: string;
  isFreePreview?: boolean;
  exp: number;
};

export function signPlaybackTicket(payload: PlaybackTicketPayload): string {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", getPlaybackTicketSecret()).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function verifyPlaybackTicket(ticket: string): PlaybackTicketPayload | null {
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;
  const expected = crypto.createHmac("sha256", getPlaybackTicketSecret()).update(data).digest("base64url");
  try {
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as PlaybackTicketPayload;
    if (!parsed?.yocinemaId || !parsed?.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isPlayableVideoContentType(ct: string | null): boolean {
  if (!ct) return true;
  const lower = ct.toLowerCase();
  return !(
    lower.includes("application/json") ||
    lower.includes("application/xml") ||
    lower.includes("text/xml") ||
    lower.includes("text/html") ||
    lower.includes("text/plain")
  );
}

function buildTargetUrl(payload: PlaybackTicketPayload, audioType: "translated" | "original"): string {
  return payload.season != null && payload.episode != null
    ? buildEpisodePlayUrl(payload.yocinemaId, payload.season, payload.episode, audioType)
    : buildPlayUrl(payload.yocinemaId, audioType);
}

// Cap open-ended browser Range probes on multi-GB MP4 files whose moov atom sits at EOF:
// - Byte-0 probe (`bytes=0-`) is capped to 512 KB (4x less wasted data before the browser reads ftyp/mdat
//   and jumps to EOF, while still carrying complete headers for faststart MP4s).
// - Non-zero probes (`bytes=N-`, including 6–7 MB EOF moov reads) are capped to 10 MB so the entire
//   moov atom arrives in a single HTTP 206 round-trip instead of splitting across two proxy requests.
export const INITIAL_RANGE_CAP_BYTES = 64 * 1024; // 64 KB fast header probe at byte 0
export const STREAM_RANGE_CAP_BYTES = 10 * 1024 * 1024; // 10 MB fits 6–7 MB EOF moov atoms in a single HTTP 206 round-trip
const UPSTREAM_CDN_TIMEOUT_MS = 20_000;

export function isHlsPlaylistUrl(rawUrl: string | null | undefined): boolean {
  return Boolean(rawUrl && /\.m3u8($|\?)/i.test(rawUrl));
}

/**
 * Paid/unlimited requests should forward an HTTP 302 redirect directly to the provider's
 * Cloudflare CDN edge so players (ExoPlayer, AVPlayer, hls.js, <video>) stream from the
 * nearest edge POP without double-proxying video bodies through our server.
 * Free-preview requests keep server-enforced proxy chunking to enforce the 2-minute cutoff.
 */
export function shouldRedirectToCdnEdge(
  payload: Pick<PlaybackTicketPayload, "isFreePreview">,
  resolvedTarget: { cdnUrl: string | null } | null,
  forceProxy: boolean,
): boolean {
  if (payload.isFreePreview || forceProxy) return false;
  const cdnUrl = resolvedTarget?.cdnUrl;
  return Boolean(cdnUrl && /^https:\/\//i.test(cdnUrl));
}

export function capOpenEndedRangeHeader(range: string | null): { header: string | null; capped: boolean } {
  if (!range) return { header: null, capped: false };
  const match = /^bytes=(\d+)-$/i.exec(range.trim());
  if (!match?.[1]) return { header: range, capped: false };
  const start = Number(match[1]);
  if (!Number.isFinite(start) || start < 0) return { header: range, capped: false };
  const span = start === 0 ? INITIAL_RANGE_CAP_BYTES : STREAM_RANGE_CAP_BYTES;
  return { header: `bytes=${start}-${start + span - 1}`, capped: true };
}

async function fetchWithHeaderTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  parent: AbortSignal,
  timeoutMs = UPSTREAM_CDN_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    const err = new Error("Upstream CDN headers timed out");
    err.name = "TimeoutError";
    controller.abort(err);
  }, timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    if (controller.signal.aborted && controller.signal.reason instanceof Error) {
      throw controller.signal.reason;
    }
    throw err;
  } finally {
    parent.removeEventListener("abort", onParentAbort);
  }
}

const TRANSIENT_CDN_STATUSES = new Set([502, 503, 504]);

async function fetchDirectCdnVideo(
  cdnUrl: string,
  extraHeaders: Record<string, string>,
  signal: AbortSignal,
  reqMethod: "GET" | "HEAD",
): Promise<Response> {
  let attempt = 0;
  while (true) {
    attempt++;
    const res = await fetchWithHeaderTimeout(
      cdnUrl,
      {
        method: reqMethod,
        headers: extraHeaders,
        redirect: "follow",
      },
      signal,
    );
    if (TRANSIENT_CDN_STATUSES.has(res.status) && attempt < 2 && !signal.aborted) {
      await res.body?.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    if (reqMethod === "HEAD" && (res.status === 405 || res.status === 501)) {
      await res.body?.cancel().catch(() => {});
      return fetchWithHeaderTimeout(
        cdnUrl,
        {
          method: "GET",
          headers: { ...extraHeaders, Range: extraHeaders["Range"] || "bytes=0-0" },
          redirect: "follow",
        },
        signal,
      );
    }
    return res;
  }
}

async function handlePlay(request: Request): Promise<Response> {
  const { EXTERNAL_MOVIE_APIS_DISCONNECTED } = await import("@/lib/catalog");
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "YoCinema movie API is disconnected.",
        code: "API_DISCONNECTED",
      }),
      {
        status: 410,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      },
    );
  }
  const reqStartedAt = Date.now();
  const u = new URL(request.url);
  const ticket = u.searchParams.get("ticket") ?? "";
  let payload: PlaybackTicketPayload | null = null;
  try {
    payload = verifyPlaybackTicket(ticket);
  } catch (err) {
    console.error("[YOCINEMA play proxy] ticket secret error:", err);
    return new Response(
      JSON.stringify({
        error: "ticket_secret_unconfigured",
        message: "Playback ticket verification is not configured on the server.",
      }),
      {
        status: 500,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      },
    );
  }
  if (!payload) {
    logSecurityEvent({
      event: "video.invalid_ticket",
      severity: "warn",
      request,
      statusCode: 403,
      reason: "Invalid or expired YoCinema playback ticket",
    });
    return new Response(
      JSON.stringify({ error: "invalid_ticket", message: "Invalid or expired playback ticket" }),
      {
        status: 403,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      },
    );
  }

  const primaryAudio: "translated" | "original" = payload.audioType ?? "translated";

  const playTargetPromise = resolveYocinemaPlayRedirect({
    yocinemaId: payload.yocinemaId,
    season: payload.season,
    episode: payload.episode,
    audioType: primaryAudio,
    signal: request.signal,
  }).catch(() => null);

  // Re-verify entitlement on every playback request (both free-preview and paid tickets)
  if (!payload.userId) {
    logSecurityEvent({
      event: "video.entitlement_denied",
      severity: "warn",
      request,
      statusCode: 403,
      reason: "Playback ticket missing user identity",
    });
    return new Response(
      JSON.stringify({ error: "subscription_required", message: "Authentication required for playback." }),
      { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }

  if (payload.isFreePreview) {
    const allowed = await verifyCachedFreePreviewAllowed(payload.userId);
    if (!allowed) {
      logSecurityEvent({
        event: "video.entitlement_denied",
        severity: "info",
        request,
        userId: payload.userId,
        statusCode: 403,
        reason: "Free preview allowance exhausted",
      });
      return new Response(
        JSON.stringify({
          error: "subscription_required",
          message: "Your free viewing time has ended. Subscribe now to enjoy unlimited movies and series.",
        }),
        { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
  } else {
    const hasPaidAccess = await verifyCachedPaidEntitlement(payload.userId);
    if (!hasPaidAccess) {
      logSecurityEvent({
        event: "video.entitlement_denied",
        severity: "warn",
        request,
        userId: payload.userId,
        statusCode: 403,
        reason: "Paid playback ticket denied: subscription no longer active",
      });
      return new Response(
        JSON.stringify({
          error: "subscription_required",
          message: "An active subscription is required to continue watching.",
        }),
        { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
  }

  const rawRange = request.headers.get("range");
  const reqMethod: "GET" | "HEAD" = request.method === "HEAD" ? "HEAD" : "GET";
  const forceProxy = u.searchParams.get("proxy") === "1";

  try {
    let upstream: Response | null = null;
    const resolvedTarget = await playTargetPromise;
    const resolveMs = Date.now() - reqStartedAt;

    // Fast path for paid streams: forward the HTTP 302 redirect straight to the Cloudflare CDN edge
    // instead of reading and re-streaming the video body through our server.
    if (shouldRedirectToCdnEdge(payload, resolvedTarget, forceProxy) && resolvedTarget?.cdnUrl) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: resolvedTarget.cdnUrl,
          "Cache-Control": "private, no-store, no-cache, must-revalidate",
          "CDN-Cache-Control": "no-store",
          Pragma: "no-cache",
          Vary: "Range",
          "Server-Timing": `resolve;dur=${resolveMs}`,
        },
      });
    }

    // Preserve HLS manifests/segments untouched; only Range-cap open-ended MP4 probes
    const skipRangeCap = reqMethod !== "GET" || isHlsPlaylistUrl(resolvedTarget?.cdnUrl);
    const rangeDecision = skipRangeCap
      ? { header: rawRange, capped: false }
      : capOpenEndedRangeHeader(rawRange);
    const extraHeaders: Record<string, string> = {};
    if (rangeDecision.header) extraHeaders["Range"] = rangeDecision.header;

    const upstreamStartedAt = Date.now();

    // Fast path: stream directly from the cached Hop-1 CDN URL (~120-260ms, zero YoCinema API hop!)
    if (resolvedTarget?.cdnUrl) {
      let activeCdnUrl = resolvedTarget.cdnUrl;
      let res = await fetchDirectCdnVideo(activeCdnUrl, extraHeaders, request.signal, reqMethod);
      // If a small file/playlist rejects the capped end byte with 416, retry once with original Range
      if (res.status === 416 && rangeDecision.capped) {
        await res.body?.cancel().catch(() => {});
        const uncappedHeaders: Record<string, string> = rawRange ? { Range: rawRange } : {};
        res = await fetchDirectCdnVideo(activeCdnUrl, uncappedHeaders, request.signal, reqMethod);
      }
      // If cached signed CDN token expired (401/403/404/410), invalidate and refresh Hop-1 once
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {});
        await invalidateYocinemaPlayRedirect({
          yocinemaId: payload.yocinemaId,
          season: payload.season,
          episode: payload.episode,
          audioType: primaryAudio,
        });
        const refreshed = await resolveYocinemaPlayRedirect({
          yocinemaId: payload.yocinemaId,
          season: payload.season,
          episode: payload.episode,
          audioType: primaryAudio,
          signal: request.signal,
          forceRefresh: true,
        });
        if (refreshed?.cdnUrl) {
          activeCdnUrl = refreshed.cdnUrl;
          res = await fetchDirectCdnVideo(activeCdnUrl, extraHeaders, request.signal, reqMethod);
        }
      }
      if ((res.ok || res.status === 206) && isPlayableVideoContentType(res.headers.get("content-type"))) {
        upstream = res;
      } else {
        await res.body?.cancel().catch(() => {});
      }
    }

    // Fallback path: only used when Hop-1 returned a direct non-redirecting stream (cdnUrl === null).
    // When resolvedTarget is null, resolveYocinemaPlayRedirect already tried both audio tracks —
    // avoid stacking another 16s of duplicate upstream retries inside the same request.
    if (!upstream && resolvedTarget && !resolvedTarget.cdnUrl) {
      const res = await fetchYocinemaAsset(
        buildTargetUrl(payload, resolvedTarget.audioType),
        extraHeaders,
        withUpstreamTimeout(request.signal),
        reqMethod,
      );
      if ((res.ok || res.status === 206) && isPlayableVideoContentType(res.headers.get("content-type"))) {
        upstream = res;
      } else {
        await res.body?.cancel().catch(() => {});
      }
    }

    const upstreamMs = Date.now() - upstreamStartedAt;

    if (!upstream || (!upstream.ok && upstream.status !== 206) || !isPlayableVideoContentType(upstream.headers.get("content-type"))) {
      await upstream?.body?.cancel().catch(() => {});
      return new Response(
        JSON.stringify({ error: "playback_unavailable", message: "Video stream is currently unavailable." }),
        {
          status: upstream && upstream.status >= 400 ? upstream.status : 502,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        },
      );
    }

    const headers = new Headers();
    const rawCt = upstream.headers.get("content-type");
    const normalizedCt =
      !rawCt || rawCt.toLowerCase().includes("application/octet-stream")
        ? isHlsPlaylistUrl(resolvedTarget?.cdnUrl)
          ? "application/vnd.apple.mpegurl"
          : "video/mp4"
        : rawCt;
    headers.set("Content-Type", normalizedCt);
    for (const key of ["content-length", "content-range", "accept-ranges"]) {
      const val = upstream.headers.get(key);
      if (val) headers.set(key, val);
    }
    if (!headers.has("accept-ranges") && !isHlsPlaylistUrl(resolvedTarget?.cdnUrl)) {
      headers.set("Accept-Ranges", "bytes");
    }
    // Safe non-sensitive Server-Timing metrics for playback diagnostics (zero URLs/secrets)
    headers.set("Server-Timing", `resolve;dur=${resolveMs}, upstream;dur=${upstreamMs}`);
    // Signed playback tickets are user-scoped and time-limited — never allow public or CDN caching
    headers.set("Cache-Control", "private, no-store, no-cache, must-revalidate");
    headers.set("CDN-Cache-Control", "no-store");
    headers.set("Pragma", "no-cache");

    if (reqMethod === "HEAD") {
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: upstream.status, headers });
    }

    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (err) {
    if (isAbortError(err, request)) {
      return new Response(null, { status: 499 });
    }
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    console.error("[YOCINEMA play proxy] error:", err);
    return new Response(isTimeout ? "Upstream media request timed out" : "Playback unavailable", {
      status: isTimeout ? 504 : 502,
    });
  }
}

export const Route = createFileRoute("/api/yocinema/play")({
  server: {
    handlers: {
      GET: async ({ request }) => handlePlay(request),
      HEAD: async ({ request }) => handlePlay(request),
    },
  },
});
