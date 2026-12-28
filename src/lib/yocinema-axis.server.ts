// Server-only YoCinema Non-Translated, Nigerian & Sports API client (https://axis.yocinema.dpdns.org).
// SECURITY: Never import this file in browser bundles. API key stays strictly on the server.
import {
  buildAxisPosterKey,
  hydrateMirroredPosterUrls,
  readAxisCatalogDbCache,
  registerAndRewriteAxisPosterUrl,
  writeAxisCatalogDbCacheAsync,
} from "./axis-db-cache.server";
import { ServerSwrCache } from "./cache.server";
import { AXIS_NON_TRANSLATED_ENABLED } from "./catalog";
import { getServerEnv } from "./env.server";

const DEFAULT_AXIS_BASE_URL = "https://axis.yocinema.dpdns.org";

export const AXIS_ALLOWED_MEDIA_SUFFIXES = [
  ".yocinema.dpdns.org",
  ".jeliostarrdev.qzz.io",
] as const;

export const AXIS_CACHE_TTLS = {
  homeMs: 5 * 60_000,
  browseMs: 5 * 60_000,
  trendingMs: 5 * 60_000,
  catalogMs: 5 * 60_000,
  searchMs: 5 * 60_000,
  filtersMs: 30 * 60_000,
  detailsMs: 30 * 60_000,
  seasonsMs: 60 * 60_000,
  captionsMs: 30 * 60_000,
  streamMs: 60_000,
  streamStaleMs: 0,
  sportsLeaguesMs: 60 * 60_000,
  sportsLiveMs: 20_000,
  sportsScheduleMs: 3 * 60_000,
  sportsMediaMs: 10 * 60_000,
  sportsEventMs: 45_000,
  sportsLiveStreamMs: 30_000,
} as const;

export type AxisSubject = {
  title: string;
  subjectId: string;
  subjectType: number;
  type: "movie" | "tv" | "animation" | string;
  detailPath: string;
  genre: string;
  imdbRating: string;
  country: string;
  description: string;
  releaseDate: string;
  duration: number;
  cover: string;
  bannerImage?: string;
  hasResource: boolean;
};

export type AxisCategoryChip = {
  title: string;
  query: string;
  image?: string;
};

export type AxisHomeSection = {
  type: "subjects" | "categories" | "appointment" | "sport_live" | string;
  title: string;
  position?: number;
  count?: number;
  items: AxisSubject[];
  rankingId?: string;
  categories?: AxisCategoryChip[];
  route?: string;
};

export type AxisHomeResponse = {
  bannerCount: number;
  banners: AxisSubject[];
  sections: AxisHomeSection[];
  hasSportLive: boolean;
};

export type AxisBrowseFilters = {
  genres: string[];
  countries: string[];
  years: string[];
  sortOptions: string[];
};

export type AxisBrowseResponse = {
  type?: string;
  genre?: string;
  country?: string;
  year?: string;
  sort?: string;
  query?: string;
  rankingId?: string;
  title?: string;
  page: number;
  count: number;
  hasMore: boolean;
  nextPage?: number;
  results: AxisSubject[];
};

export type AxisSearchSuggestion = {
  word: string;
  type?: string;
};

export type AxisCastMember = {
  name: string;
  role: string;
  character?: string;
  avatarUrl?: string;
};

export type AxisDubOption = {
  lanName: string;
  lanCode: string;
  type: number;
  kind?: string;
  detailPath: string;
};

export type AxisTitleDetails = {
  detailPath: string;
  subjectId?: string;
  type: "movie" | "tv" | string;
  title: string;
  description: string;
  genre: string;
  releaseDate: string;
  duration: number;
  durationText?: string;
  imdbRating: string;
  country: string;
  subtitles?: string;
  cover: string;
  hasResource: boolean;
  trailer?: { url?: string; cover?: string } | null;
  cast: AxisCastMember[];
  dubs: AxisDubOption[];
};

export type AxisSeasonInfo = {
  season: number;
  maxEp: number;
  availableResolutions: number[];
};

export type AxisSeasonsResponse = {
  seasonCount: number;
  totalEpisodes: number;
  globalResolutions: number[];
  seasons: AxisSeasonInfo[];
};

export type AxisQuality = {
  resolution: number;
  size_mb: number | null;
  duration_sec: number | null;
  codec: string | null;
  vipLocked: boolean;
  url: string;
  downloadUrl: string | null;
};

export type AxisStreamResponse = {
  title: string;
  detailPath: string;
  season?: number;
  episode?: number;
  available_seasons?: number[];
  qualities: AxisQuality[];
  best_free: AxisQuality | null;
};

export type AxisCaptionTrack = {
  id: string;
  lan: string;
  lanName: string;
  url: string;
  downloadUrl: string | null;
  size: number | null;
  delay: number;
  isDefault: boolean;
};

export type AxisCaptionsResponse = {
  detailPath: string;
  title?: string;
  season?: number;
  episode?: number;
  captionCount: number;
  captions: AxisCaptionTrack[];
};

export type AxisSportsLeague = {
  id: string;
  name: string;
  localName?: string;
};

export type AxisSportsTeam = {
  id?: string;
  name: string;
  abbreviation?: string;
  score: number | null;
  logo?: string;
};

export type AxisSportsClip = {
  id: string;
  title: string;
  url: string;
  cover?: string;
  durationSeconds?: number;
  createdAt?: string;
};

export type AxisSportsMatch = {
  id: string;
  sport: string;
  league: string;
  leagueId?: string;
  leagueLogo?: string;
  round?: string;
  season?: string;
  teams: {
    home: AxisSportsTeam;
    away: AxisSportsTeam;
  };
  status: "scheduled" | "live" | "finished" | "postponed" | "cancelled" | "unknown";
  timeDesc?: string;
  startTime: string;
  endTime: string | null;
  liveStream: {
    available: boolean;
    format?: string;
    url?: string | null;
    authorized?: boolean;
  };
  replay: AxisSportsClip[];
  highlights: AxisSportsClip[];
};

export type AxisSportsListResponse = {
  items: AxisSportsMatch[];
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
};

export class YocinemaAxisError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "YocinemaAxisError";
  }
}

const axisCatalogCache = new ServerSwrCache({
  maxEntries: 500,
  maxBytes: 32 * 1024 * 1024,
  namespace: "axis:catalog",
  allowDistributed: true,
});

const axisStreamCache = new ServerSwrCache({
  maxEntries: 250,
  maxBytes: 8 * 1024 * 1024,
  namespace: "axis:stream",
  allowDistributed: false,
});

export type AxisErrorLogEntry = {
  timestamp: string;
  endpoint: string;
  status: number;
  message: string;
  code?: string;
};

export type AxisTelemetrySnapshot = {
  totalRequests: number;
  failedRequests: number;
  dedupedRequests: number;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastLatencyMs: number | null;
  avgLatencyMs: number | null;
  lastCatalogLoadMs: number | null;
  avgCatalogLoadMs: number | null;
  cacheHitRate: number;
  lastSyncDurationMs: number | null;
  recentErrors: AxisErrorLogEntry[];
};

const axisTelemetry = {
  totalRequests: 0,
  failedRequests: 0,
  dedupedRequests: 0,
  lastSuccessAt: null as string | null,
  lastErrorAt: null as string | null,
  lastLatencyMs: null as number | null,
  totalLatencyMs: 0,
  latencySamples: 0,
  lastCatalogLoadMs: null as number | null,
  totalCatalogLoadMs: 0,
  catalogLoadSamples: 0,
  lastSyncDurationMs: null as number | null,
  recentErrors: [] as AxisErrorLogEntry[],
};

function recordAxisSuccess(latencyMs: number) {
  const safeMs = Math.max(0, Math.round(latencyMs));
  axisTelemetry.totalRequests++;
  axisTelemetry.lastSuccessAt = new Date().toISOString();
  axisTelemetry.lastLatencyMs = safeMs;
  axisTelemetry.totalLatencyMs += safeMs;
  axisTelemetry.latencySamples++;
}

function recordAxisCatalogLoad(durationMs: number) {
  const safeMs = Math.max(0, Math.round(durationMs));
  axisTelemetry.lastCatalogLoadMs = safeMs;
  axisTelemetry.totalCatalogLoadMs += safeMs;
  axisTelemetry.catalogLoadSamples++;
}

export function recordAxisSyncDuration(durationMs: number) {
  axisTelemetry.lastSyncDurationMs = Math.max(0, Math.round(durationMs));
}

function recordAxisError(endpoint: string, status: number, message: string, code?: string) {
  axisTelemetry.totalRequests++;
  axisTelemetry.failedRequests++;
  const timestamp = new Date().toISOString();
  axisTelemetry.lastErrorAt = timestamp;
  axisTelemetry.recentErrors.unshift({
    timestamp,
    endpoint,
    status,
    message,
    ...(code ? { code } : {}),
  });
  if (axisTelemetry.recentErrors.length > 30) {
    axisTelemetry.recentErrors.length = 30;
  }
}

export function yocinemaAxisBaseUrl(): string {
  const raw = getServerEnv("YOCINEMA_AXIS_API_BASE_URL") || "";
  const match = raw.match(/https?:\/\/[^\s"'<>]+/i);
  const candidate = (match ? match[0] : raw || DEFAULT_AXIS_BASE_URL).replace(/\/+$/, "");
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") return DEFAULT_AXIS_BASE_URL;
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return DEFAULT_AXIS_BASE_URL;
  }
}

export function getYocinemaAxisApiKey(): string | null {
  const raw =
    getServerEnv("YOCINEMA_SPORTS_API_KEY") ||
    getServerEnv("YOCINEMA_AXIS_API_KEY") ||
    getServerEnv("YOCINEMA_API_KEY") ||
    "";
  const cleaned = raw.replace(/^copy\s+/i, "").trim();
  return cleaned || null;
}

export function isYocinemaAxisConfigured(): boolean {
  return Boolean(getYocinemaAxisApiKey());
}

/** Returns true only for YoCinema Sports API paths (`/api/sports*` or `/api/v1/sports*`). */
export function isAxisSportsPath(path: string): boolean {
  const clean = (path.startsWith("/") ? path : `/${path}`).split("?")[0]?.toLowerCase() ?? "";
  return (
    clean === "/api/sports" ||
    clean.startsWith("/api/sports/") ||
    clean === "/api/v1/sports" ||
    clean.startsWith("/api/v1/sports/")
  );
}

/** Validates HTTPS URLs safe for rendering in img/video/link elements (blocks javascript:/data:/private hosts). */
export function sanitizeAxisHttpUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return "";
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      host.startsWith("169.254.") ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

/** Strict host allowlist for server-side subtitle fetching to prevent SSRF. */
export function isAllowedAxisMediaUrl(raw: string): boolean {
  const safe = sanitizeAxisHttpUrl(raw);
  if (!safe) return false;
  try {
    const host = new URL(safe).hostname.toLowerCase();
    return AXIS_ALLOWED_MEDIA_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    );
  } catch {
    return false;
  }
}

/** Converts SubRip (.srt) text into browser-compatible WebVTT (.vtt). */
export function srtToVtt(srt: string): string {
  const clean = srt
    .replace(/^\uFEFF/, "")
    .replace(/\r+/g, "")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
    .trim();
  return `WEBVTT\n\n${clean}\n`;
}

export function parseAxisErrorPayload(
  body: unknown,
  status: number,
): { message: string; code?: string } {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    const nested =
      b["data"] && typeof b["data"] === "object"
        ? (b["data"] as Record<string, unknown>)
        : null;
    const rawMsg =
      b["error"] ??
      b["message"] ??
      nested?.["error"] ??
      nested?.["message"];
    const rawCode = b["code"] ?? nested?.["code"];
    if (typeof rawMsg === "string" && rawMsg.trim()) {
      return {
        message: rawMsg.trim(),
        ...(typeof rawCode === "string" && rawCode.trim() ? { code: rawCode.trim() } : {}),
      };
    }
  }
  return { message: `Catalog service temporarily unavailable (HTTP ${status})` };
}

export function friendlyAxisErrorMessage(status: number, rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  if (status === 401 || status === 402) {
    return "Originals catalog service is temporarily unavailable. Please try again shortly.";
  }
  if (status === 403) {
    if (
      lower.includes("movies-demo") ||
      lower.includes("revoked") ||
      lower.includes("deleted") ||
      lower.includes("paused") ||
      lower.includes("suspended") ||
      lower.includes("expired") ||
      lower.includes("inactive")
    ) {
      return "Originals catalog service is temporarily unavailable. Please try again shortly.";
    }
    return "Access to this title is temporarily unavailable.";
  }
  if (status === 410) {
    return "Media link expired. Refreshing a new link…";
  }
  if (status === 429) {
    return "Daily catalog limit reached. Please try again shortly.";
  }
  if (status === 503) {
    return "Streaming service is temporarily busy. Please try again shortly.";
  }
  if (status === 404) {
    return "This title or stream is not available.";
  }
  if (status === 502 || status === 504 || status >= 500) {
    return "Catalog service is temporarily unreachable. Please retry in a moment.";
  }
  return rawMessage || "Unable to reach catalog service.";
}

const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);
const inFlightAxisGets = new Map<string, Promise<unknown>>();

async function axisFetchJson<T>(
  path: string,
  options: { retries?: number; timeoutMs?: number } = {},
): Promise<T> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (!AXIS_NON_TRANSLATED_ENABLED && !isAxisSportsPath(normalizedPath)) {
    throw new YocinemaAxisError(
      "Non-Translated movie & TV catalog is currently disabled.",
      410,
      "API_DISCONNECTED",
    );
  }
  const apiKey = getYocinemaAxisApiKey();
  if (!apiKey) {
    throw new YocinemaAxisError(
      "Catalog API key is not configured in server environment secrets.",
      401,
      "KEY_REQUIRED",
    );
  }

  // Guide: retry 502/504/500 up to 2–3 times with exponential backoff (1s, 2s, 4s),
  // respect Retry-After on 503, never retry 4xx, use ~30s read timeout.
  const { retries = 3, timeoutMs = 30_000 } = options;
  const url = `${yocinemaAxisBaseUrl()}${normalizedPath}`;
  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  const dedupeKey = `${url}:${apiKey.slice(-6)}`;

  if (!isWorkersRuntime) {
    const existingInFlight = inFlightAxisGets.get(dedupeKey) as Promise<T> | undefined;
    if (existingInFlight) {
      axisTelemetry.dedupedRequests++;
      return existingInFlight;
    }
  }

  const run = (async (): Promise<T> => {
    let attempt = 0;
    while (true) {
      attempt++;
      let res: Response;
      let body: unknown = null;
      const startedAt = Date.now();
      try {
        const init: RequestInit = {
          method: "GET",
          headers: {
            "X-API-Key": apiKey,
            Accept: "application/json",
            Connection: "keep-alive",
          },
        };
        if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
          init.signal = AbortSignal.timeout(timeoutMs);
        }
        res = await fetch(url, init);
        const rawText = await res.text();
        if (rawText) {
          try {
            body = JSON.parse(rawText);
          } catch {
            body = null;
          }
        }
      } catch (err) {
        if (attempt <= retries) {
          const backoff = Math.min(4_000, 1_000 * Math.pow(2, attempt - 1));
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        const msg =
          err instanceof Error ? err.message : "Network error reaching catalog service";
        recordAxisError(path, 504, msg, "NETWORK_TIMEOUT");
        throw new YocinemaAxisError("Catalog service is temporarily unreachable. Please retry in a moment.", 504, "NETWORK_TIMEOUT");
      }

      if (res.ok) {
        recordAxisSuccess(Date.now() - startedAt);
        return body as T;
      }

      const parsedErr = parseAxisErrorPayload(body, res.status);
      const retryAfterHeader = Number(res.headers.get("Retry-After") ?? "0");
      const retryAfterSec =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined;

      if (RETRYABLE_STATUSES.has(res.status) && attempt <= retries) {
        const delayMs =
          res.status === 503 && retryAfterSec
            ? Math.min(10_000, retryAfterSec * 1_000)
            : Math.min(4_000, 1_000 * Math.pow(2, attempt - 1));
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }

      const friendly = friendlyAxisErrorMessage(res.status, parsedErr.message);
      recordAxisError(path, res.status, friendly, parsedErr.code);
      throw new YocinemaAxisError(
        friendly,
        res.status,
        parsedErr.code,
        retryAfterSec,
      );
    }
  })().finally(() => {
    if (!isWorkersRuntime) {
      inFlightAxisGets.delete(dedupeKey);
    }
  });

  if (!isWorkersRuntime) {
    inFlightAxisGets.set(dedupeKey, run);
  }
  return run;
}

function asString(val: unknown): string {
  return typeof val === "string" ? val.trim() : val != null && typeof val === "number" ? String(val) : "";
}

function asNumber(val: unknown, fallback = 0): number {
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeAxisSubject(raw: unknown): AxisSubject | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const detailPath = asString(r["detailPath"]);
  const title = asString(r["title"]);
  if (!detailPath || !title) return null;

  const subjectType = asNumber(r["subjectType"], 0);
  const rawType = asString(r["type"]).toLowerCase();
  const type =
    rawType || (subjectType === 2 ? "tv" : subjectType === 1 ? "movie" : "movie");

  const cover = sanitizeAxisHttpUrl(r["cover"] ?? r["poster"] ?? r["image"]);
  const bannerImage = sanitizeAxisHttpUrl(r["bannerImage"]);

  return {
    title,
    subjectId: asString(r["subjectId"] ?? r["id"] ?? detailPath),
    subjectType: subjectType || (type === "tv" ? 2 : 1),
    type,
    detailPath,
    genre: asString(r["genre"]),
    imdbRating: asString(r["imdbRating"] ?? r["imdbRatingValue"]),
    country: asString(r["country"] ?? r["countryName"]),
    description: asString(r["description"]),
    releaseDate: asString(r["releaseDate"]),
    duration: asNumber(r["duration"], 0),
    cover,
    ...(bannerImage ? { bannerImage } : {}),
    hasResource: r["hasResource"] !== false,
  };
}

export function isNigerianSubject(subject: { country?: string; countryName?: string }): boolean {
  return (subject.country ?? subject.countryName ?? "").trim().toLowerCase() === "nigeria";
}

export function isPlayableSubject(subject: { type?: string; hasResource?: boolean }): boolean {
  const t = (subject.type ?? "").toLowerCase();
  return (t === "movie" || t === "tv") && subject.hasResource !== false;
}

/**
 * Splits Non-Translated and Nigerian feeds client/server-side per the official YOCINEMA app rules:
 * - `countryFilter === null`: playable titles that are NOT Nigerian.
 * - `countryFilter === "Nigeria"` (or any country): playable titles matching that country.
 */
export function cleanAxisFeed<T extends { type?: string; hasResource?: boolean; country?: string; countryName?: string }>(
  items: T[],
  countryFilter: string | null = null,
): T[] {
  const targetCountry = countryFilter?.trim().toLowerCase() || null;
  return items.filter((item) => {
    if (!isPlayableSubject(item)) return false;
    if (targetCountry === null) {
      return !isNigerianSubject(item);
    }
    return (item.country ?? item.countryName ?? "").trim().toLowerCase() === targetCountry;
  });
}

function extractRawList(raw: unknown): unknown[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj["results"])) return obj["results"];
  if (Array.isArray(obj["items"])) return obj["items"];
  return [];
}

function normalizeQuality(raw: unknown): AxisQuality | null {
  if (!raw || typeof raw !== "object") return null;
  const q = raw as Record<string, unknown>;
  const downloadUrl = sanitizeAxisHttpUrl(q["downloadUrl"]) || null;
  const url = sanitizeAxisHttpUrl(q["url"]) || downloadUrl || "";
  return {
    resolution: asNumber(q["resolution"], 0),
    size_mb: q["size_mb"] != null ? asNumber(q["size_mb"], 0) : null,
    duration_sec: q["duration_sec"] != null ? asNumber(q["duration_sec"], 0) : null,
    codec: asString(q["codec"]) || null,
    vipLocked: q["vipLocked"] === true,
    url,
    downloadUrl,
  };
}

/**
 * Selects the fastest-starting default quality (lowest playable resolution <= maxResolution,
 * preferring 360p) while keeping higher HD/4K resolutions available for manual selection and downloads.
 */
export function pickRecommendedAxisQuality(
  qualities: AxisQuality[],
  maxResolution = 1080,
): AxisQuality | null {
  if (qualities.length === 0) return null;
  const sortedAsc = [...qualities].sort((a, b) => {
    const ar = a.resolution > 0 ? a.resolution : Number.MAX_SAFE_INTEGER;
    const br = b.resolution > 0 ? b.resolution : Number.MAX_SAFE_INTEGER;
    return ar - br;
  });
  const capped = sortedAsc.filter((q) => q.resolution > 0 && q.resolution <= maxResolution);
  if (capped.length > 0) {
    const p360 = capped.find((q) => q.resolution === 360);
    return p360 ?? capped[0]!;
  }
  // If every available quality exceeds maxResolution (e.g. only 2160p exists), pick the smallest one.
  return sortedAsc[0] ?? null;
}

/**
 * Filters out VIP-locked and empty qualities, sorts by resolution descending for the manual menu
 * and downloads, selects the fastest-starting lowest rendition (preferring 360p) as `best`,
 * and falls back to `best_free` if the free list is empty.
 */
export function pickPlayableQualities(stream: AxisStreamResponse): {
  qualities: AxisQuality[];
  best: AxisQuality | null;
} {
  const free = (stream.qualities ?? [])
    .filter((q) => !q.vipLocked && Boolean(q.url))
    .sort((a, b) => (b.resolution || 0) - (a.resolution || 0));

  if (free.length > 0) {
    const recommended = pickRecommendedAxisQuality(free, 1080) ?? free[free.length - 1]!;
    return { qualities: free, best: recommended };
  }

  const bf = stream.best_free;
  if (bf && !bf.vipLocked && bf.url) {
    return { qualities: [bf], best: bf };
  }

  return { qualities: [], best: null };
}

function normalizeSportsClip(raw: unknown): AxisSportsClip | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const url = sanitizeAxisHttpUrl(c["url"]);
  if (!url) return null;
  const cover = sanitizeAxisHttpUrl(c["cover"]);
  return {
    id: asString(c["id"] ?? url),
    title: asString(c["title"]) || "Clip",
    url,
    ...(cover ? { cover } : {}),
    ...(c["durationSeconds"] != null ? { durationSeconds: asNumber(c["durationSeconds"], 0) } : {}),
    ...(asString(c["createdAt"]) ? { createdAt: asString(c["createdAt"]) } : {}),
  };
}

function normalizeSportsTeam(raw: unknown, fallbackName: string): AxisSportsTeam {
  const t = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const logo = sanitizeAxisHttpUrl(t["logo"]);
  const rawScore = t["score"];
  const score =
    rawScore === null || rawScore === undefined || rawScore === ""
      ? null
      : Number.isFinite(Number(rawScore))
        ? Number(rawScore)
        : null;
  return {
    ...(asString(t["id"]) ? { id: asString(t["id"]) } : {}),
    name: asString(t["name"]) || fallbackName,
    ...(asString(t["abbreviation"]) ? { abbreviation: asString(t["abbreviation"]) } : {}),
    score,
    ...(logo ? { logo } : {}),
  };
}

const VALID_MATCH_STATUSES = new Set([
  "scheduled",
  "live",
  "finished",
  "postponed",
  "cancelled",
]);

export function normalizeSportsMatch(raw: unknown): AxisSportsMatch | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const id = asString(m["id"]);
  if (!id) return null;

  const teamsObj =
    m["teams"] && typeof m["teams"] === "object"
      ? (m["teams"] as Record<string, unknown>)
      : {};
  const rawStatus = asString(m["status"]).toLowerCase();
  const status = (
    VALID_MATCH_STATUSES.has(rawStatus) ? rawStatus : "unknown"
  ) as AxisSportsMatch["status"];

  const lsRaw =
    m["liveStream"] && typeof m["liveStream"] === "object"
      ? (m["liveStream"] as Record<string, unknown>)
      : {};
  const liveUrl = sanitizeAxisHttpUrl(lsRaw["url"]) || null;
  const leagueLogo = sanitizeAxisHttpUrl(m["leagueLogo"]);

  const replay = Array.isArray(m["replay"])
    ? m["replay"].map(normalizeSportsClip).filter((x): x is AxisSportsClip => Boolean(x))
    : [];
  const highlights = Array.isArray(m["highlights"])
    ? m["highlights"].map(normalizeSportsClip).filter((x): x is AxisSportsClip => Boolean(x))
    : [];

  return {
    id,
    sport: asString(m["sport"]) || "football",
    league: asString(m["league"]) || "Sports",
    ...(asString(m["leagueId"]) ? { leagueId: asString(m["leagueId"]) } : {}),
    ...(leagueLogo ? { leagueLogo } : {}),
    ...(asString(m["round"]) ? { round: asString(m["round"]) } : {}),
    ...(asString(m["season"]) ? { season: asString(m["season"]) } : {}),
    teams: {
      home: normalizeSportsTeam(teamsObj["home"], "Home"),
      away: normalizeSportsTeam(teamsObj["away"], "Away"),
    },
    status,
    ...(asString(m["timeDesc"]) ? { timeDesc: asString(m["timeDesc"]) } : {}),
    startTime: asString(m["startTime"]),
    endTime: asString(m["endTime"]) || null,
    liveStream: {
      available: lsRaw["available"] === true,
      ...(asString(lsRaw["format"]) ? { format: asString(lsRaw["format"]) } : {}),
      url: liveUrl,
      ...(typeof lsRaw["authorized"] === "boolean" ? { authorized: lsRaw["authorized"] } : {}),
    },
    replay,
    highlights,
  };
}

// ============================================================================
// Persistent DB SWR Wrapper + Stable Poster URL Rewriter (Edge Proxy / R2 CDN)
// ============================================================================

const inFlightAxisDbRefreshes = new Set<string>();

async function loadAxisCatalogWithDbCache<T>(
  cacheKey: string,
  fetcher: () => Promise<T>,
  opts: { ttlMs: number; staleTtlMs: number },
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await axisCatalogCache.getOrLoad(
      cacheKey,
      async () => {
        const dbHit = await readAxisCatalogDbCache<T>(cacheKey);
        if (dbHit.hit && dbHit.value !== undefined) {
          if (!dbHit.fresh && !inFlightAxisDbRefreshes.has(cacheKey)) {
            inFlightAxisDbRefreshes.add(cacheKey);
            // Serve stale DB snapshot immediately and refresh upstream + L1/L2 asynchronously
            void fetcher()
              .then((freshVal) => {
                writeAxisCatalogDbCacheAsync(cacheKey, freshVal, opts.ttlMs);
                axisCatalogCache.set(cacheKey, freshVal, {
                  ...opts,
                  allowDistributed: true,
                  fallbackToStaleOnError: true,
                });
              })
              .catch(() => {})
              .finally(() => {
                inFlightAxisDbRefreshes.delete(cacheKey);
              });
          }
          return dbHit.value;
        }

        const freshVal = await fetcher();
        writeAxisCatalogDbCacheAsync(cacheKey, freshVal, opts.ttlMs);
        return freshVal;
      },
      {
        ...opts,
        allowDistributed: true,
        fallbackToStaleOnError: true,
      },
    );
  } finally {
    recordAxisCatalogLoad(Date.now() - startedAt);
  }
}

async function rewriteSubjectsWithStablePosters(
  items: AxisSubject[],
  options: { skipDbHydrate?: boolean } = {},
): Promise<AxisSubject[]> {
  if (items.length === 0) return items;
  const keys: string[] = [];
  for (const item of items) {
    if (item.cover && !item.cover.startsWith("/api/yocinema-axis/poster")) {
      keys.push(
        buildAxisPosterKey({
          subjectId: item.subjectId,
          detailPath: item.detailPath,
          kind: "cover",
          stableSeed: item.detailPath || item.title,
        }),
      );
    }
    if (item.bannerImage && !item.bannerImage.startsWith("/api/yocinema-axis/poster")) {
      keys.push(
        buildAxisPosterKey({
          subjectId: item.subjectId,
          detailPath: item.detailPath,
          kind: "banner",
          stableSeed: item.detailPath || item.title,
        }),
      );
    }
  }
  if (options.skipDbHydrate) {
    // Interactive search: use L1 memory synchronously (0ms) and warm mirrored URLs in background on Node.js
    const isWorkers =
      typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
    if (!isWorkers && keys.length > 0) {
      void hydrateMirroredPosterUrls(keys).catch(() => {});
    }
  } else {
    await hydrateMirroredPosterUrls(keys);
  }

  return items.map((item) => {
    const stableCover = item.cover
      ? registerAndRewriteAxisPosterUrl({
          subjectId: item.subjectId,
          detailPath: item.detailPath,
          kind: "cover",
          rawUrl: item.cover,
          stableSeed: item.detailPath || item.title,
        })
      : "";
    const stableBanner = item.bannerImage
      ? registerAndRewriteAxisPosterUrl({
          subjectId: item.subjectId,
          detailPath: item.detailPath,
          kind: "banner",
          rawUrl: item.bannerImage,
          stableSeed: item.detailPath || item.title,
        })
      : undefined;
    return {
      ...item,
      cover: stableCover,
      ...(stableBanner ? { bannerImage: stableBanner } : {}),
    };
  });
}

async function rewriteDetailsWithStablePosters(details: AxisTitleDetails): Promise<AxisTitleDetails> {
  const keys: string[] = [];
  if (details.cover && !details.cover.startsWith("/api/yocinema-axis/poster")) {
    keys.push(
      buildAxisPosterKey({
        subjectId: details.subjectId,
        detailPath: details.detailPath,
        kind: "cover",
        stableSeed: details.detailPath || details.title,
      }),
    );
  }
  await hydrateMirroredPosterUrls(keys);

  const stableCover = details.cover
    ? registerAndRewriteAxisPosterUrl({
        subjectId: details.subjectId,
        detailPath: details.detailPath,
        kind: "cover",
        rawUrl: details.cover,
        stableSeed: details.detailPath || details.title,
      })
    : "";

  return {
    ...details,
    cover: stableCover,
  };
}

/** Fetches the latest raw upstream Axis cover URL for a title (used by /api/yocinema-axis/poster on cold start or expired token). */
export async function getAxisDetailsRawPosterUrl(detailPath: string): Promise<string | null> {
  const cleanPath = detailPath.trim();
  if (!cleanPath) return null;
  const raw = await axisFetchJson<Record<string, unknown>>(
    `/api/details/${encodeURIComponent(cleanPath)}`,
  );
  const cover = sanitizeAxisHttpUrl(raw["cover"]);
  return cover || null;
}

// ============================================================================
// Public cached API methods (strictly following official YOCINEMA TTLs)
// ============================================================================

export async function getAxisHome(): Promise<AxisHomeResponse> {
  return loadAxisCatalogWithDbCache(
    "home:v1",
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>("/api/home");
      const rawBanners = Array.isArray(raw["banners"]) ? raw["banners"] : [];
      const banners = cleanAxisFeed(
        rawBanners.map(normalizeAxisSubject).filter((x): x is AxisSubject => Boolean(x)),
        null,
      ).slice(0, 8);

      const rawSections = Array.isArray(raw["sections"]) ? raw["sections"] : [];
      let hasSportLive = false;
      const sections: AxisHomeSection[] = [];

      for (const s of rawSections) {
        if (!s || typeof s !== "object") continue;
        const sec = s as Record<string, unknown>;
        const secType = asString(sec["type"]);
        const title = asString(sec["title"]);

        if (secType === "sport_live") {
          hasSportLive = true;
          continue;
        }
        // Official app hides appointment sections and any section containing "nollywood" on non-translated home
        if (secType === "appointment" || title.toLowerCase().includes("nollywood")) {
          continue;
        }

        if (secType === "categories") {
          const catsRaw = Array.isArray(sec["categories"]) ? sec["categories"] : [];
          const categories: AxisCategoryChip[] = [];
          for (const c of catsRaw) {
            if (!c || typeof c !== "object") continue;
            const co = c as Record<string, unknown>;
            const cTitle = asString(co["title"]);
            const cQuery = asString(co["query"]);
            if (!cTitle || !cQuery) continue;
            const img = sanitizeAxisHttpUrl(co["image"]);
            categories.push({ title: cTitle, query: cQuery, ...(img ? { image: img } : {}) });
          }
          if (categories.length > 0) {
            sections.push({
              type: "categories",
              title: title || "Categories",
              position: asNumber(sec["position"], sections.length),
              items: [],
              categories,
            });
          }
          continue;
        }

        const items = cleanAxisFeed(
          (Array.isArray(sec["items"]) ? sec["items"] : [])
            .map(normalizeAxisSubject)
            .filter((x): x is AxisSubject => Boolean(x)),
          null,
        );
        if (items.length > 0) {
          sections.push({
            type: "subjects",
            title: title || "Featured",
            position: asNumber(sec["position"], sections.length),
            count: items.length,
            items,
            ...(asString(sec["rankingId"]) ? { rankingId: asString(sec["rankingId"]) } : {}),
          });
        }
      }

      // If no banners came back, build hero from first items of subjects sections
      const resolvedBanners =
        banners.length > 0
          ? banners
          : sections
              .filter((s) => s.type === "subjects")
              .flatMap((s) => s.items.slice(0, 2))
              .slice(0, 8);

      // Single batched poster hydration across banners + ALL sections (eliminates N+1 Supabase DB queries)
      const allHomeSubjects: AxisSubject[] = [
        ...resolvedBanners,
        ...sections.flatMap((sec) => (sec.items.length > 0 ? sec.items : [])),
      ];
      const allKeys: string[] = [];
      for (const item of allHomeSubjects) {
        if (item.cover && !item.cover.startsWith("/api/yocinema-axis/poster")) {
          allKeys.push(
            buildAxisPosterKey({
              subjectId: item.subjectId,
              detailPath: item.detailPath,
              kind: "cover",
              stableSeed: item.detailPath || item.title,
            }),
          );
        }
        if (item.bannerImage && !item.bannerImage.startsWith("/api/yocinema-axis/poster")) {
          allKeys.push(
            buildAxisPosterKey({
              subjectId: item.subjectId,
              detailPath: item.detailPath,
              kind: "banner",
              stableSeed: item.detailPath || item.title,
            }),
          );
        }
      }
      await hydrateMirroredPosterUrls(allKeys);

      const rewriteOne = (item: AxisSubject): AxisSubject => {
        const stableCover = item.cover
          ? registerAndRewriteAxisPosterUrl({
              subjectId: item.subjectId,
              detailPath: item.detailPath,
              kind: "cover",
              rawUrl: item.cover,
              stableSeed: item.detailPath || item.title,
            })
          : "";
        const stableBanner = item.bannerImage
          ? registerAndRewriteAxisPosterUrl({
              subjectId: item.subjectId,
              detailPath: item.detailPath,
              kind: "banner",
              rawUrl: item.bannerImage,
              stableSeed: item.detailPath || item.title,
            })
          : undefined;
        return {
          ...item,
          cover: stableCover,
          ...(stableBanner ? { bannerImage: stableBanner } : {}),
        };
      };

      const stableBanners = resolvedBanners.map(rewriteOne);
      const stableSections = sections.map((sec) => {
        if (sec.type === "categories" && sec.categories?.length) {
          return {
            ...sec,
            categories: sec.categories.map((cat) =>
              cat.image
                ? {
                    ...cat,
                    image: registerAndRewriteAxisPosterUrl({
                      kind: "category",
                      rawUrl: cat.image,
                      stableSeed: `${cat.title}:${cat.query}`,
                    }),
                  }
                : cat,
            ),
          };
        }
        if (sec.items.length > 0) {
          return {
            ...sec,
            items: sec.items.map(rewriteOne),
          };
        }
        return sec;
      });

      return {
        bannerCount: stableBanners.length,
        banners: stableBanners,
        sections: stableSections,
        hasSportLive,
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.homeMs, staleTtlMs: 2 * 60 * 60_000 },
  );
}

export async function getAxisFilters(): Promise<AxisBrowseFilters> {
  return loadAxisCatalogWithDbCache(
    "filters:v1",
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>("/api/browse?filters=true");
      const toStrList = (v: unknown) =>
        Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
      return {
        genres: toStrList(raw["genres"]),
        countries: toStrList(raw["countries"]),
        years: toStrList(raw["years"]),
        sortOptions: toStrList(raw["sortOptions"]),
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.filtersMs, staleTtlMs: 2 * 60 * 60_000 },
  );
}

export async function getAxisTrending(
  limit = 30,
  countryFilter: string | null = null,
): Promise<AxisSubject[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const items = await loadAxisCatalogWithDbCache(
    `trending:v1:${safeLimit}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(
        `/api/trending?limit=${safeLimit}`,
      );
      const normalized = extractRawList(raw)
        .map(normalizeAxisSubject)
        .filter((x): x is AxisSubject => Boolean(x));
      return rewriteSubjectsWithStablePosters(normalized);
    },
    { ttlMs: AXIS_CACHE_TTLS.trendingMs, staleTtlMs: 30 * 60_000 },
  );
  return cleanAxisFeed(items, countryFilter);
}

export async function browseAxis(params: {
  type?: "movie" | "tv" | "animation" | "all" | undefined;
  genre?: string | undefined;
  country?: string | undefined;
  year?: string | undefined;
  sort?: string | undefined;
  query?: string | undefined;
  rankingId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
  /** Feed filter: null = Non-Translated (excludes Nigeria), "Nigeria" = Nigerian feed, "any" = no country split */
  feedMode?: "non-translated" | "nigeria" | "any" | undefined;
}): Promise<AxisBrowseResponse> {
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 24)));
  const qs = new URLSearchParams();
  if (params.rankingId) {
    qs.set("rankingId", params.rankingId);
  } else if (params.query) {
    qs.set("query", params.query);
  } else {
    if (params.type && params.type !== "all") qs.set("type", params.type);
    if (params.genre) qs.set("genre", params.genre);
    if (params.country) qs.set("country", params.country);
    if (params.year) qs.set("year", params.year);
    if (params.sort) qs.set("sort", params.sort);
  }
  qs.set("page", String(page));
  qs.set("limit", String(limit));

  const queryStr = qs.toString();
  const rawResult = await loadAxisCatalogWithDbCache(
    `browse:v1:${queryStr}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(`/api/browse?${queryStr}`);
      const normalized = extractRawList(raw)
        .map(normalizeAxisSubject)
        .filter((x): x is AxisSubject => Boolean(x));
      const items = await rewriteSubjectsWithStablePosters(normalized);
      const rawHasMore =
        typeof raw["hasMore"] === "boolean"
          ? raw["hasMore"]
          : items.length >= limit;
      const nextPage =
        typeof raw["nextPage"] === "number"
          ? raw["nextPage"]
          : rawHasMore
            ? page + 1
            : undefined;
      return {
        ...(asString(raw["title"]) ? { title: asString(raw["title"]) } : {}),
        ...(asString(raw["rankingId"]) ? { rankingId: asString(raw["rankingId"]) } : {}),
        page: asNumber(raw["page"], page),
        rawCount: items.length,
        hasMore: rawHasMore,
        ...(nextPage !== undefined ? { nextPage } : {}),
        items,
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.browseMs, staleTtlMs: 30 * 60_000 },
  );

  const feedMode = params.feedMode ?? "non-translated";
  const filtered =
    feedMode === "any"
      ? rawResult.items.filter(isPlayableSubject)
      : cleanAxisFeed(rawResult.items, feedMode === "nigeria" ? "Nigeria" : null);

  return {
    ...(params.type ? { type: params.type } : {}),
    ...(params.genre ? { genre: params.genre } : {}),
    ...(params.country ? { country: params.country } : {}),
    ...(params.year ? { year: params.year } : {}),
    ...(params.sort ? { sort: params.sort } : {}),
    ...(params.query ? { query: params.query } : {}),
    ...(rawResult.rankingId ? { rankingId: rawResult.rankingId } : {}),
    ...(rawResult.title ? { title: rawResult.title } : {}),
    page: rawResult.page,
    count: filtered.length,
    hasMore: rawResult.hasMore,
    ...(rawResult.nextPage !== undefined ? { nextPage: rawResult.nextPage } : {}),
    results: filtered,
  };
}

/**
 * Simple catalog list endpoint: GET /api/catalog?type=movie|tv|animation&page=1&limit=20
 */
export async function getAxisCatalog(params: {
  type: "movie" | "tv" | "animation";
  page?: number | undefined;
  limit?: number | undefined;
  feedMode?: "non-translated" | "nigeria" | "any" | undefined;
}): Promise<AxisBrowseResponse> {
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
  const qs = new URLSearchParams({
    type: params.type,
    page: String(page),
    limit: String(limit),
  }).toString();

  const rawResult = await loadAxisCatalogWithDbCache(
    `catalog:v1:${qs}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(`/api/catalog?${qs}`);
      const normalized = extractRawList(raw)
        .map(normalizeAxisSubject)
        .filter((x): x is AxisSubject => Boolean(x));
      const items = await rewriteSubjectsWithStablePosters(normalized);
      const hasMore = items.length >= limit;
      return {
        page: asNumber(raw["page"], page),
        hasMore,
        ...(hasMore ? { nextPage: page + 1 } : {}),
        items,
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.catalogMs, staleTtlMs: 30 * 60_000 },
  );

  const feedMode = params.feedMode ?? "non-translated";
  const filtered =
    feedMode === "any"
      ? rawResult.items.filter(isPlayableSubject)
      : cleanAxisFeed(rawResult.items, feedMode === "nigeria" ? "Nigeria" : null);

  return {
    type: params.type,
    page: rawResult.page,
    count: filtered.length,
    hasMore: rawResult.hasMore,
    ...(rawResult.nextPage !== undefined ? { nextPage: rawResult.nextPage } : {}),
    results: filtered,
  };
}

export async function searchAxis(params: {
  q: string;
  limit?: number | undefined;
  feedMode?: "non-translated" | "nigeria" | "any" | undefined;
}): Promise<{ query: string; count: number; total: number; results: AxisSubject[] }> {
  const q = params.q.trim().replace(/\s+/g, " ");
  if (!q) return { query: "", count: 0, total: 0, results: [] };
  const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 30)));
  const qs = new URLSearchParams({ q, limit: String(limit) }).toString();
  const normalizedCacheKey = `search:v1:q=${encodeURIComponent(q.toLowerCase())}&limit=${limit}`;

  const rawRes = await axisCatalogCache.getOrLoad(
    normalizedCacheKey,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(`/api/search?${qs}`, {
        retries: 1,
        timeoutMs: limit <= 12 ? 3_500 : 5_500,
      });
      const normalized = extractRawList(raw)
        .map(normalizeAxisSubject)
        .filter((x): x is AxisSubject => Boolean(x));
      const items = await rewriteSubjectsWithStablePosters(normalized, { skipDbHydrate: true });
      return {
        query: asString(raw["query"]) || q,
        total: asNumber(raw["total"], items.length),
        items,
      };
    },
    {
      ttlMs: AXIS_CACHE_TTLS.searchMs,
      staleTtlMs: 15 * 60_000,
      allowDistributed: false,
      fallbackToStaleOnError: true,
    },
  );

  const feedMode = params.feedMode ?? "non-translated";
  const filtered =
    feedMode === "any"
      ? rawRes.items.filter(isPlayableSubject)
      : cleanAxisFeed(rawRes.items, feedMode === "nigeria" ? "Nigeria" : null);

  return {
    query: rawRes.query,
    count: filtered.length,
    total: rawRes.total,
    results: filtered,
  };
}

export async function suggestAxis(q: string, limit = 10): Promise<AxisSearchSuggestion[]> {
  const clean = q.trim().replace(/\s+/g, " ");
  if (!clean) return [];
  const safeLimit = Math.min(25, Math.max(1, Math.floor(limit)));
  const qs = new URLSearchParams({ q: clean, mode: "suggest", limit: String(safeLimit) }).toString();
  const normalizedCacheKey = `suggest:v1:q=${encodeURIComponent(clean.toLowerCase())}&limit=${safeLimit}`;

  return axisCatalogCache.getOrLoad(
    normalizedCacheKey,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(`/api/search?${qs}`, {
        retries: 0,
        timeoutMs: 2_500,
      });
      const list = Array.isArray(raw["suggestions"]) ? raw["suggestions"] : [];
      return list
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const o = item as Record<string, unknown>;
          const word = asString(o["word"]);
          if (!word) return null;
          return { word, ...(asString(o["type"]) ? { type: asString(o["type"]) } : {}) };
        })
        .filter((x): x is AxisSearchSuggestion => Boolean(x));
    },
    {
      ttlMs: AXIS_CACHE_TTLS.searchMs,
      staleTtlMs: 10 * 60_000,
      allowDistributed: false,
      fallbackToStaleOnError: true,
    },
  );
}

export async function getAxisDetails(detailPath: string): Promise<AxisTitleDetails> {
  const cleanPath = detailPath.trim();
  return loadAxisCatalogWithDbCache(
    `details:v1:${cleanPath}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(
        `/api/details/${encodeURIComponent(cleanPath)}`,
      );
      const rawType = asString(raw["type"]).toLowerCase();
      const subjectType = asNumber(raw["subjectType"], 0);
      const type = rawType || (subjectType === 2 ? "tv" : "movie");

      const trailerObj =
        raw["trailer"] && typeof raw["trailer"] === "object"
          ? (raw["trailer"] as Record<string, unknown>)
          : null;
      const trailerUrl = trailerObj ? sanitizeAxisHttpUrl(trailerObj["url"]) : "";
      const trailerCover = trailerObj ? sanitizeAxisHttpUrl(trailerObj["cover"]) : "";

      const castRaw = Array.isArray(raw["cast"]) ? raw["cast"] : [];
      const cast: AxisCastMember[] = [];
      for (const c of castRaw) {
        if (!c || typeof c !== "object") continue;
        const co = c as Record<string, unknown>;
        const name = asString(co["name"]);
        if (!name) continue;
        const avatarUrl = sanitizeAxisHttpUrl(co["avatarUrl"]);
        cast.push({
          name,
          role: asString(co["role"]) || "Cast",
          ...(asString(co["character"]) ? { character: asString(co["character"]) } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
        });
      }

      const dubsRaw = Array.isArray(raw["dubs"]) ? raw["dubs"] : [];
      const dubs: AxisDubOption[] = [];
      for (const d of dubsRaw) {
        if (!d || typeof d !== "object") continue;
        const doObj = d as Record<string, unknown>;
        const dp = asString(doObj["detailPath"]);
        const lanName = asString(doObj["lanName"]);
        if (!dp || !lanName) continue;
        dubs.push({
          lanName,
          lanCode: asString(doObj["lanCode"]),
          type: asNumber(doObj["type"], 0),
          ...(asString(doObj["kind"]) ? { kind: asString(doObj["kind"]) } : {}),
          detailPath: dp,
        });
      }

      const details: AxisTitleDetails = {
        detailPath: asString(raw["detailPath"]) || cleanPath,
        ...(asString(raw["subjectId"]) ? { subjectId: asString(raw["subjectId"]) } : {}),
        type,
        title: asString(raw["title"]) || cleanPath,
        description: asString(raw["description"]),
        genre: asString(raw["genre"]),
        releaseDate: asString(raw["releaseDate"]),
        duration: asNumber(raw["duration"], 0),
        ...(asString(raw["durationText"]) ? { durationText: asString(raw["durationText"]) } : {}),
        imdbRating: asString(raw["imdbRatingValue"] ?? raw["imdbRating"]),
        country: asString(raw["countryName"] ?? raw["country"]),
        ...(asString(raw["subtitles"]) ? { subtitles: asString(raw["subtitles"]) } : {}),
        cover: sanitizeAxisHttpUrl(raw["cover"]),
        hasResource: raw["hasResource"] !== false,
        trailer: trailerUrl ? { url: trailerUrl, ...(trailerCover ? { cover: trailerCover } : {}) } : null,
        cast,
        dubs,
      };
      return rewriteDetailsWithStablePosters(details);
    },
    { ttlMs: AXIS_CACHE_TTLS.detailsMs, staleTtlMs: 2 * 60 * 60_000 },
  );
}

export async function getAxisSeasons(detailPath: string): Promise<AxisSeasonsResponse> {
  const cleanPath = detailPath.trim();
  return loadAxisCatalogWithDbCache(
    `seasons:v1:${cleanPath}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(
        `/api/seasons/${encodeURIComponent(cleanPath)}`,
      );
      const seasonsRaw = Array.isArray(raw["seasons"]) ? raw["seasons"] : [];
      const seasons: AxisSeasonInfo[] = seasonsRaw
        .map((s) => {
          if (!s || typeof s !== "object") return null;
          const so = s as Record<string, unknown>;
          const season = asNumber(so["season"], 0);
          const maxEp = asNumber(so["maxEp"], 0);
          if (season <= 0 || maxEp <= 0) return null;
          const avail = Array.isArray(so["availableResolutions"])
            ? so["availableResolutions"].map((r) => asNumber(r, 0)).filter((r) => r > 0)
            : [];
          return { season, maxEp, availableResolutions: avail };
        })
        .filter((x): x is AxisSeasonInfo => Boolean(x))
        .sort((a, b) => a.season - b.season);

      const globalRes = Array.isArray(raw["globalResolutions"])
        ? raw["globalResolutions"].map((r) => asNumber(r, 0)).filter((r) => r > 0)
        : [];

      return {
        seasonCount: asNumber(raw["seasonCount"], seasons.length),
        totalEpisodes: asNumber(
          raw["totalEpisodes"],
          seasons.reduce((acc, s) => acc + s.maxEp, 0),
        ),
        globalResolutions: globalRes,
        seasons,
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.seasonsMs, staleTtlMs: 3 * 60 * 60_000 },
  );
}

export async function getAxisStream(params: {
  detailPath: string;
  type: "movie" | "tv";
  season?: number | undefined;
  episode?: number | undefined;
  forceRefresh?: boolean | undefined;
}): Promise<AxisStreamResponse> {
  const cleanPath = params.detailPath.trim();
  const season = params.type === "tv" ? Math.max(1, Math.floor(params.season ?? 1)) : undefined;
  const episode = params.type === "tv" ? Math.max(1, Math.floor(params.episode ?? 1)) : undefined;
  const cacheKey =
    params.type === "tv"
      ? `stream:tv:${cleanPath}:s${season}e${episode}`
      : `stream:movie:${cleanPath}`;

  if (params.forceRefresh) {
    axisStreamCache.invalidate(cacheKey);
  }

  const stream = await axisStreamCache.getOrLoad(
    cacheKey,
    async () => {
      const endpoint =
        params.type === "tv"
          ? `/api/tv/${encodeURIComponent(cleanPath)}?season=${season}&episode=${episode}`
          : `/api/movie/${encodeURIComponent(cleanPath)}`;
      const raw = await axisFetchJson<Record<string, unknown>>(endpoint, {
        retries: 1,
        timeoutMs: 5_000,
      });
      const qualities = (Array.isArray(raw["qualities"]) ? raw["qualities"] : [])
        .map(normalizeQuality)
        .filter((x): x is AxisQuality => Boolean(x));
      const bestFree = normalizeQuality(raw["best_free"]);
      const availSeasons = Array.isArray(raw["available_seasons"])
        ? raw["available_seasons"].map((n) => asNumber(n, 0)).filter((n) => n > 0)
        : undefined;

      return {
        title: asString(raw["title"]) || cleanPath,
        detailPath: asString(raw["detailPath"]) || cleanPath,
        ...(season !== undefined ? { season: asNumber(raw["season"], season) } : {}),
        ...(episode !== undefined ? { episode: asNumber(raw["episode"], episode) } : {}),
        ...(availSeasons ? { available_seasons: availSeasons } : {}),
        qualities,
        best_free: bestFree,
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.streamMs, staleTtlMs: AXIS_CACHE_TTLS.streamStaleMs },
  );

  // Never keep empty stream responses cached — recover immediately once upstream restores links.
  if (!pickPlayableQualities(stream).best) {
    axisStreamCache.invalidate(cacheKey);
  }
  return stream;
}

export async function getAxisCaptions(params: {
  detailPath: string;
  season?: number | undefined;
  episode?: number | undefined;
}): Promise<AxisCaptionsResponse> {
  const cleanPath = params.detailPath.trim();
  const isTv = params.season != null && params.episode != null;
  const cacheKey = isTv
    ? `captions:v1:${cleanPath}:s${params.season}e${params.episode}`
    : `captions:v1:${cleanPath}`;

  return axisCatalogCache.getOrLoad(
    cacheKey,
    async () => {
      const qs = isTv
        ? `?season=${Math.max(1, Math.floor(params.season!))}&episode=${Math.max(1, Math.floor(params.episode!))}`
        : "";
      const raw = await axisFetchJson<Record<string, unknown>>(
        `/api/captions/${encodeURIComponent(cleanPath)}${qs}`,
        { retries: 1 },
      );
      const list = Array.isArray(raw["captions"]) ? raw["captions"] : [];
      const captions: AxisCaptionTrack[] = [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || typeof item !== "object") continue;
        const c = item as Record<string, unknown>;
        const url = sanitizeAxisHttpUrl(c["url"]);
        if (!url) continue;
        const lan = asString(c["lan"]) || asString(c["lanName"]) || "und";
        const lanName = asString(c["lanName"]) || asString(c["lan"]) || `Subtitle ${i + 1}`;
        const isDefault =
          lan.toLowerCase() === "en" || lanName.toLowerCase() === "english";
        captions.push({
          id: asString(c["id"]) || `cap-${i}-${lan}`,
          lan,
          lanName,
          url,
          downloadUrl: sanitizeAxisHttpUrl(c["downloadUrl"]) || null,
          size: c["size"] != null ? asNumber(c["size"], 0) : null,
          delay: asNumber(c["delay"], 0),
          isDefault,
        });
      }

      // Ensure at most one default English track
      let foundDefault = false;
      for (const cap of captions) {
        if (cap.isDefault && !foundDefault) {
          foundDefault = true;
        } else if (cap.isDefault) {
          cap.isDefault = false;
        }
      }

      return {
        detailPath: asString(raw["detailPath"]) || cleanPath,
        ...(asString(raw["title"]) ? { title: asString(raw["title"]) } : {}),
        ...(isTv ? { season: params.season!, episode: params.episode! } : {}),
        captionCount: captions.length,
        captions,
      };
    },
    { ttlMs: AXIS_CACHE_TTLS.captionsMs, staleTtlMs: 60 * 60_000 },
  );
}

// ============================================================================
// Sports API endpoints
// ============================================================================

export async function getAxisSportsLeagues(): Promise<AxisSportsLeague[]> {
  return axisCatalogCache.getOrLoad(
    "sports:leagues:v1",
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>("/api/sports/leagues");
      const items = Array.isArray(raw["items"]) ? raw["items"] : [];
      return items
        .map((x) => {
          if (!x || typeof x !== "object") return null;
          const o = x as Record<string, unknown>;
          const id = asString(o["id"]);
          const name = asString(o["name"]);
          if (!id || !name) return null;
          return {
            id,
            name,
            ...(asString(o["localName"]) ? { localName: asString(o["localName"]) } : {}),
          };
        })
        .filter((x): x is AxisSportsLeague => Boolean(x));
    },
    { ttlMs: AXIS_CACHE_TTLS.sportsLeaguesMs, staleTtlMs: 3 * 60 * 60_000 },
  );
}

export async function getAxisSportsLiveAll(
  leagueIdOrParams?: string | { leagueId?: string | undefined; sport?: string | undefined },
): Promise<AxisSportsMatch[]> {
  const leagueId =
    typeof leagueIdOrParams === "string" ? leagueIdOrParams : leagueIdOrParams?.leagueId;
  const sport = typeof leagueIdOrParams === "string" ? undefined : leagueIdOrParams?.sport;
  const key = `sports:live:v1:${leagueId || "all"}:${sport || "all"}`;
  return axisCatalogCache.getOrLoad(
    key,
    async () => {
      const all: AxisSportsMatch[] = [];
      let cursor: string | null = null;
      let pages = 0;

      while (pages < 10) {
        pages++;
        const qs = new URLSearchParams({ limit: "50" });
        if (leagueId) qs.set("leagueId", leagueId);
        if (sport) qs.set("sport", sport);
        if (cursor) qs.set("cursor", cursor);
        const raw = await axisFetchJson<Record<string, unknown>>(`/api/sports/live?${qs.toString()}`);
        const batch = (Array.isArray(raw["items"]) ? raw["items"] : [])
          .map(normalizeSportsMatch)
          .filter((x): x is AxisSportsMatch => Boolean(x));
        all.push(...batch);
        const hasMore = raw["hasMore"] === true;
        const nextCursor = asString(raw["nextCursor"]) || null;
        if (!hasMore || !nextCursor) break;
        cursor = nextCursor;
      }

      return all.sort(
        (a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime(),
      );
    },
    { ttlMs: AXIS_CACHE_TTLS.sportsLiveMs, staleTtlMs: 3 * 60_000 },
  );
}

export async function getAxisSportsSchedule(params: {
  leagueId?: string | undefined;
  sport?: string | undefined;
  date?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
} = {}): Promise<AxisSportsMatch[]> {
  const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 60)));
  const qs = new URLSearchParams({ limit: String(limit) });
  if (params.leagueId) qs.set("leagueId", params.leagueId);
  if (params.sport) qs.set("sport", params.sport);
  if (params.date) qs.set("date", params.date);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.cursor) qs.set("cursor", params.cursor);
  const queryStr = qs.toString();

  return axisCatalogCache.getOrLoad(
    `sports:schedule:v1:${queryStr}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(`/api/sports/schedule?${queryStr}`);
      return (Array.isArray(raw["items"]) ? raw["items"] : [])
        .map(normalizeSportsMatch)
        .filter((x): x is AxisSportsMatch => Boolean(x));
    },
    { ttlMs: AXIS_CACHE_TTLS.sportsScheduleMs, staleTtlMs: 15 * 60_000 },
  );
}

export async function getAxisSportsMedia(params: {
  days?: number;
  limit?: number;
} = {}): Promise<AxisSportsMatch[]> {
  const days = Math.min(14, Math.max(1, Math.floor(params.days ?? 3)));
  const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 40)));
  const qs = new URLSearchParams({ days: String(days), limit: String(limit) }).toString();

  return axisCatalogCache.getOrLoad(
    `sports:media:v1:${qs}`,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(`/api/sports/media?${qs}`);
      return (Array.isArray(raw["items"]) ? raw["items"] : [])
        .map(normalizeSportsMatch)
        .filter((x): x is AxisSportsMatch => Boolean(x));
    },
    { ttlMs: AXIS_CACHE_TTLS.sportsMediaMs, staleTtlMs: 30 * 60_000 },
  );
}

export async function getAxisSportsEvent(
  matchId: string,
  options: { forceRefresh?: boolean | undefined; liveRefresh?: boolean | undefined } = {},
): Promise<AxisSportsMatch | null> {
  const cleanId = matchId.trim();
  const key = `sports:event:v1:${cleanId}`;
  if (options.forceRefresh) {
    axisStreamCache.invalidate(key);
  }
  const ttlMs = options.liveRefresh
    ? AXIS_CACHE_TTLS.sportsLiveStreamMs
    : AXIS_CACHE_TTLS.sportsEventMs;
  return axisStreamCache.getOrLoad(
    key,
    async () => {
      const raw = await axisFetchJson<Record<string, unknown>>(
        `/api/sports/events/${encodeURIComponent(cleanId)}`,
        { retries: 2 },
      );
      return normalizeSportsMatch(raw["item"] ?? raw);
    },
    { ttlMs, staleTtlMs: 0 },
  );
}

// ============================================================================
// Admin Diagnostics, Live Endpoint Probes & Cache Controls
// ============================================================================

export type AxisEndpointProbeResult = {
  id: string;
  label: string;
  endpoint: string;
  ok: boolean;
  status: number;
  latencyMs: number;
  summary: string;
  error?: string;
};

export type AxisAdminCacheStats = {
  catalog: ReturnType<ServerSwrCache["getStats"]>;
  stream: ReturnType<ServerSwrCache["getStats"]>;
  ttls: typeof AXIS_CACHE_TTLS;
};

export type AxisAdminDashboardData = {
  connection: {
    configured: boolean;
    reachable: boolean;
    authenticated: boolean;
    baseUrl: string;
    keySource: "YOCINEMA_AXIS_API_KEY" | "YOCINEMA_API_KEY" | "none";
    message: string;
    checkedAt: string;
    latencyMs: number | null;
  };
  counts: {
    originalsBanners: number;
    originalsSections: number;
    originalsItems: number;
    nollywoodBanners: number;
    nollywoodSections: number;
    nollywoodItems: number;
    sportsLeagues: number;
    sportsLiveMatches: number;
    genres: number;
    countries: number;
  };
  endpoints: AxisEndpointProbeResult[];
  cache: AxisAdminCacheStats;
  telemetry: AxisTelemetrySnapshot;
  allowedMediaHosts: string[];
};

export function getAxisCacheStats(): AxisAdminCacheStats {
  return {
    catalog: axisCatalogCache.getStats(),
    stream: axisStreamCache.getStats(),
    ttls: AXIS_CACHE_TTLS,
  };
}

export function getAxisTelemetrySnapshot(): AxisTelemetrySnapshot {
  const catalogStats = axisCatalogCache.getStats();
  return {
    totalRequests: axisTelemetry.totalRequests,
    failedRequests: axisTelemetry.failedRequests,
    dedupedRequests: axisTelemetry.dedupedRequests + catalogStats.deduped,
    lastSuccessAt: axisTelemetry.lastSuccessAt,
    lastErrorAt: axisTelemetry.lastErrorAt,
    lastLatencyMs: axisTelemetry.lastLatencyMs,
    avgLatencyMs:
      axisTelemetry.latencySamples > 0
        ? Math.round(axisTelemetry.totalLatencyMs / axisTelemetry.latencySamples)
        : null,
    lastCatalogLoadMs: axisTelemetry.lastCatalogLoadMs,
    avgCatalogLoadMs:
      axisTelemetry.catalogLoadSamples > 0
        ? Math.round(axisTelemetry.totalCatalogLoadMs / axisTelemetry.catalogLoadSamples)
        : null,
    cacheHitRate: catalogStats.hitRate,
    lastSyncDurationMs: axisTelemetry.lastSyncDurationMs,
    recentErrors: [...axisTelemetry.recentErrors],
  };
}

export function clearAxisCaches(): AxisAdminCacheStats {
  axisCatalogCache.clear();
  axisStreamCache.clear();
  return getAxisCacheStats();
}

async function runSingleAxisProbe<T>(
  id: string,
  label: string,
  endpoint: string,
  loader: () => Promise<T>,
  summarize: (data: T) => string,
): Promise<{ probe: AxisEndpointProbeResult; data: T | null }> {
  const startedAt = Date.now();
  try {
    const data = await loader();
    return {
      data,
      probe: {
        id,
        label,
        endpoint,
        ok: true,
        status: 200,
        latencyMs: Math.max(1, Date.now() - startedAt),
        summary: summarize(data),
      },
    };
  } catch (err) {
    const status =
      err instanceof YocinemaAxisError
        ? err.status
        : err && typeof err === "object" && "status" in err
          ? Number((err as { status: unknown }).status) || 500
          : 500;
    const message = err instanceof Error ? err.message : "Request failed";
    return {
      data: null,
      probe: {
        id,
        label,
        endpoint,
        ok: false,
        status,
        latencyMs: Math.max(1, Date.now() - startedAt),
        summary: "Unavailable",
        error: message,
      },
    };
  }
}

export async function getAxisAdminDashboard(
  options: { freshProbe?: boolean } = {},
): Promise<AxisAdminDashboardData> {
  const baseUrl = yocinemaAxisBaseUrl();
  const hasSportsKey = Boolean(getServerEnv("YOCINEMA_SPORTS_API_KEY")?.trim());
  const hasDedicatedKey = Boolean(getServerEnv("YOCINEMA_AXIS_API_KEY")?.trim());
  const hasSharedKey = Boolean(getServerEnv("YOCINEMA_API_KEY")?.trim());
  const keySource: AxisAdminDashboardData["connection"]["keySource"] = hasSportsKey
    ? "YOCINEMA_AXIS_API_KEY"
    : hasDedicatedKey
      ? "YOCINEMA_AXIS_API_KEY"
      : hasSharedKey
        ? "YOCINEMA_API_KEY"
        : "none";
  const configured = isYocinemaAxisConfigured();
  const checkedAt = new Date().toISOString();

  if (!configured) {
    return {
      connection: {
        configured: false,
        reachable: false,
        authenticated: false,
        baseUrl,
        keySource,
        message:
          "YOCINEMA_SPORTS_API_KEY, YOCINEMA_AXIS_API_KEY, or YOCINEMA_API_KEY is not configured in server secrets.",
        checkedAt,
        latencyMs: null,
      },
      counts: {
        originalsBanners: 0,
        originalsSections: 0,
        originalsItems: 0,
        nollywoodBanners: 0,
        nollywoodSections: 0,
        nollywoodItems: 0,
        sportsLeagues: 0,
        sportsLiveMatches: 0,
        genres: 0,
        countries: 0,
      },
      endpoints: [],
      cache: getAxisCacheStats(),
      telemetry: getAxisTelemetrySnapshot(),
      allowedMediaHosts: [...AXIS_ALLOWED_MEDIA_SUFFIXES],
    };
  }

  const fresh = Boolean(options.freshProbe);

  // When Non-Translated movie & TV feeds are disabled, probe ONLY the enabled Sports API endpoints
  if (!AXIS_NON_TRANSLATED_ENABLED) {
    const [leaguesProbe, sportsLiveProbe, scheduleProbe, mediaProbe] = await Promise.all([
      runSingleAxisProbe(
        "sports-leagues",
        "Sports Leagues",
        "/api/sports/leagues",
        async () => {
          if (fresh) {
            axisCatalogCache.invalidate("sports:leagues:v1");
          }
          return getAxisSportsLeagues();
        },
        (d) => `${d.length} leagues`,
      ),
      runSingleAxisProbe(
        "sports-live",
        "Live Sports Feed",
        "/api/sports/live",
        async () => {
          if (fresh) {
            axisCatalogCache.invalidate("sports:live:v1:all");
          }
          return getAxisSportsLiveAll();
        },
        (d) => `${d.length} live matches`,
      ),
      runSingleAxisProbe(
        "sports-schedule",
        "Upcoming Fixtures",
        "/api/sports/schedule",
        async () => {
          if (fresh) {
            axisCatalogCache.invalidatePrefix("sports:schedule:v1:");
          }
          return getAxisSportsSchedule({ limit: 40 });
        },
        (d) => `${d.length} scheduled matches`,
      ),
      runSingleAxisProbe(
        "sports-media",
        "Replays & Highlights",
        "/api/sports/media",
        async () => {
          if (fresh) {
            axisCatalogCache.invalidatePrefix("sports:media:v1:");
          }
          return getAxisSportsMedia({ days: 3, limit: 20 });
        },
        (d) => `${d.length} recent match clips`,
      ),
    ]);

    const endpoints = [
      leaguesProbe.probe,
      sportsLiveProbe.probe,
      scheduleProbe.probe,
      mediaProbe.probe,
    ];
    const succeeded = endpoints.filter((e) => e.ok);
    const authFailure = endpoints.find((e) => e.status === 401 || e.status === 403);
    const rateLimited = endpoints.find((e) => e.status === 429);
    const reachable = succeeded.length > 0 || Boolean(authFailure || rateLimited);
    const authenticated = succeeded.length > 0 && !authFailure;

    const avgLatency =
      succeeded.length > 0
        ? Math.round(succeeded.reduce((acc, e) => acc + e.latencyMs, 0) / succeeded.length)
        : null;

    let message = `Sports-only mode — ${succeeded.length}/${endpoints.length} YoCinema Sports endpoints healthy`;
    if (authFailure) {
      message = authFailure.error || `Authentication failed (HTTP ${authFailure.status})`;
    } else if (rateLimited) {
      message = rateLimited.error || "Daily API rate limit reached (HTTP 429)";
    } else if (succeeded.length === 0) {
      message = endpoints[0]?.error || "Unable to reach YoCinema Sports API.";
    }

    return {
      connection: {
        configured,
        reachable,
        authenticated,
        baseUrl,
        keySource,
        message,
        checkedAt,
        latencyMs: avgLatency,
      },
      counts: {
        originalsBanners: 0,
        originalsSections: 0,
        originalsItems: 0,
        nollywoodBanners: 0,
        nollywoodSections: 0,
        nollywoodItems: 0,
        sportsLeagues: leaguesProbe.data?.length ?? 0,
        sportsLiveMatches: sportsLiveProbe.data?.length ?? 0,
        genres: 0,
        countries: 0,
      },
      endpoints,
      cache: getAxisCacheStats(),
      telemetry: getAxisTelemetrySnapshot(),
      allowedMediaHosts: [...AXIS_ALLOWED_MEDIA_SUFFIXES],
    };
  }

  const [homeProbe, nigeriaProbe, filtersProbe, leaguesProbe, sportsLiveProbe] = await Promise.all([
    runSingleAxisProbe(
      "originals-home",
      "Originals / Non-Translated Home",
      "/api/home",
      async () => {
        if (fresh) {
          axisCatalogCache.invalidate("home:v1");
        }
        return getAxisHome();
      },
      (d) => `${d.banners.length} banners · ${d.sections.length} sections`,
    ),
    runSingleAxisProbe(
      "nollywood-browse",
      "Nollywood / Nigerian Cinema Feed",
      "/api/browse?country=Nigeria&sort=Hottest",
      async () => {
        if (fresh) {
          axisCatalogCache.invalidatePrefix("browse:v1:nigeria:");
        }
        const res = await browseAxis({
          country: "Nigeria",
          sort: "Hottest",
          page: 1,
          limit: 20,
          feedMode: "nigeria",
        });
        return {
          banners: res.results.filter((r) => Boolean(r.bannerImage || r.cover)).length,
          sections: 1,
          items: res.results.length,
        };
      },
      (d) => `${d.items} playable Nigerian titles on page 1`,
    ),
    runSingleAxisProbe(
      "browse-filters",
      "Browse Filters (Genres & Countries)",
      "/api/browse?filters=true",
      async () => {
        if (fresh) {
          axisCatalogCache.invalidate("filters:v1");
        }
        return getAxisFilters();
      },
      (d) => `${d.genres.length} genres · ${d.countries.length} countries`,
    ),
    runSingleAxisProbe(
      "sports-leagues",
      "Sports Leagues",
      "/api/sports/leagues",
      async () => {
        if (fresh) {
          axisCatalogCache.invalidate("sports:leagues:v1");
        }
        return getAxisSportsLeagues();
      },
      (d) => `${d.length} leagues`,
    ),
    runSingleAxisProbe(
      "sports-live",
      "Live Sports Feed",
      "/api/sports/live",
      async () => {
        if (fresh) {
          axisCatalogCache.invalidate("sports:live:v1:all");
        }
        return getAxisSportsLiveAll();
      },
      (d) => `${d.length} live matches`,
    ),
  ]);

  const endpoints = [
    homeProbe.probe,
    nigeriaProbe.probe,
    filtersProbe.probe,
    leaguesProbe.probe,
    sportsLiveProbe.probe,
  ];
  const succeeded = endpoints.filter((e) => e.ok);
  const authFailure = endpoints.find((e) => e.status === 401 || e.status === 403);
  const rateLimited = endpoints.find((e) => e.status === 429);
  const reachable = succeeded.length > 0 || Boolean(authFailure || rateLimited);
  const authenticated = succeeded.length > 0 && !authFailure;

  const avgLatency =
    succeeded.length > 0
      ? Math.round(succeeded.reduce((acc, e) => acc + e.latencyMs, 0) / succeeded.length)
      : null;

  let message = `Connected — ${succeeded.length}/${endpoints.length} endpoints healthy`;
  if (authFailure) {
    message = authFailure.error || `Authentication failed (HTTP ${authFailure.status})`;
  } else if (rateLimited) {
    message = rateLimited.error || "Daily API rate limit reached (HTTP 429)";
  } else if (succeeded.length === 0) {
    message = endpoints[0]?.error || "Unable to reach YoCinema Non-Translated API.";
  }

  const originalsItems = (homeProbe.data?.sections ?? []).reduce(
    (sum, s) => sum + (Array.isArray(s.items) ? s.items.length : 0),
    0,
  );

  return {
    connection: {
      configured,
      reachable,
      authenticated,
      baseUrl,
      keySource,
      message,
      checkedAt,
      latencyMs: avgLatency,
    },
    counts: {
      originalsBanners: homeProbe.data?.banners.length ?? 0,
      originalsSections: homeProbe.data?.sections.length ?? 0,
      originalsItems,
      nollywoodBanners: nigeriaProbe.data?.banners ?? 0,
      nollywoodSections: nigeriaProbe.data?.sections ?? 0,
      nollywoodItems: nigeriaProbe.data?.items ?? 0,
      sportsLeagues: leaguesProbe.data?.length ?? 0,
      sportsLiveMatches: sportsLiveProbe.data?.length ?? 0,
      genres: filtersProbe.data?.genres.length ?? 0,
      countries: filtersProbe.data?.countries.length ?? 0,
    },
    endpoints,
    cache: getAxisCacheStats(),
    telemetry: getAxisTelemetrySnapshot(),
    allowedMediaHosts: [...AXIS_ALLOWED_MEDIA_SUFFIXES],
  };
}
