import crypto from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import {
  buildAxisPosterKey,
  getMemoryMirroredPosterUrl,
  isValidAxisPosterKey,
  lookupAxisPosterAsset,
  mirrorAxisPosterInBackground,
  type AxisPosterKind,
} from "@/lib/axis-db-cache.server";
import {
  buildRateLimitedResponse,
  checkRateLimit,
  getClientIpAddress,
} from "@/lib/rate-limit.server";
import {
  getAxisDetailsRawPosterUrl,
  isAllowedAxisMediaUrl,
} from "@/lib/yocinema-axis.server";

const MAX_POSTER_BYTES = 6 * 1024 * 1024; // 6 MB cap
const DETAIL_PATH_RE = /^[a-zA-Z0-9._-]{1,180}$/;
const POSTER_RAM_CACHE_MAX_BYTES = 16 * 1024 * 1024; // 16 MB in-memory LRU cache for instant poster delivery
const POSTER_RAM_CACHE_MAX_ENTRIES = 320;
const POSTER_RAM_TTL_MS = 30 * 60_000;
const UPSTREAM_FETCH_TIMEOUT_MS = 7_000;

type CachedPosterBytes = {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  expiresAtMs: number;
};

type FetchedPosterResult =
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; contentType: string }
  | { ok: false; status: number; message: string };

const globalPosterCache = globalThis as unknown as {
  __msAxisPosterBytes?: Map<string, CachedPosterBytes>;
  __msAxisPosterBytesTotal?: number;
  __msAxisPosterInFlight?: Map<string, Promise<FetchedPosterResult>>;
};

function getPosterRamCache(): Map<string, CachedPosterBytes> {
  if (!globalPosterCache.__msAxisPosterBytes) {
    globalPosterCache.__msAxisPosterBytes = new Map();
    globalPosterCache.__msAxisPosterBytesTotal = 0;
  }
  return globalPosterCache.__msAxisPosterBytes;
}

function getPosterInFlight(): Map<string, Promise<FetchedPosterResult>> {
  if (!globalPosterCache.__msAxisPosterInFlight) {
    globalPosterCache.__msAxisPosterInFlight = new Map();
  }
  return globalPosterCache.__msAxisPosterInFlight;
}

function readPosterRamCache(key: string): CachedPosterBytes | null {
  const cache = getPosterRamCache();
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAtMs) {
    cache.delete(key);
    globalPosterCache.__msAxisPosterBytesTotal = Math.max(
      0,
      (globalPosterCache.__msAxisPosterBytesTotal ?? 0) - entry.bytes.byteLength,
    );
    return null;
  }
  // Refresh LRU order
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function writePosterRamCache(key: string, bytes: Uint8Array<ArrayBuffer>, contentType: string): void {
  if (bytes.byteLength === 0 || bytes.byteLength > 1_500_000) return;
  const cache = getPosterRamCache();
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    globalPosterCache.__msAxisPosterBytesTotal = Math.max(
      0,
      (globalPosterCache.__msAxisPosterBytesTotal ?? 0) - existing.bytes.byteLength,
    );
  }
  while (
    cache.size >= POSTER_RAM_CACHE_MAX_ENTRIES ||
    (globalPosterCache.__msAxisPosterBytesTotal ?? 0) + bytes.byteLength > POSTER_RAM_CACHE_MAX_BYTES
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) {
      globalPosterCache.__msAxisPosterBytesTotal = Math.max(
        0,
        (globalPosterCache.__msAxisPosterBytesTotal ?? 0) - oldest.bytes.byteLength,
      );
    }
  }
  cache.set(key, { bytes, contentType, expiresAtMs: Date.now() + POSTER_RAM_TTL_MS });
  globalPosterCache.__msAxisPosterBytesTotal =
    (globalPosterCache.__msAxisPosterBytesTotal ?? 0) + bytes.byteLength;
}

function buildPosterCacheHeaders(etag: string, contentType?: string): Headers {
  const headers = new Headers();
  if (contentType) headers.set("Content-Type", contentType);
  headers.set("ETag", etag);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set(
    "Cache-Control",
    "public, max-age=604800, s-maxage=2592000, stale-while-revalidate=604800",
  );
  headers.set(
    "CDN-Cache-Control",
    "public, max-age=2592000, stale-while-revalidate=604800, stale-if-error=2592000",
  );
  return headers;
}

function inferKindFromKey(key: string): AxisPosterKind {
  if (key.endsWith("-banner")) return "banner";
  if (key.endsWith("-avatar")) return "avatar";
  if (key.endsWith("-category")) return "category";
  return "cover";
}

export async function handleAxisPosterRequest(
  request: Request,
  headOnly: boolean,
): Promise<Response> {
  if (HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED) {
    return new Response("Non-Translated poster proxy disabled", {
      status: 410,
      headers: { "cache-control": "no-store" },
    });
  }

  const clientIp = getClientIpAddress(request);
  const rl = await checkRateLimit("general_api", `axis_poster:${clientIp}`);
  if (!rl.allowed) {
    return buildRateLimitedResponse(rl, { "cache-control": "no-store" }, "Too many poster requests");
  }

  const reqUrl = new URL(request.url);
  const posterKey = (reqUrl.searchParams.get("k") ?? "").trim();
  const rawDetailPath = (reqUrl.searchParams.get("dp") ?? "").trim();
  const requestedDetailPath = DETAIL_PATH_RE.test(rawDetailPath) ? rawDetailPath : null;

  if (!isValidAxisPosterKey(posterKey)) {
    return new Response("Invalid poster key", {
      status: 400,
      headers: { "cache-control": "no-store" },
    });
  }

  const etag = `W/"axis-poster-${crypto.createHash("sha256").update(posterKey).digest("hex").slice(0, 16)}"`;
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: buildPosterCacheHeaders(etag) });
  }

  // 0a. If already mirrored to permanent CDN (R2/Supabase Storage), redirect immediately (<1ms)
  const memoryMirrored = getMemoryMirroredPosterUrl(posterKey);
  if (memoryMirrored) {
    const headers = buildPosterCacheHeaders(etag);
    headers.set("Location", memoryMirrored);
    return new Response(null, { status: 302, headers });
  }

  // 0b. Instant L1 RAM cache hit (<1ms, zero DB or upstream round-trips)
  const ramHit = readPosterRamCache(posterKey);
  if (ramHit) {
    const headers = buildPosterCacheHeaders(etag, ramHit.contentType);
    headers.set("Content-Length", String(ramHit.bytes.byteLength));
    return new Response(headOnly ? null : ramHit.bytes, { status: 200, headers });
  }

  const asset = await lookupAxisPosterAsset(posterKey);

  // 1. Already permanently mirrored in R2 or Supabase Storage — redirect directly to permanent CDN asset
  if (asset?.mirroredUrl) {
    const headers = buildPosterCacheHeaders(etag);
    headers.set("Location", asset.mirroredUrl);
    return new Response(null, { status: 302, headers });
  }

  // Security binding:
  // - When a stored record exists for `k`, ALWAYS ignore the request `dp` and use `asset.detailPath` only.
  // - When no stored record exists yet, derive the cache/mirror key from `dp` so an attacker cannot
  //   poison another item's cache key `k` with an unrelated `dp`.
  const inferredKind = asset?.kind ?? inferKindFromKey(posterKey);
  const trustedDetailPath = asset ? (asset.detailPath ?? null) : requestedDetailPath;
  const effectiveCacheKey = asset
    ? posterKey
    : trustedDetailPath
      ? buildAxisPosterKey({ detailPath: trustedDetailPath, kind: inferredKind })
      : posterKey;

  if (!asset && effectiveCacheKey !== posterKey) {
    const derivedMirrored = getMemoryMirroredPosterUrl(effectiveCacheKey);
    if (derivedMirrored) {
      const headers = buildPosterCacheHeaders(etag);
      headers.set("Location", derivedMirrored);
      return new Response(null, { status: 302, headers });
    }
    const derivedRamHit = readPosterRamCache(effectiveCacheKey);
    if (derivedRamHit) {
      const headers = buildPosterCacheHeaders(etag, derivedRamHit.contentType);
      headers.set("Content-Length", String(derivedRamHit.bytes.byteLength));
      return new Response(headOnly ? null : derivedRamHit.bytes, { status: 200, headers });
    }
  }

  // 2. Resolve latest allowed upstream Axis poster URL (memory/DB first, then trusted detailPath fallback)
  let sourceUrl = asset?.sourceUrl && isAllowedAxisMediaUrl(asset.sourceUrl) ? asset.sourceUrl : null;
  if (!sourceUrl && trustedDetailPath) {
    const freshUrl = await getAxisDetailsRawPosterUrl(trustedDetailPath).catch(() => null);
    if (freshUrl && isAllowedAxisMediaUrl(freshUrl)) {
      sourceUrl = freshUrl;
    }
  }

  if (!sourceUrl) {
    return new Response("Poster not found", {
      status: 404,
      headers: { "cache-control": "public, max-age=60" },
    });
  }

  if (headOnly) {
    return new Response(null, {
      status: 200,
      headers: buildPosterCacheHeaders(etag, asset?.contentType || "image/jpeg"),
    });
  }

  // 3. Deduplicate concurrent fetches for the same posterKey (disabled on Cloudflare Workers
  // to avoid cross-request I/O crashes when multiple requests await the same fetch Promise)
  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  const inFlight = getPosterInFlight();
  let fetchPromise = isWorkersRuntime ? undefined : inFlight.get(effectiveCacheKey);
  if (!fetchPromise) {
    const initialSourceUrl = sourceUrl;
    fetchPromise = (async (): Promise<FetchedPosterResult> => {
      try {
        let currentUrl = initialSourceUrl;
        let upstream = await fetch(currentUrl, {
          method: "GET",
          headers: { Accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
          signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
        });

        // If the cached Axis image token expired (403/410), refresh once from trustedDetailPath only
        if ((upstream.status === 403 || upstream.status === 410) && trustedDetailPath) {
          const refreshedUrl = await getAxisDetailsRawPosterUrl(trustedDetailPath).catch(() => null);
          if (refreshedUrl && refreshedUrl !== currentUrl && isAllowedAxisMediaUrl(refreshedUrl)) {
            currentUrl = refreshedUrl;
            upstream = await fetch(currentUrl, {
              method: "GET",
              headers: { Accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
              signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
            });
          }
        }

        if (!upstream.ok) {
          return {
            ok: false,
            status: upstream.status === 404 ? 404 : 502,
            message: "Poster upstream unavailable",
          };
        }

        const contentType = (upstream.headers.get("content-type") ?? "image/jpeg").split(";")[0]!.trim();
        if (!contentType.toLowerCase().startsWith("image/")) {
          return { ok: false, status: 502, message: "Invalid upstream image content-type" };
        }

        const buf = new Uint8Array(await upstream.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > MAX_POSTER_BYTES) {
          return { ok: false, status: 502, message: "Poster image out of bounds" };
        }

        writePosterRamCache(effectiveCacheKey, buf, contentType);

        // Mirror to R2 or Supabase Storage asynchronously under the verified effectiveCacheKey
        mirrorAxisPosterInBackground({
          posterKey: effectiveCacheKey,
          bytes: buf,
          contentType,
          subjectId: asset?.subjectId ?? null,
          detailPath: trustedDetailPath,
          kind: inferredKind,
          sourceUrl: currentUrl,
        });

        return { ok: true, bytes: buf, contentType };
      } catch {
        return { ok: false, status: 504, message: "Poster fetch timed out" };
      }
    })();
    if (!isWorkersRuntime) {
      inFlight.set(effectiveCacheKey, fetchPromise);
      void fetchPromise.finally(() => {
        if (inFlight.get(effectiveCacheKey) === fetchPromise) {
          inFlight.delete(effectiveCacheKey);
        }
      });
    }
  }

  const outcome = await fetchPromise;
  if (!outcome.ok) {
    return new Response(outcome.message, {
      status: outcome.status,
      headers: { "cache-control": outcome.status === 404 ? "public, max-age=60" : "no-store" },
    });
  }

  const headers = buildPosterCacheHeaders(etag, outcome.contentType);
  headers.set("Content-Length", String(outcome.bytes.byteLength));
  return new Response(outcome.bytes, { status: 200, headers });
}

export const Route = createFileRoute("/api/yocinema-axis/poster")({
  server: {
    handlers: {
      GET: async ({ request }) => handleAxisPosterRequest(request, false),
      HEAD: async ({ request }) => handleAxisPosterRequest(request, true),
    },
  },
});
