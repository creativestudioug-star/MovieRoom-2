// Server-only RiveStream Playback Provider Module.
//
// Responsibilities:
// 1. Strict, parameter-validated RiveStream embed URL builder (never accepts arbitrary external URLs).
// 2. Persistent Supabase `playback_provider_settings` configuration with short TTL server caching
//    and graceful schema auto-bootstrap when DATABASE_URL is available.
// 3. Playback authorization reusing MovieStream's existing authentication, active subscription,
//    and free preview viewing-limit rules.
// 4. Safe TMDB matching for movies & TV series without TMDB IDs (never overwrites existing IDs
//    or metadata; queues ambiguous matches into `tmdb_match_reviews` for manual admin review).
//
// SECURITY & COMPLIANCE:
// - Never extracts or proxies direct MP4/M3U8 streams from RiveStream's embed player.
// - Restricts embed URLs strictly to the configured RiveStream HTTPS origin (default https://www.rivestream.app).
// - Download links are disabled by default unless explicitly permitted by RiveStream's terms & content rights.
// - Never exposes TMDB API keys or internal admin metadata to regular users.

import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv } from "./env.server";
import { getRemainingPreviewSeconds, verifyActiveSubscription } from "./access.server";

export const RIVESTREAM_PROVIDER_NAME = "rivestream" as const;
export const RIVESTREAM_DEFAULT_BASE_URL = "https://www.rivestream.app" as const;
export const RIVESTREAM_ALLOWED_HOSTS = new Set(["www.rivestream.app", "rivestream.app"]);

export type RiveStreamContentType = "movie" | "tv";
export type RiveStreamPlaybackMode = "standard" | "aggregator" | "torrent";

export const RIVESTREAM_PLAYBACK_MODES: readonly RiveStreamPlaybackMode[] = [
  "standard",
  "aggregator",
  "torrent",
] as const;

export type RiveStreamProviderConfig = {
  providerName: "rivestream";
  enabled: boolean;
  defaultMode: RiveStreamPlaybackMode;
  supportedContentTypes: RiveStreamContentType[];
  movieEnabled: boolean;
  tvEnabled: boolean;
  downloadsEnabled: boolean;
  baseUrl: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
};

export type RiveStreamPublicConfig = {
  provider: "rivestream";
  enabled: boolean;
  defaultMode: RiveStreamPlaybackMode;
  supportedContentTypes: RiveStreamContentType[];
  movieEnabled: boolean;
  tvEnabled: boolean;
  downloadsEnabled: boolean;
  allowedOrigin: string;
  modes: RiveStreamPlaybackMode[];
};

export type RiveStreamUrlRequest = {
  type: RiveStreamContentType;
  tmdbId: number;
  mode?: RiveStreamPlaybackMode;
  season?: number | undefined;
  episode?: number | undefined;
};

export type RiveStreamUrlSuccess = {
  success: true;
  provider: "rivestream";
  type: RiveStreamContentType;
  tmdbId: number;
  mode: RiveStreamPlaybackMode;
  embedUrl: string;
  season?: number;
  episode?: number;
  downloadUrl?: string;
};

export type RiveStreamUrlError = {
  success: false;
  provider: "rivestream";
  code:
    | "VALIDATION_ERROR"
    | "INVALID_TMDB_ID"
    | "MISSING_TV_EPISODE"
    | "INVALID_MODE"
    | "INVALID_TYPE"
    | "PROVIDER_DISABLED"
    | "CONTENT_TYPE_DISABLED"
    | "UNAUTHORIZED"
    | "PREVIEW_USED"
    | "PROMO_EXPIRED"
    | "NOT_FOUND";
  error: string;
  status: number;
  previewRemaining?: number;
};

export type RiveStreamAuthorizedPlaybackResult =
  | (RiveStreamUrlSuccess & {
      previewRemaining: number | null;
      isPremium: boolean;
      cached: boolean;
    })
  | RiveStreamUrlError;

export type TmdbSearchCandidate = {
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number | null;
  overview: string;
  posterPath: string | null;
  posterUrl?: string | null;
  backdropUrl?: string | null;
  popularity: number;
  score: number;
};

export type TmdbMatchReviewRecord = {
  id: string;
  mediaType: RiveStreamContentType;
  recordId: string;
  recordTitle: string;
  recordYear: number | null;
  status: "pending" | "approved" | "rejected";
  selectedTmdbId: number | null;
  candidates: TmdbSearchCandidate[];
  confidence: number | null;
  createdAt: string;
  updatedAt: string;
};

const RIVESTREAM_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.playback_provider_settings (
  provider_name text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  default_mode text NOT NULL DEFAULT 'standard'
    CHECK (default_mode IN ('standard', 'aggregator', 'torrent')),
  supported_content_types text[] NOT NULL DEFAULT ARRAY['movie', 'tv']::text[],
  movie_enabled boolean NOT NULL DEFAULT true,
  tv_enabled boolean NOT NULL DEFAULT true,
  downloads_enabled boolean NOT NULL DEFAULT false,
  base_url text NOT NULL DEFAULT 'https://www.rivestream.app',
  updated_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.playback_provider_settings (
  provider_name, enabled, default_mode, supported_content_types, movie_enabled, tv_enabled, downloads_enabled, base_url
)
VALUES ('rivestream', true, 'standard', ARRAY['movie', 'tv']::text[], true, true, false, 'https://www.rivestream.app')
ON CONFLICT (provider_name) DO NOTHING;
UPDATE public.playback_provider_settings
SET enabled = true
WHERE provider_name = 'rivestream' AND enabled = false AND updated_by IS NULL;
DELETE FROM public.playback_provider_settings
WHERE provider_name IN ('scrphd', 'vidsrc');
ALTER TABLE public.movies ADD COLUMN IF NOT EXISTS tmdb_id integer NULL;
ALTER TABLE public.series ADD COLUMN IF NOT EXISTS tmdb_id integer NULL;
CREATE INDEX IF NOT EXISTS idx_movies_tmdb_id ON public.movies (tmdb_id) WHERE tmdb_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_series_tmdb_id ON public.series (tmdb_id) WHERE tmdb_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS public.tmdb_match_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  media_type text NOT NULL CHECK (media_type IN ('movie', 'tv')),
  record_id uuid NOT NULL,
  record_title text NOT NULL,
  record_year integer NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  selected_tmdb_id integer NULL CHECK (selected_tmdb_id IS NULL OR selected_tmdb_id > 0),
  candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
  confidence numeric(5, 4) NULL,
  reviewed_by uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (media_type, record_id)
);
`;

const CONFIG_CACHE_TTL_MS = 15_000;
let cachedConfig: { value: RiveStreamProviderConfig; expiresAt: number } | null = null;
let fallbackInMemoryConfig: RiveStreamProviderConfig | null = null;
let schemaEnsured = false;

// Bounded LRU-style cache for built playback URLs to avoid repeated generation for identical parameters
const EMBED_URL_CACHE_MAX = 500;
const embedUrlCache = new Map<string, RiveStreamUrlSuccess>();

/**
 * Validates and normalizes the configured RiveStream base URL.
 * Strictly restricts to HTTPS on allowlisted RiveStream domains; never accepts user-supplied URLs.
 */
export function resolveSafeRiveStreamBaseUrl(
  rawOverride?: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  const candidate = rawOverride?.trim() || getServerEnv("RIVESTREAM_BASE_URL", env)?.trim() || "";
  if (!candidate) return RIVESTREAM_DEFAULT_BASE_URL;
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      RIVESTREAM_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return parsed.origin;
    }
  } catch {
    // Fall through to safe default
  }
  return RIVESTREAM_DEFAULT_BASE_URL;
}

/**
 * Parses and strictly validates a positive integer ID (TMDB ID, season, or episode).
 */
export function parsePositiveInt(
  raw: unknown,
  opts: { min?: number; max: number },
): number | null {
  const min = opts.min ?? 1;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < min || raw > opts.max) return null;
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d{1,10}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < min || n > opts.max) return null;
    return n;
  }
  return null;
}

export function normalizeRiveStreamType(raw: unknown): RiveStreamContentType | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "movie") return "movie";
  if (v === "tv" || v === "series" || v === "show") return "tv";
  return null;
}

export function normalizeRiveStreamMode(raw: unknown): RiveStreamPlaybackMode | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "standard" || v === "default") return "standard";
  if (v === "aggregator" || v === "agg") return "aggregator";
  if (v === "torrent") return "torrent";
  return null;
}

/**
 * Pure, strictly validated RiveStream embed URL builder.
 *
 * Endpoints:
 * - Movie Standard:    https://www.rivestream.app/embed?type=movie&id={tmdbId}
 * - Movie Aggregator:  https://www.rivestream.app/embed/agg?type=movie&id={tmdbId}
 * - Movie Torrent:     https://www.rivestream.app/embed/torrent?type=movie&id={tmdbId}
 * - TV Standard:       https://www.rivestream.app/embed?type=tv&id={tmdbId}&season={season}&episode={episode}
 * - TV Aggregator:     https://www.rivestream.app/embed/agg?type=tv&id={tmdbId}&season={season}&episode={episode}
 * - TV Torrent:        https://www.rivestream.app/embed/torrent?type=tv&id={tmdbId}&season={season}&episode={episode}
 *
 * Security:
 * - Never accepts arbitrary external URLs from callers.
 * - Strictly validates type, TMDB ID, mode, and (for TV) season + episode.
 * - Download URLs are omitted unless explicitly enabled via server config (terms & rights compliance).
 */
export function buildRiveStreamPlaybackUrl(
  rawInput: {
    type?: unknown;
    tmdbId?: unknown;
    mode?: unknown;
    season?: unknown;
    episode?: unknown;
    includeDownload?: boolean;
  },
  options?: {
    baseUrl?: string | null;
    defaultMode?: RiveStreamPlaybackMode;
    downloadsEnabled?: boolean;
  },
): RiveStreamUrlSuccess | RiveStreamUrlError {
  const type = normalizeRiveStreamType(rawInput.type);
  if (!type) {
    return {
      success: false,
      provider: "rivestream",
      code: "INVALID_TYPE",
      error: "Invalid content type. Expected 'movie' or 'tv'.",
      status: 400,
    };
  }

  const tmdbId = parsePositiveInt(rawInput.tmdbId, { min: 1, max: 999_999_999 });
  if (!tmdbId) {
    return {
      success: false,
      provider: "rivestream",
      code: "INVALID_TMDB_ID",
      error: "A valid positive numeric TMDB ID is required.",
      status: 400,
    };
  }

  let mode: RiveStreamPlaybackMode;
  if (rawInput.mode === undefined || rawInput.mode === null || rawInput.mode === "") {
    mode = options?.defaultMode ?? "standard";
  } else {
    const parsedMode = normalizeRiveStreamMode(rawInput.mode);
    if (!parsedMode) {
      return {
        success: false,
        provider: "rivestream",
        code: "INVALID_MODE",
        error: "Invalid playback mode. Expected 'standard', 'aggregator', or 'torrent'.",
        status: 400,
      };
    }
    mode = parsedMode;
  }

  let season: number | undefined;
  let episode: number | undefined;
  if (type === "tv") {
    const parsedSeason = parsePositiveInt(rawInput.season, { min: 1, max: 200 });
    const parsedEpisode = parsePositiveInt(rawInput.episode, { min: 1, max: 5_000 });
    if (!parsedSeason || !parsedEpisode) {
      return {
        success: false,
        provider: "rivestream",
        code: "MISSING_TV_EPISODE",
        error: "TV playback requires valid positive integer season and episode numbers.",
        status: 400,
      };
    }
    season = parsedSeason;
    episode = parsedEpisode;
  }

  const safeOrigin = resolveSafeRiveStreamBaseUrl(options?.baseUrl);
  const allowDownload = Boolean(rawInput.includeDownload && options?.downloadsEnabled);
  const cacheKey = `${safeOrigin}|${type}|${tmdbId}|${mode}|${season ?? ""}|${episode ?? ""}|${allowDownload ? "dl" : "nodl"}`;

  const cached = embedUrlCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const embedPath =
    mode === "aggregator"
      ? "/embed/agg"
      : mode === "torrent"
        ? "/embed/torrent"
        : "/embed";

  const params = new URLSearchParams();
  params.set("type", type);
  params.set("id", String(tmdbId));
  if (type === "tv" && season !== undefined && episode !== undefined) {
    params.set("season", String(season));
    params.set("episode", String(episode));
  }

  const embedUrl = `${safeOrigin}${embedPath}?${params.toString()}`;
  const result: RiveStreamUrlSuccess = {
    success: true,
    provider: "rivestream",
    type,
    tmdbId,
    mode,
    embedUrl,
    ...(type === "tv" && season !== undefined && episode !== undefined
      ? { season, episode }
      : {}),
    ...(allowDownload ? { downloadUrl: `${safeOrigin}/download?${params.toString()}` } : {}),
  };

  if (embedUrlCache.size >= EMBED_URL_CACHE_MAX) {
    const oldestKey = embedUrlCache.keys().next().value;
    if (oldestKey !== undefined) embedUrlCache.delete(oldestKey);
  }
  embedUrlCache.set(cacheKey, result);
  return result;
}

/**
 * Validates that an embed URL strictly targets the configured RiveStream HTTPS domain and `/embed` path.
 */
export function isAllowedRiveStreamEmbedUrl(
  rawUrl: string,
  allowedBaseUrl?: string | null,
): boolean {
  try {
    const safeOrigin = resolveSafeRiveStreamBaseUrl(allowedBaseUrl);
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === safeOrigin &&
      (parsed.pathname === "/embed" ||
        parsed.pathname === "/embed/agg" ||
        parsed.pathname === "/embed/torrent")
    );
  } catch {
    return false;
  }
}

function defaultRiveStreamConfig(): RiveStreamProviderConfig {
  const now = new Date().toISOString();
  return {
    providerName: "rivestream",
    enabled: true,
    defaultMode: "standard",
    supportedContentTypes: ["movie", "tv"],
    movieEnabled: true,
    tvEnabled: true,
    downloadsEnabled: false,
    baseUrl: resolveSafeRiveStreamBaseUrl(),
    createdAt: now,
    updatedAt: now,
    updatedBy: null,
  };
}

function rowToConfig(row: Record<string, unknown>): RiveStreamProviderConfig {
  const defaultMode = normalizeRiveStreamMode(row["default_mode"]) ?? "standard";
  const rawTypes = Array.isArray(row["supported_content_types"])
    ? (row["supported_content_types"] as unknown[])
        .map((t) => normalizeRiveStreamType(t))
        .filter((t): t is RiveStreamContentType => t !== null)
    : [];
  const movieEnabled =
    typeof row["movie_enabled"] === "boolean"
      ? row["movie_enabled"]
      : rawTypes.length === 0 || rawTypes.includes("movie");
  const tvEnabled =
    typeof row["tv_enabled"] === "boolean"
      ? row["tv_enabled"]
      : rawTypes.length === 0 || rawTypes.includes("tv");

  const supportedContentTypes: RiveStreamContentType[] = [];
  if (movieEnabled) supportedContentTypes.push("movie");
  if (tvEnabled) supportedContentTypes.push("tv");

  const now = new Date().toISOString();
  return {
    providerName: "rivestream",
    enabled: row["enabled"] === true,
    defaultMode,
    supportedContentTypes,
    movieEnabled,
    tvEnabled,
    downloadsEnabled: row["downloads_enabled"] === true,
    baseUrl: resolveSafeRiveStreamBaseUrl(
      typeof row["base_url"] === "string" ? row["base_url"] : null,
    ),
    createdAt: typeof row["created_at"] === "string" ? row["created_at"] : now,
    updatedAt: typeof row["updated_at"] === "string" ? row["updated_at"] : now,
    updatedBy: typeof row["updated_by"] === "string" ? row["updated_by"] : null,
  };
}

function isMissingRelationOrColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code ?? "");
  const msg = String((err as { message?: unknown }).message ?? "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table") ||
    msg.includes("schema cache")
  );
}

export async function ensureRiveStreamSchema(): Promise<boolean> {
  if (schemaEnsured) return true;
  if (!getResolvedDatabaseUrl()) return false;
  try {
    await executeDatabaseSql(RIVESTREAM_SETUP_SQL);
    schemaEnsured = true;
    return true;
  } catch {
    return false;
  }
}

export function clearRiveStreamCaches(): void {
  cachedConfig = null;
  fallbackInMemoryConfig = null;
  embedUrlCache.clear();
  cinemetaCatalogCache = null;
  cinemetaMetaCache.clear();
  tmdbTrendingCache = null;
}

export function toPublicRiveStreamConfig(cfg: RiveStreamProviderConfig): RiveStreamPublicConfig {
  return {
    provider: "rivestream",
    enabled: cfg.enabled,
    defaultMode: cfg.defaultMode,
    supportedContentTypes: cfg.supportedContentTypes,
    movieEnabled: cfg.movieEnabled,
    tvEnabled: cfg.tvEnabled,
    downloadsEnabled: cfg.downloadsEnabled,
    allowedOrigin: cfg.baseUrl,
    modes: [...RIVESTREAM_PLAYBACK_MODES],
  };
}

/**
 * Loads the persisted RiveStream provider settings from Supabase `playback_provider_settings`.
 * Cached briefly (15s) to prevent unnecessary DB queries during playback.
 */
export async function getRiveStreamConfig(options?: {
  bypassCache?: boolean;
}): Promise<RiveStreamProviderConfig> {
  const now = Date.now();
  if (!options?.bypassCache && cachedConfig && cachedConfig.expiresAt > now) {
    return cachedConfig.value;
  }

  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("playback_provider_settings")
      .select("*")
      .eq("provider_name", RIVESTREAM_PROVIDER_NAME)
      .maybeSingle();

    if (error) {
      if (isMissingRelationOrColumnError(error)) {
        const created = await ensureRiveStreamSchema();
        if (created) {
          const retry = await supabaseAdmin
            .from("playback_provider_settings")
            .select("*")
            .eq("provider_name", RIVESTREAM_PROVIDER_NAME)
            .maybeSingle();
          if (!retry.error && retry.data) {
            const cfg = rowToConfig(retry.data as unknown as Record<string, unknown>);
            cachedConfig = { value: cfg, expiresAt: now + CONFIG_CACHE_TTL_MS };
            return cfg;
          }
        }
      }
      const fallback = fallbackInMemoryConfig ?? defaultRiveStreamConfig();
      cachedConfig = { value: fallback, expiresAt: now + 5_000 };
      return fallback;
    }

    if (data) {
      const cfg = rowToConfig(data as unknown as Record<string, unknown>);
      // Auto-upgrade untouched initial seed row (enabled=false, updated_by=null) once so RiveStream works out of the box
      // while strictly honoring any explicit admin disable (where updated_by is set).
      if (!cfg.enabled && !cfg.updatedBy) {
        const nowIso = new Date().toISOString();
        const upgraded: RiveStreamProviderConfig = {
          ...cfg,
          enabled: true,
          updatedAt: nowIso,
        };
        void supabaseAdmin
          .from("playback_provider_settings")
          .update({ enabled: true, updated_at: nowIso })
          .eq("provider_name", RIVESTREAM_PROVIDER_NAME)
          .is("updated_by", null);
        fallbackInMemoryConfig = upgraded;
        cachedConfig = { value: upgraded, expiresAt: now + CONFIG_CACHE_TTL_MS };
        return upgraded;
      }
      fallbackInMemoryConfig = cfg;
      cachedConfig = { value: cfg, expiresAt: now + CONFIG_CACHE_TTL_MS };
      return cfg;
    }

    // Seed missing default row cleanly
    const seed = defaultRiveStreamConfig();
    await supabaseAdmin.from("playback_provider_settings").upsert(
      {
        provider_name: RIVESTREAM_PROVIDER_NAME,
        enabled: seed.enabled,
        default_mode: seed.defaultMode,
        supported_content_types: seed.supportedContentTypes,
        movie_enabled: seed.movieEnabled,
        tv_enabled: seed.tvEnabled,
        downloads_enabled: seed.downloadsEnabled,
        base_url: seed.baseUrl,
        updated_at: seed.updatedAt,
      },
      { onConflict: "provider_name" },
    );
    cachedConfig = { value: seed, expiresAt: now + CONFIG_CACHE_TTL_MS };
    return seed;
  } catch {
    const fallback = fallbackInMemoryConfig ?? defaultRiveStreamConfig();
    cachedConfig = { value: fallback, expiresAt: now + 5_000 };
    return fallback;
  }
}

export async function updateRiveStreamConfig(input: {
  enabled?: boolean | undefined;
  defaultMode?: RiveStreamPlaybackMode | undefined;
  movieEnabled?: boolean | undefined;
  tvEnabled?: boolean | undefined;
  downloadsEnabled?: boolean | undefined;
  updatedBy: string;
}): Promise<RiveStreamProviderConfig> {
  const current = await getRiveStreamConfig({ bypassCache: true });
  const nowIso = new Date().toISOString();

  const nextEnabled = typeof input.enabled === "boolean" ? input.enabled : current.enabled;
  const nextDefaultMode = input.defaultMode ?? current.defaultMode;
  const nextMovieEnabled =
    typeof input.movieEnabled === "boolean" ? input.movieEnabled : current.movieEnabled;
  const nextTvEnabled =
    typeof input.tvEnabled === "boolean" ? input.tvEnabled : current.tvEnabled;
  const nextDownloadsEnabled =
    typeof input.downloadsEnabled === "boolean"
      ? input.downloadsEnabled
      : current.downloadsEnabled;

  const supportedContentTypes: RiveStreamContentType[] = [];
  if (nextMovieEnabled) supportedContentTypes.push("movie");
  if (nextTvEnabled) supportedContentTypes.push("tv");

  const nextConfig: RiveStreamProviderConfig = {
    providerName: "rivestream",
    enabled: nextEnabled,
    defaultMode: nextDefaultMode,
    supportedContentTypes,
    movieEnabled: nextMovieEnabled,
    tvEnabled: nextTvEnabled,
    downloadsEnabled: nextDownloadsEnabled,
    baseUrl: resolveSafeRiveStreamBaseUrl(current.baseUrl),
    createdAt: current.createdAt,
    updatedAt: nowIso,
    updatedBy: input.updatedBy,
  };

  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const payload = {
      provider_name: RIVESTREAM_PROVIDER_NAME,
      enabled: nextConfig.enabled,
      default_mode: nextConfig.defaultMode,
      supported_content_types: nextConfig.supportedContentTypes,
      movie_enabled: nextConfig.movieEnabled,
      tv_enabled: nextConfig.tvEnabled,
      downloads_enabled: nextConfig.downloadsEnabled,
      base_url: nextConfig.baseUrl,
      updated_by: input.updatedBy,
      updated_at: nowIso,
    };

    const { error } = await supabaseAdmin
      .from("playback_provider_settings")
      .upsert(payload, { onConflict: "provider_name" });

    if (error && isMissingRelationOrColumnError(error)) {
      const created = await ensureRiveStreamSchema();
      if (created) {
        await supabaseAdmin
          .from("playback_provider_settings")
          .upsert(payload, { onConflict: "provider_name" });
      }
    }
  } catch {
    // Keep in-memory fallback updated so preview/local environments remain functional
  }

  fallbackInMemoryConfig = nextConfig;
  cachedConfig = { value: nextConfig, expiresAt: Date.now() + CONFIG_CACHE_TTL_MS };
  embedUrlCache.clear();
  return nextConfig;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves a TMDB ID from existing MovieStream database records when a caller supplies
 * `movieId`, `seriesId`, or `episodeId` (never uses an episode ID in place of the series TMDB ID!).
 */
async function resolveCatalogTmdbContext(params: {
  type: RiveStreamContentType;
  movieId?: string | undefined;
  seriesId?: string | undefined;
  episodeId?: string | undefined;
}): Promise<{ tmdbId: number | null; season?: number; episode?: number }> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  if (params.type === "movie" && params.movieId && UUID_RE.test(params.movieId)) {
    const { data, error } = await supabaseAdmin
      .from("movies")
      .select("id, tmdb_id")
      .eq("id", params.movieId)
      .maybeSingle();
    if (!error && data) {
      const tmdbId = parsePositiveInt((data as { tmdb_id?: unknown }).tmdb_id, {
        min: 1,
        max: 999_999_999,
      });
      return { tmdbId };
    }
    return { tmdbId: null };
  }

  if (params.type === "tv" && params.episodeId && UUID_RE.test(params.episodeId)) {
    const { data: epData, error: epErr } = await supabaseAdmin
      .from("episodes")
      .select("id, series_id, season_number, episode_number")
      .eq("id", params.episodeId)
      .maybeSingle();
    if (!epErr && epData?.series_id) {
      const { data: seriesData } = await supabaseAdmin
        .from("series")
        .select("id, tmdb_id")
        .eq("id", epData.series_id)
        .maybeSingle();
      const seriesTmdbId = parsePositiveInt(
        (seriesData as { tmdb_id?: unknown } | null)?.tmdb_id,
        { min: 1, max: 999_999_999 },
      );
      return {
        tmdbId: seriesTmdbId,
        season: epData.season_number,
        episode: epData.episode_number,
      };
    }
    return { tmdbId: null };
  }

  if (params.type === "tv" && params.seriesId && UUID_RE.test(params.seriesId)) {
    const { data: seriesData, error: sErr } = await supabaseAdmin
      .from("series")
      .select("id, tmdb_id")
      .eq("id", params.seriesId)
      .maybeSingle();
    if (!sErr && seriesData) {
      return {
        tmdbId: parsePositiveInt((seriesData as { tmdb_id?: unknown }).tmdb_id, {
          min: 1,
          max: 999_999_999,
        }),
      };
    }
  }

  return { tmdbId: null };
}

/**
 * Full server-side RiveStream playback authorization & embed URL resolution.
 * Enforces:
 * 1. Provider enabled & content type (movie/tv) enabled (unless `allowAdminTest` is true for verified admins).
 * 2. Strict input validation (type, TMDB ID, mode, and for TV: season + episode).
 * 3. MovieStream subscription entitlement & free preview limit (reusing existing subscription-rules).
 */
export async function authorizeRiveStreamPlayback(params: {
  userId: string;
  type: unknown;
  tmdbId?: unknown;
  mode?: unknown;
  season?: unknown;
  episode?: unknown;
  movieId?: string | undefined;
  seriesId?: string | undefined;
  episodeId?: string | undefined;
  allowAdminTest?: boolean;
}): Promise<RiveStreamAuthorizedPlaybackResult> {
  const type = normalizeRiveStreamType(params.type);
  if (!type) {
    return {
      success: false,
      provider: "rivestream",
      code: "INVALID_TYPE",
      error: "Invalid content type. Expected 'movie' or 'tv'.",
      status: 400,
    };
  }

  // Load config + verify subscription & preview allowance in parallel
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const [config, verification, rawPreviewRemaining] = await Promise.all([
    getRiveStreamConfig(),
    verifyActiveSubscription(supabaseAdmin, params.userId),
    getRemainingPreviewSeconds(supabaseAdmin, params.userId),
  ]);

  const isAdmin = verification.reason === "admin";
  const bypassProviderDisabled = Boolean(params.allowAdminTest && isAdmin);

  if (!config.enabled && !bypassProviderDisabled) {
    return {
      success: false,
      provider: "rivestream",
      code: "PROVIDER_DISABLED",
      error: "This streaming server is currently paused.",
      status: 503,
    };
  }

  if (!bypassProviderDisabled) {
    if (type === "movie" && !config.movieEnabled) {
      return {
        success: false,
        provider: "rivestream",
        code: "CONTENT_TYPE_DISABLED",
        error: "Movie playback on this server is currently paused.",
        status: 403,
      };
    }
    if (type === "tv" && !config.tvEnabled) {
      return {
        success: false,
        provider: "rivestream",
        code: "CONTENT_TYPE_DISABLED",
        error: "TV show playback on this server is currently paused.",
        status: 403,
      };
    }
  }

  const isPremium = verification.hasUnlimitedAccess;
  if (!isPremium && verification.reason === "promo-expired") {
    return {
      success: false,
      provider: "rivestream",
      code: "PROMO_EXPIRED",
      error: "Your promotional access has expired. Subscribe to continue watching on MovieStream.",
      status: 403,
      previewRemaining: 0,
    };
  }

  if (!isPremium && (rawPreviewRemaining ?? 0) <= 0) {
    return {
      success: false,
      provider: "rivestream",
      code: "PREVIEW_USED",
      error: "Your free preview has ended. Subscribe to unlock unlimited playback.",
      status: 403,
      previewRemaining: 0,
    };
  }

  // Resolve TMDB ID & TV season/episode from DB only if not already provided directly
  let resolvedTmdbId = params.tmdbId;
  let resolvedSeason = params.season;
  let resolvedEpisode = params.episode;

  if (
    resolvedTmdbId === undefined ||
    resolvedTmdbId === null ||
    resolvedTmdbId === "" ||
    (type === "tv" && (resolvedSeason === undefined || resolvedEpisode === undefined))
  ) {
    const dbCtx = await resolveCatalogTmdbContext({
      type,
      movieId: params.movieId,
      seriesId: params.seriesId,
      episodeId: params.episodeId,
    });
    if (
      (resolvedTmdbId === undefined || resolvedTmdbId === null || resolvedTmdbId === "") &&
      dbCtx.tmdbId
    ) {
      resolvedTmdbId = dbCtx.tmdbId;
    }
    if (type === "tv") {
      if (resolvedSeason === undefined && dbCtx.season !== undefined) {
        resolvedSeason = dbCtx.season;
      }
      if (resolvedEpisode === undefined && dbCtx.episode !== undefined) {
        resolvedEpisode = dbCtx.episode;
      }
    }
  }

  const hadCachedBefore = (() => {
    const parsedId = parsePositiveInt(resolvedTmdbId, { min: 1, max: 999_999_999 });
    const parsedMode =
      params.mode === undefined || params.mode === null || params.mode === ""
        ? config.defaultMode
        : normalizeRiveStreamMode(params.mode);
    if (!parsedId || !parsedMode) return false;
    const s = type === "tv" ? parsePositiveInt(resolvedSeason, { min: 1, max: 200 }) : "";
    const e = type === "tv" ? parsePositiveInt(resolvedEpisode, { min: 1, max: 5_000 }) : "";
    return embedUrlCache.has(
      `${config.baseUrl}|${type}|${parsedId}|${parsedMode}|${s ?? ""}|${e ?? ""}|nodl`,
    );
  })();

  const built = buildRiveStreamPlaybackUrl(
    {
      type,
      tmdbId: resolvedTmdbId,
      mode: params.mode,
      season: resolvedSeason,
      episode: resolvedEpisode,
      includeDownload: false,
    },
    {
      baseUrl: config.baseUrl,
      defaultMode: config.defaultMode,
      downloadsEnabled: config.downloadsEnabled,
    },
  );

  if (!built.success) {
    return built;
  }

  return {
    ...built,
    previewRemaining: isPremium ? null : rawPreviewRemaining,
    isPremium,
    cached: hadCachedBefore,
  };
}

// ---------------------------------------------------------------------------
// Safe TMDB Matching Engine (never overwrites existing TMDB IDs or metadata)
// ---------------------------------------------------------------------------

/**
 * Cleans Luganda/VJ prefixes or release tags (e.g., "VJ Junior - ", "[HD]", "(2024)")
 * before comparing titles against TMDB without mutating stored database titles.
 */
export function normalizeTitleForTmdbMatching(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(?:vj|dj)\s+[a-z0-9.'_-]+(?:\s*[-:|]\s*|\s+)/gi, " ")
    .replace(/\((?:19|20)\d{2}\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\b(?:translated|luganda|hd|4k|1080p|720p|webrip|bluray|season\s*\d+)\b/gi, " ")
    .replace(/[^a-z0-9\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function tokenJaccard(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = new Set(a.split(" ").filter(Boolean));
  const setB = new Set(b.split(" ").filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Scores a TMDB candidate against a MovieStream movie/series using normalized title
 * and release year proximity.
 */
export function scoreTmdbCandidate(
  target: { title: string; year: number | null },
  candidate: { title: string; originalTitle?: string | null; year: number | null },
): number {
  const normTarget = normalizeTitleForTmdbMatching(target.title);
  const normTitle = normalizeTitleForTmdbMatching(candidate.title);
  const normOriginal = candidate.originalTitle
    ? normalizeTitleForTmdbMatching(candidate.originalTitle)
    : "";

  if (!normTarget || (!normTitle && !normOriginal)) return 0;

  let titleScore = Math.max(
    tokenJaccard(normTarget, normTitle),
    normOriginal ? tokenJaccard(normTarget, normOriginal) : 0,
  );

  // Boost exact normalized match
  if (normTarget === normTitle || (normOriginal && normTarget === normOriginal)) {
    titleScore = 1;
  }

  let yearScore = 0.5; // Neutral when year is absent
  if (target.year && target.year >= 1900 && candidate.year && candidate.year >= 1900) {
    const diff = Math.abs(target.year - candidate.year);
    if (diff === 0) yearScore = 1;
    else if (diff === 1) yearScore = 0.85;
    else if (diff === 2) yearScore = 0.45;
    else yearScore = 0;
  }

  const combined = titleScore * 0.78 + yearScore * 0.22;
  return Number(Math.max(0, Math.min(1, combined)).toFixed(4));
}

export function classifyTmdbMatchCandidates(
  target: { title: string; year: number | null },
  candidates: Array<{
    tmdbId: number;
    title: string;
    originalTitle?: string | null;
    year: number | null;
    overview?: string;
    posterPath?: string | null;
    popularity?: number;
  }>,
): {
  decision: "auto-match" | "manual-review" | "no-match";
  bestCandidate: TmdbSearchCandidate | null;
  ranked: TmdbSearchCandidate[];
} {
  const ranked: TmdbSearchCandidate[] = candidates
    .filter((c) => Number.isInteger(c.tmdbId) && c.tmdbId > 0)
    .map((c) => ({
      tmdbId: c.tmdbId,
      title: c.title,
      originalTitle: c.originalTitle ?? c.title,
      year: c.year,
      overview: (c.overview ?? "").slice(0, 300),
      posterPath: c.posterPath ?? null,
      popularity: c.popularity ?? 0,
      score: scoreTmdbCandidate(target, c),
    }))
    .sort((a, b) => b.score - a.score || b.popularity - a.popularity)
    .slice(0, 5);

  const top = ranked[0] ?? null;
  if (!top || top.score < 0.55) {
    return { decision: "no-match", bestCandidate: null, ranked };
  }

  const second = ranked[1] ?? null;
  const margin = second ? top.score - second.score : 1;
  const yearCompatible =
    !target.year ||
    !top.year ||
    Math.abs(target.year - top.year) <= 1;

  // Auto-match ONLY when unambiguous, high-confidence, and release year aligns
  if (top.score >= 0.92 && margin >= 0.12 && yearCompatible) {
    return { decision: "auto-match", bestCandidate: top, ranked };
  }

  return { decision: "manual-review", bestCandidate: top, ranked };
}

export function isTmdbApiConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    getServerEnv("TMDB_READ_ACCESS_TOKEN", env)?.trim() ||
      getServerEnv("TMDB_API_KEY", env)?.trim(),
  );
}

export function getTmdbLookupSource(
  env: Record<string, string | undefined> = process.env,
): "tmdb-api" | "public-catalog" {
  return isTmdbApiConfigured(env) ? "tmdb-api" : "public-catalog";
}

function buildMetahubPosterUrl(imdbId: string): string {
  return `https://images.metahub.space/poster/medium/${imdbId}/img`;
}

function buildMetahubBackdropUrl(imdbId: string): string {
  return `https://images.metahub.space/background/medium/${imdbId}/img`;
}

function parseReleaseYearFromInfo(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1888 && raw <= 2100) {
    return raw;
  }
  if (typeof raw === "string") {
    const m = /(19|20)\d{2}/.exec(raw);
    if (m) return Number(m[0]);
  }
  return null;
}

function parseRatingNumber(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 10) return null;
  return Number(n.toFixed(1));
}

function resolveCandidatePosterUrl(cand: {
  posterUrl?: string | null;
  posterPath?: string | null;
}): string | null {
  if (cand.posterUrl && cand.posterUrl.startsWith("https://")) return cand.posterUrl;
  if (cand.posterPath) {
    if (cand.posterPath.startsWith("https://")) return cand.posterPath;
    if (cand.posterPath.startsWith("/")) return `https://image.tmdb.org/t/p/w500${cand.posterPath}`;
  }
  return null;
}

const CINEMETA_META_CACHE_MAX = 600;
const cinemetaMetaCache = new Map<
  string,
  {
    tmdbId: number | null;
    title: string;
    year: number | null;
    overview: string;
    posterUrl: string | null;
    backdropUrl: string | null;
    genres: string[];
    rating: number | null;
    seasonsCount?: number;
  } | null
>();

async function fetchCinemetaMeta(
  mediaType: RiveStreamContentType,
  imdbId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  tmdbId: number | null;
  title: string;
  year: number | null;
  overview: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  genres: string[];
  rating: number | null;
  seasonsCount?: number;
} | null> {
  if (!/^tt\d{5,10}$/.test(imdbId)) return null;
  const cacheKey = `${mediaType}:${imdbId}`;
  if (cinemetaMetaCache.has(cacheKey)) {
    return cinemetaMetaCache.get(cacheKey) ?? null;
  }

  const cinemetaType = mediaType === "tv" ? "series" : "movie";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_500);
  try {
    const res = await fetchImpl(
      `https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbId}.json`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { meta?: Record<string, unknown> };
    const meta = json?.meta;
    if (!meta || typeof meta !== "object") return null;

    const tmdbId = parsePositiveInt(meta["moviedb_id"], { min: 1, max: 999_999_999 });
    const title = String(meta["name"] ?? "").trim();
    const year = parseReleaseYearFromInfo(meta["releaseInfo"] ?? meta["year"]);
    const overview = String(meta["description"] ?? "").trim().slice(0, 600);
    const posterUrl =
      typeof meta["poster"] === "string" && meta["poster"].startsWith("https://")
        ? meta["poster"]
        : buildMetahubPosterUrl(imdbId);
    const backdropUrl =
      typeof meta["background"] === "string" && meta["background"].startsWith("https://")
        ? meta["background"]
        : buildMetahubBackdropUrl(imdbId);
    const genres = Array.isArray(meta["genres"])
      ? meta["genres"].filter((g): g is string => typeof g === "string" && g.trim().length > 0).slice(0, 5)
      : [];
    const rating = parseRatingNumber(meta["imdbRating"]);

    let seasonsCount: number | undefined;
    if (mediaType === "tv" && Array.isArray(meta["videos"])) {
      const seasonNums = new Set<number>();
      for (const v of meta["videos"] as Array<Record<string, unknown>>) {
        const s = parsePositiveInt(v["season"], { min: 1, max: 100 });
        if (s) seasonNums.add(s);
      }
      if (seasonNums.size > 0) seasonsCount = seasonNums.size;
    }

    const parsed = {
      tmdbId,
      title,
      year,
      overview,
      posterUrl,
      backdropUrl,
      genres,
      rating,
      ...(seasonsCount !== undefined ? { seasonsCount } : {}),
    };

    if (cinemetaMetaCache.size >= CINEMETA_META_CACHE_MAX) {
      const firstKey = cinemetaMetaCache.keys().next().value;
      if (firstKey !== undefined) cinemetaMetaCache.delete(firstKey);
    }
    cinemetaMetaCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Zero-key public movie/TV search + TMDB ID resolver backed by Cinemeta metadata.
 * Works out of the box even when `TMDB_API_KEY` / `TMDB_READ_ACCESS_TOKEN` are not set.
 */
export async function searchCinemetaCatalog(
  params: {
    type: RiveStreamContentType;
    title: string;
    year?: number | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<TmdbSearchCandidate[]> {
  const queryTitle = normalizeTitleForTmdbMatching(params.title) || params.title.trim();
  if (!queryTitle || queryTitle.length < 2) return [];

  const cinemetaType = params.type === "tv" ? "series" : "movie";
  const url = `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/top/search=${encodeURIComponent(queryTitle)}.json`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { metas?: Array<Record<string, unknown>> };
    const metas = Array.isArray(json.metas) ? json.metas : [];
    if (metas.length === 0) return [];

    // Pre-rank search results before resolving exact TMDB IDs (max 4 meta calls)
    const preRanked = metas
      .map((m) => {
        const imdbId = typeof m["id"] === "string" ? m["id"].trim() : "";
        const title = String(m["name"] ?? "").trim();
        const year = parseReleaseYearFromInfo(m["releaseInfo"] ?? m["year"]);
        if (!/^tt\d{5,10}$/.test(imdbId) || !title) return null;
        return {
          imdbId,
          title,
          year,
          posterUrl:
            typeof m["poster"] === "string" && m["poster"].startsWith("https://")
              ? m["poster"]
              : buildMetahubPosterUrl(imdbId),
          preScore: scoreTmdbCandidate(
            { title: params.title, year: params.year ?? null },
            { title, year },
          ),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.preScore - a.preScore)
      .slice(0, 4);

    const resolvedMetas = await Promise.all(
      preRanked.map(async (item) => {
        const meta = await fetchCinemetaMeta(params.type, item.imdbId, fetchImpl);
        if (!meta?.tmdbId) return null;
        return {
          tmdbId: meta.tmdbId,
          title: meta.title || item.title,
          originalTitle: meta.title || item.title,
          year: meta.year ?? item.year,
          overview: meta.overview.slice(0, 300),
          posterPath: null,
          posterUrl: meta.posterUrl || item.posterUrl,
          backdropUrl: meta.backdropUrl,
          popularity: meta.rating ? meta.rating * 10 : 10,
        };
      }),
    );

    const candidates = resolvedMetas.filter((x): x is NonNullable<typeof x> => x !== null);
    const classified = classifyTmdbMatchCandidates(
      { title: params.title, year: params.year ?? null },
      candidates,
    );

    return classified.ranked.map((r) => {
      const match = candidates.find((c) => c.tmdbId === r.tmdbId);
      return {
        ...r,
        posterUrl: match?.posterUrl ?? null,
        backdropUrl: match?.backdropUrl ?? null,
      };
    });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Searches TMDB v3 API (when configured) or falls back to the built-in zero-key Cinemeta TMDB resolver
 * for movies or TV shows by cleaned title + optional release year.
 */
export async function searchTmdbCatalog(
  params: {
    type: RiveStreamContentType;
    title: string;
    year?: number | null;
  },
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<TmdbSearchCandidate[]> {
  const bearerToken = getServerEnv("TMDB_READ_ACCESS_TOKEN", env)?.trim() ?? "";
  const apiKey = getServerEnv("TMDB_API_KEY", env)?.trim() ?? "";
  const queryTitle = normalizeTitleForTmdbMatching(params.title) || params.title.trim();
  if (!queryTitle) return [];

  if (bearerToken || apiKey) {
    const endpoint = params.type === "tv" ? "search/tv" : "search/movie";
    const url = new URL(`https://api.themoviedb.org/3/${endpoint}`);
    url.searchParams.set("query", queryTitle);
    url.searchParams.set("include_adult", "false");
    url.searchParams.set("language", "en-US");
    url.searchParams.set("page", "1");
    if (params.year && params.year >= 1900 && params.year <= 2100) {
      url.searchParams.set(
        params.type === "tv" ? "first_air_date_year" : "year",
        String(params.year),
      );
    }
    if (!bearerToken && apiKey) {
      url.searchParams.set("api_key", apiKey);
    }

    const headers: Record<string, string> = { Accept: "application/json" };
    if (bearerToken) {
      headers["Authorization"] = `Bearer ${bearerToken}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await fetchImpl(url.toString(), {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (res.ok) {
        const json = (await res.json()) as { results?: Array<Record<string, unknown>> };
        const rows = Array.isArray(json.results) ? json.results : [];
        const mapped = rows
          .map((item) => {
            const id = parsePositiveInt(item["id"], { min: 1, max: 999_999_999 });
            if (!id) return null;
            const rawTitle =
              params.type === "tv"
                ? String(item["name"] ?? "")
                : String(item["title"] ?? "");
            const rawOriginal =
              params.type === "tv"
                ? String(item["original_name"] ?? rawTitle)
                : String(item["original_title"] ?? rawTitle);
            const dateStr =
              params.type === "tv"
                ? String(item["first_air_date"] ?? "")
                : String(item["release_date"] ?? "");
            const yearMatch = /^(\d{4})/.exec(dateStr);
            const year = yearMatch ? Number(yearMatch[1]) : null;
            const posterPath =
              typeof item["poster_path"] === "string" ? item["poster_path"] : null;
            const backdropPath =
              typeof item["backdrop_path"] === "string" ? item["backdrop_path"] : null;
            return {
              tmdbId: id,
              title: rawTitle.trim(),
              originalTitle: rawOriginal.trim(),
              year,
              overview: String(item["overview"] ?? "").slice(0, 300),
              posterPath,
              posterUrl: posterPath ? `https://image.tmdb.org/t/p/w500${posterPath}` : null,
              backdropUrl: backdropPath ? `https://image.tmdb.org/t/p/w780${backdropPath}` : null,
              popularity: typeof item["popularity"] === "number" ? item["popularity"] : 0,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null && Boolean(x.title));

        if (mapped.length > 0) {
          const classified = classifyTmdbMatchCandidates(
            { title: params.title, year: params.year ?? null },
            mapped,
          );
          return classified.ranked.map((r) => {
            const m = mapped.find((item) => item.tmdbId === r.tmdbId);
            return {
              ...r,
              posterUrl: m?.posterUrl ?? null,
              backdropUrl: m?.backdropUrl ?? null,
            };
          });
        }
      }
    } catch {
      // Fall through to zero-key public catalog resolver
    } finally {
      clearTimeout(timer);
    }
  }

  // Zero-key public fallback (Cinemeta -> TMDB moviedb_id + official posters)
  return searchCinemetaCatalog(params, fetchImpl);
}

/**
 * Safely runs batch TMDB matching for movies/series that currently have `tmdb_id IS NULL`.
 * - Works immediately using TMDB API (if configured) OR the built-in zero-key Cinemeta TMDB resolver.
 * - NEVER overwrites existing `tmdb_id` or existing non-empty metadata.
 * - NEVER touches Bunny Stream.
 * - Auto-assigns ONLY high-confidence unambiguous matches (score >= 0.92, margin >= 0.12).
 * - Queues ambiguous matches into `tmdb_match_reviews` for manual admin approval.
 */
export async function runSafeTmdbBatchMatching(params: {
  mediaType: RiveStreamContentType;
  limit?: number;
  offset?: number;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<{
  scanned: number;
  autoMatched: number;
  queuedForReview: number;
  unmatched: number;
  tmdbApiConfigured: boolean;
  lookupSource: "tmdb-api" | "public-catalog";
}> {
  const lookupSource = getTmdbLookupSource(params.env);

  await ensureRiveStreamSchema();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const limit = Math.max(1, Math.min(40, params.limit ?? 20));
  const offset = Math.max(0, Math.min(50_000, params.offset ?? 0));
  const table = params.mediaType === "tv" ? "series" : "movies";

  // Fetch already-reviewed record IDs so repeated batches move forward cleanly instead of re-scanning
  const { data: existingReviews } = await supabaseAdmin
    .from("tmdb_match_reviews")
    .select("record_id")
    .eq("media_type", params.mediaType)
    .limit(2000);
  const reviewedIds = new Set<string>(
    Array.isArray(existingReviews)
      ? existingReviews.map((r) => String((r as { record_id: string }).record_id))
      : [],
  );

  // Pull a slightly wider window to account for already-reviewed items
  const windowSize = Math.min(limit * 3, 120);
  const { data: rawRows, error } = await supabaseAdmin
    .from(table)
    .select("id, title, release_year, tmdb_id, poster_url, backdrop_url, description")
    .is("tmdb_id", null)
    .order("created_at", { ascending: false })
    .range(offset, offset + windowSize - 1);

  if (error || !Array.isArray(rawRows) || rawRows.length === 0) {
    return {
      scanned: 0,
      autoMatched: 0,
      queuedForReview: 0,
      unmatched: 0,
      tmdbApiConfigured: true,
      lookupSource,
    };
  }

  const rows = rawRows
    .filter((r) => !reviewedIds.has(String((r as { id: string }).id)))
    .slice(0, limit);

  if (rows.length === 0) {
    return {
      scanned: 0,
      autoMatched: 0,
      queuedForReview: 0,
      unmatched: 0,
      tmdbApiConfigured: true,
      lookupSource,
    };
  }

  let autoMatched = 0;
  let queuedForReview = 0;
  let unmatched = 0;
  const nowIso = new Date().toISOString();

  // Process in small concurrent chunks of 4 for fast throughput without overloading upstream
  const chunkSize = 4;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    await Promise.all(
      chunk.map(async (row) => {
        const rec = row as {
          id: string;
          title: string;
          release_year?: number | null;
          tmdb_id?: number | null;
          poster_url?: string | null;
          backdrop_url?: string | null;
          description?: string | null;
        };
        if (rec.tmdb_id) return;

        const candidates = await searchTmdbCatalog(
          {
            type: params.mediaType,
            title: rec.title,
            year: rec.release_year ?? null,
          },
          params.env,
          params.fetchImpl,
        );

        const classified = classifyTmdbMatchCandidates(
          { title: rec.title, year: rec.release_year ?? null },
          candidates,
        );

        if (classified.decision === "auto-match" && classified.bestCandidate) {
          const matchedMeta = candidates.find(
            (c) => c.tmdbId === classified.bestCandidate?.tmdbId,
          );
          const patch: {
            tmdb_id: number;
            updated_at: string;
            poster_url?: string;
            backdrop_url?: string;
            description?: string;
          } = {
            tmdb_id: classified.bestCandidate.tmdbId,
            updated_at: nowIso,
          };
          // Backfill missing poster/backdrop/description ONLY if currently empty (never overwrite existing metadata)
          const candPoster = matchedMeta ? resolveCandidatePosterUrl(matchedMeta) : null;
          if ((!rec.poster_url || !rec.poster_url.trim()) && candPoster) {
            patch.poster_url = candPoster;
          }
          if (
            (!rec.backdrop_url || !rec.backdrop_url.trim()) &&
            matchedMeta?.backdropUrl &&
            matchedMeta.backdropUrl.startsWith("https://")
          ) {
            patch.backdrop_url = matchedMeta.backdropUrl;
          }
          if ((!rec.description || !rec.description.trim()) && classified.bestCandidate.overview) {
            patch.description = classified.bestCandidate.overview;
          }

          const { error: updErr } = await supabaseAdmin
            .from(table)
            .update(patch)
            .eq("id", rec.id)
            .is("tmdb_id", null); // Atomic guard: never overwrite an already-populated tmdb_id
          if (!updErr) {
            autoMatched += 1;
          }
        } else if (classified.decision === "manual-review" && classified.ranked.length > 0) {
          await supabaseAdmin.from("tmdb_match_reviews").upsert(
            {
              media_type: params.mediaType,
              record_id: rec.id,
              record_title: rec.title,
              record_year: rec.release_year ?? null,
              status: "pending",
              selected_tmdb_id: classified.bestCandidate?.tmdbId ?? null,
              candidates: classified.ranked as unknown as never,
              confidence: classified.bestCandidate?.score ?? null,
              updated_at: nowIso,
            },
            { onConflict: "media_type,record_id" },
          );
          queuedForReview += 1;
        } else {
          unmatched += 1;
        }
      }),
    );
  }

  return {
    scanned: rows.length,
    autoMatched,
    queuedForReview,
    unmatched,
    tmdbApiConfigured: true,
    lookupSource,
  };
}

/**
 * Safely assigns a verified TMDB ID to a movie or series without overwriting any other metadata.
 * When `allowOverwrite` is false (default), only populates records where `tmdb_id IS NULL`.
 */
export async function assignTmdbIdToCatalogRecord(params: {
  mediaType: RiveStreamContentType;
  recordId: string;
  tmdbId: number;
  allowOverwrite?: boolean;
  reviewId?: string | undefined;
  reviewedBy: string;
}): Promise<{ ok: true; tmdbId: number } | { ok: false; error: string }> {
  if (!UUID_RE.test(params.recordId)) {
    return { ok: false, error: "Invalid catalog record ID." };
  }
  const cleanTmdbId = parsePositiveInt(params.tmdbId, { min: 1, max: 999_999_999 });
  if (!cleanTmdbId) {
    return { ok: false, error: "TMDB ID must be a positive integer." };
  }

  await ensureRiveStreamSchema();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const table = params.mediaType === "tv" ? "series" : "movies";
  const nowIso = new Date().toISOString();

  const baseQuery = supabaseAdmin
    .from(table)
    .update({ tmdb_id: cleanTmdbId, updated_at: nowIso })
    .eq("id", params.recordId);

  const { error } = params.allowOverwrite
    ? await baseQuery
    : await baseQuery.is("tmdb_id", null);

  if (error) {
    return { ok: false, error: error.message || "Failed to update TMDB ID." };
  }

  if (params.reviewId && UUID_RE.test(params.reviewId)) {
    await supabaseAdmin
      .from("tmdb_match_reviews")
      .update({
        status: "approved",
        selected_tmdb_id: cleanTmdbId,
        reviewed_by: params.reviewedBy,
        reviewed_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", params.reviewId);
  }

  return { ok: true, tmdbId: cleanTmdbId };
}

// ---------------------------------------------------------------------------
// RiveStream Frontend Browse Catalog (MovieStream DB + Live TMDB + Curated)
// ---------------------------------------------------------------------------

export type RiveStreamCatalogItem = {
  id: string;
  tmdbId: number;
  type: RiveStreamContentType;
  title: string;
  releaseYear: number | null;
  overview: string;
  genres: string[];
  rating: number | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  seasonsCount?: number | undefined;
  source: "catalog" | "tmdb" | "featured";
  catalogSlug?: string | null | undefined;
  catalogRecordId?: string | null | undefined;
};

export type RiveStreamCatalogResponse = {
  config: RiveStreamPublicConfig;
  items: RiveStreamCatalogItem[];
  tmdbLiveEnabled: boolean;
};

const CURATED_RIVESTREAM_ITEMS: RiveStreamCatalogItem[] = [
  {
    id: "featured-movie-533535",
    tmdbId: 533535,
    type: "movie",
    title: "Deadpool & Wolverine",
    releaseYear: 2024,
    overview:
      "A listless Wade Wilson toils away in civilian life until his homeworld faces an existential threat, forcing him to team up with an even more reluctant Wolverine.",
    genres: ["Action", "Comedy", "Sci-Fi"],
    rating: 7.7,
    posterUrl: buildMetahubPosterUrl("tt6263850"),
    backdropUrl: buildMetahubBackdropUrl("tt6263850"),
    source: "featured",
  },
  {
    id: "featured-movie-693134",
    tmdbId: 693134,
    type: "movie",
    title: "Dune: Part Two",
    releaseYear: 2024,
    overview:
      "Paul Atreides unites with Chani and the Fremen while seeking revenge against the conspirators who destroyed his family.",
    genres: ["Sci-Fi", "Adventure"],
    rating: 8.2,
    posterUrl: buildMetahubPosterUrl("tt15239678"),
    backdropUrl: buildMetahubBackdropUrl("tt15239678"),
    source: "featured",
  },
  {
    id: "featured-movie-872585",
    tmdbId: 872585,
    type: "movie",
    title: "Oppenheimer",
    releaseYear: 2023,
    overview:
      "The story of American scientist J. Robert Oppenheimer and his role in the development of the atomic bomb.",
    genres: ["Drama", "History"],
    rating: 8.1,
    posterUrl: buildMetahubPosterUrl("tt15398776"),
    backdropUrl: buildMetahubBackdropUrl("tt15398776"),
    source: "featured",
  },
  {
    id: "featured-movie-157336",
    tmdbId: 157336,
    type: "movie",
    title: "Interstellar",
    releaseYear: 2014,
    overview:
      "The adventures of a group of explorers who make use of a newly discovered wormhole to surpass the limitations on human space travel.",
    genres: ["Adventure", "Drama", "Sci-Fi"],
    rating: 8.4,
    posterUrl: buildMetahubPosterUrl("tt0816692"),
    backdropUrl: buildMetahubBackdropUrl("tt0816692"),
    source: "featured",
  },
  {
    id: "featured-movie-27205",
    tmdbId: 27205,
    type: "movie",
    title: "Inception",
    releaseYear: 2010,
    overview:
      "Cobb, a skilled thief who commits corporate espionage by infiltrating the subconscious of his targets, is offered a chance to regain his old life.",
    genres: ["Action", "Sci-Fi", "Thriller"],
    rating: 8.4,
    posterUrl: buildMetahubPosterUrl("tt1375666"),
    backdropUrl: buildMetahubBackdropUrl("tt1375666"),
    source: "featured",
  },
  {
    id: "featured-movie-155",
    tmdbId: 155,
    type: "movie",
    title: "The Dark Knight",
    releaseYear: 2008,
    overview:
      "Batman raises the stakes in his war on crime with Lt. Jim Gordon and District Attorney Harvey Dent against a criminal mastermind known as the Joker.",
    genres: ["Drama", "Action", "Crime"],
    rating: 8.5,
    posterUrl: buildMetahubPosterUrl("tt0468569"),
    backdropUrl: buildMetahubBackdropUrl("tt0468569"),
    source: "featured",
  },
  {
    id: "featured-movie-558449",
    tmdbId: 558449,
    type: "movie",
    title: "Gladiator II",
    releaseYear: 2024,
    overview:
      "Years after witnessing the death of the revered hero Maximus, Lucius is forced to enter the Colosseum after his home is conquered by Rome's tyrannical Emperors.",
    genres: ["Action", "Adventure", "Drama"],
    rating: 6.8,
    posterUrl: buildMetahubPosterUrl("tt9218128"),
    backdropUrl: buildMetahubBackdropUrl("tt9218128"),
    source: "featured",
  },
  {
    id: "featured-movie-603692",
    tmdbId: 603692,
    type: "movie",
    title: "John Wick: Chapter 4",
    releaseYear: 2023,
    overview:
      "With the price on his head ever increasing, John Wick uncovers a path to defeating The High Table across New York, Paris, Osaka, and Berlin.",
    genres: ["Action", "Thriller", "Crime"],
    rating: 7.7,
    posterUrl: buildMetahubPosterUrl("tt10366206"),
    backdropUrl: buildMetahubBackdropUrl("tt10366206"),
    source: "featured",
  },
  {
    id: "featured-movie-299534",
    tmdbId: 299534,
    type: "movie",
    title: "Avengers: Endgame",
    releaseYear: 2019,
    overview:
      "After the devastating events of Infinity War, the Avengers assemble once more to reverse Thanos' actions and restore balance to the universe.",
    genres: ["Adventure", "Sci-Fi", "Action"],
    rating: 8.3,
    posterUrl: buildMetahubPosterUrl("tt4154796"),
    backdropUrl: buildMetahubBackdropUrl("tt4154796"),
    source: "featured",
  },
  {
    id: "featured-movie-76600",
    tmdbId: 76600,
    type: "movie",
    title: "Avatar: The Way of Water",
    releaseYear: 2022,
    overview:
      "Set more than a decade after the events of the first film, Jake Sully and Neytiri fight to keep their family safe across the oceans of Pandora.",
    genres: ["Sci-Fi", "Adventure", "Action"],
    rating: 7.6,
    posterUrl: buildMetahubPosterUrl("tt1630029"),
    backdropUrl: buildMetahubBackdropUrl("tt1630029"),
    source: "featured",
  },
  {
    id: "featured-movie-361743",
    tmdbId: 361743,
    type: "movie",
    title: "Top Gun: Maverick",
    releaseYear: 2022,
    overview:
      "After more than thirty years of service as one of the Navy's top aviators, Pete Mitchell trains a detachment of TOP GUN graduates for a specialized mission.",
    genres: ["Action", "Drama"],
    rating: 8.2,
    posterUrl: buildMetahubPosterUrl("tt1745960"),
    backdropUrl: buildMetahubBackdropUrl("tt1745960"),
    source: "featured",
  },
  {
    id: "featured-movie-569094",
    tmdbId: 569094,
    type: "movie",
    title: "Spider-Man: Across the Spider-Verse",
    releaseYear: 2023,
    overview:
      "Miles Morales catapults across the Multiverse, where he encounters a team of Spider-People charged with protecting its very existence.",
    genres: ["Animation", "Action", "Adventure"],
    rating: 8.4,
    posterUrl: buildMetahubPosterUrl("tt9362722"),
    backdropUrl: buildMetahubBackdropUrl("tt9362722"),
    source: "featured",
  },
  {
    id: "featured-movie-1184918",
    tmdbId: 1184918,
    type: "movie",
    title: "The Wild Robot",
    releaseYear: 2024,
    overview:
      "After a shipwreck, an intelligent robot called Roz is stranded on an uninhabited island and adapts to the harsh surroundings by bonding with the island's animals.",
    genres: ["Animation", "Sci-Fi", "Family"],
    rating: 8.3,
    posterUrl: buildMetahubPosterUrl("tt29623480"),
    backdropUrl: buildMetahubBackdropUrl("tt29623480"),
    source: "featured",
  },
  {
    id: "featured-movie-603",
    tmdbId: 603,
    type: "movie",
    title: "The Matrix",
    releaseYear: 1999,
    overview:
      "A computer hacker learns from mysterious rebels about the true nature of his reality and his role in the war against its controllers.",
    genres: ["Action", "Sci-Fi"],
    rating: 8.2,
    posterUrl: buildMetahubPosterUrl("tt0133093"),
    backdropUrl: buildMetahubBackdropUrl("tt0133093"),
    source: "featured",
  },
  {
    id: "featured-movie-912649",
    tmdbId: 912649,
    type: "movie",
    title: "Venom: The Last Dance",
    releaseYear: 2024,
    overview:
      "Eddie and Venom are on the run, hunted by both of their worlds, forcing the duo into a devastating decision that brings the curtains down on their last dance.",
    genres: ["Action", "Sci-Fi", "Adventure"],
    rating: 6.8,
    posterUrl: buildMetahubPosterUrl("tt16366836"),
    backdropUrl: buildMetahubBackdropUrl("tt16366836"),
    source: "featured",
  },
  {
    id: "featured-movie-1022789",
    tmdbId: 1022789,
    type: "movie",
    title: "Inside Out 2",
    releaseYear: 2024,
    overview:
      "Teenager Riley's mind headquarters undergoes a sudden demolition to make room for brand-new emotions led by Anxiety.",
    genres: ["Animation", "Family", "Comedy"],
    rating: 7.6,
    posterUrl: buildMetahubPosterUrl("tt22022452"),
    backdropUrl: buildMetahubBackdropUrl("tt22022452"),
    source: "featured",
  },
  {
    id: "featured-tv-1396",
    tmdbId: 1396,
    type: "tv",
    title: "Breaking Bad",
    releaseYear: 2008,
    overview:
      "A chemistry teacher diagnosed with inoperable lung cancer turns to manufacturing and selling methamphetamine with a former student to secure his family's future.",
    genres: ["Drama", "Crime"],
    rating: 8.9,
    posterUrl: buildMetahubPosterUrl("tt0903747"),
    backdropUrl: buildMetahubBackdropUrl("tt0903747"),
    seasonsCount: 5,
    source: "featured",
  },
  {
    id: "featured-tv-1399",
    tmdbId: 1399,
    type: "tv",
    title: "Game of Thrones",
    releaseYear: 2011,
    overview:
      "Seven noble families fight for control of the mythical land of Westeros while an ancient enemy returns after being dormant for millennia.",
    genres: ["Fantasy", "Drama", "Action"],
    rating: 8.4,
    posterUrl: buildMetahubPosterUrl("tt0944947"),
    backdropUrl: buildMetahubBackdropUrl("tt0944947"),
    seasonsCount: 8,
    source: "featured",
  },
  {
    id: "featured-tv-66732",
    tmdbId: 66732,
    type: "tv",
    title: "Stranger Things",
    releaseYear: 2016,
    overview:
      "When a young boy vanishes, a small town uncovers a mystery involving secret experiments, terrifying supernatural forces, and one strange little girl.",
    genres: ["Drama", "Sci-Fi", "Mystery"],
    rating: 8.6,
    posterUrl: buildMetahubPosterUrl("tt4574334"),
    backdropUrl: buildMetahubBackdropUrl("tt4574334"),
    seasonsCount: 4,
    source: "featured",
  },
  {
    id: "featured-tv-100088",
    tmdbId: 100088,
    type: "tv",
    title: "The Last of Us",
    releaseYear: 2023,
    overview:
      "Twenty years after modern civilization has been destroyed, Joel, a hardened survivor, is hired to smuggle Ellie out of an oppressive quarantine zone.",
    genres: ["Drama", "Action"],
    rating: 8.6,
    posterUrl: buildMetahubPosterUrl("tt3581920"),
    backdropUrl: buildMetahubBackdropUrl("tt3581920"),
    seasonsCount: 2,
    source: "featured",
  },
  {
    id: "featured-tv-94997",
    tmdbId: 94997,
    type: "tv",
    title: "House of the Dragon",
    releaseYear: 2022,
    overview:
      "The Targaryen dynasty is at the absolute apex of its power, with more than 15 dragons under their yoke, before an internal war threatens to tear the realm apart.",
    genres: ["Fantasy", "Drama", "Action"],
    rating: 8.4,
    posterUrl: buildMetahubPosterUrl("tt11198330"),
    backdropUrl: buildMetahubBackdropUrl("tt11198330"),
    seasonsCount: 2,
    source: "featured",
  },
  {
    id: "featured-tv-71446",
    tmdbId: 71446,
    type: "tv",
    title: "Money Heist",
    releaseYear: 2017,
    overview:
      "To carry out the biggest heist in history, a mysterious man called The Professor recruits a band of eight robbers with a single characteristic: none of them has anything to lose.",
    genres: ["Crime", "Drama"],
    rating: 8.2,
    posterUrl: buildMetahubPosterUrl("tt6468322"),
    backdropUrl: buildMetahubBackdropUrl("tt6468322"),
    seasonsCount: 3,
    source: "featured",
  },
  {
    id: "featured-tv-93405",
    tmdbId: 93405,
    type: "tv",
    title: "Squid Game",
    releaseYear: 2021,
    overview:
      "Hundreds of cash-strapped players accept a strange invitation to compete in children's games for a tempting prize with deadly high stakes.",
    genres: ["Action", "Mystery", "Drama"],
    rating: 7.9,
    posterUrl: buildMetahubPosterUrl("tt10919420"),
    backdropUrl: buildMetahubBackdropUrl("tt10919420"),
    seasonsCount: 2,
    source: "featured",
  },
  {
    id: "featured-tv-76479",
    tmdbId: 76479,
    type: "tv",
    title: "The Boys",
    releaseYear: 2019,
    overview:
      "A group of vigilantes set out to take down corrupt superheroes who abuse their superpowers rather than use them for good.",
    genres: ["Sci-Fi", "Action", "Drama"],
    rating: 8.5,
    posterUrl: buildMetahubPosterUrl("tt1190634"),
    backdropUrl: buildMetahubBackdropUrl("tt1190634"),
    seasonsCount: 4,
    source: "featured",
  },
  {
    id: "featured-tv-60574",
    tmdbId: 60574,
    type: "tv",
    title: "Peaky Blinders",
    releaseYear: 2013,
    overview:
      "A gangster family epic set in 1900s England, centering on a gang who sew razor blades in the peaks of their caps and their fierce boss Tommy Shelby.",
    genres: ["Drama", "Crime"],
    rating: 8.5,
    posterUrl: buildMetahubPosterUrl("tt2442560"),
    backdropUrl: buildMetahubBackdropUrl("tt2442560"),
    seasonsCount: 6,
    source: "featured",
  },
  {
    id: "featured-tv-126308",
    tmdbId: 126308,
    type: "tv",
    title: "Shōgun",
    releaseYear: 2024,
    overview:
      "In Japan in the year 1600, Lord Yoshii Toranaga fights for his life as his enemies on the Council of Regents unite against him.",
    genres: ["Drama", "War"],
    rating: 8.5,
    posterUrl: buildMetahubPosterUrl("tt2788316"),
    backdropUrl: buildMetahubBackdropUrl("tt2788316"),
    seasonsCount: 1,
    source: "featured",
  },
  {
    id: "featured-tv-106379",
    tmdbId: 106379,
    type: "tv",
    title: "Fallout",
    releaseYear: 2024,
    overview:
      "Two hundred years after the apocalypse, the gentle denizens of luxury fallout shelters are forced to return to the irradiated hellscape their ancestors left behind.",
    genres: ["Sci-Fi", "Action", "Drama"],
    rating: 8.3,
    posterUrl: buildMetahubPosterUrl("tt12637874"),
    backdropUrl: buildMetahubBackdropUrl("tt12637874"),
    seasonsCount: 1,
    source: "featured",
  },
  {
    id: "featured-tv-95396",
    tmdbId: 95396,
    type: "tv",
    title: "Severance",
    releaseYear: 2022,
    overview:
      "Mark leads a team of office workers whose memories have been surgically divided between their work and personal lives.",
    genres: ["Drama", "Mystery", "Sci-Fi"],
    rating: 8.4,
    posterUrl: buildMetahubPosterUrl("tt11280740"),
    backdropUrl: buildMetahubBackdropUrl("tt11280740"),
    seasonsCount: 2,
    source: "featured",
  },
];

const CINEMETA_CATALOG_TTL_MS = 1000 * 60 * 15;
let cinemetaCatalogCache: { items: RiveStreamCatalogItem[]; expiresAt: number } | null = null;

/**
 * Fetches live popular & top-rated movies and TV series with verified TMDB IDs (`moviedb_id`)
 * and official WebP posters from Cinemeta's public catalog (zero API key required).
 */
export async function fetchCinemetaCatalogItems(
  fetchImpl?: typeof fetch,
): Promise<RiveStreamCatalogItem[]> {
  // Keep unit tests deterministic and offline unless a custom fetchImpl is injected
  if (process.env["VITEST"] && !fetchImpl) {
    return [];
  }

  const now = Date.now();
  if (!fetchImpl && cinemetaCatalogCache && cinemetaCatalogCache.expiresAt > now) {
    return cinemetaCatalogCache.items;
  }

  const activeFetch = fetchImpl ?? fetch;
  const feeds: Array<{ mediaType: RiveStreamContentType; url: string }> = [
    { mediaType: "movie", url: "https://cinemeta-catalogs.strem.io/top/catalog/movie/top.json" },
    {
      mediaType: "movie",
      url: "https://cinemeta-catalogs.strem.io/top/catalog/movie/top/skip=50.json",
    },
    {
      mediaType: "movie",
      url: "https://cinemeta-catalogs.strem.io/imdbRating/catalog/movie/imdbRating.json",
    },
    { mediaType: "tv", url: "https://cinemeta-catalogs.strem.io/top/catalog/series/top.json" },
    {
      mediaType: "tv",
      url: "https://cinemeta-catalogs.strem.io/top/catalog/series/top/skip=50.json",
    },
    {
      mediaType: "tv",
      url: "https://cinemeta-catalogs.strem.io/imdbRating/catalog/series/imdbRating.json",
    },
  ];

  const fetchFeed = async (feed: {
    mediaType: RiveStreamContentType;
    url: string;
  }): Promise<RiveStreamCatalogItem[]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_500);
    try {
      const res = await activeFetch(feed.url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { metas?: Array<Record<string, unknown>> };
      const metas = Array.isArray(json.metas) ? json.metas : [];
      const parsed: RiveStreamCatalogItem[] = [];

      for (const m of metas) {
        const tmdbId = parsePositiveInt(m["moviedb_id"], { min: 1, max: 999_999_999 });
        const title = String(m["name"] ?? "").trim();
        if (!tmdbId || !title) continue;

        const imdbId = typeof m["id"] === "string" && /^tt\d{5,10}$/.test(m["id"]) ? m["id"] : null;
        const posterUrl =
          typeof m["poster"] === "string" && m["poster"].startsWith("https://")
            ? m["poster"]
            : imdbId
              ? buildMetahubPosterUrl(imdbId)
              : null;
        const backdropUrl =
          typeof m["background"] === "string" && m["background"].startsWith("https://")
            ? m["background"]
            : imdbId
              ? buildMetahubBackdropUrl(imdbId)
              : null;
        const genres = Array.isArray(m["genres"])
          ? m["genres"].filter((g): g is string => typeof g === "string" && g.trim().length > 0).slice(0, 4)
          : [];
        const rating = parseRatingNumber(m["imdbRating"]);
        const releaseYear = parseReleaseYearFromInfo(m["releaseInfo"] ?? m["year"]);
        const overview = String(m["description"] ?? "").trim().slice(0, 420);

        let seasonsCount: number | undefined;
        if (feed.mediaType === "tv") {
          if (Array.isArray(m["videos"])) {
            const seasons = new Set<number>();
            for (const v of m["videos"] as Array<Record<string, unknown>>) {
              const s = parsePositiveInt(v["season"], { min: 1, max: 100 });
              if (s) seasons.add(s);
            }
            seasonsCount = seasons.size > 0 ? seasons.size : 3;
          } else {
            seasonsCount = 3;
          }
        }

        parsed.push({
          id: `tmdb-${feed.mediaType}-${tmdbId}`,
          tmdbId,
          type: feed.mediaType,
          title,
          releaseYear,
          overview,
          genres,
          rating,
          posterUrl,
          backdropUrl,
          ...(seasonsCount !== undefined ? { seasonsCount } : {}),
          source: "tmdb",
        });
      }
      return parsed;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  const results = await Promise.all(feeds.map(fetchFeed));
  const dedup = new Map<string, RiveStreamCatalogItem>();
  for (const list of results) {
    for (const item of list) {
      const key = `${item.type}:${item.tmdbId}`;
      if (!dedup.has(key)) {
        dedup.set(key, item);
      }
    }
  }
  const combined = Array.from(dedup.values());
  if (!fetchImpl && combined.length > 0) {
    cinemetaCatalogCache = { items: combined, expiresAt: now + CINEMETA_CATALOG_TTL_MS };
  }
  return combined;
}

const TMDB_TRENDING_TTL_MS = 1000 * 60 * 15;
let tmdbTrendingCache: { items: RiveStreamCatalogItem[]; expiresAt: number } | null = null;

async function fetchTmdbTrendingItems(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<RiveStreamCatalogItem[]> {
  const bearerToken = getServerEnv("TMDB_READ_ACCESS_TOKEN", env)?.trim() ?? "";
  const apiKey = getServerEnv("TMDB_API_KEY", env)?.trim() ?? "";
  if (!bearerToken && !apiKey) return [];

  const now = Date.now();
  if (tmdbTrendingCache && tmdbTrendingCache.expiresAt > now) {
    return tmdbTrendingCache.items;
  }

  const fetchList = async (mediaType: RiveStreamContentType): Promise<RiveStreamCatalogItem[]> => {
    const url = new URL(`https://api.themoviedb.org/3/trending/${mediaType}/week`);
    url.searchParams.set("language", "en-US");
    if (!bearerToken && apiKey) {
      url.searchParams.set("api_key", apiKey);
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (bearerToken) headers["Authorization"] = `Bearer ${bearerToken}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_500);
    try {
      const res = await fetchImpl(url.toString(), {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { results?: Array<Record<string, unknown>> };
      const rows = Array.isArray(json.results) ? json.results : [];
      return rows
        .map((row): RiveStreamCatalogItem | null => {
          const tmdbId = parsePositiveInt(row["id"], { min: 1, max: 999_999_999 });
          if (!tmdbId) return null;
          const title =
            mediaType === "tv" ? String(row["name"] ?? "").trim() : String(row["title"] ?? "").trim();
          if (!title) return null;
          const dateStr =
            mediaType === "tv"
              ? String(row["first_air_date"] ?? "")
              : String(row["release_date"] ?? "");
          const ym = /^(\d{4})/.exec(dateStr);
          const posterPath = typeof row["poster_path"] === "string" ? row["poster_path"] : null;
          const backdropPath =
            typeof row["backdrop_path"] === "string" ? row["backdrop_path"] : null;
          const voteAvg = typeof row["vote_average"] === "number" ? Number(row["vote_average"].toFixed(1)) : null;
          return {
            id: `tmdb-${mediaType}-${tmdbId}`,
            tmdbId,
            type: mediaType,
            title,
            releaseYear: ym ? Number(ym[1]) : null,
            overview: String(row["overview"] ?? "").slice(0, 320),
            genres: [],
            rating: voteAvg && voteAvg > 0 ? voteAvg : null,
            posterUrl: posterPath ? `https://image.tmdb.org/t/p/w500${posterPath}` : null,
            backdropUrl: backdropPath ? `https://image.tmdb.org/t/p/w780${backdropPath}` : null,
            ...(mediaType === "tv" ? { seasonsCount: 5 } : {}),
            source: "tmdb",
          };
        })
        .filter((x): x is RiveStreamCatalogItem => x !== null);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  const [movies, tv] = await Promise.all([fetchList("movie"), fetchList("tv")]);
  const combined = [...movies, ...tv];
  if (combined.length > 0) {
    tmdbTrendingCache = { items: combined, expiresAt: now + TMDB_TRENDING_TTL_MS };
  }
  return combined;
}

function buildRiveStreamCatalogSlug(title: string, tmdbId: number, type: RiveStreamContentType): string {
  const base = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${base || type}-tmdb-${tmdbId}`;
}

export type RiveStreamCatalogImportSummary = {
  fetchedMovies: number;
  fetchedSeries: number;
  importedMovies: number;
  updatedMovies: number;
  importedSeries: number;
  updatedSeries: number;
  skippedExisting: number;
  bunnyUploadsTriggered: 0;
};

/**
 * Fetches real popular/top-rated Movies & TV Series (with official posters, backdrops, descriptions,
 * ratings, and verified TMDB IDs) and imports them directly into Supabase `movies` and `series` tables
 * WITHOUT uploading or storing anything in Bunny Stream (`munowatch_id: null`, `yocinema_id: null`).
 *
 * Safety guarantees:
 * - Never triggers Bunny Stream upload/mirror jobs.
 * - Never duplicates titles that already exist by `tmdb_id` or normalized `title + release_year`.
 * - Never overwrites existing non-null `tmdb_id` or existing non-empty posters/descriptions.
 */
export async function importRiveStreamCatalogToDb(options?: {
  includeMovies?: boolean;
  includeSeries?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<RiveStreamCatalogImportSummary> {
  const includeMovies = options?.includeMovies !== false;
  const includeSeries = options?.includeSeries !== false;

  await ensureRiveStreamSchema();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const [cinemetaItems, tmdbTrending] = await Promise.all([
    fetchCinemetaCatalogItems(options?.fetchImpl),
    fetchTmdbTrendingItems(process.env, options?.fetchImpl),
  ]);

  // Merge unique items with curated featured titles as guaranteed baseline
  const pool = new Map<string, RiveStreamCatalogItem>();
  for (const item of [...CURATED_RIVESTREAM_ITEMS, ...tmdbTrending, ...cinemetaItems]) {
    if (item.type === "movie" && !includeMovies) continue;
    if (item.type === "tv" && !includeSeries) continue;
    const key = `${item.type}:${item.tmdbId}`;
    const prev = pool.get(key);
    if (!prev) {
      pool.set(key, item);
    } else {
      pool.set(key, {
        ...prev,
        posterUrl: prev.posterUrl || item.posterUrl,
        backdropUrl: prev.backdropUrl || item.backdropUrl,
        overview: prev.overview || item.overview,
        genres: prev.genres.length > 0 ? prev.genres : item.genres,
        rating: prev.rating ?? item.rating,
        seasonsCount: prev.seasonsCount ?? item.seasonsCount,
      });
    }
  }

  const movieItems = Array.from(pool.values()).filter((i) => i.type === "movie");
  const seriesItems = Array.from(pool.values()).filter((i) => i.type === "tv");

  let importedMovies = 0;
  let updatedMovies = 0;
  let importedSeries = 0;
  let updatedSeries = 0;
  let skippedExisting = 0;
  const nowIso = new Date().toISOString();

  // 1. Import / enrich Movies (DB-only, zero Bunny Stream involvement)
  if (movieItems.length > 0) {
    const movieTmdbIds = movieItems.map((m) => m.tmdbId);
    const { data: existingByTmdb } = await supabaseAdmin
      .from("movies")
      .select("id, tmdb_id, poster_url, backdrop_url, description")
      .in("tmdb_id", movieTmdbIds);
    const existingTmdbMap = new Map<number, { id: string; poster_url?: string | null; backdrop_url?: string | null; description?: string | null }>();
    for (const row of (existingByTmdb ?? []) as Array<{ id: string; tmdb_id?: number | null; poster_url?: string | null; backdrop_url?: string | null; description?: string | null }>) {
      if (row.tmdb_id) existingTmdbMap.set(row.tmdb_id, row);
    }

    const toInsert: Array<Record<string, unknown>> = [];
    for (const item of movieItems) {
      const existing = existingTmdbMap.get(item.tmdbId);
      if (existing) {
        // Only backfill missing poster/backdrop/description without touching existing metadata
        const patch: {
          poster_url?: string;
          backdrop_url?: string;
          description?: string;
          updated_at?: string;
        } = {};
        if ((!existing.poster_url || !existing.poster_url.trim()) && item.posterUrl) {
          patch.poster_url = item.posterUrl;
        }
        if ((!existing.backdrop_url || !existing.backdrop_url.trim()) && item.backdropUrl) {
          patch.backdrop_url = item.backdropUrl;
        }
        if ((!existing.description || !existing.description.trim()) && item.overview) {
          patch.description = item.overview;
        }
        if (Object.keys(patch).length > 0) {
          patch.updated_at = nowIso;
          const { error: uErr } = await supabaseAdmin
            .from("movies")
            .update(patch)
            .eq("id", existing.id);
          if (!uErr) updatedMovies += 1;
        } else {
          skippedExisting += 1;
        }
        continue;
      }

      // Check if an unmatched existing MovieStream movie matches exact title (+ optional year) -> link its tmdb_id instead of duplicating!
      const { data: titleMatches } = await supabaseAdmin
        .from("movies")
        .select("id, title, release_year, tmdb_id, poster_url, backdrop_url, description")
        .is("tmdb_id", null)
        .ilike("title", item.title)
        .limit(5);

      const exactRow = Array.isArray(titleMatches)
        ? (titleMatches as Array<{
            id: string;
            title: string;
            release_year?: number | null;
            tmdb_id?: number | null;
            poster_url?: string | null;
            backdrop_url?: string | null;
            description?: string | null;
          }>).find((r) => {
            const sameTitle =
              normalizeTitleForTmdbMatching(r.title) === normalizeTitleForTmdbMatching(item.title);
            const yearOk =
              !r.release_year ||
              !item.releaseYear ||
              Math.abs(r.release_year - item.releaseYear) <= 1;
            return sameTitle && yearOk && !r.tmdb_id;
          })
        : undefined;

      if (exactRow) {
        const patch: {
          tmdb_id: number;
          updated_at: string;
          poster_url?: string;
          backdrop_url?: string;
          description?: string;
        } = {
          tmdb_id: item.tmdbId,
          updated_at: nowIso,
        };
        if ((!exactRow.poster_url || !exactRow.poster_url.trim()) && item.posterUrl) {
          patch.poster_url = item.posterUrl;
        }
        if ((!exactRow.backdrop_url || !exactRow.backdrop_url.trim()) && item.backdropUrl) {
          patch.backdrop_url = item.backdropUrl;
        }
        if ((!exactRow.description || !exactRow.description.trim()) && item.overview) {
          patch.description = item.overview;
        }
        const { error: linkErr } = await supabaseAdmin
          .from("movies")
          .update(patch)
          .eq("id", exactRow.id)
          .is("tmdb_id", null);
        if (!linkErr) {
          updatedMovies += 1;
          continue;
        }
      }

      toInsert.push({
        slug: buildRiveStreamCatalogSlug(item.title, item.tmdbId, "movie"),
        title: item.title,
        description: item.overview || `${item.title} — stream via RiveStream on MovieStream.`,
        poster_url: item.posterUrl ?? "",
        backdrop_url: item.backdropUrl ?? item.posterUrl ?? "",
        release_year: item.releaseYear ?? new Date().getFullYear(),
        rating: item.rating ?? 7.5,
        tmdb_id: item.tmdbId,
        published: true,
        playback_provider: "rivestream",
        munowatch_id: null,
        yocinema_id: null,
        updated_at: nowIso,
      });
    }

    // Batch upsert new movies cleanly by unique slug
    for (let i = 0; i < toInsert.length; i += 40) {
      const batch = toInsert.slice(i, i + 40);
      const { error: insErr, data: insData } = await supabaseAdmin
        .from("movies")
        .upsert(batch as never, { onConflict: "slug", ignoreDuplicates: true })
        .select("id");
      if (!insErr) {
        importedMovies += Array.isArray(insData) ? insData.length : batch.length;
      }
    }
  }

  // 2. Import / enrich TV Series (DB-only, zero Bunny Stream involvement)
  if (seriesItems.length > 0) {
    const seriesTmdbIds = seriesItems.map((s) => s.tmdbId);
    const { data: existingByTmdb } = await supabaseAdmin
      .from("series")
      .select("id, tmdb_id, poster_url, backdrop_url, description")
      .in("tmdb_id", seriesTmdbIds);
    const existingTmdbMap = new Map<number, { id: string; poster_url?: string | null; backdrop_url?: string | null; description?: string | null }>();
    for (const row of (existingByTmdb ?? []) as Array<{ id: string; tmdb_id?: number | null; poster_url?: string | null; backdrop_url?: string | null; description?: string | null }>) {
      if (row.tmdb_id) existingTmdbMap.set(row.tmdb_id, row);
    }

    const toInsert: Array<Record<string, unknown>> = [];
    for (const item of seriesItems) {
      const existing = existingTmdbMap.get(item.tmdbId);
      if (existing) {
        const patch: {
          poster_url?: string;
          backdrop_url?: string;
          description?: string;
          updated_at?: string;
        } = {};
        if ((!existing.poster_url || !existing.poster_url.trim()) && item.posterUrl) {
          patch.poster_url = item.posterUrl;
        }
        if ((!existing.backdrop_url || !existing.backdrop_url.trim()) && item.backdropUrl) {
          patch.backdrop_url = item.backdropUrl;
        }
        if ((!existing.description || !existing.description.trim()) && item.overview) {
          patch.description = item.overview;
        }
        if (Object.keys(patch).length > 0) {
          patch.updated_at = nowIso;
          const { error: uErr } = await supabaseAdmin
            .from("series")
            .update(patch)
            .eq("id", existing.id);
          if (!uErr) updatedSeries += 1;
        } else {
          skippedExisting += 1;
        }
        continue;
      }

      const { data: titleMatches } = await supabaseAdmin
        .from("series")
        .select("id, title, release_year, tmdb_id, poster_url, backdrop_url, description")
        .is("tmdb_id", null)
        .ilike("title", item.title)
        .limit(5);

      const exactRow = Array.isArray(titleMatches)
        ? (titleMatches as Array<{
            id: string;
            title: string;
            release_year?: number | null;
            tmdb_id?: number | null;
            poster_url?: string | null;
            backdrop_url?: string | null;
            description?: string | null;
          }>).find((r) => {
            const sameTitle =
              normalizeTitleForTmdbMatching(r.title) === normalizeTitleForTmdbMatching(item.title);
            const yearOk =
              !r.release_year ||
              !item.releaseYear ||
              Math.abs(r.release_year - item.releaseYear) <= 1;
            return sameTitle && yearOk && !r.tmdb_id;
          })
        : undefined;

      if (exactRow) {
        const patch: {
          tmdb_id: number;
          updated_at: string;
          poster_url?: string;
          backdrop_url?: string;
          description?: string;
        } = {
          tmdb_id: item.tmdbId,
          updated_at: nowIso,
        };
        if ((!exactRow.poster_url || !exactRow.poster_url.trim()) && item.posterUrl) {
          patch.poster_url = item.posterUrl;
        }
        if ((!exactRow.backdrop_url || !exactRow.backdrop_url.trim()) && item.backdropUrl) {
          patch.backdrop_url = item.backdropUrl;
        }
        if ((!exactRow.description || !exactRow.description.trim()) && item.overview) {
          patch.description = item.overview;
        }
        const { error: linkErr } = await supabaseAdmin
          .from("series")
          .update(patch)
          .eq("id", exactRow.id)
          .is("tmdb_id", null);
        if (!linkErr) {
          updatedSeries += 1;
          continue;
        }
      }

      toInsert.push({
        slug: buildRiveStreamCatalogSlug(item.title, item.tmdbId, "tv"),
        title: item.title,
        description: item.overview || `${item.title} — stream via RiveStream on MovieStream.`,
        poster_url: item.posterUrl ?? "",
        backdrop_url: item.backdropUrl ?? item.posterUrl ?? "",
        release_year: item.releaseYear ?? new Date().getFullYear(),
        rating: item.rating ?? 8.0,
        genre: item.genres[0] ?? "Drama",
        tmdb_id: item.tmdbId,
        published: true,
        munowatch_id: null,
        yocinema_id: null,
        updated_at: nowIso,
      });
    }

    for (let i = 0; i < toInsert.length; i += 40) {
      const batch = toInsert.slice(i, i + 40);
      const { error: insErr, data: insData } = await supabaseAdmin
        .from("series")
        .upsert(batch as never, { onConflict: "slug", ignoreDuplicates: true })
        .select("id");
      if (!insErr) {
        importedSeries += Array.isArray(insData) ? insData.length : batch.length;
      }
    }
  }

  return {
    fetchedMovies: movieItems.length,
    fetchedSeries: seriesItems.length,
    importedMovies,
    updatedMovies,
    importedSeries,
    updatedSeries,
    skippedExisting,
    bunnyUploadsTriggered: 0,
  };
}

/**
 * Builds the public browse catalog for MovieStream's RiveStream tab.
 * Returns ONLY movies and TV series that are imported/published in MovieStream's database
 * and have a valid `tmdb_id` ready for RiveStream playback.
 * Never returns unimported external/curated fallback titles.
 */
export async function getRiveStreamCatalog(params?: {
  type?: "all" | RiveStreamContentType;
  query?: string;
  dbClient?: {
    from: (table: "movies" | "series") => {
      select: (columns: string) => unknown;
    };
  };
}): Promise<RiveStreamCatalogResponse> {
  const filterType = params?.type ?? "all";
  const cleanQuery = (params?.query ?? "").trim();
  const cfg = await getRiveStreamConfig();
  const publicConfig = toPublicRiveStreamConfig(cfg);
  const tmdbLiveEnabled = false;

  if (!publicConfig.enabled) {
    return {
      config: publicConfig,
      items: [],
      tmdbLiveEnabled,
    };
  }

  const merged = new Map<string, RiveStreamCatalogItem>();
  const put = (item: RiveStreamCatalogItem) => {
    const key = `${item.type}:${item.tmdbId}`;
    if (!merged.has(key)) {
      merged.set(key, item);
    }
  };

  // Load ONLY imported & published MovieStream DB movies & series with verified TMDB IDs
  try {
    const { sanitizePostgrestSearch } = await import("./admin-pagination");
    const db =
      params?.dbClient ?? (await import("@/integrations/supabase/client.server")).supabaseAdmin;

    const cleanSearch = sanitizePostgrestSearch(cleanQuery);
    const numericSearchId = parsePositiveInt(cleanQuery, { min: 1, max: 999_999_999 });

    const fetchImportedMovies = async (): Promise<Array<Record<string, unknown>>> => {
      if (filterType === "tv" || !publicConfig.movieEnabled) return [];
      const q = (
        db.from("movies").select(
          "id, slug, title, description, poster_url, backdrop_url, release_year, rating, tmdb_id",
        ) as {
          eq: (col: string, val: unknown) => unknown;
        }
      ).eq("published", true) as {
        not: (col: string, op: string, val: unknown) => unknown;
      };
      const q2 = q.not("tmdb_id", "is", null) as {
        gt: (col: string, val: number) => unknown;
      };
      let q3 = q2.gt("tmdb_id", 0) as {
        eq: (col: string, val: unknown) => unknown;
        ilike: (col: string, pattern: string) => unknown;
        order: (col: string, opts: { ascending: boolean }) => unknown;
      };
      if (numericSearchId) {
        q3 = q3.eq("tmdb_id", numericSearchId) as typeof q3;
      } else if (cleanSearch) {
        q3 = q3.ilike("title", `%${cleanSearch}%`) as typeof q3;
      }
      const res = (await (
        q3.order("updated_at", { ascending: false }) as {
          limit: (n: number) => Promise<{ data?: Array<Record<string, unknown>> | null }>;
        }
      ).limit(240)) as { data?: Array<Record<string, unknown>> | null };
      return Array.isArray(res?.data) ? res.data : [];
    };

    const fetchImportedSeries = async (): Promise<Array<Record<string, unknown>>> => {
      if (filterType === "movie" || !publicConfig.tvEnabled) return [];
      const q = (
        db.from("series").select(
          "id, slug, title, description, poster_url, backdrop_url, release_year, rating, genre, tmdb_id",
        ) as {
          eq: (col: string, val: unknown) => unknown;
        }
      ).eq("published", true) as {
        not: (col: string, op: string, val: unknown) => unknown;
      };
      const q2 = q.not("tmdb_id", "is", null) as {
        gt: (col: string, val: number) => unknown;
      };
      let q3 = q2.gt("tmdb_id", 0) as {
        eq: (col: string, val: unknown) => unknown;
        ilike: (col: string, pattern: string) => unknown;
        order: (col: string, opts: { ascending: boolean }) => unknown;
      };
      if (numericSearchId) {
        q3 = q3.eq("tmdb_id", numericSearchId) as typeof q3;
      } else if (cleanSearch) {
        q3 = q3.ilike("title", `%${cleanSearch}%`) as typeof q3;
      }
      const res = (await (
        q3.order("updated_at", { ascending: false }) as {
          limit: (n: number) => Promise<{ data?: Array<Record<string, unknown>> | null }>;
        }
      ).limit(240)) as { data?: Array<Record<string, unknown>> | null };
      return Array.isArray(res?.data) ? res.data : [];
    };

    const [movieRows, seriesRows] = await Promise.all([
      fetchImportedMovies(),
      fetchImportedSeries(),
    ]);

    for (const m of movieRows) {
      const tmdbId = parsePositiveInt(m["tmdb_id"], { min: 1, max: 999_999_999 });
      if (!tmdbId) continue;
      const rawPoster = typeof m["poster_url"] === "string" ? m["poster_url"].trim() : "";
      const rawBackdrop = typeof m["backdrop_url"] === "string" ? m["backdrop_url"].trim() : "";
      put({
        id: `catalog-movie-${String(m["id"])}`,
        tmdbId,
        type: "movie",
        title: String(m["title"] ?? "Untitled"),
        releaseYear: typeof m["release_year"] === "number" ? m["release_year"] : null,
        overview: String(m["description"] ?? ""),
        genres: [],
        rating: typeof m["rating"] === "number" ? m["rating"] : null,
        posterUrl: rawPoster || null,
        backdropUrl: rawBackdrop || null,
        source: "catalog",
        catalogSlug: typeof m["slug"] === "string" ? m["slug"] : null,
        catalogRecordId: typeof m["id"] === "string" ? m["id"] : null,
      });
    }

    for (const s of seriesRows) {
      const tmdbId = parsePositiveInt(s["tmdb_id"], { min: 1, max: 999_999_999 });
      if (!tmdbId) continue;
      const rawPoster = typeof s["poster_url"] === "string" ? s["poster_url"].trim() : "";
      const rawBackdrop = typeof s["backdrop_url"] === "string" ? s["backdrop_url"].trim() : "";
      const genreStr = typeof s["genre"] === "string" ? s["genre"].trim() : "";
      put({
        id: `catalog-tv-${String(s["id"])}`,
        tmdbId,
        type: "tv",
        title: String(s["title"] ?? "Untitled"),
        releaseYear: typeof s["release_year"] === "number" ? s["release_year"] : null,
        overview: String(s["description"] ?? ""),
        genres: genreStr ? [genreStr] : [],
        rating: typeof s["rating"] === "number" ? s["rating"] : null,
        posterUrl: rawPoster || null,
        backdropUrl: rawBackdrop || null,
        seasonsCount: 5,
        source: "catalog",
        catalogSlug: typeof s["slug"] === "string" ? s["slug"] : null,
        catalogRecordId: typeof s["id"] === "string" ? s["id"] : null,
      });
    }
  } catch {
    // Return empty list cleanly if DB query fails — never inject unimported titles
  }

  let items = Array.from(merged.values());

  // Respect content type filter & provider content type toggles
  items = items.filter((item) => {
    if (filterType !== "all" && item.type !== filterType) return false;
    if (item.type === "movie" && !publicConfig.movieEnabled) return false;
    if (item.type === "tv" && !publicConfig.tvEnabled) return false;
    return true;
  });

  if (cleanQuery) {
    const q = cleanQuery.toLowerCase();
    items = items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.overview.toLowerCase().includes(q) ||
        item.genres.some((g) => g.toLowerCase().includes(q)) ||
        String(item.tmdbId) === q,
    );
  }

  return {
    config: publicConfig,
    items,
    tmdbLiveEnabled,
  };
}


