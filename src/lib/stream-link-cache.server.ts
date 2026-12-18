// Backend Streaming Link Storage, Expiration-Aware Cache & Performance Monitor
//
// Designed for Movie Room's MunoWatch streaming pipeline:
// - Stores resolved playable streaming URLs temporarily in L1 (bounded LRU in-memory Map)
//   and L2 (Upstash Redis via REST when UPSTASH_REDIS_REST_URL + TOKEN are configured).
// - Strictly honors actual signed URL expiration timestamps (never reuses expired signed URLs
//   and never permanently persists temporary signed URLs to the database).
// - Deduplicates concurrent upstream requests for the same movie ID.
// - Provides bounded safe retries with exponential backoff for transient upstream failures.
// - Records cache hits/misses, deduped hits, expiration events, failed resolutions,
//   upstream API latency, and end-to-end URL resolution latency for admin monitoring.
// - Strictly redacts all signed URLs, tokens, and API credentials from logs and admin snapshots.

import { getServerEnv } from "./env.server";

export type CachedStreamStatus = "valid" | "expired" | "refreshing" | "failed";
export type CachedVideoFormat = "mp4" | "hls" | "webm" | "mkv" | "unknown";

export type CachedStreamLinkEntry = {
  movieId: string;
  resolvedUrl: string;
  format: CachedVideoFormat;
  quality: string | null;
  fetchedAt: string;
  fetchedAtMs: number;
  expiresAt: string;
  expiresAtMs: number;
  status: CachedStreamStatus;
  /** Redacted endpoint label such as "/movie/{id}/play" (never contains keys or tokens). */
  sourceEndpoint: string;
};

/**
 * Sanitized metadata record safe for admin inspection.
 * SECURITY: Intentionally omits `resolvedUrl` and any signed tokens/query parameters.
 */
export type SafeCachedStreamLinkSummary = {
  movieId: string;
  format: CachedVideoFormat;
  quality: string | null;
  fetchedAt: string;
  expiresAt: string;
  expiresInSeconds: number;
  status: CachedStreamStatus;
};

export type StreamLinkCacheAdminSnapshot = {
  storageBackend: "upstash" | "memory";
  totalCachedLinks: number;
  validLinks: number;
  expiredLinks: number;
  cacheHits: number;
  l1Hits: number;
  redisHits: number;
  dedupedHits: number;
  cacheMisses: number;
  hitRatePct: number;
  expiredEvents: number;
  failedResolutions: number;
  totalRequests: number;
  avgApiResponseMs: number | null;
  p75ApiResponseMs: number | null;
  avgResolutionMs: number | null;
  p75ResolutionMs: number | null;
  recentEntries: SafeCachedStreamLinkSummary[];
  updatedAt: number;
};

export type StreamLinkResolveResult = {
  entry: CachedStreamLinkEntry | null;
  cacheStatus: "hit-l1" | "hit-redis" | "deduped" | "miss" | "refreshed" | "failed";
  resolutionMs: number;
  apiFetchMs: number | null;
  upstreamStatus?: number | null | undefined;
  failureReason?: string | null | undefined;
  urlExpired?: boolean | undefined;
  attempts?: number | undefined;
};

export type UpstreamStreamFetchOutput = {
  resolvedUrl: string;
  format?: CachedVideoFormat | undefined;
  quality?: string | null | undefined;
  expiresAtMs?: number | null | undefined;
  contentType?: string | null | undefined;
  cacheControl?: string | null | undefined;
  responseExpiresHeader?: string | null | undefined;
  sourceEndpoint?: string | undefined;
};

export type UpstreamRetryableError = Error & {
  status?: number | undefined;
  retryable?: boolean | undefined;
  retryAfterMs?: number | undefined;
  reason?: string | undefined;
};

export type StreamDiagnosticEvent = {
  stage: "resolve" | "proxy" | "ticket" | "series-resolve";
  contentId: string;
  kind?: "movie" | "episode" | "series" | "channel" | undefined;
  cacheStatus?: string | undefined;
  upstreamStatus?: number | null | undefined;
  apiFetchMs?: number | null | undefined;
  resolutionMs?: number | null | undefined;
  urlExpired?: boolean | undefined;
  ticketStatus?: string | undefined;
  attempts?: number | undefined;
  failureReason?: string | null | undefined;
  storageBackend?: "upstash" | "memory" | undefined;
};

export type CachedStreamRefRecord = {
  kind: "movie" | "series" | "episode";
  munowatchId: string;
  slug: string;
  title: string;
  seriesAnchorId?: string | null | undefined;
  seriesCode?: string | null | undefined;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
};

// Bounded safety & TTL parameters
const MAX_L1_ENTRIES = 1000;
const MAX_LATENCY_SAMPLES = 200;
const EXPIRY_SAFETY_BUFFER_MS = 60_000; // Never serve a signed URL within 60s of expiry
const MIN_CACHE_TTL_MS = 60_000; // Minimum 60s when valid
const DEFAULT_UNSIGNED_TTL_MS = 15 * 60_000; // 15 minutes when upstream URL has no explicit expiry
const MAX_CACHE_TTL_MS = 4 * 60 * 60_000; // Cap at 4h so temporary links are never permanent
const REDIS_KEY_PREFIX = "ms:streamlink:v1:";
const REDIS_REF_PREFIX = "ms:mwref:v1:";
const REDIS_METRICS_KEY = "ms:streamlink:v1:metrics";
const REDIS_TIMEOUT_MS = 650;
const REDIS_REF_TTL_SEC = 60 * 60 * 24; // 24h non-sensitive UUID -> MunoWatch ID index
const MAX_RETRY_AFTER_MS = 3_000;
const MAX_BACKOFF_DELAY_MS = 3_500;

const VALID_CONTENT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Strictly validates a MunoWatch movie/episode/series ID before any upstream call or cache key use. */
export function isValidMunowatchContentId(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return false;
  return VALID_CONTENT_ID_RE.test(trimmed);
}

/**
 * Redacts query strings, signed tokens, credentials, and long path tokens from a URL
 * so sensitive playback tokens are never emitted in logs or error diagnostics.
 */
export function redactStreamUrlForLogs(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== "string") return "[empty]";
  try {
    const parsed = new URL(rawUrl);
    const safePath = parsed.pathname
      .replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, "/[token]")
      .slice(0, 96);
    const hasQuery = parsed.search.length > 0;
    return `${parsed.protocol}//${parsed.hostname}${safePath}${hasQuery ? "?[redacted]" : ""}`;
  } catch {
    return "[redacted-url]";
  }
}

/** Detects normalized video container/streaming format from URL path and optional Content-Type header. */
export function detectStreamFormat(
  url: string,
  contentType?: string | null,
  explicitFormat?: string | null,
): CachedVideoFormat {
  const hint = (explicitFormat ?? "").trim().toLowerCase();
  if (hint === "hls" || hint === "m3u8" || hint.includes("mpegurl")) return "hls";
  if (hint === "mp4" || hint.includes("mp4")) return "mp4";
  if (hint === "webm") return "webm";
  if (hint === "mkv" || hint.includes("matroska")) return "mkv";

  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("x-mpegurl")) return "hls";
  if (ct.includes("video/mp4") || ct.includes("mp4")) return "mp4";
  if (ct.includes("video/webm")) return "webm";
  if (ct.includes("matroska")) return "mkv";

  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith(".m3u8") || pathname.includes(".m3u8")) return "hls";
    if (pathname.endsWith(".mp4") || pathname.endsWith(".m4v")) return "mp4";
    if (pathname.endsWith(".webm")) return "webm";
    if (pathname.endsWith(".mkv")) return "mkv";
  } catch {
    if (/\.m3u8($|\?)/i.test(url)) return "hls";
    if (/\.mp4($|\?)/i.test(url)) return "mp4";
    if (/\.webm($|\?)/i.test(url)) return "webm";
    if (/\.mkv($|\?)/i.test(url)) return "mkv";
  }
  return "unknown";
}

/** Extracts normalized video quality label (e.g. "1080p", "720p", "4K", "HD") when provided. */
export function detectStreamQuality(
  url: string,
  explicitQuality?: string | null,
): string | null {
  const rawExplicit = (explicitQuality ?? "").trim();
  if (rawExplicit) {
    const normalized = normalizeQualityLabel(rawExplicit);
    if (normalized) return normalized;
  }

  try {
    const parsed = new URL(url);
    const qParam =
      parsed.searchParams.get("quality") ??
      parsed.searchParams.get("res") ??
      parsed.searchParams.get("resolution") ??
      parsed.searchParams.get("q");
    if (qParam) {
      const normalized = normalizeQualityLabel(qParam);
      if (normalized) return normalized;
    }
    const pathMatch = parsed.pathname.match(/(?:^|[/._-])(2160p|1440p|1080p|720p|480p|360p|4k|uhd|fhd|hd)(?:[/._-]|$)/i);
    if (pathMatch?.[1]) {
      return normalizeQualityLabel(pathMatch[1]);
    }
  } catch {
    // ignore
  }
  return null;
}

function normalizeQualityLabel(raw: string): string | null {
  const clean = raw.trim().toLowerCase();
  if (!clean || clean.length > 24) return null;
  if (clean === "2160" || clean === "2160p" || clean === "4k" || clean === "uhd") return "2160p";
  if (clean === "1440" || clean === "1440p" || clean === "2k") return "1440p";
  if (clean === "1080" || clean === "1080p" || clean === "fhd" || clean === "full hd") return "1080p";
  if (clean === "720" || clean === "720p" || clean === "hd") return "720p";
  if (clean === "480" || clean === "480p" || clean === "sd") return "480p";
  if (clean === "360" || clean === "360p") return "360p";
  if (/^\d{3,4}p$/i.test(clean)) return clean;
  if (/^(hd|sd|auto|high|medium|low)$/i.test(clean)) return clean.toUpperCase();
  return null;
}

function parseEpochTimestampMs(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // Detect unix seconds vs unix milliseconds
    return raw > 1_000_000_000_000 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^\d{9,16}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    return trimmed.length >= 13 ? Math.floor(num) : Math.floor(num * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isFinite(parsedDate) ? parsedDate : null;
}

function parseAwsAmzDateMs(raw: string): number | null {
  // Format: YYYYMMDDTHHMMSSZ (e.g. 20261209T100000Z)
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Extracts actual expiration timestamp (epoch ms) from:
 * 1. Explicit upstream API expiration timestamp
 * 2. Signed URL query parameters (Bunny `expires`, AWS `X-Amz-Date`+`X-Amz-Expires`,
 *    CloudFront/GCS `Expires`, generic `exp`, `e`, `token_expires`, `validto`, `se`, `ttl`)
 * 3. HTTP `Cache-Control: max-age=...` or `Expires` response headers
 * 4. Safe default TTL (15 minutes) when URL is non-expiring, clamped to <= 4 hours.
 */
export function extractStreamUrlExpirationMs(
  url: string,
  options: {
    nowMs?: number | undefined;
    explicitExpiresAtMs?: number | null | undefined;
    cacheControl?: string | null | undefined;
    responseExpiresHeader?: string | null | undefined;
  } = {},
): { expiresAtMs: number; hasExplicitExpiry: boolean } {
  const nowMs = options.nowMs ?? Date.now();
  const maxAllowedMs = nowMs + MAX_CACHE_TTL_MS;

  // 1. Explicit expiration timestamp returned by upstream API
  if (typeof options.explicitExpiresAtMs === "number" && Number.isFinite(options.explicitExpiresAtMs)) {
    const normalized =
      options.explicitExpiresAtMs > 1_000_000_000_000
        ? Math.floor(options.explicitExpiresAtMs)
        : Math.floor(options.explicitExpiresAtMs * 1000);
    return {
      expiresAtMs: Math.min(normalized, maxAllowedMs),
      hasExplicitExpiry: true,
    };
  }

  // 2. Signed URL query params
  try {
    const parsed = new URL(url);
    const params = parsed.searchParams;

    // AWS S3 / R2 / SigV4 presigned URLs: X-Amz-Date + X-Amz-Expires
    const amzExpires = params.get("X-Amz-Expires") ?? params.get("x-amz-expires");
    if (amzExpires && /^\d+$/.test(amzExpires)) {
      const ttlSec = Number(amzExpires);
      const amzDate = params.get("X-Amz-Date") ?? params.get("x-amz-date");
      const baseMs = (amzDate ? parseAwsAmzDateMs(amzDate) : null) ?? nowMs;
      if (ttlSec > 0) {
        return {
          expiresAtMs: Math.min(baseMs + ttlSec * 1000, maxAllowedMs),
          hasExplicitExpiry: true,
        };
      }
    }

    // Bunny CDN (`expires`), CloudFront/GCS (`Expires`), generic signed tokens (`exp`, `e`, `token_expires`, `validto`, `se`)
    const epochParamKeys = [
      "expires",
      "Expires",
      "exp",
      "token_expires",
      "token_expire",
      "validto",
      "e",
      "se",
    ];
    for (const key of epochParamKeys) {
      const val = params.get(key);
      if (!val) continue;
      const tsMs = parseEpochTimestampMs(val);
      // Accept valid future/recent timestamps (> 2020-01-01)
      if (tsMs !== null && tsMs > 1_577_836_800_000) {
        return {
          expiresAtMs: Math.min(tsMs, maxAllowedMs),
          hasExplicitExpiry: true,
        };
      }
    }

    // Relative TTL parameter if present (`ttl` / `max_age` in seconds)
    const relTtl = params.get("ttl") ?? params.get("max_age");
    if (relTtl && /^\d{2,6}$/.test(relTtl)) {
      const sec = Number(relTtl);
      if (sec >= 30) {
        return {
          expiresAtMs: Math.min(nowMs + sec * 1000, maxAllowedMs),
          hasExplicitExpiry: true,
        };
      }
    }
  } catch {
    // Ignore malformed URL here (validator catches invalid URLs separately)
  }

  // 3. HTTP Cache-Control: max-age or Expires header
  if (options.cacheControl) {
    const match = options.cacheControl.match(/(?:s-maxage|max-age)\s*=\s*(\d+)/i);
    if (match?.[1]) {
      const sec = Number(match[1]);
      if (Number.isFinite(sec) && sec > 0) {
        return {
          expiresAtMs: Math.min(nowMs + Math.max(sec * 1000, MIN_CACHE_TTL_MS), maxAllowedMs),
          hasExplicitExpiry: true,
        };
      }
    }
  }

  if (options.responseExpiresHeader) {
    const headerMs = Date.parse(options.responseExpiresHeader);
    if (Number.isFinite(headerMs) && headerMs > nowMs) {
      return {
        expiresAtMs: Math.min(headerMs, maxAllowedMs),
        hasExplicitExpiry: true,
      };
    }
  }

  // 4. Safe default TTL for unsigned / non-expiring CDN URLs
  return {
    expiresAtMs: nowMs + DEFAULT_UNSIGNED_TTL_MS,
    hasExplicitExpiry: false,
  };
}

/** Returns true ONLY when the entry is valid and has at least `safetyBufferMs` remaining before expiry. */
export function isCachedStreamEntryUsable(
  entry: CachedStreamLinkEntry | null | undefined,
  nowMs = Date.now(),
  safetyBufferMs = EXPIRY_SAFETY_BUFFER_MS,
): entry is CachedStreamLinkEntry {
  if (!entry || entry.status !== "valid" || !entry.resolvedUrl) return false;
  // For short-lived signed URLs (< 2m total lifetime), scale safety buffer down proportionally (15% min 5s)
  const totalLifetimeMs = Math.max(0, entry.expiresAtMs - entry.fetchedAtMs);
  const effectiveBufferMs =
    totalLifetimeMs > 0 && totalLifetimeMs < safetyBufferMs * 2
      ? Math.max(5_000, Math.floor(totalLifetimeMs * 0.15))
      : safetyBufferMs;
  return nowMs < entry.expiresAtMs - effectiveBufferMs;
}

/**
 * Checks whether a candidate or sealed playback URL is already expired (or within the
 * safety buffer of expiring) based on an explicit timestamp or signed URL query params.
 */
export function isStreamUrlExpiredOrExpiring(
  url: string | null | undefined,
  options: {
    nowMs?: number | undefined;
    explicitExpiresAtMs?: number | null | undefined;
    safetyBufferMs?: number | undefined;
  } = {},
): boolean {
  if (!url || typeof url !== "string" || !url.trim()) return true;
  const nowMs = options.nowMs ?? Date.now();
  const safetyBufferMs = options.safetyBufferMs ?? 15_000;
  const { expiresAtMs, hasExplicitExpiry } = extractStreamUrlExpirationMs(url, {
    nowMs,
    explicitExpiresAtMs: options.explicitExpiresAtMs,
  });
  if (!hasExplicitExpiry) return false;
  return nowMs >= expiresAtMs - safetyBufferMs;
}

export type StreamDiagnosticRecord = {
  level: "info" | "warn";
  ts: string;
  stage: StreamDiagnosticEvent["stage"];
  contentId: string;
  kind?: StreamDiagnosticEvent["kind"];
  cacheStatus?: string;
  upstreamStatus?: number | null;
  apiFetchMs?: number | null;
  resolutionMs?: number | null;
  urlExpired?: boolean;
  ticketStatus?: string;
  attempts?: number;
  reasonCode?: string;
  failureReason?: string;
  storageBackend: "upstash" | "memory";
};

const MAX_RECENT_DIAGNOSTICS = 100;
const recentStreamDiagnostics: StreamDiagnosticRecord[] = [];

export function getRecentStreamDiagnostics(): StreamDiagnosticRecord[] {
  return [...recentStreamDiagnostics];
}

function classifyDiagnosticReasonCode(event: StreamDiagnosticEvent): string | undefined {
  if (!event.failureReason && !(typeof event.upstreamStatus === "number" && event.upstreamStatus >= 400)) {
    return undefined;
  }
  if (event.ticketStatus && event.ticketStatus !== "valid") {
    return `ticket_${event.ticketStatus}`;
  }
  if (event.urlExpired) return "url_expired";
  if (event.upstreamStatus === 502 || event.upstreamStatus === 503 || event.upstreamStatus === 504) {
    return `upstream_unavailable_${event.upstreamStatus}`;
  }
  if (event.upstreamStatus === 408) return "upstream_timeout";
  if (event.upstreamStatus === 429) return "upstream_rate_limited";
  if (event.upstreamStatus === 401 || event.upstreamStatus === 403) return "upstream_auth_rejected";
  if (event.upstreamStatus === 404 || event.upstreamStatus === 410) return "upstream_not_found";
  if (typeof event.upstreamStatus === "number" && event.upstreamStatus >= 400) {
    return `upstream_http_${event.upstreamStatus}`;
  }
  return "stream_resolution_unavailable";
}

/**
 * Records a structured, secret-free diagnostic entry for streaming resolution, proxy range requests,
 * and ticket validation. Never includes API keys, raw tickets, or signed playback URLs.
 */
export function logStreamDiagnostic(event: StreamDiagnosticEvent): void {
  if (typeof process !== "undefined" && process.env?.["VITEST"]) return;
  const cfg = resolveUpstashConfig();
  const isFailure = Boolean(
    event.failureReason || (typeof event.upstreamStatus === "number" && event.upstreamStatus >= 400),
  );
  const reasonCode = classifyDiagnosticReasonCode(event);
  const record: StreamDiagnosticRecord = {
    level: isFailure ? "warn" : "info",
    ts: new Date().toISOString(),
    stage: event.stage,
    contentId: event.contentId.slice(0, 64),
    ...(event.kind ? { kind: event.kind } : {}),
    ...(event.cacheStatus ? { cacheStatus: event.cacheStatus } : {}),
    ...(event.upstreamStatus !== undefined ? { upstreamStatus: event.upstreamStatus } : {}),
    ...(event.apiFetchMs !== undefined ? { apiFetchMs: event.apiFetchMs } : {}),
    ...(event.resolutionMs !== undefined ? { resolutionMs: event.resolutionMs } : {}),
    ...(event.urlExpired !== undefined ? { urlExpired: event.urlExpired } : {}),
    ...(event.ticketStatus ? { ticketStatus: event.ticketStatus } : {}),
    ...(event.attempts !== undefined ? { attempts: event.attempts } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    ...(event.failureReason ? { failureReason: event.failureReason.slice(0, 180) } : {}),
    storageBackend: event.storageBackend ?? (cfg ? "upstash" : "memory"),
  };

  recentStreamDiagnostics.unshift(record);
  if (recentStreamDiagnostics.length > MAX_RECENT_DIAGNOSTICS) {
    recentStreamDiagnostics.length = MAX_RECENT_DIAGNOSTICS;
  }

  const shouldEmitConsole =
    typeof process !== "undefined" &&
    (Boolean(process.env?.["VERCEL"]) ||
      process.env?.["NODE_ENV"] === "production" ||
      process.env?.["DEBUG_STREAM_DIAG"] === "1");

  if (shouldEmitConsole) {
    const { failureReason: _omitProse, ...safeConsolePayload } = record;
    console.info("[MovieStream:StreamDiag]", JSON.stringify(safeConsolePayload));
  }
}

/** Persists a lightweight non-sensitive UUID -> MunoWatch ID ref to L2 Redis for cold Vercel instances. */
export async function writeCachedStreamRef(
  uuid: string,
  ref: CachedStreamRefRecord,
): Promise<void> {
  const cleanUuid = uuid.trim();
  if (!cleanUuid || cleanUuid.length > 80) return;
  const cfg = resolveUpstashConfig();
  if (!cfg) return;
  await upstashCommand(cfg, [
    "SET",
    `${REDIS_REF_PREFIX}${cleanUuid}`,
    JSON.stringify(ref),
    "EX",
    REDIS_REF_TTL_SEC,
  ]);
}

/** Reads a non-sensitive UUID -> MunoWatch ID ref from L2 Redis on cold serverless instances. */
export async function readCachedStreamRef(uuid: string): Promise<CachedStreamRefRecord | null> {
  const cleanUuid = uuid.trim();
  if (!cleanUuid || cleanUuid.length > 80) return null;
  const cfg = resolveUpstashConfig();
  if (!cfg) return null;
  const raw = await upstashCommand<string | null>(cfg, ["GET", `${REDIS_REF_PREFIX}${cleanUuid}`]);
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedStreamRefRecord>;
    if (
      (parsed.kind === "movie" || parsed.kind === "series" || parsed.kind === "episode") &&
      typeof parsed.munowatchId === "string" &&
      parsed.munowatchId.trim() &&
      typeof parsed.slug === "string" &&
      typeof parsed.title === "string"
    ) {
      return {
        kind: parsed.kind,
        munowatchId: parsed.munowatchId.trim(),
        slug: parsed.slug,
        title: parsed.title,
        ...(parsed.seriesAnchorId ? { seriesAnchorId: parsed.seriesAnchorId } : {}),
        ...(parsed.seriesCode ? { seriesCode: parsed.seriesCode } : {}),
        ...(typeof parsed.seasonNumber === "number" ? { seasonNumber: parsed.seasonNumber } : {}),
        ...(typeof parsed.episodeNumber === "number" ? { episodeNumber: parsed.episodeNumber } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

type UpstashConfig = { url: string; token: string };

function resolveUpstashConfig(
  env: Record<string, string | undefined> = process.env,
): UpstashConfig | null {
  const rawUrl = getServerEnv("UPSTASH_REDIS_REST_URL", env);
  const token = getServerEnv("UPSTASH_REDIS_REST_TOKEN", env);
  if (!rawUrl || !token) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    return { url: parsed.origin + parsed.pathname.replace(/\/$/, ""), token };
  } catch {
    return null;
  }
}

async function upstashCommand<T = unknown>(
  cfg: UpstashConfig,
  command: Array<string | number>,
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REDIS_TIMEOUT_MS);
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: T; error?: string };
    if (data.error) return null;
    return (data.result ?? null) as T | null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type StreamLinkCacheState = {
  entries: Map<string, CachedStreamLinkEntry>;
  inFlight: Map<string, Promise<StreamLinkResolveResult>>;
  metrics: {
    l1Hits: number;
    redisHits: number;
    dedupedHits: number;
    cacheMisses: number;
    expiredEvents: number;
    failedResolutions: number;
    totalRequests: number;
    apiFetchDurationsMs: number[];
    urlResolutionDurationsMs: number[];
    updatedAt: number;
  };
};

const globalStore = globalThis as unknown as {
  __msStreamLinkCacheState?: StreamLinkCacheState;
};

function getState(): StreamLinkCacheState {
  if (!globalStore.__msStreamLinkCacheState) {
    globalStore.__msStreamLinkCacheState = {
      entries: new Map(),
      inFlight: new Map(),
      metrics: {
        l1Hits: 0,
        redisHits: 0,
        dedupedHits: 0,
        cacheMisses: 0,
        expiredEvents: 0,
        failedResolutions: 0,
        totalRequests: 0,
        apiFetchDurationsMs: [],
        urlResolutionDurationsMs: [],
        updatedAt: Date.now(),
      },
    };
  }
  return globalStore.__msStreamLinkCacheState;
}

function pushBoundedSample(arr: number[], valueMs: number): void {
  if (!Number.isFinite(valueMs) || valueMs < 0) return;
  arr.push(Math.round(valueMs));
  if (arr.length > MAX_LATENCY_SAMPLES) {
    arr.splice(0, arr.length - MAX_LATENCY_SAMPLES);
  }
}

function setL1Entry(state: StreamLinkCacheState, entry: CachedStreamLinkEntry): void {
  // Maintain LRU ordering
  if (state.entries.has(entry.movieId)) {
    state.entries.delete(entry.movieId);
  }
  state.entries.set(entry.movieId, entry);
  while (state.entries.size > MAX_L1_ENTRIES) {
    const oldestKey = state.entries.keys().next().value;
    if (oldestKey === undefined) break;
    state.entries.delete(oldestKey);
  }
}

function redisKeyForMovie(movieId: string): string {
  return `${REDIS_KEY_PREFIX}${movieId}`;
}

async function readRedisEntry(movieId: string): Promise<CachedStreamLinkEntry | null> {
  const cfg = resolveUpstashConfig();
  if (!cfg) return null;
  const raw = await upstashCommand<string | null>(cfg, ["GET", redisKeyForMovie(movieId)]);
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedStreamLinkEntry>;
    if (
      typeof parsed?.movieId === "string" &&
      typeof parsed?.resolvedUrl === "string" &&
      typeof parsed?.expiresAtMs === "number" &&
      typeof parsed?.fetchedAtMs === "number"
    ) {
      return {
        movieId: parsed.movieId,
        resolvedUrl: parsed.resolvedUrl,
        format: parsed.format ?? detectStreamFormat(parsed.resolvedUrl),
        quality: parsed.quality ?? null,
        fetchedAt: parsed.fetchedAt ?? new Date(parsed.fetchedAtMs).toISOString(),
        fetchedAtMs: parsed.fetchedAtMs,
        expiresAt: parsed.expiresAt ?? new Date(parsed.expiresAtMs).toISOString(),
        expiresAtMs: parsed.expiresAtMs,
        status: parsed.status ?? "valid",
        sourceEndpoint: parsed.sourceEndpoint ?? "/movie/{id}/play",
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function writeRedisEntry(entry: CachedStreamLinkEntry): Promise<void> {
  const cfg = resolveUpstashConfig();
  if (!cfg) return;
  const remainingSec = Math.floor((entry.expiresAtMs - Date.now()) / 1000);
  if (remainingSec < 15) return; // Never persist nearly-expired signed URLs in Redis
  await upstashCommand(cfg, [
    "SET",
    redisKeyForMovie(entry.movieId),
    JSON.stringify(entry),
    "EX",
    Math.min(remainingSec, Math.floor(MAX_CACHE_TTL_MS / 1000)),
  ]);
}

async function deleteRedisEntry(movieId: string): Promise<void> {
  const cfg = resolveUpstashConfig();
  if (!cfg) return;
  await upstashCommand(cfg, ["DEL", redisKeyForMovie(movieId)]);
}

function persistMetricsDeltaAsync(fields: Partial<Record<string, number>>): void {
  const cfg = resolveUpstashConfig();
  if (!cfg) return;
  // Fire-and-forget best-effort Redis hash increment so multi-instance metrics stay fresh
  for (const [field, delta] of Object.entries(fields)) {
    if (typeof delta === "number" && delta !== 0) {
      void upstashCommand(cfg, ["HINCRBY", REDIS_METRICS_KEY, field, delta]).catch(() => {});
    }
  }
}

function isRetryableFailure(err: unknown, attempt: number): boolean {
  if (!err || typeof err !== "object") return true;
  const e = err as UpstreamRetryableError;
  if (typeof e.retryable === "boolean") return e.retryable;
  if (typeof e.status === "number") {
    // Never retry permanent client/auth/not-found errors
    if (
      e.status === 400 ||
      e.status === 401 ||
      e.status === 403 ||
      e.status === 404 ||
      e.status === 410 ||
      e.status === 422
    ) {
      return false;
    }
    // Respect upstream rate limits: only retry 429 once if a short Retry-After <= 3s was provided
    if (e.status === 429) {
      return (
        attempt === 0 &&
        typeof e.retryAfterMs === "number" &&
        e.retryAfterMs > 0 &&
        e.retryAfterMs <= MAX_RETRY_AFTER_MS
      );
    }
    return e.status >= 500 || e.status === 408 || e.status === 0;
  }
  return true;
}

function computeRetryDelayMs(err: unknown, attempt: number, retryBaseDelayMs: number): number {
  const e = err && typeof err === "object" ? (err as UpstreamRetryableError) : null;
  if (e && typeof e.retryAfterMs === "number" && e.retryAfterMs > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(100, Math.round(e.retryAfterMs)));
  }
  if (retryBaseDelayMs <= 0) return 0;
  const exp = retryBaseDelayMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * Math.min(150, Math.max(25, Math.floor(exp * 0.2))));
  return Math.min(MAX_BACKOFF_DELAY_MS, exp + jitter);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves a streaming link through the backend cache:
 * 1. Validates `movieId` strictly.
 * 2. Checks L1 memory cache, then L2 Redis cache (strictly rejecting expired signed URLs).
 * 3. Deduplicates concurrent upstream fetches for the same movie ID.
 * 4. Fetches fresh source with bounded safe retries on transient failures.
 * 5. Validates the resolved URL via `validateUrl` before caching or returning.
 * 6. Records full performance & cache telemetry.
 */
export async function getOrResolveCachedStreamLink(params: {
  movieId: string;
  forceRefresh?: boolean | undefined;
  maxRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  now?: (() => number) | undefined;
  validateUrl: (url: string) => boolean;
  fetcher: () => Promise<UpstreamStreamFetchOutput | null>;
}): Promise<StreamLinkResolveResult> {
  const nowFn = params.now ?? Date.now;
  const startMs = nowFn();
  const cleanId = params.movieId.trim();
  const state = getState();

  state.metrics.totalRequests += 1;
  state.metrics.updatedAt = startMs;

  if (!isValidMunowatchContentId(cleanId)) {
    state.metrics.failedResolutions += 1;
    persistMetricsDeltaAsync({ totalRequests: 1, failedResolutions: 1 });
    return {
      entry: null,
      cacheStatus: "failed",
      resolutionMs: Math.max(0, nowFn() - startMs),
      apiFetchMs: null,
    };
  }

  const forceRefresh = Boolean(params.forceRefresh);

  let observedExpiredCache = false;

  if (forceRefresh) {
    const prev = state.entries.get(cleanId);
    if (prev && prev.status === "valid") {
      prev.status = "expired";
      observedExpiredCache = true;
      state.metrics.expiredEvents += 1;
      persistMetricsDeltaAsync({ expiredEvents: 1 });
    }
    state.entries.delete(cleanId);
    await deleteRedisEntry(cleanId);
  } else {
    // 1. L1 in-memory check (strictly rejects expired signed URLs)
    const l1 = state.entries.get(cleanId);
    if (l1) {
      if (isCachedStreamEntryUsable(l1, nowFn()) && params.validateUrl(l1.resolvedUrl)) {
        // Refresh LRU position
        setL1Entry(state, l1);
        state.metrics.l1Hits += 1;
        const resolutionMs = Math.max(0, nowFn() - startMs);
        pushBoundedSample(state.metrics.urlResolutionDurationsMs, resolutionMs);
        persistMetricsDeltaAsync({ totalRequests: 1, l1Hits: 1 });
        return {
          entry: l1,
          cacheStatus: "hit-l1",
          resolutionMs,
          apiFetchMs: null,
          upstreamStatus: null,
          failureReason: null,
          urlExpired: false,
          attempts: 0,
        };
      }
      // Entry expired or unusable: record expiration event & evict immediately (NEVER reuse expired signed URL!)
      observedExpiredCache = true;
      if (l1.status === "valid") {
        state.metrics.expiredEvents += 1;
        persistMetricsDeltaAsync({ expiredEvents: 1 });
      }
      state.entries.delete(cleanId);
      void deleteRedisEntry(cleanId).catch(() => {});
    }

    // 2. L2 Upstash Redis check (strictly rejects expired signed URLs)
    const l2 = await readRedisEntry(cleanId);
    if (l2) {
      if (isCachedStreamEntryUsable(l2, nowFn()) && params.validateUrl(l2.resolvedUrl)) {
        setL1Entry(state, l2);
        state.metrics.redisHits += 1;
        const resolutionMs = Math.max(0, nowFn() - startMs);
        pushBoundedSample(state.metrics.urlResolutionDurationsMs, resolutionMs);
        persistMetricsDeltaAsync({ totalRequests: 1, redisHits: 1 });
        return {
          entry: l2,
          cacheStatus: "hit-redis",
          resolutionMs,
          apiFetchMs: null,
          upstreamStatus: null,
          failureReason: null,
          urlExpired: false,
          attempts: 0,
        };
      }
      observedExpiredCache = true;
      state.metrics.expiredEvents += 1;
      persistMetricsDeltaAsync({ expiredEvents: 1 });
      void deleteRedisEntry(cleanId).catch(() => {});
    }
  }

  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

  // 3. Deduplicate concurrent requests for the same movie ID (Node/Vercel only; workerd forbids sharing I/O Promises across requests)
  const existingFlight = !isWorkersRuntime ? state.inFlight.get(cleanId) : undefined;
  if (existingFlight) {
    const shared = await existingFlight;
    const resolutionMs = Math.max(0, nowFn() - startMs);
    if (shared.entry) {
      state.metrics.dedupedHits += 1;
      pushBoundedSample(state.metrics.urlResolutionDurationsMs, resolutionMs);
      if (!isWorkersRuntime) persistMetricsDeltaAsync({ totalRequests: 1, dedupedHits: 1 });
      return {
        entry: shared.entry,
        cacheStatus: "deduped",
        resolutionMs,
        apiFetchMs: shared.apiFetchMs,
        upstreamStatus: shared.upstreamStatus,
        failureReason: null,
        urlExpired: false,
        attempts: shared.attempts,
      };
    }
    return {
      entry: null,
      cacheStatus: "failed",
      resolutionMs,
      apiFetchMs: shared.apiFetchMs,
      upstreamStatus: shared.upstreamStatus,
      failureReason: shared.failureReason,
      urlExpired: shared.urlExpired,
      attempts: shared.attempts,
    };
  }

  state.metrics.cacheMisses += 1;
  if (!isWorkersRuntime) persistMetricsDeltaAsync({ totalRequests: 1, cacheMisses: 1 });

  const maxRetries = Math.max(0, Math.min(3, params.maxRetries ?? 2));
  const retryBaseDelayMs = Math.max(0, Math.min(2000, params.retryBaseDelayMs ?? 250));

  const flightPromise: Promise<StreamLinkResolveResult> = (async () => {
    const fetchStartedAt = nowFn();
    let lastOutput: UpstreamStreamFetchOutput | null = null;
    let lastErrorStatus: number | null = null;
    let lastErrorReason: string | null = null;
    let attempt = 0;

    while (attempt <= maxRetries) {
      try {
        lastOutput = await params.fetcher();
        lastErrorStatus = null;
        lastErrorReason = null;
        break;
      } catch (err) {
        const errObj = err && typeof err === "object" ? (err as UpstreamRetryableError) : null;
        if (typeof errObj?.status === "number") {
          lastErrorStatus = errObj.status;
        } else if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          lastErrorStatus = 408;
        } else {
          lastErrorStatus = 0;
        }
        lastErrorReason =
          errObj?.reason ||
          (err instanceof Error ? err.message : "Upstream stream fetch failed");

        if (attempt >= maxRetries || !isRetryableFailure(err, attempt)) {
          lastOutput = null;
          break;
        }
        const delayMs = computeRetryDelayMs(err, attempt, retryBaseDelayMs);
        if (delayMs > 0) {
          await sleepMs(delayMs);
        }
        attempt += 1;
      }
    }

    const totalAttempts = attempt + 1;
    const apiFetchMs = Math.max(0, nowFn() - fetchStartedAt);
    pushBoundedSample(state.metrics.apiFetchDurationsMs, apiFetchMs);

    const candidateUrl = lastOutput?.resolvedUrl?.trim() ?? "";
    if (!candidateUrl || !params.validateUrl(candidateUrl)) {
      state.metrics.failedResolutions += 1;
      if (!isWorkersRuntime) persistMetricsDeltaAsync({ failedResolutions: 1 });
      const resolutionMs = Math.max(0, nowFn() - startMs);
      pushBoundedSample(state.metrics.urlResolutionDurationsMs, resolutionMs);
      return {
        entry: null,
        cacheStatus: "failed",
        resolutionMs,
        apiFetchMs,
        upstreamStatus: lastErrorStatus,
        failureReason:
          lastErrorReason ??
          (candidateUrl ? "Upstream returned an unsafe or invalid stream URL" : "No playable stream URL returned upstream"),
        urlExpired: observedExpiredCache,
        attempts: totalAttempts,
      };
    }

    const fetchedAtMs = nowFn();
    const { expiresAtMs } = extractStreamUrlExpirationMs(candidateUrl, {
      nowMs: fetchedAtMs,
      explicitExpiresAtMs: lastOutput?.expiresAtMs,
      cacheControl: lastOutput?.cacheControl,
      responseExpiresHeader: lastOutput?.responseExpiresHeader,
    });

    // Reject already-expired signed URLs even if upstream returned one!
    if (expiresAtMs <= fetchedAtMs + 5_000) {
      state.metrics.expiredEvents += 1;
      state.metrics.failedResolutions += 1;
      if (!isWorkersRuntime) persistMetricsDeltaAsync({ expiredEvents: 1, failedResolutions: 1 });
      const resolutionMs = Math.max(0, nowFn() - startMs);
      pushBoundedSample(state.metrics.urlResolutionDurationsMs, resolutionMs);
      return {
        entry: null,
        cacheStatus: "failed",
        resolutionMs,
        apiFetchMs,
        upstreamStatus: 200,
        failureReason: "Upstream returned an already-expired signed stream URL",
        urlExpired: true,
        attempts: totalAttempts,
      };
    }

    const entry: CachedStreamLinkEntry = {
      movieId: cleanId,
      resolvedUrl: candidateUrl,
      format:
        lastOutput?.format ??
        detectStreamFormat(candidateUrl, lastOutput?.contentType ?? null),
      quality: detectStreamQuality(candidateUrl, lastOutput?.quality ?? null),
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      fetchedAtMs,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      status: "valid",
      sourceEndpoint: lastOutput?.sourceEndpoint ?? "/movie/{id}/play",
    };

    setL1Entry(state, entry);
    // Persist to L2 Redis with a short 200ms ceiling so playback startup never blocks on slow Redis writes.
    // Skip dangling unawaited Promise.race on Cloudflare Workers.
    if (!isWorkersRuntime) {
      const redisWrite = writeRedisEntry(entry).catch(() => {});
      await Promise.race([redisWrite, sleepMs(200)]);
    }

    const resolutionMs = Math.max(0, nowFn() - startMs);
    pushBoundedSample(state.metrics.urlResolutionDurationsMs, resolutionMs);

    return {
      entry,
      cacheStatus: forceRefresh ? "refreshed" : "miss",
      resolutionMs,
      apiFetchMs,
      upstreamStatus: 200,
      failureReason: null,
      urlExpired: observedExpiredCache,
      attempts: totalAttempts,
    };
  })();

  if (!isWorkersRuntime) {
    state.inFlight.set(cleanId, flightPromise);
  }
  try {
    return await flightPromise;
  } finally {
    if (!isWorkersRuntime && state.inFlight.get(cleanId) === flightPromise) {
      state.inFlight.delete(cleanId);
    }
  }
}

/**
 * Seeds the backend streaming link cache with an already-resolved safe playable URL
 * (e.g. returned alongside `/movie/{id}` metadata) while strictly honoring URL expiration.
 */
export async function seedCachedStreamLink(params: {
  movieId: string;
  resolvedUrl: string;
  quality?: string | null | undefined;
  format?: CachedVideoFormat | undefined;
  expiresAtMs?: number | null | undefined;
  sourceEndpoint?: string | undefined;
  validateUrl: (url: string) => boolean;
  skipRedis?: boolean | undefined;
}): Promise<boolean> {
  const cleanId = params.movieId.trim();
  const cleanUrl = params.resolvedUrl.trim();
  if (!isValidMunowatchContentId(cleanId) || !params.validateUrl(cleanUrl)) {
    return false;
  }

  const fetchedAtMs = Date.now();
  const { expiresAtMs } = extractStreamUrlExpirationMs(cleanUrl, {
    nowMs: fetchedAtMs,
    explicitExpiresAtMs: params.expiresAtMs,
  });
  if (expiresAtMs <= fetchedAtMs + 15_000) {
    return false;
  }

  const entry: CachedStreamLinkEntry = {
    movieId: cleanId,
    resolvedUrl: cleanUrl,
    format: params.format ?? detectStreamFormat(cleanUrl),
    quality: detectStreamQuality(cleanUrl, params.quality ?? null),
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    fetchedAtMs,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    status: "valid",
    sourceEndpoint: params.sourceEndpoint ?? "/movie/{id}",
  };

  const state = getState();
  setL1Entry(state, entry);
  if (!params.skipRedis) {
    await writeRedisEntry(entry);
  }
  return true;
}

/** Explicitly invalidates a movie's cached streaming link across L1 and L2 Redis. */
export async function invalidateCachedStreamLink(
  movieId: string,
  options: { markExpired?: boolean | undefined } = {},
): Promise<void> {
  const cleanId = movieId.trim();
  if (!cleanId) return;
  const state = getState();
  const existed = state.entries.get(cleanId);
  if (existed && options.markExpired) {
    state.metrics.expiredEvents += 1;
    persistMetricsDeltaAsync({ expiredEvents: 1 });
  }
  state.entries.delete(cleanId);
  await deleteRedisEntry(cleanId);
}

/** Removes all expired entries from L1 memory and returns count pruned. */
export function pruneExpiredCachedStreamLinks(nowMs = Date.now()): number {
  const state = getState();
  let pruned = 0;
  for (const [id, entry] of state.entries.entries()) {
    if (!isCachedStreamEntryUsable(entry, nowMs)) {
      state.entries.delete(id);
      pruned += 1;
    }
  }
  if (pruned > 0) {
    state.metrics.expiredEvents += pruned;
    state.metrics.updatedAt = nowMs;
  }
  return pruned;
}

/** Clears all cached links (admin action) and optionally resets telemetry counters. */
export async function clearStreamLinkCache(options: { resetMetrics?: boolean } = {}): Promise<{
  clearedEntries: number;
}> {
  const state = getState();
  const keys = [...state.entries.keys()];
  const clearedEntries = keys.length;
  state.entries.clear();

  const cfg = resolveUpstashConfig();
  if (cfg && keys.length > 0) {
    await Promise.all(keys.map((id) => deleteRedisEntry(id).catch(() => {})));
  }

  if (options.resetMetrics) {
    state.metrics.l1Hits = 0;
    state.metrics.redisHits = 0;
    state.metrics.dedupedHits = 0;
    state.metrics.cacheMisses = 0;
    state.metrics.expiredEvents = 0;
    state.metrics.failedResolutions = 0;
    state.metrics.totalRequests = 0;
    state.metrics.apiFetchDurationsMs = [];
    state.metrics.urlResolutionDurationsMs = [];
    state.metrics.updatedAt = Date.now();
    if (cfg) {
      await upstashCommand(cfg, ["DEL", REDIS_METRICS_KEY]);
    }
  }

  return { clearedEntries };
}

function average(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const sum = nums.reduce((acc, v) => acc + v, 0);
  return Math.round(sum / nums.length);
}

function p75(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.75 * sorted.length) - 1));
  return sorted[idx] ?? null;
}

/**
 * Returns sanitized streaming link cache metrics for the Admin Performance Dashboard.
 * SECURITY: Strictly omits `resolvedUrl`, signed tokens, query parameters, and API keys.
 */
export function getStreamLinkCacheAdminMetrics(nowMs = Date.now()): StreamLinkCacheAdminSnapshot {
  const state = getState();
  const cfg = resolveUpstashConfig();

  let validLinks = 0;
  let expiredLinks = 0;
  const recentEntries: SafeCachedStreamLinkSummary[] = [];

  for (const entry of state.entries.values()) {
    const usable = isCachedStreamEntryUsable(entry, nowMs);
    if (usable) validLinks += 1;
    else expiredLinks += 1;

    recentEntries.push({
      movieId: entry.movieId,
      format: entry.format,
      quality: entry.quality,
      fetchedAt: entry.fetchedAt,
      expiresAt: entry.expiresAt,
      expiresInSeconds: Math.max(0, Math.floor((entry.expiresAtMs - nowMs) / 1000)),
      status: usable ? "valid" : "expired",
    });
  }

  recentEntries.sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt));

  const cacheHits = state.metrics.l1Hits + state.metrics.redisHits + state.metrics.dedupedHits;
  const cacheLookups = cacheHits + state.metrics.cacheMisses;
  const hitRatePct =
    cacheLookups > 0 ? Number(((cacheHits / cacheLookups) * 100).toFixed(1)) : 0;

  return {
    storageBackend: cfg ? "upstash" : "memory",
    totalCachedLinks: validLinks,
    validLinks,
    expiredLinks,
    cacheHits,
    l1Hits: state.metrics.l1Hits,
    redisHits: state.metrics.redisHits,
    dedupedHits: state.metrics.dedupedHits,
    cacheMisses: state.metrics.cacheMisses,
    hitRatePct,
    expiredEvents: state.metrics.expiredEvents + expiredLinks,
    failedResolutions: state.metrics.failedResolutions,
    totalRequests: state.metrics.totalRequests,
    avgApiResponseMs: average(state.metrics.apiFetchDurationsMs),
    p75ApiResponseMs: p75(state.metrics.apiFetchDurationsMs),
    avgResolutionMs: average(state.metrics.urlResolutionDurationsMs),
    p75ResolutionMs: p75(state.metrics.urlResolutionDurationsMs),
    recentEntries: recentEntries.slice(0, 25),
    updatedAt: nowMs,
  };
}

/** Test-only reset helper. */
export function resetStreamLinkCacheForTests(): void {
  const state = getState();
  state.entries.clear();
  state.inFlight.clear();
  state.metrics.l1Hits = 0;
  state.metrics.redisHits = 0;
  state.metrics.dedupedHits = 0;
  state.metrics.cacheMisses = 0;
  state.metrics.expiredEvents = 0;
  state.metrics.failedResolutions = 0;
  state.metrics.totalRequests = 0;
  state.metrics.apiFetchDurationsMs = [];
  state.metrics.urlResolutionDurationsMs = [];
  state.metrics.updatedAt = Date.now();
}
