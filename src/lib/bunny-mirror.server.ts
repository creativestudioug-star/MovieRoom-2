// Server-only Fully Automatic Dedicated Bunny Stream Mirror Service.
// Uses EXCLUSIVELY `BUNNY_MIRROR_*` environment variables (isolated from primary `BUNNY_STREAM_*`)
// to automatically mirror translated movies & episodes into a dedicated Bunny Stream library
// for fast adaptive HLS playback—with ZERO manual uploads and multi-layer duplicate prevention:
//   1. Catalog-level deduplication by normalized title/episode (`dedupe_key`) & normalized URL hash (`source_url_hash`).
//   2. Live Bunny Stream library reconciliation (adopts existing Bunny videos instead of re-uploading).
//   3. Atomic PostgreSQL unique claim (`23505` guard) BEFORE calling Bunny `/videos/fetch` so even
//      concurrent server containers or viewer play triggers can NEVER upload the same movie twice.
//
// SECURITY:
// - Server-only module; never returns BUNNY_MIRROR_API_KEY or BUNNY_MIRROR_TOKEN_AUTH_KEY.
// - Enforces strict public HTTPS URL validation (blocks loopback/private/link-local hosts).
// - Uses parameterized Supabase queries; table RLS restricts access to service_role.

import crypto from "node:crypto";
import { createR2PresignedUrl, getR2Config } from "./android-app.server";
import {
  buildBunnyEmbedPlaybackUrl,
  buildBunnySignedCdnUrl,
  getBunnyMirrorServerConfig,
  isValidBunnyLibraryId,
  isValidBunnyVideoId,
  normalizeBunnyCdnHostname,
} from "./bunny-stream.server";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv } from "./env.server";
import type { Database } from "@/integrations/supabase/types";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export type BunnyMirrorMediaType = "movie" | "episode";
export type BunnyMirrorStatus = "queued" | "processing" | "transcoding" | "ready" | "failed";

export type BunnyMirrorRecord = {
  id: string;
  external_id: string;
  media_type: BunnyMirrorMediaType;
  title: string;
  series_title: string | null;
  season_number: number | null;
  episode_number: number | null;
  vj_name: string | null;
  poster_url: string | null;
  mirrored_poster_url?: string | null;
  backdrop_url?: string | null;
  mirrored_backdrop_url?: string | null;
  description?: string | null;
  release_year?: number | null;
  genres?: string[] | null;
  duration_minutes?: number | null;
  language?: string | null;
  rating?: number | null;
  quality?: string | null;
  file_size?: string | null;
  series_id?: string | null;
  metadata_json?: Record<string, unknown> | null;
  bunny_thumbnail_synced_at?: string | null;
  bunny_metadata_synced_at?: string | null;
  bunny_library_id: string;
  bunny_video_id: string;
  bunny_cdn_hostname: string | null;
  status: BunnyMirrorStatus;
  encode_progress: number;
  duration_seconds: number | null;
  available_resolutions: string | null;
  source_url_host: string | null;
  dedupe_key: string | null;
  source_url_hash: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export type BunnyMirrorMetadataInput = {
  description?: string | null;
  backdropUrl?: string | null;
  releaseYear?: string | number | null;
  genres?: string[] | null;
  durationMinutes?: number | null;
  rawDuration?: string | null;
  language?: string | null;
  rating?: number | null;
  quality?: string | null;
  size?: string | null;
  requiresVip?: boolean | null;
  seriesId?: string | null;
  seriesDescription?: string | null;
  seasonsCount?: number | null;
  totalEpisodesCount?: number | null;
  director?: string | null;
  country?: string | null;
  ageRating?: string | null;
  trailerUrl?: string | null;
  castMembers?: string[] | null;
};

export type BunnyMirrorPlaybackResolution = {
  provider: "bunny";
  url: string;
  embedUrl: string | null;
  fallbackUrl: string | null;
  bunnyLibraryId: string;
  bunnyVideoId: string;
  cdnDomain: string | null;
  videoFormat: "hls" | "unknown";
  isHls: boolean;
  preconnectOrigin: string;
};

export type BunnyMirrorConnectionStatus = {
  configured: boolean;
  libraryId: string | null;
  cdnHostname: string | null;
  tokenAuthEnabled: boolean;
  reachable: boolean;
  libraryVideoCount: number | null;
  message: string;
};

export type BunnyMirrorAutoTickResult = {
  ok: boolean;
  skippedReason?: string;
  trigger: "boot" | "scheduled" | "cron";
  syncedChecked: number;
  syncedReady: number;
  adoptedExistingCount: number;
  duplicatesSkippedCount: number;
  activeEncodingCount: number;
  enqueuedCount: number;
  postersSyncedCount: number;
  metadataSyncedCount: number;
  failedCount: number;
  remainingEstimate: number;
  finishedAt: string;
};

export type BunnyMirrorAutoStatus = {
  enabled: boolean;
  configured: boolean;
  playbackEnabled: boolean;
  r2PosterMirrorEnabled: boolean;
  schedulerRunning: boolean;
  runningNow: boolean;
  intervalSeconds: number;
  maxConcurrent: number;
  lastRunAt: string | null;
  lastResult: BunnyMirrorAutoTickResult | null;
  totalAutoEnqueued: number;
  totalAdoptedExisting: number;
  totalDuplicatesPrevented: number;
  totalPostersSynced: number;
  totalMetadataSynced: number;
};

export const BUNNY_STREAM_MIRRORS_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.bunny_stream_mirrors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('movie', 'episode')),
  title text NOT NULL,
  series_title text NULL,
  season_number integer NULL,
  episode_number integer NULL,
  vj_name text NULL,
  poster_url text NULL,
  mirrored_poster_url text NULL,
  backdrop_url text NULL,
  mirrored_backdrop_url text NULL,
  description text NULL,
  release_year integer NULL,
  genres text[] NULL,
  duration_minutes integer NULL,
  language text NULL,
  rating numeric NULL,
  quality text NULL,
  file_size text NULL,
  series_id text NULL,
  metadata_json jsonb NULL,
  bunny_thumbnail_synced_at timestamptz NULL,
  bunny_metadata_synced_at timestamptz NULL,
  bunny_library_id text NOT NULL,
  bunny_video_id text NOT NULL,
  bunny_cdn_hostname text NULL,
  status text NOT NULL DEFAULT 'processing'
    CHECK (status IN ('queued', 'processing', 'transcoding', 'ready', 'failed')),
  encode_progress integer NOT NULL DEFAULT 0,
  duration_seconds integer NULL,
  available_resolutions text NULL,
  source_url_host text NULL,
  dedupe_key text NULL,
  source_url_hash text NULL,
  last_error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (external_id, media_type)
);
ALTER TABLE public.bunny_stream_mirrors
  ADD COLUMN IF NOT EXISTS dedupe_key text NULL,
  ADD COLUMN IF NOT EXISTS source_url_hash text NULL,
  ADD COLUMN IF NOT EXISTS mirrored_poster_url text NULL,
  ADD COLUMN IF NOT EXISTS backdrop_url text NULL,
  ADD COLUMN IF NOT EXISTS mirrored_backdrop_url text NULL,
  ADD COLUMN IF NOT EXISTS description text NULL,
  ADD COLUMN IF NOT EXISTS release_year integer NULL,
  ADD COLUMN IF NOT EXISTS genres text[] NULL,
  ADD COLUMN IF NOT EXISTS duration_minutes integer NULL,
  ADD COLUMN IF NOT EXISTS language text NULL,
  ADD COLUMN IF NOT EXISTS rating numeric NULL,
  ADD COLUMN IF NOT EXISTS quality text NULL,
  ADD COLUMN IF NOT EXISTS file_size text NULL,
  ADD COLUMN IF NOT EXISTS series_id text NULL,
  ADD COLUMN IF NOT EXISTS metadata_json jsonb NULL,
  ADD COLUMN IF NOT EXISTS bunny_thumbnail_synced_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS bunny_metadata_synced_at timestamptz NULL;
CREATE INDEX IF NOT EXISTS bunny_stream_mirrors_status_idx
  ON public.bunny_stream_mirrors (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS bunny_stream_mirrors_video_idx
  ON public.bunny_stream_mirrors (bunny_library_id, bunny_video_id);
CREATE UNIQUE INDEX IF NOT EXISTS bunny_stream_mirrors_dedupe_key_uidx
  ON public.bunny_stream_mirrors (dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bunny_stream_mirrors_source_hash_uidx
  ON public.bunny_stream_mirrors (source_url_hash)
  WHERE source_url_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bunny_stream_mirrors_lib_video_uidx
  ON public.bunny_stream_mirrors (bunny_library_id, bunny_video_id)
  WHERE bunny_video_id NOT LIKE 'pending:%';
ALTER TABLE public.bunny_stream_mirrors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bunny_stream_mirrors FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.bunny_stream_mirrors TO service_role;
`;

const CACHE_TTL_MS = 2 * 60_000;
const LOOKUP_TIMEOUT_MS = 900;
const BUNNY_API_TIMEOUT_MS = 12_000;
const MAX_CACHE_ENTRIES = 5_000;
const FAILED_RETRY_COOLDOWN_MS = 6 * 60 * 60_000; // 6h cooldown before auto-retrying a failed upstream URL
const STALE_PENDING_CLAIM_MS = 5 * 60_000; // Clean up orphaned pending:* claims after 5m
const BUNNY_LIBRARY_LIST_CACHE_TTL_MS = 5 * 60_000; // Cache existing Bunny library titles for 5m
const PENDING_VIDEO_PREFIX = "pending:";

type CacheEntry = {
  record: BunnyMirrorRecord | null;
  expiresAtMs: number;
};

type ExistingBunnyVideoSummary = {
  guid: string;
  title: string;
  status: number;
  encodeProgress: number;
  length: number;
  availableResolutions: string;
};

const globalMirrorState = globalThis as unknown as {
  __msBunnyMirrorCache?: Map<string, CacheEntry>;
  __msBunnyMirrorBootstrapPromise?: Promise<boolean> | null;
  __msBunnyMirrorDbUnavailableUntilMs?: number;
  __msBunnyMirrorAutoSchedulerStarted?: boolean;
  __msBunnyMirrorAutoInFlight?: Promise<BunnyMirrorAutoTickResult> | null;
  __msBunnyMirrorAutoLastRunAt?: string | null;
  __msBunnyMirrorAutoLastResult?: BunnyMirrorAutoTickResult | null;
  __msBunnyMirrorAutoTotalEnqueued?: number;
  __msBunnyMirrorAutoTotalAdopted?: number;
  __msBunnyMirrorAutoTotalDupesPrevented?: number;
  __msBunnyMirrorAutoTotalPostersSynced?: number;
  __msBunnyMirrorAutoTotalMetadataSynced?: number;
  __msBunnyMirrorInFlightKeys?: Set<string>;
  __msBunnyMirrorPosterSyncedVideos?: Set<string>;
  __msBunnyMirrorMetadataSyncedVideos?: Set<string>;
  __msBunnyMirrorPosterColumnsMissing?: boolean;
  __msBunnyMirrorMetadataColumnsMissing?: boolean;
  __msBunnyLibraryIndexCache?: {
    libraryId: string;
    byNormalizedTitle: Map<string, ExistingBunnyVideoSummary>;
    fetchedAtMs: number;
  } | null;
};

function getCache(): Map<string, CacheEntry> {
  if (!globalMirrorState.__msBunnyMirrorCache) {
    globalMirrorState.__msBunnyMirrorCache = new Map();
  }
  const map = globalMirrorState.__msBunnyMirrorCache;
  if (map.size > MAX_CACHE_ENTRIES) {
    let drop = Math.floor(MAX_CACHE_ENTRIES * 0.2);
    for (const k of map.keys()) {
      map.delete(k);
      if (--drop <= 0) break;
    }
  }
  return map;
}

function getInFlightKeys(): Set<string> {
  if (!globalMirrorState.__msBunnyMirrorInFlightKeys) {
    globalMirrorState.__msBunnyMirrorInFlightKeys = new Set();
  }
  return globalMirrorState.__msBunnyMirrorInFlightKeys;
}

function getPosterSyncedVideos(): Set<string> {
  if (!globalMirrorState.__msBunnyMirrorPosterSyncedVideos) {
    globalMirrorState.__msBunnyMirrorPosterSyncedVideos = new Set();
  }
  const set = globalMirrorState.__msBunnyMirrorPosterSyncedVideos;
  if (set.size > MAX_CACHE_ENTRIES) {
    let drop = Math.floor(MAX_CACHE_ENTRIES * 0.2);
    for (const k of set.values()) {
      set.delete(k);
      if (--drop <= 0) break;
    }
  }
  return set;
}

function getMetadataSyncedVideos(): Set<string> {
  if (!globalMirrorState.__msBunnyMirrorMetadataSyncedVideos) {
    globalMirrorState.__msBunnyMirrorMetadataSyncedVideos = new Set();
  }
  const set = globalMirrorState.__msBunnyMirrorMetadataSyncedVideos;
  if (set.size > MAX_CACHE_ENTRIES) {
    let drop = Math.floor(MAX_CACHE_ENTRIES * 0.2);
    for (const k of set.values()) {
      set.delete(k);
      if (--drop <= 0) break;
    }
  }
  return set;
}

function cacheKey(externalId: string, mediaType: BunnyMirrorMediaType): string {
  return `${mediaType}:${externalId.trim()}`;
}

export function invalidateBunnyMirrorCache(
  externalId?: string,
  mediaType?: BunnyMirrorMediaType,
): void {
  const cache = getCache();
  if (externalId && mediaType) {
    cache.delete(cacheKey(externalId, mediaType));
    return;
  }
  cache.clear();
}

// =============================================================================
// Deterministic Deduplication Fingerprints
// =============================================================================

function slugNormalize(raw: string | null | undefined): string {
  return (raw ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Builds the canonical display title stored in Bunny Stream for a movie or episode. */
export function buildBunnyMirrorDisplayTitle(params: {
  mediaType: BunnyMirrorMediaType;
  title: string;
  seriesTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
}): string {
  const base =
    params.mediaType === "episode" && params.seriesTitle?.trim()
      ? `${params.seriesTitle.trim()} S${String(params.seasonNumber ?? 1).padStart(2, "0")}E${String(params.episodeNumber ?? 1).padStart(2, "0")} - ${params.title.trim()}`
      : params.title.trim();
  return base.slice(0, 180);
}

/** Normalizes a Bunny Stream video title so existing videos in the library are reliably matched. */
export function normalizeBunnyTitleForMatch(title: string | null | undefined): string {
  return slugNormalize(title);
}

/**
 * Deterministic deduplication key per logical movie/episode.
 * Ensures the same movie/episode (even if listed under two different catalog IDs) can never be uploaded twice.
 */
export function buildBunnyMirrorDedupeKey(params: {
  mediaType: BunnyMirrorMediaType;
  title: string;
  seriesTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  vjName?: string | null;
}): string {
  const vj = slugNormalize(params.vjName);
  if (params.mediaType === "episode") {
    const series = slugNormalize(params.seriesTitle) || slugNormalize(params.title);
    const s = String(Math.max(1, Math.floor(params.seasonNumber ?? 1))).padStart(2, "0");
    const e = String(Math.max(1, Math.floor(params.episodeNumber ?? 1))).padStart(2, "0");
    return `episode:${series}:s${s}e${e}${vj ? `:${vj}` : ""}`;
  }
  const titleSlug = slugNormalize(params.title);
  return `movie:${titleSlug}${vj ? `:${vj}` : ""}`;
}

/**
 * Hashes the canonical video URL (host + pathname, stripping expiring query tokens) so two catalog
 * entries pointing to the exact same upstream MP4/video file never trigger duplicate Bunny uploads.
 */
export function buildBunnyMirrorSourceUrlHash(rawUrl: string | null | undefined): string | null {
  const safe = validateSafeMirrorFetchUrl(rawUrl);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const canonical = `${parsed.hostname.toLowerCase()}${decodeURIComponent(parsed.pathname).replace(/\/+/g, "/")}`;
    return crypto.createHash("sha256").update(canonical).digest("hex");
  } catch {
    return null;
  }
}

// =============================================================================
// Database Client & Table Bootstrap
// =============================================================================

function isDbEnabled(): boolean {
  if (typeof process !== "undefined" && process.env["VITEST"]) return false;
  if ((globalMirrorState.__msBunnyMirrorDbUnavailableUntilMs ?? 0) > Date.now()) return false;
  const supa = resolveServerSupabaseConfig();
  return Boolean(supa?.url && supa?.serviceRoleKey);
}

function markDbTemporarilyUnavailable(err: unknown): void {
  const msg =
    err && typeof err === "object" && "message" in err ? String((err as { message?: unknown }).message) : "";
  const code =
    err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
  if (
    code === "42P01" ||
    code === "PGRST205" ||
    /does not exist|Could not find the table|fetch failed|ECONNREFUSED/i.test(msg)
  ) {
    globalMirrorState.__msBunnyMirrorDbUnavailableUntilMs = Date.now() + 60_000;
  }
}

async function ensureMirrorTable(): Promise<boolean> {
  if (!isDbEnabled()) return false;
  if (globalMirrorState.__msBunnyMirrorBootstrapPromise) {
    return globalMirrorState.__msBunnyMirrorBootstrapPromise;
  }
  globalMirrorState.__msBunnyMirrorBootstrapPromise = (async () => {
    try {
      if (getResolvedDatabaseUrl()) {
        await executeDatabaseSql(BUNNY_STREAM_MIRRORS_SETUP_SQL);
      }
      return true;
    } catch {
      return true;
    }
  })();
  return globalMirrorState.__msBunnyMirrorBootstrapPromise;
}

type DbError = { message?: string; code?: string } | null;

type MirrorTableClient = {
  from: (table: "bunny_stream_mirrors") => {
    select: (cols: string) => {
      eq: (col: string, val: string) => {
        eq: (col2: string, val2: string) => {
          maybeSingle: () => Promise<{ data: BunnyMirrorRecord | null; error: DbError }>;
        };
        maybeSingle: () => Promise<{ data: BunnyMirrorRecord | null; error: DbError }>;
        order: (col: string, opts: { ascending: boolean }) => {
          limit: (n: number) => Promise<{ data: BunnyMirrorRecord[] | null; error: DbError }>;
        };
      };
      in: (col: string, vals: string[]) => {
        order: (col: string, opts: { ascending: boolean }) => {
          limit: (n: number) => Promise<{ data: BunnyMirrorRecord[] | null; error: DbError }>;
        };
      };
      order: (col: string, opts: { ascending: boolean }) => {
        limit: (n: number) => Promise<{ data: BunnyMirrorRecord[] | null; error: DbError }>;
      };
    };
    insert: (row: Record<string, unknown>) => {
      select: (cols: string) => {
        single: () => Promise<{ data: BunnyMirrorRecord | null; error: DbError }>;
      };
    };
    upsert: (
      row: Record<string, unknown>,
      opts: { onConflict: string },
    ) => {
      select: (cols: string) => {
        single: () => Promise<{ data: BunnyMirrorRecord | null; error: DbError }>;
      };
    };
    update: (patch: Record<string, unknown>) => {
      eq: (col: string, val: string) => {
        eq: (col2: string, val2: string) => Promise<{ error: DbError }>;
      };
    };
    delete: () => {
      eq: (col: string, val: string) => {
        eq: (col2: string, val2: string) => Promise<{ error: DbError }>;
      };
    };
  };
};

async function getMirrorTableClient(): Promise<MirrorTableClient> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as MirrorTableClient;
}

// =============================================================================
// SSRF & Status Validation
// =============================================================================

function isPrivateOrDisallowedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (
    host.includes(":") &&
    /^(fc|fd|fe[89ab]|::1|::ffff:127\.|::ffff:10\.|::ffff:169\.254\.)/i.test(host)
  ) {
    return true;
  }
  return false;
}

/** Validates that a remote video URL passed to Bunny `/videos/fetch` is a strict public HTTPS URL. */
export function validateSafeMirrorFetchUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (isPrivateOrDisallowedHost(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Maps Bunny Stream numeric status codes to our mirror status enum.
 * Bunny codes: 0=created, 1=uploaded, 2=processing, 3=transcoding, 4=finished, 5=error, 6=upload-failed.
 */
export function mapBunnyNumericStatus(
  statusCode: number | undefined,
  availableResolutions?: string | null,
): BunnyMirrorStatus {
  const hasResolutions = Boolean(availableResolutions && availableResolutions.trim().length > 0);
  if (statusCode === 4 || (statusCode === 3 && hasResolutions)) return "ready";
  if (statusCode === 3) return "transcoding";
  if (statusCode === 1 || statusCode === 2) return "processing";
  if (statusCode === 5 || statusCode === 6) return "failed";
  return "queued";
}

function isPendingPlaceholderId(videoId: string | null | undefined): boolean {
  return Boolean(videoId && videoId.startsWith(PENDING_VIDEO_PREFIX));
}

function isRowActiveEncoding(row: Pick<BunnyMirrorRecord, "status" | "bunny_video_id" | "updated_at">): boolean {
  if (row.status !== "queued" && row.status !== "processing" && row.status !== "transcoding") {
    return false;
  }
  if (isPendingPlaceholderId(row.bunny_video_id)) {
    const updatedMs = Date.parse(row.updated_at);
    if (Number.isFinite(updatedMs) && Date.now() - updatedMs > STALE_PENDING_CLAIM_MS) {
      return false;
    }
  }
  return true;
}

function isRowEligibleForAutoSkip(row: BunnyMirrorRecord, nowMs: number): boolean {
  if (row.status === "ready" || isRowActiveEncoding(row)) return true;
  if (row.status === "failed") {
    const updatedMs = Date.parse(row.updated_at);
    if (Number.isFinite(updatedMs) && nowMs - updatedMs < FAILED_RETRY_COOLDOWN_MS) {
      return true;
    }
  }
  return false;
}

// =============================================================================
// Fast Playback Lookup & HLS URL Builder
// =============================================================================

/**
 * Fast, RAM-cached lookup for a `ready` Bunny Stream mirror for a translated movie or episode.
 * Never throws or blocks playback — returns `null` cleanly if not yet mirrored.
 */
export async function lookupReadyBunnyMirror(
  externalId: string | null | undefined,
  mediaType: BunnyMirrorMediaType,
  optionalDedupeKey?: string | null,
): Promise<BunnyMirrorRecord | null> {
  const cleanId = externalId?.trim();
  if (!cleanId) return null;

  const key = cacheKey(cleanId, mediaType);
  const now = Date.now();
  const cached = getCache().get(key);
  if (cached && cached.expiresAtMs > now) {
    return cached.record &&
      cached.record.status === "ready" &&
      !isPendingPlaceholderId(cached.record.bunny_video_id)
      ? cached.record
      : null;
  }

  if (!isDbEnabled()) return null;

  try {
    await ensureMirrorTable();
    const client = await getMirrorTableClient();

    const lookupPromise = (async (): Promise<BunnyMirrorRecord | null> => {
      const { data, error } = await client
        .from("bunny_stream_mirrors")
        .select("*")
        .eq("external_id", cleanId)
        .eq("media_type", mediaType)
        .maybeSingle();
      if (error) {
        markDbTemporarilyUnavailable(error);
        return null;
      }
      if (data) return data;

      // Fallback lookup by dedupe_key so deduplicated duplicate catalog IDs reuse the same Bunny HLS video
      if (optionalDedupeKey?.trim()) {
        const { data: deduped } = await client
          .from("bunny_stream_mirrors")
          .select("*")
          .eq("dedupe_key", optionalDedupeKey.trim())
          .maybeSingle();
        if (deduped) return deduped;
      }
      return null;
    })();

    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS),
    );

    const record = await Promise.race([lookupPromise, timeoutPromise]);
    getCache().set(key, { record: record ?? null, expiresAtMs: now + CACHE_TTL_MS });
    return record &&
      record.status === "ready" &&
      !isPendingPlaceholderId(record.bunny_video_id)
      ? record
      : null;
  } catch (err) {
    markDbTemporarilyUnavailable(err);
    return null;
  }
}

/**
 * Builds the playback response for a `ready` Bunny Stream mirror row.
 * Prefers direct Bunny Stream adaptive HLS (`playlist.m3u8`) when a Pull Zone CDN hostname is known
 * so the native VideoPlayer delivers ~1-2s startup + full Picture-in-Picture support.
 */
export function buildBunnyMirrorPlayback(
  record: Pick<BunnyMirrorRecord, "bunny_library_id" | "bunny_video_id" | "bunny_cdn_hostname">,
  options: {
    expiresUnixSec: number;
    resumeSeconds?: number;
    env?: Record<string, string | undefined>;
  },
): BunnyMirrorPlaybackResolution | null {
  if (
    isPendingPlaceholderId(record.bunny_video_id) ||
    !isValidBunnyLibraryId(record.bunny_library_id) ||
    !isValidBunnyVideoId(record.bunny_video_id)
  ) {
    return null;
  }

  const mirrorCfg = getBunnyMirrorServerConfig(options.env);
  const effectiveCdn =
    normalizeBunnyCdnHostname(record.bunny_cdn_hostname) ?? mirrorCfg.cdnHostname;
  const tokenAuthKey =
    mirrorCfg.tokenAuthKey && (!mirrorCfg.libraryId || mirrorCfg.libraryId === record.bunny_library_id)
      ? mirrorCfg.tokenAuthKey
      : null;

  const embedFallback = buildBunnyEmbedPlaybackUrl({
    libraryId: record.bunny_library_id,
    videoId: record.bunny_video_id,
    tokenAuthKey,
    expiresUnixSec: options.expiresUnixSec,
    ...(options.resumeSeconds !== undefined ? { resumeSeconds: options.resumeSeconds } : {}),
    autoplay: true,
    preload: true,
    responsive: true,
  });

  if (effectiveCdn) {
    const hlsUrl = buildBunnySignedCdnUrl({
      cdnHostname: effectiveCdn,
      videoId: record.bunny_video_id,
      fileName: "playlist.m3u8",
      tokenAuthKey,
      expiresUnixSec: options.expiresUnixSec,
    });
    if (hlsUrl) {
      return {
        provider: "bunny",
        url: hlsUrl,
        embedUrl: null,
        fallbackUrl: null,
        bunnyLibraryId: record.bunny_library_id,
        bunnyVideoId: record.bunny_video_id,
        cdnDomain: effectiveCdn,
        videoFormat: "hls",
        isHls: true,
        preconnectOrigin: `https://${effectiveCdn}`,
      };
    }
  }

  return {
    provider: "bunny",
    url: embedFallback,
    embedUrl: embedFallback,
    fallbackUrl: null,
    bunnyLibraryId: record.bunny_library_id,
    bunnyVideoId: record.bunny_video_id,
    cdnDomain: "player.mediadelivery.net",
    videoFormat: "unknown",
    isHls: false,
    preconnectOrigin: "https://player.mediadelivery.net",
  };
}

/** Lists all stored Bunny mirror rows (up to `limit`) for the status dashboard & scheduler. */
export async function listAllBunnyMirrors(limit = 5000): Promise<BunnyMirrorRecord[]> {
  if (!isDbEnabled()) return [];
  try {
    await ensureMirrorTable();
    const client = await getMirrorTableClient();
    const { data, error } = await client
      .from("bunny_stream_mirrors")
      .select("*")
      .order("updated_at", { ascending: false })
      .limit(limit);
    if (error) {
      markDbTemporarilyUnavailable(error);
      return [];
    }
    return data ?? [];
  } catch (err) {
    markDbTemporarilyUnavailable(err);
    return [];
  }
}

/** Tests live API connectivity to the dedicated BUNNY_MIRROR_* Bunny Stream library. */
export async function testBunnyMirrorConnection(): Promise<BunnyMirrorConnectionStatus> {
  const cfg = getBunnyMirrorServerConfig();
  if (!cfg.configured || !cfg.libraryId || !cfg.apiKey) {
    return {
      configured: false,
      libraryId: cfg.libraryId,
      cdnHostname: cfg.cdnHostname,
      tokenAuthEnabled: Boolean(cfg.tokenAuthKey),
      reachable: false,
      libraryVideoCount: null,
      message:
        "Add BUNNY_MIRROR_LIBRARY_ID, BUNNY_MIRROR_API_KEY, and BUNNY_MIRROR_CDN_HOSTNAME in server secrets to activate automatic Bunny Stream uploads.",
    };
  }

  try {
    const res = await fetch(
      `https://video.bunnycdn.com/library/${encodeURIComponent(cfg.libraryId)}/videos?page=1&itemsPerPage=1`,
      {
        headers: {
          AccessKey: cfg.apiKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(BUNNY_API_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      return {
        configured: true,
        libraryId: cfg.libraryId,
        cdnHostname: cfg.cdnHostname,
        tokenAuthEnabled: Boolean(cfg.tokenAuthKey),
        reachable: false,
        libraryVideoCount: null,
        message:
          res.status === 401 || res.status === 403
            ? `Bunny Stream rejected the API key (HTTP ${res.status}). Check BUNNY_MIRROR_API_KEY and BUNNY_MIRROR_LIBRARY_ID.`
            : `Bunny Stream returned HTTP ${res.status} for library ${cfg.libraryId}.`,
      };
    }
    const payload = (await res.json()) as { totalItems?: number };
    const count = typeof payload.totalItems === "number" ? payload.totalItems : null;
    return {
      configured: true,
      libraryId: cfg.libraryId,
      cdnHostname: cfg.cdnHostname,
      tokenAuthEnabled: Boolean(cfg.tokenAuthKey),
      reachable: true,
      libraryVideoCount: count,
      message: cfg.cdnHostname
        ? `Connected to dedicated Bunny Stream library #${cfg.libraryId} (${count ?? 0} videos, HLS CDN ${cfg.cdnHostname}).`
        : `Connected to library #${cfg.libraryId} (${count ?? 0} videos). Add BUNNY_MIRROR_CDN_HOSTNAME for direct HLS playback with PiP.`,
    };
  } catch (err) {
    return {
      configured: true,
      libraryId: cfg.libraryId,
      cdnHostname: cfg.cdnHostname,
      tokenAuthEnabled: Boolean(cfg.tokenAuthKey),
      reachable: false,
      libraryVideoCount: null,
      message: err instanceof Error ? `Connection error: ${err.message}` : "Could not reach Bunny Stream API.",
    };
  }
}

// =============================================================================
// Live Bunny Library Reconciliation (Prevents Uploading Videos Already in Bunny)
// =============================================================================

async function fetchExistingBunnyLibraryTitleMap(): Promise<Map<string, ExistingBunnyVideoSummary>> {
  const cfg = getBunnyMirrorServerConfig();
  if (!cfg.configured || !cfg.libraryId || !cfg.apiKey) {
    return new Map();
  }

  const cached = globalMirrorState.__msBunnyLibraryIndexCache;
  if (
    cached &&
    cached.libraryId === cfg.libraryId &&
    Date.now() - cached.fetchedAtMs < BUNNY_LIBRARY_LIST_CACHE_TTL_MS
  ) {
    return cached.byNormalizedTitle;
  }

  const byNormalizedTitle = new Map<string, ExistingBunnyVideoSummary>();
  const itemsPerPage = 100;
  const maxPages = 40; // Up to 4,000 existing videos reconciled

  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const res = await fetch(
        `https://video.bunnycdn.com/library/${encodeURIComponent(cfg.libraryId)}/videos?page=${page}&itemsPerPage=${itemsPerPage}`,
        {
          headers: { AccessKey: cfg.apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(BUNNY_API_TIMEOUT_MS),
        },
      );
      if (!res.ok) break;
      const payload = (await res.json()) as {
        totalItems?: number;
        items?: Array<{
          guid?: string;
          title?: string;
          status?: number;
          encodeProgress?: number;
          length?: number;
          availableResolutions?: string;
        }>;
      };
      const items = payload.items ?? [];
      for (const item of items) {
        if (!item.guid || !item.title || !isValidBunnyVideoId(item.guid)) continue;
        // Skip failed uploads in Bunny so a working copy can replace them if needed
        if (item.status === 5 || item.status === 6) continue;
        const norm = normalizeBunnyTitleForMatch(item.title);
        if (!norm || byNormalizedTitle.has(norm)) continue;
        byNormalizedTitle.set(norm, {
          guid: item.guid,
          title: item.title,
          status: typeof item.status === "number" ? item.status : 0,
          encodeProgress: typeof item.encodeProgress === "number" ? Math.round(item.encodeProgress) : 0,
          length: typeof item.length === "number" ? Math.round(item.length) : 0,
          availableResolutions: item.availableResolutions?.trim() ?? "",
        });
      }
      if (items.length < itemsPerPage) break;
      if (typeof payload.totalItems === "number" && page * itemsPerPage >= payload.totalItems) {
        break;
      }
    }

    globalMirrorState.__msBunnyLibraryIndexCache = {
      libraryId: cfg.libraryId,
      byNormalizedTitle,
      fetchedAtMs: Date.now(),
    };
  } catch {
    // Return whatever was fetched; DB unique constraints still guarantee zero duplicates
  }

  return byNormalizedTitle;
}

function registerVideoInLibraryTitleCache(
  libraryId: string,
  displayTitle: string,
  guid: string,
): void {
  const norm = normalizeBunnyTitleForMatch(displayTitle);
  if (!norm) return;
  if (
    !globalMirrorState.__msBunnyLibraryIndexCache ||
    globalMirrorState.__msBunnyLibraryIndexCache.libraryId !== libraryId
  ) {
    globalMirrorState.__msBunnyLibraryIndexCache = {
      libraryId,
      byNormalizedTitle: new Map(),
      fetchedAtMs: Date.now(),
    };
  }
  globalMirrorState.__msBunnyLibraryIndexCache.byNormalizedTitle.set(norm, {
    guid,
    title: displayTitle,
    status: 2,
    encodeProgress: 0,
    length: 0,
    availableResolutions: "",
  });
}

// =============================================================================
// Automatic Poster Mirroring (R2 CDN) & Bunny Stream Custom Thumbnail Sync
// =============================================================================

const POSTER_FETCH_TIMEOUT_MS = 8_000;
const POSTER_MAX_BYTES = 5 * 1024 * 1024; // 5 MB safety limit
const POSTER_MIN_BYTES = 128;

const ALLOWED_POSTER_CONTENT_TYPES: Record<string, "jpg" | "png" | "webp" | "gif" | "avif"> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

/** Returns true when Cloudflare R2 is configured with a public CDN URL for mirroring poster images. */
export function isR2PosterMirrorEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const r2 = getR2Config(env);
  return Boolean(r2 && r2.publicUrl);
}

/** Deterministic, collision-safe R2 object key for a mirrored movie/episode poster. */
export function buildBunnyMirrorPosterObjectKey(params: {
  mediaType: BunnyMirrorMediaType;
  externalId: string;
  posterUrl: string;
  extension?: "jpg" | "png" | "webp" | "gif" | "avif";
}): string {
  const safeId = slugNormalize(params.externalId) || "item";
  const hash = crypto.createHash("sha256").update(params.posterUrl.trim()).digest("hex").slice(0, 12);
  const ext = params.extension ?? "jpg";
  return `posters/bunny-mirror/${params.mediaType}/${safeId}-${hash}.${ext}`;
}

function inferPosterExtensionFromUrl(url: string): "jpg" | "png" | "webp" | "gif" | "avif" {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith(".png")) return "png";
    if (pathname.endsWith(".webp")) return "webp";
    if (pathname.endsWith(".gif")) return "gif";
    if (pathname.endsWith(".avif")) return "avif";
  } catch {
    // default to jpg
  }
  return "jpg";
}

/**
 * Downloads a movie/episode poster image safely on the server:
 * - Validates strict public HTTPS URL (and re-validates every redirect target, max 2 hops).
 * - Enforces an allowlist of raster image MIME types (never SVG/HTML).
 * - Enforces a strict 5 MB byte cap and timeout.
 */
export async function fetchValidatedPosterImage(
  rawPosterUrl: string | null | undefined,
): Promise<{
  bytes: Buffer;
  contentType: string;
  extension: "jpg" | "png" | "webp" | "gif" | "avif";
} | null> {
  let currentUrl = validateSafeMirrorFetchUrl(rawPosterUrl);
  if (!currentUrl) return null;

  for (let hop = 0; hop <= 2; hop += 1) {
    const res = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "image/jpeg,image/png,image/webp,image/avif,image/*;q=0.8",
        "User-Agent": "MovieStream-PosterSync/1.0",
      },
      signal: AbortSignal.timeout(POSTER_FETCH_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      if (!location || hop === 2) return null;
      let resolvedNext: string;
      try {
        resolvedNext = new URL(location, currentUrl).toString();
      } catch {
        return null;
      }
      const safeNext = validateSafeMirrorFetchUrl(resolvedNext);
      if (!safeNext) return null;
      currentUrl = safeNext;
      continue;
    }

    if (!res.ok) return null;

    const rawMime = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const mappedExt =
      ALLOWED_POSTER_CONTENT_TYPES[rawMime] ??
      (rawMime === "application/octet-stream" ? inferPosterExtensionFromUrl(currentUrl) : null);
    if (!mappedExt) return null;

    const declaredLen = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > POSTER_MAX_BYTES) {
      return null;
    }

    const reader = res.body?.getReader();
    if (!reader) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength < POSTER_MIN_BYTES || buf.byteLength > POSTER_MAX_BYTES) return null;
      return {
        bytes: buf,
        contentType: rawMime.startsWith("image/") ? rawMime : "image/jpeg",
        extension: mappedExt,
      };
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > POSTER_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }

    if (totalBytes < POSTER_MIN_BYTES) return null;
    const bytes = Buffer.concat(chunks, totalBytes);
    return {
      bytes,
      contentType: rawMime.startsWith("image/") ? rawMime : "image/jpeg",
      extension: mappedExt,
    };
  }

  return null;
}

/**
 * Mirrors a validated movie/episode poster image to your own Cloudflare R2 bucket/CDN when
 * `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, and `R2_PUBLIC_URL`
 * are configured. Skips uploading if the deterministic key already exists in R2.
 */
export async function mirrorPosterImageToR2(params: {
  mediaType: BunnyMirrorMediaType;
  externalId: string;
  posterUrl: string;
  downloadedImage?: {
    bytes: Buffer;
    contentType: string;
    extension: "jpg" | "png" | "webp" | "gif" | "avif";
  } | null;
  env?: Record<string, string | undefined>;
}): Promise<{
  mirroredPosterUrl: string;
  downloadedImage?: {
    bytes: Buffer;
    contentType: string;
    extension: "jpg" | "png" | "webp" | "gif" | "avif";
  };
} | null> {
  const r2 = getR2Config(params.env);
  if (!r2 || !r2.publicUrl) return null;

  const safePosterUrl = validateSafeMirrorFetchUrl(params.posterUrl);
  if (!safePosterUrl) return null;

  const image = params.downloadedImage ?? (await fetchValidatedPosterImage(safePosterUrl));
  if (!image) return null;

  const objectKey = buildBunnyMirrorPosterObjectKey({
    mediaType: params.mediaType,
    externalId: params.externalId,
    posterUrl: safePosterUrl,
    extension: image.extension,
  });
  const mirroredPosterUrl = `${r2.publicUrl}/${objectKey}`;

  // Skip re-uploading if this exact deterministic poster key already exists in R2
  try {
    const headUrl = createR2PresignedUrl({
      config: r2,
      method: "HEAD",
      objectKey,
      expiresSeconds: 120,
    });
    const headRes = await fetch(headUrl, {
      method: "HEAD",
      signal: AbortSignal.timeout(5_000),
    });
    if (headRes.ok) {
      return { mirroredPosterUrl, downloadedImage: image };
    }
  } catch {
    // Proceed to PUT if HEAD fails
  }

  const putUrl = createR2PresignedUrl({
    config: r2,
    method: "PUT",
    objectKey,
    expiresSeconds: 180,
  });
  const putRes = await fetch(putUrl, {
    method: "PUT",
    headers: {
      "Content-Type": image.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
    body: new Uint8Array(image.bytes),
    signal: AbortSignal.timeout(10_000),
  });
  if (!putRes.ok) return null;

  return { mirroredPosterUrl, downloadedImage: image };
}

/**
 * Sets a movie/episode poster as the custom thumbnail on a Bunny Stream video.
 * 1. Tries Bunny Stream's remote fetch (`POST .../thumbnail?thumbnailUrl=...`) first.
 * 2. If Bunny cannot fetch the upstream poster host directly, automatically falls back
 *    to uploading the validated image bytes directly via `application/octet-stream`.
 */
export async function setBunnyStreamVideoThumbnail(params: {
  libraryId: string;
  apiKey: string;
  videoId: string;
  posterUrl: string;
  downloadedImage?: {
    bytes: Buffer;
    contentType: string;
    extension: "jpg" | "png" | "webp" | "gif" | "avif";
  } | null;
}): Promise<{ ok: boolean; method: "url" | "binary" | null; error?: string }> {
  if (!isValidBunnyLibraryId(params.libraryId) || !isValidBunnyVideoId(params.videoId)) {
    return { ok: false, method: null, error: "Invalid Bunny library or video ID." };
  }
  const safePosterUrl = validateSafeMirrorFetchUrl(params.posterUrl);
  if (!safePosterUrl) {
    return { ok: false, method: null, error: "Poster URL is not a valid public HTTPS image URL." };
  }

  const baseEndpoint = `https://video.bunnycdn.com/library/${encodeURIComponent(params.libraryId)}/videos/${encodeURIComponent(params.videoId)}/thumbnail`;

  // Attempt 1: Ask Bunny Stream to fetch the poster URL directly
  try {
    const urlRes = await fetch(
      `${baseEndpoint}?thumbnailUrl=${encodeURIComponent(safePosterUrl)}`,
      {
        method: "POST",
        headers: {
          AccessKey: params.apiKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(BUNNY_API_TIMEOUT_MS),
      },
    );
    if (urlRes.ok) {
      return { ok: true, method: "url" };
    }
  } catch {
    // Fall through to binary upload fallback
  }

  // Attempt 2: Download validated image bytes on our server and upload raw binary to Bunny Stream
  try {
    const image = params.downloadedImage ?? (await fetchValidatedPosterImage(safePosterUrl));
    if (!image) {
      return { ok: false, method: null, error: "Could not download valid poster image bytes." };
    }
    const binRes = await fetch(baseEndpoint, {
      method: "POST",
      headers: {
        AccessKey: params.apiKey,
        Accept: "application/json",
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(image.bytes),
      signal: AbortSignal.timeout(BUNNY_API_TIMEOUT_MS),
    });
    if (binRes.ok) {
      return { ok: true, method: "binary" };
    }
    return {
      ok: false,
      method: null,
      error: `Bunny Stream rejected thumbnail upload (HTTP ${binRes.status}).`,
    };
  } catch (err) {
    return {
      ok: false,
      method: null,
      error: err instanceof Error ? err.message : "Thumbnail upload failed.",
    };
  }
}

/**
 * Coordinates both optional R2 CDN poster mirroring and setting the custom thumbnail in Bunny Stream.
 * Never throws—poster failures never block video mirroring or playback.
 */
export async function syncMirrorPosterAndBunnyThumbnail(params: {
  externalId: string;
  mediaType: BunnyMirrorMediaType;
  videoId: string;
  posterUrl: string | null | undefined;
  existingMirroredPosterUrl?: string | null;
  env?: Record<string, string | undefined>;
}): Promise<{
  thumbnailSynced: boolean;
  mirroredPosterUrl: string | null;
  syncedAtIso: string | null;
}> {
  const cfg = getBunnyMirrorServerConfig(params.env);
  const safePosterUrl = validateSafeMirrorFetchUrl(params.posterUrl);
  if (!cfg.configured || !cfg.libraryId || !cfg.apiKey || !safePosterUrl) {
    return {
      thumbnailSynced: false,
      mirroredPosterUrl: params.existingMirroredPosterUrl ?? null,
      syncedAtIso: null,
    };
  }

  let mirroredPosterUrl = params.existingMirroredPosterUrl?.trim() || null;
  let downloadedImage: {
    bytes: Buffer;
    contentType: string;
    extension: "jpg" | "png" | "webp" | "gif" | "avif";
  } | null = null;

  // 1. Mirror poster to own R2 CDN if configured and not already mirrored to R2
  const r2 = getR2Config(params.env);
  const alreadyOnR2 = Boolean(r2?.publicUrl && mirroredPosterUrl?.startsWith(r2.publicUrl));
  if (r2?.publicUrl && !alreadyOnR2) {
    try {
      const mirrored = await mirrorPosterImageToR2({
        mediaType: params.mediaType,
        externalId: params.externalId,
        posterUrl: safePosterUrl,
        ...(params.env !== undefined ? { env: params.env } : {}),
      });
      if (mirrored) {
        mirroredPosterUrl = mirrored.mirroredPosterUrl;
        downloadedImage = mirrored.downloadedImage ?? null;
      }
    } catch {
      // Non-fatal: continue setting the Bunny Stream thumbnail from the source poster URL
    }
  }

  // 2. Set the movie poster as the Bunny Stream video's custom thumbnail
  const preferredUrlForBunny = mirroredPosterUrl ?? safePosterUrl;
  const thumbResult = await setBunnyStreamVideoThumbnail({
    libraryId: cfg.libraryId,
    apiKey: cfg.apiKey,
    videoId: params.videoId,
    posterUrl: preferredUrlForBunny,
    downloadedImage,
  });

  // If R2 is not configured and pull zone is public (no token auth), expose the Bunny CDN thumbnail URL
  if (!mirroredPosterUrl && thumbResult.ok && cfg.cdnHostname && !cfg.tokenAuthKey) {
    mirroredPosterUrl = `https://${cfg.cdnHostname}/${params.videoId}/thumbnail.jpg`;
  }

  if (thumbResult.ok) {
    getPosterSyncedVideos().add(`${cfg.libraryId}:${params.videoId}`);
    globalMirrorState.__msBunnyMirrorAutoTotalPostersSynced =
      (globalMirrorState.__msBunnyMirrorAutoTotalPostersSynced ?? 0) + 1;
  }

  return {
    thumbnailSynced: thumbResult.ok,
    mirroredPosterUrl,
    syncedAtIso: thumbResult.ok ? new Date().toISOString() : null,
  };
}

function isMissingColumnError(err: DbError): boolean {
  if (!err) return false;
  return (
    err.code === "42703" ||
    err.code === "PGRST204" ||
    /mirrored_poster_url|bunny_thumbnail_synced_at|column.*does not exist/i.test(err.message ?? "")
  );
}

async function persistPosterSyncFields(
  client: MirrorTableClient,
  externalId: string,
  mediaType: BunnyMirrorMediaType,
  result: { thumbnailSynced: boolean; mirroredPosterUrl: string | null; syncedAtIso: string | null },
): Promise<void> {
  if (globalMirrorState.__msBunnyMirrorPosterColumnsMissing) return;
  if (!result.thumbnailSynced && !result.mirroredPosterUrl) return;

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (result.mirroredPosterUrl) {
    patch["mirrored_poster_url"] = result.mirroredPosterUrl;
  }
  if (result.syncedAtIso) {
    patch["bunny_thumbnail_synced_at"] = result.syncedAtIso;
  }

  const { error } = await client
    .from("bunny_stream_mirrors")
    .update(patch)
    .eq("external_id", externalId)
    .eq("media_type", mediaType);

  if (isMissingColumnError(error)) {
    globalMirrorState.__msBunnyMirrorPosterColumnsMissing = true;
  }
}

// =============================================================================
// Atomic Deduplicated Upload Claim & Execution
// =============================================================================

type EnqueueAutoOutcome =
  | { outcome: "enqueued"; record: BunnyMirrorRecord }
  | { outcome: "adopted"; record: BunnyMirrorRecord }
  | { outcome: "duplicate"; reason: string }
  | { outcome: "failed"; reason: string };

/**
 * Atomically claims a movie/episode in PostgreSQL before contacting Bunny Stream:
 * - Never uploads if the same `(external_id, media_type)`, `dedupe_key`, or `source_url_hash` already exists.
 * - Adopts an existing video in the Bunny Stream library if the title already exists there.
 * - Uses Postgres unique violation (`23505`) as a distributed lock across containers/workers.
 */
async function claimAndUploadToBunnyMirror(params: {
  externalId: string;
  mediaType: BunnyMirrorMediaType;
  title: string;
  seriesTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  vjName?: string | null;
  posterUrl?: string | null;
  sourceUrl: string;
  existingLibraryMap?: Map<string, ExistingBunnyVideoSummary>;
}): Promise<EnqueueAutoOutcome> {
  const cfg = getBunnyMirrorServerConfig();
  if (!cfg.configured || !cfg.libraryId || !cfg.apiKey) {
    return { outcome: "failed", reason: "Dedicated Bunny Stream library is not configured." };
  }

  const safeUrl = validateSafeMirrorFetchUrl(params.sourceUrl);
  if (!safeUrl) {
    return { outcome: "failed", reason: "Source URL is not a valid public HTTPS video link." };
  }

  const cleanExternalId = params.externalId.trim();
  const displayTitle = buildBunnyMirrorDisplayTitle(params);
  const normTitle = normalizeBunnyTitleForMatch(displayTitle);
  const dedupeKey = buildBunnyMirrorDedupeKey(params);
  const sourceUrlHash = buildBunnyMirrorSourceUrlHash(safeUrl);
  const sourceHost = new URL(safeUrl).hostname;

  await ensureMirrorTable();
  const client = await getMirrorTableClient();

  // 1. Pre-check DB for existing row by external_id, dedupe_key, or source_url_hash
  const [byIdRes, byDedupeRes, byHashRes] = await Promise.all([
    client
      .from("bunny_stream_mirrors")
      .select("*")
      .eq("external_id", cleanExternalId)
      .eq("media_type", params.mediaType)
      .maybeSingle(),
    client.from("bunny_stream_mirrors").select("*").eq("dedupe_key", dedupeKey).maybeSingle(),
    sourceUrlHash
      ? client
          .from("bunny_stream_mirrors")
          .select("*")
          .eq("source_url_hash", sourceUrlHash)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  const nowMs = Date.now();
  if (byDedupeRes.data && byDedupeRes.data.external_id !== cleanExternalId) {
    return { outcome: "duplicate", reason: "Duplicate title already mirrored under another ID." };
  }
  if (byHashRes.data && byHashRes.data.external_id !== cleanExternalId) {
    return { outcome: "duplicate", reason: "Identical source video URL already mirrored." };
  }
  const existingSelf = byIdRes.data;
  if (existingSelf && isRowEligibleForAutoSkip(existingSelf, nowMs)) {
    return { outcome: "duplicate", reason: "Already mirrored or currently encoding." };
  }

  // 2. Reconcile against existing Bunny Stream library videos BEFORE uploading
  const libraryMap = params.existingLibraryMap ?? (await fetchExistingBunnyLibraryTitleMap());
  const existingInBunny = libraryMap.get(normTitle);
  if (existingInBunny) {
    const mappedStatus = mapBunnyNumericStatus(
      existingInBunny.status,
      existingInBunny.availableResolutions,
    );
    const adoptedPayload = {
      external_id: cleanExternalId,
      media_type: params.mediaType,
      title: params.title.trim(),
      series_title: params.seriesTitle ?? null,
      season_number: params.seasonNumber ?? null,
      episode_number: params.episodeNumber ?? null,
      vj_name: params.vjName ?? null,
      poster_url: params.posterUrl ?? null,
      bunny_library_id: cfg.libraryId,
      bunny_video_id: existingInBunny.guid,
      bunny_cdn_hostname: cfg.cdnHostname,
      status: mappedStatus,
      encode_progress:
        mappedStatus === "ready" ? 100 : existingInBunny.encodeProgress,
      duration_seconds: existingInBunny.length > 0 ? existingInBunny.length : null,
      available_resolutions: existingInBunny.availableResolutions || null,
      source_url_host: sourceHost,
      dedupe_key: dedupeKey,
      source_url_hash: sourceUrlHash,
      last_error: null,
      updated_at: new Date().toISOString(),
    };
    const { data: adoptedRow, error: adoptErr } = await client
      .from("bunny_stream_mirrors")
      .upsert(adoptedPayload, { onConflict: "external_id,media_type" })
      .select("*")
      .single();

    if (adoptErr) {
      if (adoptErr.code === "23505") {
        return { outcome: "duplicate", reason: "Already adopted by another worker." };
      }
      return { outcome: "failed", reason: adoptErr.message || "Failed to adopt existing Bunny video." };
    }
    if (adoptedRow) {
      if (params.posterUrl && !adoptedRow.bunny_thumbnail_synced_at) {
        const posterSync = await syncMirrorPosterAndBunnyThumbnail({
          externalId: adoptedRow.external_id,
          mediaType: adoptedRow.media_type,
          videoId: adoptedRow.bunny_video_id,
          posterUrl: params.posterUrl,
          existingMirroredPosterUrl: adoptedRow.mirrored_poster_url ?? null,
        }).catch(() => null);
        if (posterSync && (posterSync.thumbnailSynced || posterSync.mirroredPosterUrl)) {
          await persistPosterSyncFields(
            client,
            adoptedRow.external_id,
            adoptedRow.media_type,
            posterSync,
          ).catch(() => {});
          if (posterSync.mirroredPosterUrl) {
            adoptedRow.mirrored_poster_url = posterSync.mirroredPosterUrl;
          }
          if (posterSync.syncedAtIso) {
            adoptedRow.bunny_thumbnail_synced_at = posterSync.syncedAtIso;
          }
        }
      }
      getCache().set(cacheKey(adoptedRow.external_id, adoptedRow.media_type), {
        record: adoptedRow,
        expiresAtMs: Date.now() + CACHE_TTL_MS,
      });
      return { outcome: "adopted", record: adoptedRow };
    }
  }

  // 3. Atomic DB claim BEFORE calling Bunny `/videos/fetch` (prevents multi-instance duplicate uploads)
  const pendingVideoId = `${PENDING_VIDEO_PREFIX}${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();

  if (existingSelf) {
    // Re-claiming a stale pending or expired failed row for this exact external_id
    const { error: claimUpdateErr } = await client
      .from("bunny_stream_mirrors")
      .update({
        bunny_library_id: cfg.libraryId,
        bunny_video_id: pendingVideoId,
        bunny_cdn_hostname: cfg.cdnHostname,
        status: "queued",
        encode_progress: 0,
        dedupe_key: dedupeKey,
        source_url_hash: sourceUrlHash,
        source_url_host: sourceHost,
        last_error: null,
        updated_at: nowIso,
      })
      .eq("external_id", cleanExternalId)
      .eq("media_type", params.mediaType);

    if (claimUpdateErr) {
      if (claimUpdateErr.code === "23505") {
        return { outcome: "duplicate", reason: "Duplicate prevented by unique database constraint." };
      }
      return { outcome: "failed", reason: claimUpdateErr.message || "Failed to claim mirror slot." };
    }
  } else {
    const { error: insertErr } = await client
      .from("bunny_stream_mirrors")
      .insert({
        external_id: cleanExternalId,
        media_type: params.mediaType,
        title: params.title.trim(),
        series_title: params.seriesTitle ?? null,
        season_number: params.seasonNumber ?? null,
        episode_number: params.episodeNumber ?? null,
        vj_name: params.vjName ?? null,
        poster_url: params.posterUrl ?? null,
        bunny_library_id: cfg.libraryId,
        bunny_video_id: pendingVideoId,
        bunny_cdn_hostname: cfg.cdnHostname,
        status: "queued",
        encode_progress: 0,
        duration_seconds: null,
        available_resolutions: null,
        source_url_host: sourceHost,
        dedupe_key: dedupeKey,
        source_url_hash: sourceUrlHash,
        last_error: null,
        updated_at: nowIso,
      })
      .select("*")
      .single();

    if (insertErr) {
      if (insertErr.code === "23505") {
        return { outcome: "duplicate", reason: "Duplicate prevented by atomic database claim." };
      }
      return { outcome: "failed", reason: insertErr.message || "Failed to reserve mirror slot." };
    }
  }

  // 4. Only the single winning worker calls Bunny Stream `/videos/fetch`
  try {
    const res = await fetch(
      `https://video.bunnycdn.com/library/${encodeURIComponent(cfg.libraryId)}/videos/fetch`,
      {
        method: "POST",
        headers: {
          AccessKey: cfg.apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          url: safeUrl,
          title: displayTitle,
        }),
        signal: AbortSignal.timeout(BUNNY_API_TIMEOUT_MS),
      },
    );

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Bunny Stream rejected the transfer (HTTP ${res.status}).`);
    }

    let videoId: string | undefined;
    try {
      const parsed = JSON.parse(rawText) as { id?: string; guid?: string; videoId?: string };
      videoId = parsed.id ?? parsed.guid ?? parsed.videoId;
    } catch {
      videoId = undefined;
    }

    if (!videoId || !isValidBunnyVideoId(videoId)) {
      throw new Error("Bunny Stream accepted the transfer but did not return a valid video ID.");
    }

    const cleanGuid = videoId.trim();
    const { data: savedRow, error: finalizeErr } = await client
      .from("bunny_stream_mirrors")
      .upsert(
        {
          external_id: cleanExternalId,
          media_type: params.mediaType,
          title: params.title.trim(),
          series_title: params.seriesTitle ?? null,
          season_number: params.seasonNumber ?? null,
          episode_number: params.episodeNumber ?? null,
          vj_name: params.vjName ?? null,
          poster_url: params.posterUrl ?? null,
          bunny_library_id: cfg.libraryId,
          bunny_video_id: cleanGuid,
          bunny_cdn_hostname: cfg.cdnHostname,
          status: "processing",
          encode_progress: 0,
          duration_seconds: null,
          available_resolutions: null,
          source_url_host: sourceHost,
          dedupe_key: dedupeKey,
          source_url_hash: sourceUrlHash,
          last_error: null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "external_id,media_type" },
      )
      .select("*")
      .single();

    if (finalizeErr || !savedRow) {
      throw new Error(finalizeErr?.message || "Failed to save finalized Bunny video ID.");
    }

    if (params.posterUrl) {
      const posterSync = await syncMirrorPosterAndBunnyThumbnail({
        externalId: savedRow.external_id,
        mediaType: savedRow.media_type,
        videoId: cleanGuid,
        posterUrl: params.posterUrl,
        existingMirroredPosterUrl: savedRow.mirrored_poster_url ?? null,
      }).catch(() => null);
      if (posterSync && (posterSync.thumbnailSynced || posterSync.mirroredPosterUrl)) {
        await persistPosterSyncFields(
          client,
          savedRow.external_id,
          savedRow.media_type,
          posterSync,
        ).catch(() => {});
        if (posterSync.mirroredPosterUrl) {
          savedRow.mirrored_poster_url = posterSync.mirroredPosterUrl;
        }
        if (posterSync.syncedAtIso) {
          savedRow.bunny_thumbnail_synced_at = posterSync.syncedAtIso;
        }
      }
    }

    registerVideoInLibraryTitleCache(cfg.libraryId, displayTitle, cleanGuid);
    getCache().set(cacheKey(savedRow.external_id, savedRow.media_type), {
      record: savedRow,
      expiresAtMs: Date.now() + CACHE_TTL_MS,
    });
    return { outcome: "enqueued", record: savedRow };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Automatic Bunny transfer failed.";
    await client
      .from("bunny_stream_mirrors")
      .update({
        status: "failed",
        last_error: errMsg.slice(0, 240),
        updated_at: new Date().toISOString(),
      })
      .eq("external_id", cleanExternalId)
      .eq("media_type", params.mediaType)
      .catch(() => {});
    invalidateBunnyMirrorCache(cleanExternalId, params.mediaType);
    return { outcome: "failed", reason: errMsg };
  }
}

/**
 * Refreshes encoding status from Bunny Stream API for queued/processing/transcoding mirror rows
 * so finished HLS videos immediately go live for viewers.
 */
export async function syncPendingBunnyMirrorStatuses(limit = 30): Promise<{
  checked: number;
  ready: number;
  processing: number;
  failed: number;
}> {
  const cfg = getBunnyMirrorServerConfig();
  if (!cfg.configured || !cfg.libraryId || !cfg.apiKey) {
    return { checked: 0, ready: 0, processing: 0, failed: 0 };
  }

  await ensureMirrorTable();
  const client = await getMirrorTableClient();
  const { data: rows, error } = await client
    .from("bunny_stream_mirrors")
    .select("*")
    .in("status", ["queued", "processing", "transcoding"])
    .order("updated_at", { ascending: true })
    .limit(Math.min(Math.max(1, limit), 50));

  if (error) {
    markDbTemporarilyUnavailable(error);
    return { checked: 0, ready: 0, processing: 0, failed: 0 };
  }

  let checked = 0;
  let ready = 0;
  let processing = 0;
  let failed = 0;

  for (const row of rows ?? []) {
    if (row.bunny_library_id !== cfg.libraryId) continue;

    // Clean up orphaned pending:* claims from interrupted container restarts
    if (isPendingPlaceholderId(row.bunny_video_id)) {
      const updatedMs = Date.parse(row.updated_at);
      if (Number.isFinite(updatedMs) && Date.now() - updatedMs > STALE_PENDING_CLAIM_MS) {
        await client
          .from("bunny_stream_mirrors")
          .delete()
          .eq("external_id", row.external_id)
          .eq("media_type", row.media_type)
          .catch(() => {});
        invalidateBunnyMirrorCache(row.external_id, row.media_type);
      }
      continue;
    }

    checked += 1;
    try {
      const apiRes = await fetch(
        `https://video.bunnycdn.com/library/${encodeURIComponent(cfg.libraryId)}/videos/${encodeURIComponent(row.bunny_video_id)}`,
        {
          headers: { AccessKey: cfg.apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        },
      );
      if (!apiRes.ok) {
        if (apiRes.status === 404) {
          failed += 1;
          await client
            .from("bunny_stream_mirrors")
            .update({
              status: "failed",
              last_error: "Video no longer exists in Bunny Stream library (404).",
              updated_at: new Date().toISOString(),
            })
            .eq("external_id", row.external_id)
            .eq("media_type", row.media_type);
          invalidateBunnyMirrorCache(row.external_id, row.media_type);
        }
        continue;
      }
      const v = (await apiRes.json()) as {
        status?: number;
        encodeProgress?: number;
        length?: number;
        availableResolutions?: string;
      };
      const nextStatus = mapBunnyNumericStatus(v.status, v.availableResolutions);
      const nextProgress =
        typeof v.encodeProgress === "number"
          ? Math.round(v.encodeProgress)
          : nextStatus === "ready"
            ? 100
            : row.encode_progress;
      const nextDuration =
        typeof v.length === "number" && v.length > 0 ? Math.round(v.length) : row.duration_seconds;
      const nextResolutions = v.availableResolutions?.trim() || row.available_resolutions;

      await client
        .from("bunny_stream_mirrors")
        .update({
          status: nextStatus,
          encode_progress: nextProgress,
          duration_seconds: nextDuration,
          available_resolutions: nextResolutions,
          bunny_cdn_hostname: row.bunny_cdn_hostname ?? cfg.cdnHostname,
          last_error:
            nextStatus === "failed" ? "Bunny Stream failed to fetch or encode this source." : null,
          updated_at: new Date().toISOString(),
        })
        .eq("external_id", row.external_id)
        .eq("media_type", row.media_type);

      // Re-apply the movie poster thumbnail (and any missing metadata) once encoding finishes
      // so Bunny's auto-frame generator never overwrites our custom poster with a random frame.
      if (nextStatus === "ready" && (row.poster_url || !row.bunny_metadata_synced_at)) {
        const fullSync = await syncFullMirrorAssetsAndMetadata({
          externalId: row.external_id,
          mediaType: row.media_type,
          videoId: row.bunny_video_id,
          title: row.title,
          seriesTitle: row.series_title,
          seasonNumber: row.season_number,
          episodeNumber: row.episode_number,
          vjName: row.vj_name,
          posterUrl: row.poster_url,
          existingMirroredPosterUrl: row.mirrored_poster_url ?? null,
          existingMirroredBackdropUrl: row.mirrored_backdrop_url ?? null,
          metadata: {
            description: row.description ?? null,
            backdropUrl: row.backdrop_url ?? null,
            releaseYear: row.release_year ?? null,
            genres: row.genres ?? null,
            durationMinutes: row.duration_minutes ?? null,
            language: row.language ?? null,
            rating: row.rating ?? null,
            quality: row.quality ?? null,
            size: row.file_size ?? null,
            seriesId: row.series_id ?? null,
          },
          syncThumbnail: Boolean(row.poster_url),
          syncMetadata: !row.bunny_metadata_synced_at,
        }).catch(() => null);
        if (fullSync) {
          await persistMirrorMetadataFields(client, row.external_id, row.media_type, {
            posterUrl: fullSync.resolvedPosterUrl,
            mirroredPosterUrl: fullSync.mirroredPosterUrl,
            backdropUrl: fullSync.resolvedBackdropUrl,
            mirroredBackdropUrl: fullSync.mirroredBackdropUrl,
            metadata: fullSync.mergedMetadata,
            thumbnailSyncedAtIso: fullSync.thumbnailSyncedAtIso,
            metadataSyncedAtIso: fullSync.metadataSyncedAtIso,
          }).catch(() => {});
        }
      }

      invalidateBunnyMirrorCache(row.external_id, row.media_type);

      if (nextStatus === "ready") ready += 1;
      else if (nextStatus === "failed") failed += 1;
      else processing += 1;
    } catch {
      processing += 1;
    }
  }

  return { checked, ready, processing, failed };
}

// =============================================================================
// Fully Automatic Background Scheduler & Play-Triggered Upload Engine
// =============================================================================

/** Parses automatic mirroring settings from server env vars (always ON by default once configured). */
export function getBunnyMirrorAutoSettings(
  env: Record<string, string | undefined> = process.env,
): {
  enabledByEnv: boolean;
  maxConcurrent: number;
  intervalSeconds: number;
  batchSize: number;
} {
  const rawEnabled = getServerEnv("BUNNY_MIRROR_AUTO_ENABLED", env)?.trim().toLowerCase();
  const enabledByEnv = rawEnabled !== "false" && rawEnabled !== "0" && rawEnabled !== "off";

  const rawConc = Number(getServerEnv("BUNNY_MIRROR_MAX_CONCURRENT", env));
  const maxConcurrent =
    Number.isFinite(rawConc) && rawConc >= 1 ? Math.min(15, Math.floor(rawConc)) : 6;

  const rawInterval = Number(getServerEnv("BUNNY_MIRROR_INTERVAL_SECONDS", env));
  const intervalSeconds =
    Number.isFinite(rawInterval) && rawInterval >= 30
      ? Math.min(900, Math.floor(rawInterval))
      : 60;

  const batchSize = Math.min(10, Math.max(1, maxConcurrent));
  return { enabledByEnv, maxConcurrent, intervalSeconds, batchSize };
}

/**
 * Controls whether live viewer playback switches over to ready Bunny Stream mirror HLS URLs.
 * Defaults to `false` so live playback stays on the SoftWatch backup while the full catalog
 * finishes uploading automatically in the background. Set `BUNNY_MIRROR_PLAYBACK_ENABLED=true`
 * when ready to serve viewers from Bunny Stream.
 */
export function isBunnyMirrorPlaybackEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = getServerEnv("BUNNY_MIRROR_PLAYBACK_ENABLED", env)?.trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes" || raw === "on";
}

export function isBunnyMirrorAutoEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const cfg = getBunnyMirrorServerConfig(env);
  if (!cfg.configured) return false;
  return getBunnyMirrorAutoSettings(env).enabledByEnv;
}

export function getBunnyMirrorAutoStatus(
  env: Record<string, string | undefined> = process.env,
): BunnyMirrorAutoStatus {
  const cfg = getBunnyMirrorServerConfig(env);
  const settings = getBunnyMirrorAutoSettings(env);
  return {
    enabled: cfg.configured && settings.enabledByEnv,
    configured: cfg.configured,
    playbackEnabled: cfg.configured && isBunnyMirrorPlaybackEnabled(env),
    r2PosterMirrorEnabled: isR2PosterMirrorEnabled(env),
    schedulerRunning: Boolean(globalMirrorState.__msBunnyMirrorAutoSchedulerStarted),
    runningNow: Boolean(globalMirrorState.__msBunnyMirrorAutoInFlight),
    intervalSeconds: settings.intervalSeconds,
    maxConcurrent: settings.maxConcurrent,
    lastRunAt: globalMirrorState.__msBunnyMirrorAutoLastRunAt ?? null,
    lastResult: globalMirrorState.__msBunnyMirrorAutoLastResult ?? null,
    totalAutoEnqueued: globalMirrorState.__msBunnyMirrorAutoTotalEnqueued ?? 0,
    totalAdoptedExisting: globalMirrorState.__msBunnyMirrorAutoTotalAdopted ?? 0,
    totalDuplicatesPrevented: globalMirrorState.__msBunnyMirrorAutoTotalDupesPrevented ?? 0,
    totalPostersSynced: globalMirrorState.__msBunnyMirrorAutoTotalPostersSynced ?? 0,
    totalMetadataSynced: globalMirrorState.__msBunnyMirrorAutoTotalMetadataSynced ?? 0,
  };
}

type CatalogMetadataLookupEntry = {
  posterUrl: string | null;
  metadata: BunnyMirrorMetadataInput;
};

/**
 * Automatically backfills custom Bunny Stream thumbnails, optional R2 CDN poster/backdrop
 * mirrors, Bunny Stream `metaTags`, `bunny_stream_mirrors` metadata columns, and main catalog
 * tables (`movies`/`series`/`episodes`) for already-uploaded videos in bounded batches.
 */
async function syncMissingBunnyMirrorAssetsAndMetadata(
  existingRows: BunnyMirrorRecord[],
  catalogByIdKey: Map<string, CatalogMetadataLookupEntry>,
  maxPerTick = 8,
): Promise<{ postersSynced: number; metadataSynced: number }> {
  const cfg = getBunnyMirrorServerConfig();
  if (!cfg.configured || !cfg.libraryId || !cfg.apiKey) {
    return { postersSynced: 0, metadataSynced: 0 };
  }

  const r2 = getR2Config();
  const r2PublicPrefix = r2?.publicUrl ?? null;
  const posterSyncedSet = getPosterSyncedVideos();
  const metadataSyncedSet = getMetadataSyncedVideos();

  const needsWork = existingRows.filter((row) => {
    if (row.bunny_library_id !== cfg.libraryId) return false;
    if (row.status === "failed" || isPendingPlaceholderId(row.bunny_video_id)) return false;

    const videoKey = `${cfg.libraryId}:${row.bunny_video_id}`;
    const cat = catalogByIdKey.get(cacheKey(row.external_id, row.media_type));
    const posterUrl = row.poster_url?.trim() || cat?.posterUrl || null;
    const hasValidPoster = Boolean(posterUrl && validateSafeMirrorFetchUrl(posterUrl));

    const posterDoneMem = posterSyncedSet.has(videoKey);
    const metaDoneMem = metadataSyncedSet.has(videoKey);

    const needsThumb =
      hasValidPoster && !row.bunny_thumbnail_synced_at && !posterDoneMem;
    const needsR2 = Boolean(
      hasValidPoster &&
        r2PublicPrefix &&
        (!row.mirrored_poster_url || !row.mirrored_poster_url.startsWith(r2PublicPrefix)) &&
        !posterDoneMem,
    );
    const needsMeta = !row.bunny_metadata_synced_at && !metaDoneMem;

    return needsThumb || needsR2 || needsMeta;
  });

  if (needsWork.length === 0) return { postersSynced: 0, metadataSynced: 0 };

  const client = await getMirrorTableClient();
  let postersSynced = 0;
  let metadataSynced = 0;

  for (const row of needsWork.slice(0, Math.max(1, maxPerTick))) {
    const videoKey = `${cfg.libraryId}:${row.bunny_video_id}`;
    const cat = catalogByIdKey.get(cacheKey(row.external_id, row.media_type));
    const posterUrl = row.poster_url?.trim() || cat?.posterUrl || null;
    const mergedMeta: BunnyMirrorMetadataInput = {
      ...(cat?.metadata ?? {}),
      description: row.description?.trim() || cat?.metadata.description || null,
      backdropUrl: row.backdrop_url?.trim() || cat?.metadata.backdropUrl || null,
      releaseYear: row.release_year ?? cat?.metadata.releaseYear ?? null,
      genres: row.genres?.length ? row.genres : (cat?.metadata.genres ?? null),
      durationMinutes: row.duration_minutes ?? cat?.metadata.durationMinutes ?? null,
      language: row.language?.trim() || cat?.metadata.language || null,
      rating: row.rating ?? cat?.metadata.rating ?? null,
      quality: row.quality?.trim() || cat?.metadata.quality || null,
      size: row.file_size?.trim() || cat?.metadata.size || null,
      seriesId: row.series_id?.trim() || cat?.metadata.seriesId || null,
    };

    const needsThumb =
      Boolean(posterUrl && validateSafeMirrorFetchUrl(posterUrl)) &&
      (!row.bunny_thumbnail_synced_at ||
        Boolean(
          r2PublicPrefix &&
            (!row.mirrored_poster_url || !row.mirrored_poster_url.startsWith(r2PublicPrefix)),
        )) &&
      !posterSyncedSet.has(videoKey);
    const needsMeta = !row.bunny_metadata_synced_at && !metadataSyncedSet.has(videoKey);

    const res = await syncFullMirrorAssetsAndMetadata({
      externalId: row.external_id,
      mediaType: row.media_type,
      videoId: row.bunny_video_id,
      title: row.title,
      seriesTitle: row.series_title,
      seasonNumber: row.season_number,
      episodeNumber: row.episode_number,
      vjName: row.vj_name,
      posterUrl,
      existingMirroredPosterUrl: row.mirrored_poster_url ?? null,
      existingMirroredBackdropUrl: row.mirrored_backdrop_url ?? null,
      metadata: mergedMeta,
      syncThumbnail: needsThumb,
      syncMetadata: needsMeta,
    }).catch(() => null);

    if (res) {
      await persistMirrorMetadataFields(client, row.external_id, row.media_type, {
        posterUrl: res.resolvedPosterUrl,
        mirroredPosterUrl: res.mirroredPosterUrl,
        backdropUrl: res.resolvedBackdropUrl,
        mirroredBackdropUrl: res.mirroredBackdropUrl,
        metadata: res.mergedMetadata,
        thumbnailSyncedAtIso: res.thumbnailSyncedAtIso,
        metadataSyncedAtIso: res.metadataSyncedAtIso,
      }).catch(() => {});
      invalidateBunnyMirrorCache(row.external_id, row.media_type);
      if (res.thumbnailSynced) postersSynced += 1;
      if (res.metadataSynced) metadataSynced += 1;
    }
  }

  return { postersSynced, metadataSynced };
}

/**
 * Deduplicates a catalog list so repeated titles (same ID, normalized title+VJ, or identical video URL—
 * even transitively linked across multiple catalog entries) collapse into a single canonical item.
 */
export function deduplicateMirrorCatalogEntries<
  T extends {
    externalId: string;
    mediaType: BunnyMirrorMediaType;
    title: string;
    seriesTitle: string | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
    vjName: string | null;
    sourceUrl: string | null;
  },
>(entries: T[]): { unique: T[]; duplicateCount: number } {
  // Sort deterministically (movies first, newest IDs first) so the canonical pick is always stable
  const sorted = [...entries].sort((a, b) => {
    if (a.mediaType !== b.mediaType) return a.mediaType === "movie" ? -1 : 1;
    const aNum = Number(a.externalId);
    const bNum = Number(b.externalId);
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
      return bNum - aNum;
    }
    return a.title.localeCompare(b.title);
  });

  const parent = sorted.map((_, i) => i);
  const find = (i: number): number => {
    let cur = i;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    // Keep the lower index (higher priority in sorted order) as root
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };

  const firstById = new Map<string, number>();
  const firstByDedupeKey = new Map<string, number>();
  const firstByUrlHash = new Map<string, number>();

  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i]!;
    const idKey = cacheKey(entry.externalId, entry.mediaType);
    const dedupeKey = buildBunnyMirrorDedupeKey(entry);
    const urlHash = entry.sourceUrl ? buildBunnyMirrorSourceUrlHash(entry.sourceUrl) : null;

    const prevId = firstById.get(idKey);
    if (prevId !== undefined) union(prevId, i);
    else firstById.set(idKey, i);

    const prevDedupe = firstByDedupeKey.get(dedupeKey);
    if (prevDedupe !== undefined) union(prevDedupe, i);
    else firstByDedupeKey.set(dedupeKey, i);

    if (urlHash) {
      const prevHash = firstByUrlHash.get(urlHash);
      if (prevHash !== undefined) union(prevHash, i);
      else firstByUrlHash.set(urlHash, i);
    }
  }

  const seenRoots = new Set<number>();
  const unique: T[] = [];
  let duplicateCount = 0;

  for (let i = 0; i < sorted.length; i += 1) {
    const root = find(i);
    if (seenRoots.has(root)) {
      duplicateCount += 1;
      continue;
    }
    seenRoots.add(root);
    unique.push(sorted[root]!);
  }

  return { unique, duplicateCount };
}

/**
 * Runs one fully automatic, bounded, single-flight mirroring cycle:
 * 1. Updates statuses for all active Bunny Stream encodings so finished HLS videos go live.
 * 2. Deduplicates the catalog and reconciles against existing Bunny Stream library videos.
 * 3. Automatically uploads the next batch of unique movies (then episodes) into open slots.
 */
export async function runBunnyMirrorAutoTick(options?: {
  trigger?: "boot" | "scheduled" | "cron";
  maxBatch?: number;
}): Promise<BunnyMirrorAutoTickResult> {
  const trigger = options?.trigger ?? "scheduled";
  const cfg = getBunnyMirrorServerConfig();
  const settings = getBunnyMirrorAutoSettings();

  if (!cfg.configured) {
    return {
      ok: false,
      skippedReason: "Dedicated Bunny Stream library secrets are not configured.",
      trigger,
      syncedChecked: 0,
      syncedReady: 0,
      adoptedExistingCount: 0,
      duplicatesSkippedCount: 0,
      activeEncodingCount: 0,
      enqueuedCount: 0,
      postersSyncedCount: 0,
      metadataSyncedCount: 0,
      failedCount: 0,
      remainingEstimate: 0,
      finishedAt: new Date().toISOString(),
    };
  }

  if (!isBunnyMirrorAutoEnabled()) {
    return {
      ok: true,
      skippedReason: "Automatic mirroring is disabled via BUNNY_MIRROR_AUTO_ENABLED=false.",
      trigger,
      syncedChecked: 0,
      syncedReady: 0,
      adoptedExistingCount: 0,
      duplicatesSkippedCount: 0,
      activeEncodingCount: 0,
      enqueuedCount: 0,
      postersSyncedCount: 0,
      metadataSyncedCount: 0,
      failedCount: 0,
      remainingEstimate: 0,
      finishedAt: new Date().toISOString(),
    };
  }

  if (globalMirrorState.__msBunnyMirrorAutoInFlight) {
    return globalMirrorState.__msBunnyMirrorAutoInFlight;
  }

  const runPromise = (async (): Promise<BunnyMirrorAutoTickResult> => {
    let syncedChecked = 0;
    let syncedReady = 0;
    let adoptedExistingCount = 0;
    let duplicatesSkippedCount = 0;
    let enqueuedCount = 0;
    let postersSyncedCount = 0;
    let metadataSyncedCount = 0;
    let failedCount = 0;

    try {
      const syncRes = await syncPendingBunnyMirrorStatuses(30).catch(() => ({
        checked: 0,
        ready: 0,
        processing: 0,
        failed: 0,
      }));
      syncedChecked = syncRes.checked;
      syncedReady = syncRes.ready;

      const [
        { getSoftwatchCatalogForMirror, resolveSoftwatchBackupPlayUrl },
        { isSafeMunowatchMediaUrl },
      ] = await Promise.all([
        import("./softwatch-backup.server"),
        import("./munowatch.server"),
      ]);

      const [rawCatalog, existingRows, existingLibraryMap] = await Promise.all([
        getSoftwatchCatalogForMirror(isSafeMunowatchMediaUrl),
        listAllBunnyMirrors(6000),
        fetchExistingBunnyLibraryTitleMap(),
      ]);

      const { unique: catalog, duplicateCount: catalogDupes } =
        deduplicateMirrorCatalogEntries(rawCatalog);
      duplicatesSkippedCount += catalogDupes;

      const nowMs = Date.now();
      const rowByIdKey = new Map<string, BunnyMirrorRecord>();
      const knownDedupeKeys = new Set<string>();
      const knownUrlHashes = new Set<string>();
      let activeEncodingCount = 0;

      for (const row of existingRows) {
        rowByIdKey.set(cacheKey(row.external_id, row.media_type), row);
        if (isRowActiveEncoding(row)) activeEncodingCount += 1;
        if (isRowEligibleForAutoSkip(row, nowMs)) {
          if (row.dedupe_key) knownDedupeKeys.add(row.dedupe_key);
          if (row.source_url_hash) knownUrlHashes.add(row.source_url_hash);
        }
      }

      const inFlightKeys = getInFlightKeys();
      const candidates = catalog.filter((entry) => {
        const idKey = cacheKey(entry.externalId, entry.mediaType);
        const dedupeKey = buildBunnyMirrorDedupeKey(entry);
        const urlHash = entry.sourceUrl ? buildBunnyMirrorSourceUrlHash(entry.sourceUrl) : null;
        if (inFlightKeys.has(idKey) || inFlightKeys.has(dedupeKey)) return false;
        const existing = rowByIdKey.get(idKey);
        if (existing && isRowEligibleForAutoSkip(existing, nowMs)) return false;
        if (knownDedupeKeys.has(dedupeKey) || (urlHash && knownUrlHashes.has(urlHash))) {
          duplicatesSkippedCount += 1;
          return false;
        }
        return true;
      });

      const requestedBatch =
        typeof options?.maxBatch === "number" && options.maxBatch >= 1
          ? Math.min(10, Math.floor(options.maxBatch))
          : settings.batchSize;

      // Walk through candidates until open encoding slots are filled (adopting existing Bunny videos doesn't consume an encoding slot)
      for (const entry of candidates) {
        if (enqueuedCount >= requestedBatch || activeEncodingCount >= settings.maxConcurrent) {
          break;
        }

        const idKey = cacheKey(entry.externalId, entry.mediaType);
        const dedupeKey = buildBunnyMirrorDedupeKey(entry);
        if (inFlightKeys.has(idKey) || inFlightKeys.has(dedupeKey)) continue;

        inFlightKeys.add(idKey);
        inFlightKeys.add(dedupeKey);
        try {
          let sourceUrl = entry.sourceUrl;
          if (!sourceUrl) {
            const resolved = await resolveSoftwatchBackupPlayUrl(
              entry.externalId,
              isSafeMunowatchMediaUrl,
            ).catch(() => null);
            sourceUrl = resolved?.resolvedUrl ?? null;
          }
          if (!sourceUrl || !validateSafeMirrorFetchUrl(sourceUrl)) {
            failedCount += 1;
            continue;
          }

          const urlHash = buildBunnyMirrorSourceUrlHash(sourceUrl);
          if (urlHash && knownUrlHashes.has(urlHash)) {
            duplicatesSkippedCount += 1;
            continue;
          }

          const outcome = await claimAndUploadToBunnyMirror({
            externalId: entry.externalId,
            mediaType: entry.mediaType,
            title: entry.title,
            seriesTitle: entry.seriesTitle,
            seasonNumber: entry.seasonNumber,
            episodeNumber: entry.episodeNumber,
            vjName: entry.vjName,
            posterUrl: entry.posterUrl,
            metadata: {
              description: entry.description,
              backdropUrl: entry.backdropUrl,
              releaseYear: entry.releaseYear,
              genres: entry.genres,
              durationMinutes: entry.durationMinutes,
              rawDuration: entry.rawDuration,
              language: entry.language,
              rating: entry.rating,
              quality: entry.quality,
              size: entry.size,
              requiresVip: entry.requiresVip,
              seriesId: entry.seriesId,
              seriesDescription: entry.seriesDescription,
              seasonsCount: entry.seasonsCount,
              totalEpisodesCount: entry.totalEpisodesCount,
              director: entry.director,
              country: entry.country,
              ageRating: entry.ageRating,
              trailerUrl: entry.trailerUrl,
              castMembers: entry.castMembers,
            },
            sourceUrl,
            existingLibraryMap,
          });

          if (outcome.outcome === "enqueued") {
            enqueuedCount += 1;
            activeEncodingCount += 1;
            if (outcome.record.bunny_thumbnail_synced_at) postersSyncedCount += 1;
            if (outcome.record.bunny_metadata_synced_at) metadataSyncedCount += 1;
            knownDedupeKeys.add(dedupeKey);
            if (urlHash) knownUrlHashes.add(urlHash);
            globalMirrorState.__msBunnyMirrorAutoTotalEnqueued =
              (globalMirrorState.__msBunnyMirrorAutoTotalEnqueued ?? 0) + 1;
          } else if (outcome.outcome === "adopted") {
            adoptedExistingCount += 1;
            if (outcome.record.bunny_thumbnail_synced_at) postersSyncedCount += 1;
            if (outcome.record.bunny_metadata_synced_at) metadataSyncedCount += 1;
            knownDedupeKeys.add(dedupeKey);
            if (urlHash) knownUrlHashes.add(urlHash);
            globalMirrorState.__msBunnyMirrorAutoTotalAdopted =
              (globalMirrorState.__msBunnyMirrorAutoTotalAdopted ?? 0) + 1;
          } else if (outcome.outcome === "duplicate") {
            duplicatesSkippedCount += 1;
            globalMirrorState.__msBunnyMirrorAutoTotalDupesPrevented =
              (globalMirrorState.__msBunnyMirrorAutoTotalDupesPrevented ?? 0) + 1;
          } else {
            failedCount += 1;
          }
        } finally {
          inFlightKeys.delete(idKey);
          inFlightKeys.delete(dedupeKey);
        }
      }

      // Backfill custom Bunny Stream thumbnails, R2 poster/backdrop mirrors, and full movie/episode
      // metadata (description, genres, rating, duration, VJ, etc.) for already-uploaded videos
      const catalogByIdKey = new Map<string, CatalogMetadataLookupEntry>();
      for (const entry of catalog) {
        catalogByIdKey.set(cacheKey(entry.externalId, entry.mediaType), {
          posterUrl: entry.posterUrl?.trim() || null,
          metadata: {
            description: entry.description,
            backdropUrl: entry.backdropUrl,
            releaseYear: entry.releaseYear,
            genres: entry.genres,
            durationMinutes: entry.durationMinutes,
            rawDuration: entry.rawDuration,
            language: entry.language,
            rating: entry.rating,
            quality: entry.quality,
            size: entry.size,
            requiresVip: entry.requiresVip,
            seriesId: entry.seriesId,
            seriesDescription: entry.seriesDescription,
            seasonsCount: entry.seasonsCount,
            totalEpisodesCount: entry.totalEpisodesCount,
            director: entry.director,
            country: entry.country,
            ageRating: entry.ageRating,
            trailerUrl: entry.trailerUrl,
            castMembers: entry.castMembers,
          },
        });
      }
      const backfill = await syncMissingBunnyMirrorAssetsAndMetadata(
        existingRows,
        catalogByIdKey,
        8,
      ).catch(() => ({ postersSynced: 0, metadataSynced: 0 }));
      postersSyncedCount += backfill.postersSynced;
      metadataSyncedCount += backfill.metadataSynced;

      const result: BunnyMirrorAutoTickResult = {
        ok: true,
        trigger,
        syncedChecked,
        syncedReady,
        adoptedExistingCount,
        duplicatesSkippedCount,
        activeEncodingCount,
        enqueuedCount,
        postersSyncedCount,
        metadataSyncedCount,
        failedCount,
        remainingEstimate: Math.max(0, candidates.length - enqueuedCount - adoptedExistingCount),
        finishedAt: new Date().toISOString(),
      };
      globalMirrorState.__msBunnyMirrorAutoLastRunAt = result.finishedAt;
      globalMirrorState.__msBunnyMirrorAutoLastResult = result;
      return result;
    } catch (err) {
      const result: BunnyMirrorAutoTickResult = {
        ok: false,
        skippedReason: err instanceof Error ? err.message : "Auto-mirror tick failed.",
        trigger,
        syncedChecked,
        syncedReady,
        adoptedExistingCount,
        duplicatesSkippedCount,
        activeEncodingCount: 0,
        enqueuedCount,
        postersSyncedCount,
        metadataSyncedCount,
        failedCount,
        remainingEstimate: 0,
        finishedAt: new Date().toISOString(),
      };
      globalMirrorState.__msBunnyMirrorAutoLastRunAt = result.finishedAt;
      globalMirrorState.__msBunnyMirrorAutoLastResult = result;
      return result;
    } finally {
      globalMirrorState.__msBunnyMirrorAutoInFlight = null;
    }
  })();

  globalMirrorState.__msBunnyMirrorAutoInFlight = runPromise;
  return runPromise;
}

/**
 * Fire-and-forget priority mirror trigger invoked when a viewer plays an un-mirrored movie/episode.
 * Uses the exact same atomic deduplication claim so a movie can never be uploaded twice.
 */
export function triggerAutoBunnyMirrorOnPlay(params: {
  externalId: string;
  mediaType: BunnyMirrorMediaType;
  title: string;
  seriesTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  vjName?: string | null;
  posterUrl?: string | null;
  sourceUrl: string;
}): void {
  if (typeof process !== "undefined" && process.env["VITEST"]) return;
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") return;
  ensureBunnyMirrorAutoScheduler();
  if (!isBunnyMirrorAutoEnabled()) return;

  const cleanId = params.externalId.trim();
  const safeUrl = validateSafeMirrorFetchUrl(params.sourceUrl);
  if (!cleanId || !safeUrl) return;

  const idKey = cacheKey(cleanId, params.mediaType);
  const dedupeKey = buildBunnyMirrorDedupeKey(params);
  const inFlightKeys = getInFlightKeys();
  if (inFlightKeys.has(idKey) || inFlightKeys.has(dedupeKey)) return;

  const cached = getCache().get(idKey);
  if (cached && cached.expiresAtMs > Date.now() && cached.record) {
    if (isRowEligibleForAutoSkip(cached.record, Date.now())) return;
  }

  inFlightKeys.add(idKey);
  inFlightKeys.add(dedupeKey);
  void (async () => {
    try {
      if (!isDbEnabled()) return;
      await ensureMirrorTable();
      const client = await getMirrorTableClient();
      const settings = getBunnyMirrorAutoSettings();

      const { data: activeRows } = await client
        .from("bunny_stream_mirrors")
        .select("id")
        .in("status", ["queued", "processing", "transcoding"])
        .order("updated_at", { ascending: false })
        .limit(settings.maxConcurrent + 3);

      if ((activeRows?.length ?? 0) >= settings.maxConcurrent + 2) {
        return;
      }

      const outcome = await claimAndUploadToBunnyMirror({
        externalId: cleanId,
        mediaType: params.mediaType,
        title: params.title.trim() || `Title #${cleanId}`,
        seriesTitle: params.seriesTitle ?? null,
        seasonNumber: params.seasonNumber ?? null,
        episodeNumber: params.episodeNumber ?? null,
        vjName: params.vjName ?? null,
        posterUrl: params.posterUrl ?? null,
        sourceUrl: safeUrl,
      });

      if (outcome.outcome === "enqueued") {
        globalMirrorState.__msBunnyMirrorAutoTotalEnqueued =
          (globalMirrorState.__msBunnyMirrorAutoTotalEnqueued ?? 0) + 1;
      } else if (outcome.outcome === "adopted") {
        globalMirrorState.__msBunnyMirrorAutoTotalAdopted =
          (globalMirrorState.__msBunnyMirrorAutoTotalAdopted ?? 0) + 1;
      } else if (outcome.outcome === "duplicate") {
        globalMirrorState.__msBunnyMirrorAutoTotalDupesPrevented =
          (globalMirrorState.__msBunnyMirrorAutoTotalDupesPrevented ?? 0) + 1;
      }
    } catch {
      // Never impact viewer playback on background mirror failure
    } finally {
      inFlightKeys.delete(idKey);
      inFlightKeys.delete(dedupeKey);
    }
  })();
}

/**
 * Starts the fully automatic background Bunny Stream upload loop once per server process.
 * Begins automatically 5 seconds after startup with zero admin interaction needed.
 */
export function ensureBunnyMirrorAutoScheduler(): void {
  if (typeof process !== "undefined" && process.env["VITEST"]) return;
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") return;
  if (globalMirrorState.__msBunnyMirrorAutoSchedulerStarted) return;

  const settings = getBunnyMirrorAutoSettings();
  if (!settings.enabledByEnv) return;

  globalMirrorState.__msBunnyMirrorAutoSchedulerStarted = true;

  const bootTimer = setTimeout(() => {
    if (isBunnyMirrorAutoEnabled()) {
      void runBunnyMirrorAutoTick({ trigger: "boot" }).catch(() => {});
    }
  }, 5_000);
  if (typeof bootTimer === "object" && bootTimer && "unref" in bootTimer) {
    bootTimer.unref();
  }

  const intervalTimer = setInterval(() => {
    if (isBunnyMirrorAutoEnabled()) {
      void runBunnyMirrorAutoTick({ trigger: "scheduled" }).catch(() => {});
    }
  }, settings.intervalSeconds * 1000);
  if (typeof intervalTimer === "object" && intervalTimer && "unref" in intervalTimer) {
    intervalTimer.unref();
  }
}
