// Server-only Scrp HD (ScraperAPI / ScreenScape API) Multi-Provider Gateway.
//
// Responsibilities:
// 1. Holds SCRAPERAPI_KEY & SCRAPERAPI_BASE_URL exclusively on the server (never exposed to clients).
// 2. Exposes ONLY allowlisted non-adult Movie/TV providers from the documentation:
//    - Direct TMDB stream extraction: `castel` (/api/castel?tmdb=&type=&season=&episode=)
//    - Catalog + stream providers: `netmirror`, `4khdhub`, `uhdmovies`, `mod`, `drive`,
//      `movies4u`, `hdhub4u`, `zeefliz`, `vega`, `zinkmovies`, `kmmovies`
//    - Secondary host extractors: `gadget`, `tech`, `modpro`, `mdrive`, `m4ulinks`,
//      `nextdrive`, `zinkcloud`, `magiclinks`, `hubcloud`, `gdflix`
//    (Adult `/api/adult/*` routes and limited YouTube downloader routes are strictly blocked.)
// 3. Normalizes every provider response into the unified MovieStream Scrp HD schema.
// 4. Enforces SSRF protection (public HTTPS base URL, private/loopback IP blocking on all URLs),
//    headers-only upstream timeouts (Cloudflare Workers compatible, zero global timers/I/O),
//    bounded JSON response parsing, and MovieStream auth/subscription/preview enforcement.

import { getRemainingPreviewSeconds, verifyActiveSubscription } from "./access.server";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv, sanitizeServerError } from "./env.server";
import { ensureRiveStreamSchema, parsePositiveInt } from "./rivestream.server";

export const SCRPHD_PROVIDER_NAME = "scrphd" as const;
export const SCRPHD_DEFAULT_BASE_URL = "https://screenscapeapi.dev" as const;

export const SCRPHD_CATALOG_PROVIDERS = [
  { id: "netmirror", label: "NetMirror", supportsDirectStream: true, supportsPagination: false },
  { id: "4khdhub", label: "4kHDHub", supportsDirectStream: true, supportsPagination: true },
  { id: "uhdmovies", label: "UHDMovies", supportsDirectStream: true, supportsPagination: true },
  { id: "mod", label: "MoviesMod", supportsDirectStream: true, supportsPagination: true },
  { id: "drive", label: "Drive HD", supportsDirectStream: true, supportsPagination: true },
  { id: "movies4u", label: "Movies4u", supportsDirectStream: true, supportsPagination: true },
  { id: "hdhub4u", label: "HDHub4U", supportsDirectStream: false, supportsPagination: true },
  { id: "zeefliz", label: "Zeefliz", supportsDirectStream: true, supportsPagination: true },
  { id: "vega", label: "Vega Movies", supportsDirectStream: true, supportsPagination: true },
  { id: "zinkmovies", label: "ZinkMovies", supportsDirectStream: true, supportsPagination: true },
  { id: "kmmovies", label: "KMMovies", supportsDirectStream: true, supportsPagination: true },
] as const;

export type ScrpHdCatalogProviderId = (typeof SCRPHD_CATALOG_PROVIDERS)[number]["id"];
export type ScrpHdProviderId = ScrpHdCatalogProviderId | "castel";

const ALLOWED_CATALOG_PROVIDER_SET = new Set<string>(SCRPHD_CATALOG_PROVIDERS.map((p) => p.id));

export type ScrpHdStreamFormat = "hls" | "dash" | "mp4" | "unknown";

export type ScrpHdNormalizedSource = {
  label: string;
  url: string;
  format: ScrpHdStreamFormat;
  quality?: string | null;
  size?: string | null;
  server?: string | null;
  extractorType?: string | null;
  playableInBrowser: boolean;
  expiresAt: string | null;
  requiresSameIp: boolean;
};

export type ScrpHdNormalizedSubtitle = {
  label: string;
  url: string;
  lang?: string;
};

export type ScrpHdNormalizedEpisode = {
  id: string;
  title: string;
  url?: string | null;
  season?: number | null;
  episode?: number | null;
  links?: ScrpHdNormalizedSource[];
};

export type ScrpHdNormalizedItem = {
  provider: ScrpHdProviderId;
  contentType: "movie" | "series" | "episode" | "anime";
  providerId: string;
  title: string;
  posterUrl: string | null;
  detailUrl: string | null;
  year: string | null;
  season?: string | null;
  category?: string | null;
  formats: string[];
};

export type ScrpHdNormalizedDetails = {
  provider: ScrpHdProviderId;
  contentType: "movie" | "series" | "episode" | "anime";
  providerId: string;
  title: string;
  posterUrl: string | null;
  detailUrl: string | null;
  year: string | null;
  description: string | null;
  genres: string[];
  seasons: Array<{ id: string; label: string; link: string }>;
  episodes: ScrpHdNormalizedEpisode[];
  sources: ScrpHdNormalizedSource[];
  subtitles: ScrpHdNormalizedSubtitle[];
};

export type ScrpHdProviderConfig = {
  providerName: "scrphd";
  enabled: boolean;
  movieEnabled: boolean;
  tvEnabled: boolean;
  downloadsEnabled: boolean;
  baseUrl: string;
  apiKeyConfigured: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
};

export type ScrpHdPublicConfig = {
  provider: "scrphd";
  label: "Scrp HD";
  enabled: boolean;
  movieEnabled: boolean;
  tvEnabled: boolean;
  downloadsEnabled: boolean;
  apiKeyConfigured: boolean;
  defaultCatalogProvider: ScrpHdCatalogProviderId;
  providers: typeof SCRPHD_CATALOG_PROVIDERS;
};

export type ScrpHdCatalogResult =
  | {
      success: true;
      provider: ScrpHdCatalogProviderId;
      mode: "home" | "search";
      page: number;
      query?: string;
      items: ScrpHdNormalizedItem[];
      hasNextPage: boolean;
      latencyMs: number;
      cached: boolean;
    }
  | {
      success: false;
      provider: string;
      code:
        | "PROVIDER_DISABLED"
        | "NOT_CONFIGURED"
        | "INVALID_PROVIDER"
        | "VALIDATION_ERROR"
        | "UPSTREAM_ERROR"
        | "TIMEOUT";
      error: string;
      status: number;
      latencyMs?: number;
    };

export type ScrpHdDetailsResult =
  | {
      success: true;
      details: ScrpHdNormalizedDetails;
      latencyMs: number;
      cached: boolean;
    }
  | {
      success: false;
      code:
        | "PROVIDER_DISABLED"
        | "NOT_CONFIGURED"
        | "INVALID_PROVIDER"
        | "VALIDATION_ERROR"
        | "UPSTREAM_ERROR"
        | "TIMEOUT";
      error: string;
      status: number;
    };

export type ScrpHdAuthorizedPlaybackResult =
  | {
      success: true;
      provider: "scrphd";
      sourceProvider: ScrpHdProviderId;
      title?: string | null;
      primaryUrl: string | null;
      format: ScrpHdStreamFormat;
      sources: ScrpHdNormalizedSource[];
      subtitles: ScrpHdNormalizedSubtitle[];
      previewRemaining: number | null;
      isPremium: boolean;
      latencyMs: number;
      cached: boolean;
    }
  | {
      success: false;
      provider: "scrphd";
      code:
        | "UNAUTHORIZED"
        | "PROVIDER_DISABLED"
        | "CONTENT_TYPE_DISABLED"
        | "NOT_CONFIGURED"
        | "INVALID_PROVIDER"
        | "VALIDATION_ERROR"
        | "PREVIEW_USED"
        | "PROMO_EXPIRED"
        | "NO_STREAM_FOUND"
        | "UPSTREAM_ERROR"
        | "TIMEOUT";
      error: string;
      status: number;
      previewRemaining?: number;
    };

const UPSTREAM_HEADER_TIMEOUT_MS = 12_000;
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap to protect Worker RAM
const CONFIG_CACHE_TTL_MS = 15_000;
const CATALOG_CACHE_TTL_MS = 90_000;
const DETAILS_CACHE_TTL_MS = 180_000;
const CACHE_MAX_ENTRIES = 120;

let cachedConfig: { value: ScrpHdProviderConfig; expiresAt: number } | null = null;
let fallbackInMemoryConfig: ScrpHdProviderConfig | null = null;

const catalogCache = new Map<string, { value: ScrpHdCatalogResult; expiresAt: number }>();
const detailsCache = new Map<string, { value: ScrpHdDetailsResult; expiresAt: number }>();

function isDisallowedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || !h.includes(".")) return true;
  if (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".localhost") ||
    h.endsWith(".home.arpa")
  ) {
    return true;
  }
  // Block raw IPv4 private/loopback/link-local/metadata ranges & IPv6 literals
  if (h.includes(":")) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split(".").map((n) => Number(n));
    const [a = 0, b = 0] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return true; // Reject direct raw IP literals for gateway/base origins
  }
  return false;
}

/**
 * Strictly validates an admin-configured or env-provided Scrp HD API base URL.
 * Accepts public `https://<hostname>` only; rejects loopback, private IPs, credentials, and paths.
 */
export function validateScrpHdBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 255) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https:\/\//i.test(trimmed)) {
    return null;
  }
  const candidate = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (parsed.search || parsed.hash) return null;
    if (isDisallowedHostname(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Validates an external content/media URL returned by or passed to Scrp HD adapters.
 * Blocks `javascript:`, `data:`, credentials, and private/loopback/metadata hosts.
 */
export function sanitizePublicExternalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host === "::1" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".localhost") ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("169.254.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host === "0.0.0.0"
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Normalizes a catalog provider identifier against the strict non-adult allowlist.
 * Explicitly rejects all adult (`/api/adult/*`) and YouTube downloader endpoints.
 */
export function normalizeScrpHdCatalogProvider(raw: unknown): ScrpHdCatalogProviderId | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.includes("adult") || normalized.includes("youtube")) return null;
  if (ALLOWED_CATALOG_PROVIDER_SET.has(normalized)) {
    return normalized as ScrpHdCatalogProviderId;
  }
  return null;
}

export function detectStreamFormat(rawUrl: string, hintType?: string | null): ScrpHdStreamFormat {
  const hint = (hintType ?? "").toLowerCase();
  const lower = rawUrl.toLowerCase();
  if (
    hint.includes("hls") ||
    hint.includes("m3u8") ||
    hint.includes("mpegurl") ||
    /\.m3u8($|\?|&)/i.test(lower)
  ) {
    return "hls";
  }
  if (hint.includes("dash") || hint.includes("mpd") || /\.mpd($|\?|&)/i.test(lower)) {
    return "dash";
  }
  if (
    hint.includes("mp4") ||
    hint.includes("mkv") ||
    hint.includes("webm") ||
    /\.(mp4|m4v|webm|mov)($|\?|&)/i.test(lower)
  ) {
    return "mp4";
  }
  return "unknown";
}

function isLikelyBrowserPlayableUrl(url: string, format: ScrpHdStreamFormat, serverHint?: string | null): boolean {
  if (format === "hls" || format === "mp4") return true;
  const lower = url.toLowerCase();
  const hint = (serverHint ?? "").toLowerCase();
  if (
    lower.includes("workers.dev") ||
    lower.includes("r2.dev") ||
    lower.includes("googleusercontent.com") ||
    lower.includes("pixeldrain.com/api/file/") ||
    lower.includes("cdn") ||
    hint.includes("direct") ||
    hint.includes("cf worker") ||
    hint.includes("instant") ||
    hint.includes("stream")
  ) {
    return !/\.(zip|rar|7z|html?)($|\?)/i.test(lower);
  }
  return false;
}

function inferExtractorKindFromUrl(url: string): string | null {
  const lower = url.toLowerCase();
  if (lower.includes("gadgetsweb")) return "gadget";
  if (lower.includes("tech.unblockedgames.world") || lower.includes("?sid=")) return "tech";
  if (lower.includes("modpro")) return "modpro";
  if (lower.includes("hubcloud")) return "hubcloud";
  if (lower.includes("gdflix")) return "gdflix";
  if (lower.includes("mdrive") || lower.includes("moviesdrive")) return "mdrive";
  if (lower.includes("m4ulinks")) return "m4ulinks";
  if (lower.includes("nextdrive") || lower.includes("vcloud")) return "nextdrive";
  if (lower.includes("zinkcloud")) return "zinkcloud";
  if (lower.includes("magic")) return "magiclinks";
  return null;
}

export function resolveSafeScrpHdBaseUrl(
  rawOverride?: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromOverride = validateScrpHdBaseUrl(rawOverride);
  if (fromOverride) return fromOverride;
  const fromEnv = validateScrpHdBaseUrl(getServerEnv("SCRAPERAPI_BASE_URL", env));
  if (fromEnv) return fromEnv;
  return SCRPHD_DEFAULT_BASE_URL;
}

export function getScrpHdApiKey(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return getServerEnv("SCRAPERAPI_KEY", env) ?? null;
}

function defaultScrpHdConfig(
  env: Record<string, string | undefined> = process.env,
): ScrpHdProviderConfig {
  const now = new Date().toISOString();
  return {
    providerName: SCRPHD_PROVIDER_NAME,
    enabled: true,
    movieEnabled: true,
    tvEnabled: true,
    downloadsEnabled: true,
    baseUrl: resolveSafeScrpHdBaseUrl(null, env),
    apiKeyConfigured: Boolean(getScrpHdApiKey(env)),
    createdAt: now,
    updatedAt: now,
    updatedBy: null,
  };
}

export function toPublicScrpHdConfig(cfg: ScrpHdProviderConfig): ScrpHdPublicConfig {
  return {
    provider: SCRPHD_PROVIDER_NAME,
    label: "Scrp HD",
    enabled: cfg.enabled,
    movieEnabled: cfg.movieEnabled,
    tvEnabled: cfg.tvEnabled,
    downloadsEnabled: cfg.downloadsEnabled,
    apiKeyConfigured: cfg.apiKeyConfigured,
    defaultCatalogProvider: "netmirror",
    providers: SCRPHD_CATALOG_PROVIDERS,
  };
}

export function clearScrpHdConfigCache(): void {
  cachedConfig = null;
}

export function resetScrpHdStateForTests(): void {
  cachedConfig = null;
  fallbackInMemoryConfig = null;
  catalogCache.clear();
  detailsCache.clear();
}

export async function getScrpHdConfig(options?: {
  bypassCache?: boolean;
}): Promise<ScrpHdProviderConfig> {
  const now = Date.now();
  const apiKeyConfigured = Boolean(getScrpHdApiKey());
  if (!options?.bypassCache && cachedConfig && cachedConfig.expiresAt > now) {
    return { ...cachedConfig.value, apiKeyConfigured };
  }

  const fallback = fallbackInMemoryConfig
    ? { ...fallbackInMemoryConfig, apiKeyConfigured }
    : defaultScrpHdConfig();

  if (!getResolvedDatabaseUrl()) {
    cachedConfig = { value: fallback, expiresAt: now + CONFIG_CACHE_TTL_MS };
    return fallback;
  }

  try {
    await ensureRiveStreamSchema();
    const res = await executeDatabaseSql(
      `SELECT provider_name, enabled, movie_enabled, tv_enabled, downloads_enabled, base_url,
              updated_by, created_at, updated_at
       FROM public.playback_provider_settings
       WHERE provider_name = $1
       LIMIT 1`,
      [SCRPHD_PROVIDER_NAME],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      await executeDatabaseSql(
        `INSERT INTO public.playback_provider_settings (
           provider_name, enabled, default_mode, supported_content_types,
           movie_enabled, tv_enabled, downloads_enabled, base_url
         )
         VALUES ($1, true, 'standard', ARRAY['movie', 'tv']::text[], true, true, true, $2)
         ON CONFLICT (provider_name) DO NOTHING`,
        [SCRPHD_PROVIDER_NAME, fallback.baseUrl],
      );
      cachedConfig = { value: fallback, expiresAt: now + CONFIG_CACHE_TTL_MS };
      return fallback;
    }

    const cfg: ScrpHdProviderConfig = {
      providerName: SCRPHD_PROVIDER_NAME,
      enabled: Boolean(row["enabled"]),
      movieEnabled: Boolean(row["movie_enabled"]),
      tvEnabled: Boolean(row["tv_enabled"]),
      downloadsEnabled: Boolean(row["downloads_enabled"]),
      baseUrl: resolveSafeScrpHdBaseUrl(
        typeof row["base_url"] === "string" ? row["base_url"] : null,
      ),
      apiKeyConfigured,
      createdAt:
        row["created_at"] instanceof Date
          ? row["created_at"].toISOString()
          : String(row["created_at"] ?? fallback.createdAt),
      updatedAt:
        row["updated_at"] instanceof Date
          ? row["updated_at"].toISOString()
          : String(row["updated_at"] ?? fallback.updatedAt),
      updatedBy: typeof row["updated_by"] === "string" ? row["updated_by"] : null,
    };

    fallbackInMemoryConfig = cfg;
    cachedConfig = { value: cfg, expiresAt: now + CONFIG_CACHE_TTL_MS };
    return cfg;
  } catch {
    cachedConfig = { value: fallback, expiresAt: now + 5_000 };
    return fallback;
  }
}

export async function updateScrpHdConfig(input: {
  enabled?: boolean;
  movieEnabled?: boolean;
  tvEnabled?: boolean;
  downloadsEnabled?: boolean;
  baseUrl?: string | null;
  updatedBy?: string | null;
}): Promise<ScrpHdProviderConfig> {
  const current = await getScrpHdConfig({ bypassCache: true });

  let nextBaseUrl = current.baseUrl;
  if (input.baseUrl !== undefined) {
    if (input.baseUrl === null || input.baseUrl.trim() === "") {
      nextBaseUrl = resolveSafeScrpHdBaseUrl(null);
    } else {
      const validated = validateScrpHdBaseUrl(input.baseUrl);
      if (!validated) {
        throw new Error(
          "Base URL must be a valid public HTTPS origin (for example https://screenscapeapi.dev).",
        );
      }
      nextBaseUrl = validated;
    }
  }

  const next: ScrpHdProviderConfig = {
    providerName: SCRPHD_PROVIDER_NAME,
    enabled: input.enabled ?? current.enabled,
    movieEnabled: input.movieEnabled ?? current.movieEnabled,
    tvEnabled: input.tvEnabled ?? current.tvEnabled,
    downloadsEnabled: input.downloadsEnabled ?? current.downloadsEnabled,
    baseUrl: nextBaseUrl,
    apiKeyConfigured: Boolean(getScrpHdApiKey()),
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString(),
    updatedBy: input.updatedBy ?? current.updatedBy,
  };

  fallbackInMemoryConfig = next;
  cachedConfig = { value: next, expiresAt: Date.now() + CONFIG_CACHE_TTL_MS };
  catalogCache.clear();
  detailsCache.clear();

  if (getResolvedDatabaseUrl()) {
    await ensureRiveStreamSchema();
    await executeDatabaseSql(
      `INSERT INTO public.playback_provider_settings (
         provider_name, enabled, default_mode, supported_content_types,
         movie_enabled, tv_enabled, downloads_enabled, base_url, updated_by, updated_at
       )
       VALUES ($1, $2, 'standard', ARRAY['movie', 'tv']::text[], $3, $4, $5, $6, $7, now())
       ON CONFLICT (provider_name) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         movie_enabled = EXCLUDED.movie_enabled,
         tv_enabled = EXCLUDED.tv_enabled,
         downloads_enabled = EXCLUDED.downloads_enabled,
         base_url = EXCLUDED.base_url,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [
        SCRPHD_PROVIDER_NAME,
        next.enabled,
        next.movieEnabled,
        next.tvEnabled,
        next.downloadsEnabled,
        next.baseUrl,
        next.updatedBy,
      ],
    );
  }

  return next;
}

/**
 * Headers-only timeout fetch to the trusted Scrp HD upstream API.
 * Sends `x-api-key` exclusively on the server and never forwards credentials to callers.
 */
async function fetchScrpHdJson(
  routePath: string,
  params: Record<string, string | number | undefined>,
  options?: { baseUrl?: string; apiKey?: string | null; timeoutMs?: number },
): Promise<
  | { ok: true; status: number; data: unknown; latencyMs: number }
  | { ok: false; status: number; code: "NOT_CONFIGURED" | "TIMEOUT" | "UPSTREAM_ERROR"; error: string; latencyMs: number }
> {
  const startedAt = Date.now();
  const baseUrl = resolveSafeScrpHdBaseUrl(options?.baseUrl);
  const apiKey = options?.apiKey !== undefined ? options.apiKey : getScrpHdApiKey();

  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: "NOT_CONFIGURED",
      error: "Scrp HD API key (SCRAPERAPI_KEY) is not configured on the server yet.",
      latencyMs: Date.now() - startedAt,
    };
  }

  const cleanPath = routePath.startsWith("/api/") ? routePath : `/api/${routePath.replace(/^\/+/, "")}`;
  // Never allow adult or youtube downloader routes to be requested through this gateway
  if (/^\/api\/(adult|youtubes)\b/i.test(cleanPath)) {
    return {
      ok: false,
      status: 400,
      code: "UPSTREAM_ERROR",
      error: "Unsupported Scrp HD endpoint.",
      latencyMs: Date.now() - startedAt,
    };
  }

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      qs.set(k, String(v));
    }
  }
  const targetUrl = `${baseUrl}${cleanPath}${qs.toString() ? `?${qs.toString()}` : ""}`;

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);

    const latencyMs = Date.now() - startedAt;
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_JSON_RESPONSE_BYTES) {
      return {
        ok: false,
        status: 502,
        code: "UPSTREAM_ERROR",
        error: "Scrp HD provider returned an unexpectedly large response.",
        latencyMs,
      };
    }

    const rawText = await res.text();
    if (rawText.length > MAX_JSON_RESPONSE_BYTES) {
      return {
        ok: false,
        status: 502,
        code: "UPSTREAM_ERROR",
        error: "Scrp HD provider response exceeded size limit.",
        latencyMs,
      };
    }

    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      return {
        ok: false,
        status: res.ok ? 502 : res.status,
        code: "UPSTREAM_ERROR",
        error: res.ok
          ? "Scrp HD provider returned invalid JSON."
          : `Scrp HD provider returned HTTP ${res.status}.`,
        latencyMs,
      };
    }

    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as Record<string, unknown>)["error"] === "string"
          ? sanitizeServerError((parsed as Record<string, unknown>)["error"])
          : `Scrp HD provider request failed with HTTP ${res.status}.`;
      return {
        ok: false,
        status: res.status === 401 || res.status === 403 ? 502 : res.status,
        code: "UPSTREAM_ERROR",
        error: msg,
        latencyMs,
      };
    }

    return { ok: true, status: res.status, data: parsed, latencyMs };
  } catch (err) {
    clearTimeout(timer);
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      code: isAbort ? "TIMEOUT" : "UPSTREAM_ERROR",
      error: isAbort
        ? "Scrp HD provider timed out while responding."
        : sanitizeServerError(err, "Unable to reach Scrp HD provider."),
      latencyMs,
    };
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return null;
}

function extractArrayFromPayload(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const rec = asRecord(payload);
  if (!rec) return [];

  for (const key of ["items", "results", "movies", "searchResults", "posts", "list", "slider", "trending"]) {
    const val = rec[key];
    if (Array.isArray(val)) return val;
  }

  const data = rec["data"];
  if (Array.isArray(data)) return data;
  const dataRec = asRecord(data);
  if (dataRec) {
    for (const key of ["items", "results", "movies", "searchResults", "posts", "list", "trending", "slider"]) {
      const val = dataRec[key];
      if (Array.isArray(val)) return val;
      const nested = asRecord(val);
      if (nested) {
        for (const nk of ["searchResult", "results", "items", "movies"]) {
          if (Array.isArray(nested[nk])) return nested[nk] as unknown[];
        }
      }
    }
  }
  return [];
}

function inferContentTypeFromMeta(title: string, season?: string | null, category?: string | null): "movie" | "series" {
  const combined = `${title} ${season ?? ""} ${category ?? ""}`.toLowerCase();
  if (/\b(season\s*\d+|s\d{1,2}e\d{1,2}|series|tv\s*show|episodes?|complete\s*s\d+)\b/i.test(combined)) {
    return "series";
  }
  return "movie";
}

/**
 * Normalizes any documented Scrp HD provider homepage/search response into MovieStream catalog items.
 */
export function normalizeScrpHdCatalogPayload(
  provider: ScrpHdCatalogProviderId,
  payload: unknown,
): { items: ScrpHdNormalizedItem[]; hasNextPage: boolean } {
  const rawList = extractArrayFromPayload(payload);
  const seen = new Set<string>();
  const items: ScrpHdNormalizedItem[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const row = asRecord(rawList[i]);
    if (!row) continue;

    const title = pickString(row, ["title", "name", "t", "movieTitle", "imageAlt"]);
    if (!title) continue;

    const rawDetailUrl = pickString(row, ["url", "postUrl", "link", "href"]);
    const detailUrl = rawDetailUrl ? sanitizePublicExternalUrl(rawDetailUrl) : null;
    const rawId = pickString(row, ["id", "slug", "postId"]) ?? detailUrl ?? `${provider}-${i}-${title.slice(0, 24)}`;
    if (seen.has(rawId)) continue;
    seen.add(rawId);

    const rawPoster = pickString(row, ["imageUrl", "image", "poster", "posterUrl", "thumb", "thumbnail"]);
    const posterUrl = rawPoster ? sanitizePublicExternalUrl(rawPoster) : null;
    const year = pickString(row, ["year", "releaseYear", "releaseDate"]);
    const season = pickString(row, ["season"]);
    const category = pickString(row, ["category"]);

    const rawFormats = row["formats"];
    const formats = Array.isArray(rawFormats)
      ? rawFormats.filter((f): f is string => typeof f === "string" && f.trim().length > 0).slice(0, 6)
      : [];

    items.push({
      provider,
      contentType: inferContentTypeFromMeta(title, season, category),
      providerId: rawId,
      title,
      posterUrl,
      detailUrl,
      year,
      season,
      category,
      formats,
    });
  }

  const rec = asRecord(payload);
  const dataRec = asRecord(rec?.["data"]);
  const explicitNext =
    typeof rec?.["hasNextPage"] === "boolean"
      ? (rec["hasNextPage"] as boolean)
      : typeof dataRec?.["hasNextPage"] === "boolean"
        ? (dataRec["hasNextPage"] as boolean)
        : items.length >= 8;

  return { items, hasNextPage: explicitNext };
}

function normalizeSourceEntry(
  rawUrl: string,
  meta: { label?: string | null; quality?: string | null; size?: string | null; server?: string | null; type?: string | null },
): ScrpHdNormalizedSource | null {
  const safeUrl = sanitizePublicExternalUrl(rawUrl);
  if (!safeUrl) return null;
  const format = detectStreamFormat(safeUrl, meta.type);
  const extractorType = inferExtractorKindFromUrl(safeUrl);
  const label =
    meta.label?.trim() ||
    [meta.server, meta.quality, meta.size].filter(Boolean).join(" · ") ||
    "HD Stream";

  return {
    label,
    url: safeUrl,
    format,
    quality: meta.quality ?? null,
    size: meta.size ?? null,
    server: meta.server ?? null,
    extractorType,
    playableInBrowser: !extractorType && isLikelyBrowserPlayableUrl(safeUrl, format, meta.server),
    expiresAt: null,
    requiresSameIp: false,
  };
}

/**
 * Normalizes any documented Scrp HD provider details payload into the unified schema.
 */
export function normalizeScrpHdDetailsPayload(
  provider: ScrpHdProviderId,
  payload: unknown,
  fallback: { providerId: string; detailUrl?: string | null; title?: string | null },
): ScrpHdNormalizedDetails {
  const top = asRecord(payload) ?? {};
  const inner = asRecord(top["data"]) ?? top;

  const title =
    pickString(inner, ["title", "name", "movieTitle"]) ??
    fallback.title ??
    "Untitled";
  const rawPoster = pickString(inner, ["imageUrl", "image", "poster", "posterUrl"]);
  const posterUrl = rawPoster ? sanitizePublicExternalUrl(rawPoster) : null;
  const year = pickString(inner, ["year", "releaseDate", "releaseYear"]);
  const description = pickString(inner, ["description", "desc", "plot", "synopsis", "storyline"]);

  const rawGenres = inner["genres"] ?? inner["genre"];
  const genres = Array.isArray(rawGenres)
    ? rawGenres.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : typeof rawGenres === "string"
      ? rawGenres.split(/[,|]/).map((s) => s.trim()).filter(Boolean)
      : [];

  const seasons: Array<{ id: string; label: string; link: string }> = [];
  const rawSeasons = inner["season"] ?? inner["seasons"];
  if (Array.isArray(rawSeasons)) {
    for (let i = 0; i < rawSeasons.length; i++) {
      const s = asRecord(rawSeasons[i]);
      if (!s) continue;
      const sid = pickString(s, ["id", "seasonId", "s"]);
      const label = pickString(s, ["title", "name", "s"]) ?? `Season ${i + 1}`;
      if (sid) {
        seasons.push({
          id: sid,
          label: /^\d+$/.test(label) ? `Season ${label}` : label,
          link: `${sid}|${fallback.providerId}`,
        });
      }
    }
  }

  const episodes: ScrpHdNormalizedEpisode[] = [];
  const rawEpisodes = inner["episodes"] ?? inner["episodeLinks"] ?? inner["ep"];
  if (Array.isArray(rawEpisodes)) {
    for (let i = 0; i < rawEpisodes.length; i++) {
      const ep = asRecord(rawEpisodes[i]);
      if (!ep) continue;
      const epTitle = pickString(ep, ["title", "episode", "name", "t"]) ?? `Episode ${i + 1}`;
      const epUrlRaw = pickString(ep, ["url", "link", "episodeLink"]);
      const epId = pickString(ep, ["id", "epId", "link"]) ?? epUrlRaw ?? `ep-${i + 1}`;
      const epLinks: ScrpHdNormalizedSource[] = [];
      if (Array.isArray(ep["links"])) {
        for (const l of ep["links"]) {
          const lrec = asRecord(l);
          const lurl = lrec ? pickString(lrec, ["url", "link", "file"]) : null;
          if (!lurl) continue;
          const norm = normalizeSourceEntry(lurl, {
            label: lrec ? pickString(lrec, ["label", "title", "quality"]) : null,
            quality: lrec ? pickString(lrec, ["quality"]) : null,
            size: lrec ? pickString(lrec, ["size", "fileSize"]) : null,
            server: lrec ? pickString(lrec, ["server", "name"]) : null,
            type: lrec ? pickString(lrec, ["type", "format"]) : null,
          });
          if (norm) epLinks.push(norm);
        }
      }
      episodes.push({
        id: epId,
        title: epTitle,
        url: epUrlRaw ? sanitizePublicExternalUrl(epUrlRaw) ?? epUrlRaw : null,
        links: epLinks.length > 0 ? epLinks : undefined,
      });
    }
  }

  const sources: ScrpHdNormalizedSource[] = [];
  const seenUrls = new Set<string>();
  const addSource = (entry: ScrpHdNormalizedSource | null) => {
    if (!entry || seenUrls.has(entry.url)) return;
    seenUrls.add(entry.url);
    sources.push(entry);
  };

  for (const arrayKey of ["downloadLinks", "links", "streams", "sources", "servers", "serverLinks", "techLinks"]) {
    const arr = inner[arrayKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === "string") {
        addSource(normalizeSourceEntry(item, { label: "Server Link" }));
        continue;
      }
      const rec = asRecord(item);
      if (!rec) continue;
      const candidateUrls = [
        pickString(rec, ["url", "link", "file", "finalLink", "decodedLink"]),
        pickString(rec, ["episodeLink"]),
        pickString(rec, ["batchLink"]),
      ].filter((u): u is string => Boolean(u));
      for (const u of candidateUrls) {
        addSource(
          normalizeSourceEntry(u, {
            label: pickString(rec, ["label", "name", "title"]),
            quality: pickString(rec, ["quality", "badge"]),
            size: pickString(rec, ["size", "fileSize"]),
            server: pickString(rec, ["server", "provider"]),
            type: pickString(rec, ["type", "format"]),
          }),
        );
      }
    }
  }

  const contentType: "movie" | "series" =
    seasons.length > 0 || episodes.length > 0 ? "series" : inferContentTypeFromMeta(title);

  return {
    provider,
    contentType,
    providerId: fallback.providerId,
    title,
    posterUrl,
    detailUrl: fallback.detailUrl ? sanitizePublicExternalUrl(fallback.detailUrl) : null,
    year,
    description,
    genres,
    seasons,
    episodes,
    sources,
    subtitles: [],
  };
}

/**
 * Extracts normalized stream & subtitle lists from Castel, NetMirror, Gadget, Tech, HubCloud, GDFlix, etc.
 */
export function normalizeScrpHdStreamPayload(payload: unknown): {
  sources: ScrpHdNormalizedSource[];
  subtitles: ScrpHdNormalizedSubtitle[];
} {
  const sources: ScrpHdNormalizedSource[] = [];
  const subtitles: ScrpHdNormalizedSubtitle[] = [];
  const seenUrls = new Set<string>();
  const seenSubs = new Set<string>();

  const addSource = (entry: ScrpHdNormalizedSource | null) => {
    if (!entry || seenUrls.has(entry.url)) return;
    seenUrls.add(entry.url);
    sources.push(entry);
  };

  const addSub = (rawUrl: string | null, label: string | null, lang?: string | null) => {
    if (!rawUrl) return;
    const safe = sanitizePublicExternalUrl(rawUrl);
    if (!safe || seenSubs.has(safe)) return;
    seenSubs.add(safe);
    subtitles.push({
      label: label?.trim() || "Subtitles",
      url: safe,
      ...(lang?.trim() ? { lang: lang.trim() } : {}),
    });
  };

  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;

    // Direct stream object shape (Castel, NetMirror StreamSource, HubCloud/GDFlix/Tech Stream)
    const directUrl = pickString(rec, [
      "m3u8_url",
      "playlistUrl",
      "finalLink",
      "decodedLink",
      "file",
      "url",
      "link",
    ]);
    if (directUrl) {
      addSource(
        normalizeSourceEntry(directUrl, {
          label: pickString(rec, ["label", "name", "title"]),
          quality: pickString(rec, ["quality"]),
          size: pickString(rec, ["size", "fileSize"]),
          server: pickString(rec, ["server", "provider"]),
          type: pickString(rec, ["type", "format"]),
        }),
      );
    }

    if (Array.isArray(rec["subtitles"])) {
      for (const s of rec["subtitles"]) {
        const srec = asRecord(s);
        if (!srec) continue;
        addSub(
          pickString(srec, ["file", "url", "src"]),
          pickString(srec, ["label", "name", "lang"]),
          pickString(srec, ["lang", "language", "code"]),
        );
      }
    }

    for (const nestedKey of [
      "data",
      "streamData",
      "streams",
      "sources",
      "servers",
      "serverLinks",
      "techLinks",
      "downloadLinks",
      "episodeLinks",
    ]) {
      if (rec[nestedKey] !== undefined) {
        visit(rec[nestedKey]);
      }
    }
  };

  visit(payload);

  // Sort directly browser-playable HLS/MP4 streams first
  sources.sort((a, b) => {
    const score = (s: ScrpHdNormalizedSource) =>
      (s.playableInBrowser ? 10 : 0) +
      (s.format === "hls" ? 5 : s.format === "mp4" ? 4 : 0) +
      (/1080|4k|2160/i.test(s.quality ?? s.label) ? 2 : /720/i.test(s.quality ?? s.label) ? 1 : 0);
    return score(b) - score(a);
  });

  return { sources, subtitles };
}

function setBoundedCache<T>(map: Map<string, { value: T; expiresAt: number }>, key: string, value: T, ttlMs: number) {
  if (map.size >= CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/**
 * Fetches normalized homepage or search listings for an allowlisted Scrp HD catalog provider.
 */
export async function fetchScrpHdCatalog(input: {
  provider?: unknown;
  query?: unknown;
  page?: unknown;
}): Promise<ScrpHdCatalogResult> {
  const cfg = await getScrpHdConfig();
  if (!cfg.enabled) {
    return {
      success: false,
      provider: String(input.provider ?? "netmirror"),
      code: "PROVIDER_DISABLED",
      error: "Scrp HD is currently disabled by an administrator.",
      status: 503,
    };
  }

  const provider = normalizeScrpHdCatalogProvider(input.provider ?? "netmirror");
  if (!provider) {
    return {
      success: false,
      provider: String(input.provider ?? ""),
      code: "INVALID_PROVIDER",
      error: "Selected Scrp HD source is not supported.",
      status: 400,
    };
  }

  const query = typeof input.query === "string" ? input.query.trim().slice(0, 120) : "";
  const page = parsePositiveInt(input.page, { min: 1, max: 50 }) ?? 1;
  const mode: "home" | "search" = query.length > 0 ? "search" : "home";
  const cacheKey = `${cfg.baseUrl}|${provider}|${mode}|${query.toLowerCase()}|${page}`;

  const hit = catalogCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now() && hit.value.success) {
    return { ...hit.value, cached: true };
  }

  const routePath = mode === "search" ? `/api/${provider}/search` : `/api/${provider}`;
  const params: Record<string, string | number | undefined> =
    mode === "search" ? { q: query, page } : provider === "netmirror" ? {} : { page };

  const res = await fetchScrpHdJson(routePath, params, { baseUrl: cfg.baseUrl });
  if (!res.ok) {
    return {
      success: false,
      provider,
      code: res.code,
      error: res.error,
      status: res.status,
      latencyMs: res.latencyMs,
    };
  }

  const normalized = normalizeScrpHdCatalogPayload(provider, res.data);
  const result: ScrpHdCatalogResult = {
    success: true,
    provider,
    mode,
    page,
    ...(query ? { query } : {}),
    items: normalized.items,
    hasNextPage: normalized.hasNextPage,
    latencyMs: res.latencyMs,
    cached: false,
  };
  setBoundedCache(catalogCache, cacheKey, result, CATALOG_CACHE_TTL_MS);
  return result;
}

/**
 * Fetches normalized title details (description, seasons, episodes, download/server options)
 * without eagerly triggering stream extraction.
 */
export async function fetchScrpHdDetails(input: {
  provider?: unknown;
  url?: unknown;
  id?: unknown;
  title?: unknown;
  seasonLink?: unknown;
}): Promise<ScrpHdDetailsResult> {
  const cfg = await getScrpHdConfig();
  if (!cfg.enabled) {
    return {
      success: false,
      code: "PROVIDER_DISABLED",
      error: "Scrp HD is currently disabled by an administrator.",
      status: 503,
    };
  }

  const provider = normalizeScrpHdCatalogProvider(input.provider);
  if (!provider) {
    return {
      success: false,
      code: "INVALID_PROVIDER",
      error: "Selected Scrp HD source is not supported.",
      status: 400,
    };
  }

  const titleHint = typeof input.title === "string" ? input.title.trim().slice(0, 200) : null;
  const id = typeof input.id === "string" ? input.id.trim().slice(0, 200) : "";
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  const safeUrl = rawUrl ? sanitizePublicExternalUrl(rawUrl) : null;
  const seasonLink = typeof input.seasonLink === "string" ? input.seasonLink.trim().slice(0, 120) : "";

  if (provider === "netmirror") {
    if (!id && !seasonLink) {
      return {
        success: false,
        code: "VALIDATION_ERROR",
        error: "A valid NetMirror content ID is required.",
        status: 400,
      };
    }
  } else if (!safeUrl) {
    return {
      success: false,
      code: "VALIDATION_ERROR",
      error: "A valid public HTTP/HTTPS detail URL is required.",
      status: 400,
    };
  }

  const cacheKey = `${cfg.baseUrl}|${provider}|${id}|${safeUrl ?? ""}|${seasonLink}`;
  const hit = detailsCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now() && hit.value.success) {
    return { ...hit.value, cached: true };
  }

  let routePath: string;
  let params: Record<string, string | number | undefined>;
  if (provider === "netmirror" && seasonLink) {
    routePath = "/api/netmirror/eps";
    params = { link: seasonLink };
  } else if (provider === "netmirror") {
    routePath = "/api/netmirror/getpost";
    params = { id };
  } else {
    routePath = `/api/${provider}/details`;
    params = { url: safeUrl ?? undefined };
  }

  const res = await fetchScrpHdJson(routePath, params, { baseUrl: cfg.baseUrl });
  if (!res.ok) {
    return {
      success: false,
      code: res.code,
      error: res.error,
      status: res.status,
    };
  }

  const details = normalizeScrpHdDetailsPayload(provider, res.data, {
    providerId: id || safeUrl || provider,
    detailUrl: safeUrl,
    title: titleHint,
  });

  const result: ScrpHdDetailsResult = {
    success: true,
    details,
    latencyMs: res.latencyMs,
    cached: false,
  };
  setBoundedCache(detailsCache, cacheKey, result, DETAILS_CACHE_TTL_MS);
  return result;
}

async function runSecondaryExtractor(
  baseUrl: string,
  extractor: string,
  targetUrl: string,
): Promise<{ sources: ScrpHdNormalizedSource[]; subtitles: ScrpHdNormalizedSubtitle[] }> {
  const safeTarget = sanitizePublicExternalUrl(targetUrl);
  if (!safeTarget) return { sources: [], subtitles: [] };

  let routePath: string | null = null;
  let paramKey = "url";

  switch (extractor) {
    case "gadget":
      routePath = "/api/4khdhub/gadget";
      paramKey = "link";
      break;
    case "tech":
      routePath = "/api/uhdmovies/tech";
      break;
    case "modpro":
      routePath = "/api/mod/modpro";
      break;
    case "mdrive":
      routePath = "/api/drive/mdrive";
      break;
    case "m4ulinks":
      routePath = "/api/movies4u/m4ulinks";
      break;
    case "nextdrive":
      routePath = "/api/vega/nextdrive";
      break;
    case "zinkcloud":
      routePath = "/api/zinkmovies/zinkcloud";
      break;
    case "magiclinks":
      routePath = "/api/kmmovies/magiclinks";
      break;
    case "hubcloud":
      routePath = "/api/extractors/hubcloud";
      break;
    case "gdflix":
      routePath = "/api/extractors/gdflix";
      break;
    default:
      return { sources: [], subtitles: [] };
  }

  const res = await fetchScrpHdJson(routePath, { [paramKey]: safeTarget }, { baseUrl });
  if (!res.ok) return { sources: [], subtitles: [] };
  return normalizeScrpHdStreamPayload(res.data);
}

/**
 * Authorizes a MovieStream user and extracts playable Scrp HD streams on demand.
 * Supports:
 * 1. Direct TMDB playback via Castel (`/api/castel?tmdb=&type=&season=&episode=`)
 * 2. NetMirror direct playlist extraction (`/api/netmirror/stream?id=`)
 * 3. Multi-step catalog/host extraction (`gadget`, `tech`, `modpro`, `mdrive`, `m4ulinks`,
 *    `nextdrive`, `zinkcloud`, `magiclinks`, `hubcloud`, `gdflix`) with bounded depth (max 2 hops).
 */
export async function authorizeAndResolveScrpHdPlayback(params: {
  userId: string;
  provider?: unknown;
  type?: unknown;
  tmdbId?: unknown;
  season?: unknown;
  episode?: unknown;
  id?: unknown;
  url?: unknown;
  extractor?: unknown;
  title?: unknown;
  bypassEntitlement?: boolean;
}): Promise<ScrpHdAuthorizedPlaybackResult> {
  const startedAt = Date.now();
  const cfg = await getScrpHdConfig();

  if (!cfg.enabled && !params.bypassEntitlement) {
    return {
      success: false,
      provider: SCRPHD_PROVIDER_NAME,
      code: "PROVIDER_DISABLED",
      error: "Scrp HD playback is currently disabled.",
      status: 503,
    };
  }

  const contentType =
    params.type === "tv" || params.type === "series" ? "tv" : "movie";
  if (!params.bypassEntitlement) {
    if (contentType === "movie" && !cfg.movieEnabled) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: "CONTENT_TYPE_DISABLED",
        error: "Scrp HD movies are currently disabled.",
        status: 403,
      };
    }
    if (contentType === "tv" && !cfg.tvEnabled) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: "CONTENT_TYPE_DISABLED",
        error: "Scrp HD TV series are currently disabled.",
        status: 403,
      };
    }
  }

  // Enforce MovieStream subscription & free-preview limits
  let isPremium = Boolean(params.bypassEntitlement);
  let previewRemaining: number | null = null;
  if (!params.bypassEntitlement) {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const [sub, rem] = await Promise.all([
      verifyActiveSubscription(supabaseAdmin, params.userId),
      getRemainingPreviewSeconds(supabaseAdmin, params.userId),
    ]);
    isPremium = sub.hasUnlimitedAccess;
    if (!isPremium) {
      if (sub.reason === "promo-expired") {
        return {
          success: false,
          provider: SCRPHD_PROVIDER_NAME,
          code: "PROMO_EXPIRED",
          error: "Your promotional access has expired. Subscribe to continue watching.",
          status: 403,
          previewRemaining: 0,
        };
      }
      if (rem <= 0) {
        return {
          success: false,
          provider: SCRPHD_PROVIDER_NAME,
          code: "PREVIEW_USED",
          error: "Your 2-minute free preview has ended. Subscribe to continue watching.",
          status: 403,
          previewRemaining: 0,
        };
      }
      previewRemaining = rem;
    }
  }

  const rawProvider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "castel";
  const tmdbId = parsePositiveInt(params.tmdbId, { min: 1, max: 99_999_999 });
  const titleHint = typeof params.title === "string" ? params.title.trim().slice(0, 200) : null;

  // Mode 1: Direct TMDB Stream Extraction via Castel (`/api/castel`)
  if (rawProvider === "castel" || (tmdbId && !params.id && !params.url)) {
    if (!tmdbId) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: "VALIDATION_ERROR",
        error: "A valid numeric TMDB ID is required for Scrp HD TMDB playback.",
        status: 400,
      };
    }

    const season = contentType === "tv" ? parsePositiveInt(params.season, { min: 1, max: 200 }) ?? 1 : undefined;
    const episode = contentType === "tv" ? parsePositiveInt(params.episode, { min: 1, max: 5000 }) ?? 1 : undefined;

    const res = await fetchScrpHdJson(
      "/api/castel",
      {
        tmdb: tmdbId,
        type: contentType,
        ...(contentType === "tv" ? { season, episode } : {}),
      },
      { baseUrl: cfg.baseUrl },
    );

    if (!res.ok) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: res.code,
        error: res.error,
        status: res.status,
      };
    }

    const { sources, subtitles } = normalizeScrpHdStreamPayload(res.data);
    if (sources.length === 0) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: "NO_STREAM_FOUND",
        error: "No Scrp HD streams were found for this title right now. Try switching servers.",
        status: 404,
      };
    }

    const primary = sources.find((s) => s.playableInBrowser) ?? sources[0]!;
    return {
      success: true,
      provider: SCRPHD_PROVIDER_NAME,
      sourceProvider: "castel",
      title: titleHint,
      primaryUrl: primary.url,
      format: primary.format,
      sources,
      subtitles,
      previewRemaining,
      isPremium,
      latencyMs: Date.now() - startedAt,
      cached: false,
    };
  }

  const catalogProvider = normalizeScrpHdCatalogProvider(rawProvider);
  if (!catalogProvider) {
    return {
      success: false,
      provider: SCRPHD_PROVIDER_NAME,
      code: "INVALID_PROVIDER",
      error: "Selected Scrp HD source is not supported.",
      status: 400,
    };
  }

  // Mode 2: NetMirror direct playlist extraction (`/api/netmirror/stream?id=`)
  if (catalogProvider === "netmirror") {
    const contentId = typeof params.id === "string" ? params.id.trim().slice(0, 120) : "";
    if (!contentId) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: "VALIDATION_ERROR",
        error: "A NetMirror content ID is required to start playback.",
        status: 400,
      };
    }

    const res = await fetchScrpHdJson("/api/netmirror/stream", { id: contentId }, { baseUrl: cfg.baseUrl });
    if (!res.ok) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: res.code,
        error: res.error,
        status: res.status,
      };
    }

    const { sources, subtitles } = normalizeScrpHdStreamPayload(res.data);
    if (sources.length === 0) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: "NO_STREAM_FOUND",
        error: "No playable NetMirror stream found for this item.",
        status: 404,
      };
    }

    const primary = sources.find((s) => s.playableInBrowser) ?? sources[0]!;
    return {
      success: true,
      provider: SCRPHD_PROVIDER_NAME,
      sourceProvider: "netmirror",
      title: titleHint,
      primaryUrl: primary.url,
      format: primary.format,
      sources,
      subtitles,
      previewRemaining,
      isPremium,
      latencyMs: Date.now() - startedAt,
      cached: false,
    };
  }

  // Mode 3: Multi-provider detail/host extractor (bounded max 2 extractor hops)
  const rawUrl = typeof params.url === "string" ? params.url.trim() : "";
  const safeUrl = sanitizePublicExternalUrl(rawUrl);
  if (!safeUrl) {
    return {
      success: false,
      provider: SCRPHD_PROVIDER_NAME,
      code: "VALIDATION_ERROR",
      error: "A valid public source URL is required for extraction.",
      status: 400,
    };
  }

  const requestedExtractor =
    typeof params.extractor === "string" && params.extractor.trim()
      ? params.extractor.trim().toLowerCase()
      : inferExtractorKindFromUrl(safeUrl);

  let collectedSources: ScrpHdNormalizedSource[] = [];
  let collectedSubs: ScrpHdNormalizedSubtitle[] = [];

  if (requestedExtractor) {
    const hop1 = await runSecondaryExtractor(cfg.baseUrl, requestedExtractor, safeUrl);
    collectedSources = hop1.sources;
    collectedSubs = hop1.subtitles;

    // Hop 2: If hop 1 returned an intermediate HubCloud / GDFlix / Tech link, resolve the first one
    const hasPlayable = collectedSources.some((s) => s.playableInBrowser);
    if (!hasPlayable) {
      const nextHopCandidate = collectedSources.find(
        (s) => s.extractorType && s.extractorType !== requestedExtractor,
      );
      if (nextHopCandidate?.extractorType) {
        const hop2 = await runSecondaryExtractor(
          cfg.baseUrl,
          nextHopCandidate.extractorType,
          nextHopCandidate.url,
        );
        if (hop2.sources.length > 0) {
          collectedSources = [...hop2.sources, ...collectedSources];
          collectedSubs = [...collectedSubs, ...hop2.subtitles];
        }
      }
    }
  } else {
    // Caller passed a title detail page URL directly — fetch details and try first resolvable link
    const detailsRes = await fetchScrpHdDetails({
      provider: catalogProvider,
      url: safeUrl,
      title: titleHint ?? undefined,
    });
    if (!detailsRes.success) {
      return {
        success: false,
        provider: SCRPHD_PROVIDER_NAME,
        code: detailsRes.code,
        error: detailsRes.error,
        status: detailsRes.status,
      };
    }
    collectedSources = detailsRes.details.sources;
    const extractable = collectedSources.find((s) => s.extractorType);
    if (extractable?.extractorType && !collectedSources.some((s) => s.playableInBrowser)) {
      const hop1 = await runSecondaryExtractor(
        cfg.baseUrl,
        extractable.extractorType,
        extractable.url,
      );
      if (hop1.sources.length > 0) {
        collectedSources = [...hop1.sources, ...collectedSources];
        collectedSubs = [...collectedSubs, ...hop1.subtitles];
      }
    }
  }

  // Deduplicate and prefer playable streams
  const deduped: ScrpHdNormalizedSource[] = [];
  const seen = new Set<string>();
  for (const s of collectedSources) {
    if (seen.has(s.url)) continue;
    seen.add(s.url);
    deduped.push(s);
  }

  if (deduped.length === 0) {
    return {
      success: false,
      provider: SCRPHD_PROVIDER_NAME,
      code: "NO_STREAM_FOUND",
      error: "No stream or download links could be extracted for this item.",
      status: 404,
    };
  }

  const primaryPlayable = deduped.find((s) => s.playableInBrowser) ?? null;
  return {
    success: true,
    provider: SCRPHD_PROVIDER_NAME,
    sourceProvider: catalogProvider,
    title: titleHint,
    primaryUrl: primaryPlayable?.url ?? deduped[0]!.url,
    format: primaryPlayable?.format ?? deduped[0]!.format,
    sources: deduped,
    subtitles: collectedSubs,
    previewRemaining,
    isPremium,
    latencyMs: Date.now() - startedAt,
    cached: false,
  };
}

/**
 * Admin diagnostic check: pings a configured Scrp HD endpoint and reports status, item count, and latency.
 */
export async function testScrpHdConnection(input?: {
  provider?: unknown;
  tmdbId?: unknown;
  type?: unknown;
  query?: unknown;
}): Promise<{
  ok: boolean;
  provider: string;
  endpoint: string;
  status: number;
  latencyMs: number;
  itemCount: number;
  sampleTitle: string | null;
  error: string | null;
}> {
  const cfg = await getScrpHdConfig({ bypassCache: true });
  const rawProvider = typeof input?.provider === "string" ? input.provider.trim().toLowerCase() : "netmirror";

  if (rawProvider === "castel") {
    const tmdb = parsePositiveInt(input?.tmdbId, { min: 1, max: 99_999_999 }) ?? 550;
    const type = input?.type === "tv" ? "tv" : "movie";
    const endpoint = `/api/castel?tmdb=${tmdb}&type=${type}${type === "tv" ? "&season=1&episode=1" : ""}`;
    const res = await fetchScrpHdJson(
      "/api/castel",
      { tmdb, type, ...(type === "tv" ? { season: 1, episode: 1 } : {}) },
      { baseUrl: cfg.baseUrl },
    );
    if (!res.ok) {
      return {
        ok: false,
        provider: "castel",
        endpoint,
        status: res.status,
        latencyMs: res.latencyMs,
        itemCount: 0,
        sampleTitle: null,
        error: res.error,
      };
    }
    const { sources } = normalizeScrpHdStreamPayload(res.data);
    return {
      ok: true,
      provider: "castel",
      endpoint,
      status: res.status,
      latencyMs: res.latencyMs,
      itemCount: sources.length,
      sampleTitle: sources[0]?.label ?? null,
      error: null,
    };
  }

  const provider = normalizeScrpHdCatalogProvider(rawProvider) ?? "netmirror";
  const query = typeof input?.query === "string" ? input.query.trim().slice(0, 80) : "";
  const routePath = query ? `/api/${provider}/search` : `/api/${provider}`;
  const res = await fetchScrpHdJson(
    routePath,
    query ? { q: query } : provider === "netmirror" ? {} : { page: 1 },
    { baseUrl: cfg.baseUrl },
  );
  if (!res.ok) {
    return {
      ok: false,
      provider,
      endpoint: routePath,
      status: res.status,
      latencyMs: res.latencyMs,
      itemCount: 0,
      sampleTitle: null,
      error: res.error,
    };
  }

  const normalized = normalizeScrpHdCatalogPayload(provider, res.data);
  return {
    ok: true,
    provider,
    endpoint: routePath,
    status: res.status,
    latencyMs: res.latencyMs,
    itemCount: normalized.items.length,
    sampleTitle: normalized.items[0]?.title ?? null,
    error: null,
  };
}
