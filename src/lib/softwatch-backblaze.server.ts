// Server-only Automatic SoftWatch -> Backblaze B2 Full Movie & Metadata Import Pipeline.
//
// Automatically discovers SoftWatch movies & series episodes, enriches full metadata
// (synopsis, genres, cast, director, rating, duration, release year, quality, translator/VJ),
// mirrors posters & backdrops, streams full movie video files directly into Backblaze B2 via
// bounded-memory multipart upload (S3-compatible Multipart or Native B2 Large File API),
// writes per-title `metadata.json` + bucket-level `catalog/index.json`, and persists state in
// `public.softwatch_backblaze_mirrors` (with in-memory fallback when Postgres/Supabase is absent).
//
// SECURITY:
// - Server-only module; never exposes `B2_KEY_ID` or `B2_APPLICATION_KEY`.
// - Strictly validates all remote media/image URLs and every redirect hop against public
//   HTTP(S) hosts (blocks loopback, RFC1918, CGNAT, link-local metadata IPs, embedded creds).
// - Uses parameterized Supabase queries; table RLS restricts access to `service_role`.
// - Never interferes with `/src/lib/bunny-mirror.server.ts`.

import crypto from "node:crypto";
import {
  buildBackblazePublicObjectUrl,
  getBackblazeB2ConfigStatus,
  headBackblazeObject,
  putBackblazeObject,
  resolveBackblazeB2Config,
  sanitizeB2ObjectKey,
  signBackblazePresignedGetUrl,
  testBackblazeB2Connection,
  uploadBackblazeStream,
  type BackblazeB2Config,
  type BackblazeB2ConnectionTestResult,
  type BackblazeB2PublicStatus,
} from "./backblaze-b2.server";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv, sanitizeServerError } from "./env.server";
import {
  fetchSoftwatchLiveItemDetails,
  getSoftwatchCatalogForMirror,
  isKnownOfflineBackupMediaUrl,
  resolveSoftwatchBackupPlayUrl,
  type SoftwatchMirrorCatalogEntry,
} from "./softwatch-backup.server";
import { resolveServerSupabaseConfig } from "./supabase-url.server";

export type SoftwatchB2MediaType = "movie" | "episode";
export type SoftwatchB2MirrorStatus = "queued" | "uploading" | "ready" | "failed";

export type SoftwatchBackblazeMirrorRecord = {
  id: string;
  external_id: string;
  media_type: SoftwatchB2MediaType;
  title: string;
  series_id: string | null;
  series_title: string | null;
  season_number: number | null;
  episode_number: number | null;
  vj_name: string | null;
  description: string | null;
  release_year: number | null;
  genres: string[] | null;
  duration_minutes: number | null;
  language: string | null;
  rating: number | null;
  quality: string | null;
  file_size: string | null;
  metadata_json: Record<string, unknown> | null;
  b2_bucket: string;
  b2_video_key: string;
  b2_video_url: string | null;
  b2_poster_key: string | null;
  b2_poster_url: string | null;
  b2_backdrop_key: string | null;
  b2_backdrop_url: string | null;
  b2_metadata_key: string | null;
  b2_metadata_url: string | null;
  bytes_uploaded: number;
  content_type: string | null;
  status: SoftwatchB2MirrorStatus;
  progress_pct: number;
  source_url_host: string | null;
  dedupe_key: string | null;
  source_url_hash: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export type SoftwatchBackblazeActiveUpload = {
  externalId: string;
  mediaType: SoftwatchB2MediaType;
  title: string;
  stage: "enriching" | "artwork" | "streaming-video" | "metadata";
  bytesUploaded: number;
  totalBytes: number | null;
  progressPct: number;
  bytesPerSecond: number;
  startedAt: string;
};

export type SoftwatchBackblazeAutoTickResult = {
  ok: boolean;
  skippedReason?: string;
  trigger: "boot" | "scheduled" | "cron" | "manual";
  importedCount: number;
  adoptedCount: number;
  duplicatesSkippedCount: number;
  failedCount: number;
  bytesUploaded: number;
  indexUpdated: boolean;
  remainingEstimate: number;
  finishedAt: string;
};

export type SoftwatchBackblazeAutoStatus = {
  enabled: boolean;
  configured: boolean;
  playbackEnabled: boolean;
  includeEpisodes: boolean;
  schedulerRunning: boolean;
  runningNow: boolean;
  dbPersisted: boolean;
  prefix: string;
  intervalSeconds: number;
  maxBatch: number;
  concurrentMovies: number;
  partConcurrency: number;
  lastRunAt: string | null;
  lastResult: SoftwatchBackblazeAutoTickResult | null;
  activeUpload: SoftwatchBackblazeActiveUpload | null;
  activeUploads: SoftwatchBackblazeActiveUpload[];
  totalAutoImported: number;
  totalAdoptedExisting: number;
  totalDuplicatesPrevented: number;
  totalBytesUploaded: number;
};

export type SoftwatchBackblazeImportItemResult = {
  ok: boolean;
  action: "imported" | "adopted" | "skipped_duplicate" | "failed";
  externalId: string;
  mediaType: SoftwatchB2MediaType;
  title: string;
  videoKey: string | null;
  metadataKey: string | null;
  bytesUploaded: number;
  error?: string;
};

export type SoftwatchBackblazePlaybackResolution = {
  provider: "direct";
  url: string;
  cdnDomain: string | null;
  videoFormat: "mp4" | "hls" | "webm" | "mkv" | "unknown";
  isHls: boolean;
  preconnectOrigin: string;
  objectKey: string;
  signed: boolean;
};

export const SOFTWATCH_BACKBLAZE_MIRRORS_SETUP_SQL = `
CREATE TABLE IF NOT EXISTS public.softwatch_backblaze_mirrors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('movie', 'episode')),
  title text NOT NULL,
  series_id text NULL,
  series_title text NULL,
  season_number integer NULL,
  episode_number integer NULL,
  vj_name text NULL,
  description text NULL,
  release_year integer NULL,
  genres text[] NULL,
  duration_minutes integer NULL,
  language text NULL,
  rating numeric NULL,
  quality text NULL,
  file_size text NULL,
  metadata_json jsonb NULL,
  b2_bucket text NOT NULL,
  b2_video_key text NOT NULL,
  b2_video_url text NULL,
  b2_poster_key text NULL,
  b2_poster_url text NULL,
  b2_backdrop_key text NULL,
  b2_backdrop_url text NULL,
  b2_metadata_key text NULL,
  b2_metadata_url text NULL,
  bytes_uploaded bigint NOT NULL DEFAULT 0,
  content_type text NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'uploading', 'ready', 'failed')),
  progress_pct integer NOT NULL DEFAULT 0,
  source_url_host text NULL,
  dedupe_key text NULL,
  source_url_hash text NULL,
  last_error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (external_id, media_type)
);
CREATE INDEX IF NOT EXISTS softwatch_b2_mirrors_status_idx
  ON public.softwatch_backblaze_mirrors (status, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS softwatch_b2_mirrors_dedupe_uidx
  ON public.softwatch_backblaze_mirrors (dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS softwatch_b2_mirrors_source_hash_uidx
  ON public.softwatch_backblaze_mirrors (source_url_hash)
  WHERE source_url_hash IS NOT NULL;
ALTER TABLE public.softwatch_backblaze_mirrors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.softwatch_backblaze_mirrors FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.softwatch_backblaze_mirrors TO service_role;
`;

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap per poster/backdrop
const MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB safety cap per movie/episode
const MAX_REDIRECT_HOPS = 4;
const FAILED_RETRY_COOLDOWN_MS = 6 * 60 * 60_000; // 6h cooldown before auto-retrying failed items
const STALE_UPLOADING_TIMEOUT_MS = 30 * 60_000; // 30m timeout for stuck uploading rows
const UPSTREAM_HEADERS_TIMEOUT_MS = 25_000;
const IMAGE_FETCH_TIMEOUT_MS = 12_000;
const LOOKUP_CACHE_TTL_MS = 2 * 60_000;

type LookupCacheEntry = {
  record: SoftwatchBackblazeMirrorRecord | null;
  expiresAtMs: number;
};

const globalB2State = globalThis as unknown as {
  __msSwB2FallbackStore?: Map<string, SoftwatchBackblazeMirrorRecord>;
  __msSwB2LookupCache?: Map<string, LookupCacheEntry>;
  __msSwB2BootstrapPromise?: Promise<boolean> | null;
  __msSwB2DbAvailable?: boolean;
  __msSwB2DbRetryAfterMs?: number;
  __msSwB2SchedulerStarted?: boolean;
  __msSwB2ChainTimer?: ReturnType<typeof setTimeout> | null;
  __msSwB2InFlightTick?: Promise<SoftwatchBackblazeAutoTickResult> | null;
  __msSwB2InFlightKeys?: Set<string>;
  __msSwB2LastRunAt?: string | null;
  __msSwB2LastResult?: SoftwatchBackblazeAutoTickResult | null;
  __msSwB2ActiveUploads?: Map<string, SoftwatchBackblazeActiveUpload>;
  __msSwB2TotalImported?: number;
  __msSwB2TotalAdopted?: number;
  __msSwB2TotalDupes?: number;
  __msSwB2TotalBytes?: number;
};

function getFallbackStore(): Map<string, SoftwatchBackblazeMirrorRecord> {
  if (!globalB2State.__msSwB2FallbackStore) {
    globalB2State.__msSwB2FallbackStore = new Map();
  }
  return globalB2State.__msSwB2FallbackStore;
}

function getLookupCache(): Map<string, LookupCacheEntry> {
  if (!globalB2State.__msSwB2LookupCache) {
    globalB2State.__msSwB2LookupCache = new Map();
  }
  return globalB2State.__msSwB2LookupCache;
}

function getInFlightKeys(): Set<string> {
  if (!globalB2State.__msSwB2InFlightKeys) {
    globalB2State.__msSwB2InFlightKeys = new Set();
  }
  return globalB2State.__msSwB2InFlightKeys;
}

function getActiveUploadsMap(): Map<string, SoftwatchBackblazeActiveUpload> {
  if (!globalB2State.__msSwB2ActiveUploads) {
    globalB2State.__msSwB2ActiveUploads = new Map();
  }
  return globalB2State.__msSwB2ActiveUploads;
}

function makeRecordMapKey(mediaType: SoftwatchB2MediaType, externalId: string): string {
  return `${mediaType}:${externalId.trim()}`;
}

// =============================================================================
// Configuration
// =============================================================================

export type SoftwatchBackblazePipelineSettings = {
  prefix: string;
  autoEnabled: boolean;
  intervalSeconds: number;
  maxBatch: number;
  concurrentMovies: number;
  partConcurrency: number;
  includeEpisodes: boolean;
  playbackEnabled: boolean;
};

function parseBoolEnv(raw: string | undefined, defaultValue: boolean): boolean {
  if (!raw) return defaultValue;
  const lower = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(lower)) return true;
  if (["0", "false", "no", "off"].includes(lower)) return false;
  return defaultValue;
}

export function getSoftwatchBackblazeSettings(
  env: Record<string, string | undefined> = process.env,
): SoftwatchBackblazePipelineSettings {
  const rawPrefix = (getServerEnv("B2_SOFTWATCH_PREFIX", env) ?? "softwatch")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  const prefix = sanitizeB2ObjectKey(rawPrefix) ?? "softwatch";

  const rawInterval = Number(getServerEnv("B2_SOFTWATCH_INTERVAL_SECONDS", env) ?? "30");
  const intervalSeconds = Number.isFinite(rawInterval)
    ? Math.max(10, Math.min(3600, Math.floor(rawInterval)))
    : 30;

  const rawBatch = Number(getServerEnv("B2_SOFTWATCH_MAX_BATCH", env) ?? "4");
  const maxBatch = Number.isFinite(rawBatch)
    ? Math.max(1, Math.min(12, Math.floor(rawBatch)))
    : 4;

  const rawConcurrentMovies = Number(getServerEnv("B2_SOFTWATCH_CONCURRENT_MOVIES", env) ?? "2");
  const concurrentMovies = Number.isFinite(rawConcurrentMovies)
    ? Math.max(1, Math.min(4, Math.floor(rawConcurrentMovies)))
    : 2;

  const rawPartConcurrency = Number(getServerEnv("B2_SOFTWATCH_PART_CONCURRENCY", env) ?? "6");
  const partConcurrency = Number.isFinite(rawPartConcurrency)
    ? Math.max(1, Math.min(12, Math.floor(rawPartConcurrency)))
    : 6;

  return {
    prefix,
    autoEnabled: parseBoolEnv(getServerEnv("B2_SOFTWATCH_AUTO_ENABLED", env), true),
    intervalSeconds,
    maxBatch,
    concurrentMovies,
    partConcurrency,
    includeEpisodes: parseBoolEnv(getServerEnv("B2_SOFTWATCH_INCLUDE_EPISODES", env), true),
    playbackEnabled: parseBoolEnv(getServerEnv("B2_SOFTWATCH_PLAYBACK_ENABLED", env), false),
  };
}

export function isSoftwatchBackblazePlaybackEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return getSoftwatchBackblazeSettings(env).playbackEnabled;
}

export function getSoftwatchBackblazePublicConfig(
  env: Record<string, string | undefined> = process.env,
): BackblazeB2PublicStatus & {
  softwatchPrefix: string;
  playbackEnabled: boolean;
  includeEpisodes: boolean;
  autoEnabled: boolean;
  intervalSeconds: number;
  maxBatch: number;
  concurrentMovies: number;
  partConcurrency: number;
} {
  const b2Status = getBackblazeB2ConfigStatus(env);
  const settings = getSoftwatchBackblazeSettings(env);
  return {
    ...b2Status,
    softwatchPrefix: settings.prefix,
    playbackEnabled: settings.playbackEnabled,
    includeEpisodes: settings.includeEpisodes,
    autoEnabled: settings.autoEnabled,
    intervalSeconds: settings.intervalSeconds,
    maxBatch: settings.maxBatch,
    concurrentMovies: settings.concurrentMovies,
    partConcurrency: settings.partConcurrency,
  };
}

async function resolveSafeBackblazeConfig(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch,
): Promise<BackblazeB2Config | null> {
  if (!getBackblazeB2ConfigStatus(env).configured) {
    return null;
  }
  try {
    return await resolveBackblazeB2Config(env, fetchImpl);
  } catch {
    return null;
  }
}

// =============================================================================
// Strict SSRF Protection & Redirect-Safe Fetching
// =============================================================================

function isPrivateOrDisallowedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || !host.includes(".")) {
    // Block bare hostnames (e.g. `localhost`, `metadata`, single-label intranet hosts) and IPv6 literals
    if (!host.includes(":")) return true;
  }
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "metadata.google.internal" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  ) {
    return true;
  }

  // Dotted IPv4 checks (RFC1918, loopback, link-local/cloud metadata, CGNAT, reserved)
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // AWS/GCP/Azure metadata & link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast & reserved
  }

  // Numeric/hex obfuscated IPv4 like http://2130706433 or http://0x7f000001
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;

  // IPv6 loopback, ULA, link-local, or IPv4-mapped private addresses
  if (host.includes(":")) {
    if (
      /^(?:fc|fd|fe[89ab]|::1$|::$|::ffff:127\.|::ffff:10\.|::ffff:169\.254\.|::ffff:192\.168\.|::ffff:172\.(?:1[6-9]|2\d|3[01])\.|::ffff:0\.)/i.test(
        host,
      )
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a remote SoftWatch media/image URL points strictly to a public HTTP(S) host
 * with no embedded credentials or private/loopback/link-local addresses.
 */
export function isSafeSoftwatchMediaUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (isPrivateOrDisallowedHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function normalizeSoftwatchRemoteUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" && parsed.hostname.toLowerCase().endsWith(".b-cdn.net")) {
      parsed.protocol = "https:";
    }
    const candidate = parsed.toString();
    return isSafeSoftwatchMediaUrl(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Fetches an external media or artwork URL while manually validating every redirect hop
 * against `isSafeSoftwatchMediaUrl` to prevent SSRF via open redirects.
 */
async function fetchPublicRemoteResource(
  initialUrl: string,
  options: {
    timeoutMs: number;
    accept?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{ response: Response; finalUrl: string }> {
  const activeFetch = options.fetchImpl ?? fetch;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isSafeSoftwatchMediaUrl(currentUrl)) {
      throw new Error("Blocked unsafe or non-public media URL.");
    }
    const response = await activeFetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        ...(options.accept ? { Accept: options.accept } : {}),
        "User-Agent": "Mozilla/5.0 (compatible; MovieStreamArchiver/1.0)",
      },
      signal: AbortSignal.timeout(options.timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location")?.trim();
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Upstream returned redirect HTTP ${response.status} without Location header.`);
      }
      const resolvedNext = new URL(location, currentUrl).toString();
      if (!isSafeSoftwatchMediaUrl(resolvedNext)) {
        throw new Error("Blocked redirect to unsafe or non-public host.");
      }
      currentUrl = resolvedNext;
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error("Upstream exceeded maximum safe redirect hops.");
}

// =============================================================================
// Deduplication & Deterministic Backblaze B2 Keys
// =============================================================================

function normalizeKeyFragment(raw: string | null | undefined): string {
  return (raw ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function buildSoftwatchB2DedupeKey(entry: {
  mediaType: SoftwatchB2MediaType;
  title: string;
  seriesTitle?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  vjName?: string | null;
}): string {
  const vj = normalizeKeyFragment(entry.vjName) || "novj";
  if (entry.mediaType === "episode") {
    const series = normalizeKeyFragment(entry.seriesTitle || entry.title) || "series";
    const s = Math.max(1, Math.floor(entry.seasonNumber ?? 1));
    const e = Math.max(1, Math.floor(entry.episodeNumber ?? 1));
    return `episode:${series}:s${String(s).padStart(2, "0")}e${String(e).padStart(2, "0")}:${vj}`;
  }
  const title = normalizeKeyFragment(entry.title) || "movie";
  return `movie:${title}:${vj}`;
}

export function hashSourceMediaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const canonical = `${parsed.hostname.toLowerCase()}${parsed.pathname}`;
    return crypto.createHash("sha256").update(canonical).digest("hex");
  } catch {
    return crypto.createHash("sha256").update(trimmed).digest("hex");
  }
}

export function deduplicateSoftwatchCatalogEntries(
  entries: SoftwatchMirrorCatalogEntry[],
): { unique: SoftwatchMirrorCatalogEntry[]; duplicateCount: number } {
  const byDedupe = new Map<string, SoftwatchMirrorCatalogEntry>();
  let duplicateCount = 0;

  for (const entry of entries) {
    const key = buildSoftwatchB2DedupeKey(entry);
    const existing = byDedupe.get(key);
    if (!existing) {
      byDedupe.set(key, entry);
      continue;
    }
    duplicateCount += 1;
    // Prefer entry with a healthy, non-offline source URL and richer description
    const existingHealthy = Boolean(
      existing.sourceUrl && !isKnownOfflineBackupMediaUrl(existing.sourceUrl),
    );
    const candidateHealthy = Boolean(
      entry.sourceUrl && !isKnownOfflineBackupMediaUrl(entry.sourceUrl),
    );
    if (
      (!existingHealthy && candidateHealthy) ||
      (existingHealthy === candidateHealthy &&
        (entry.description?.length ?? 0) > (existing.description?.length ?? 0))
    ) {
      byDedupe.set(key, entry);
    }
  }

  return { unique: [...byDedupe.values()], duplicateCount };
}

function inferVideoExtension(url: string, contentType: string | null): { ext: string; mime: string } {
  const ct = (contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (ct === "video/webm") return { ext: "webm", mime: "video/webm" };
  if (ct === "video/x-matroska") return { ext: "mkv", mime: "video/x-matroska" };
  if (ct === "application/vnd.apple.mpegurl" || ct === "application/x-mpegurl") {
    return { ext: "m3u8", mime: "application/vnd.apple.mpegurl" };
  }
  if (ct === "video/mp4") return { ext: "mp4", mime: "video/mp4" };

  const cleanPath = url.split("?")[0]?.toLowerCase() ?? "";
  if (cleanPath.endsWith(".webm")) return { ext: "webm", mime: "video/webm" };
  if (cleanPath.endsWith(".mkv")) return { ext: "mkv", mime: "video/x-matroska" };
  if (cleanPath.endsWith(".m3u8")) return { ext: "m3u8", mime: "application/vnd.apple.mpegurl" };
  return { ext: "mp4", mime: "video/mp4" };
}

function inferImageExtension(url: string, contentType: string | null): { ext: string; mime: string } {
  const ct = (contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (ct === "image/webp") return { ext: "webp", mime: "image/webp" };
  if (ct === "image/png") return { ext: "png", mime: "image/png" };
  if (ct === "image/avif") return { ext: "avif", mime: "image/avif" };
  if (ct === "image/jpeg" || ct === "image/jpg") return { ext: "jpg", mime: "image/jpeg" };

  const cleanPath = url.split("?")[0]?.toLowerCase() ?? "";
  if (cleanPath.endsWith(".webp")) return { ext: "webp", mime: "image/webp" };
  if (cleanPath.endsWith(".png")) return { ext: "png", mime: "image/png" };
  if (cleanPath.endsWith(".avif")) return { ext: "avif", mime: "image/avif" };
  return { ext: "jpg", mime: "image/jpeg" };
}

export function buildSoftwatchB2FolderPrefix(
  prefix: string,
  entry: {
    externalId: string;
    mediaType: SoftwatchB2MediaType;
    title: string;
    seriesId?: string | null;
    seriesTitle?: string | null;
    seasonNumber?: number | null;
    episodeNumber?: number | null;
  },
): string {
  const safePrefix = sanitizeB2ObjectKey(prefix) ?? "softwatch";
  const safeId = normalizeKeyFragment(entry.externalId) || "item";

  if (entry.mediaType === "episode") {
    const seriesSlug = normalizeKeyFragment(entry.seriesTitle || entry.seriesId || "series") || "series";
    const safeSeriesId = normalizeKeyFragment(entry.seriesId) || "s";
    const s = String(Math.max(1, Math.floor(entry.seasonNumber ?? 1))).padStart(2, "0");
    const e = String(Math.max(1, Math.floor(entry.episodeNumber ?? 1))).padStart(2, "0");
    return `${safePrefix}/series/${seriesSlug}-${safeSeriesId}/s${s}e${e}-${safeId}`;
  }

  const titleSlug = normalizeKeyFragment(entry.title) || "movie";
  return `${safePrefix}/movies/${titleSlug}-${safeId}`;
}

// =============================================================================
// Persistence Layer (Supabase Postgres + In-Memory Fallback)
// =============================================================================

type DbError = { message?: string; code?: string } | null;

type B2MirrorTableClient = {
  from: (table: "softwatch_backblaze_mirrors") => {
    select: (cols: string) => {
      eq: (col: string, val: string) => {
        eq: (col2: string, val2: string) => {
          maybeSingle: () => Promise<{ data: SoftwatchBackblazeMirrorRecord | null; error: DbError }>;
        };
        maybeSingle: () => Promise<{ data: SoftwatchBackblazeMirrorRecord | null; error: DbError }>;
        order: (
          col3: string,
          opts?: { ascending?: boolean },
        ) => {
          limit: (n: number) => Promise<{ data: SoftwatchBackblazeMirrorRecord[] | null; error: DbError }>;
        };
      };
      order: (
        col: string,
        opts?: { ascending?: boolean },
      ) => {
        limit: (n: number) => Promise<{ data: SoftwatchBackblazeMirrorRecord[] | null; error: DbError }>;
      };
    };
    upsert: (
      row: Record<string, unknown>,
      opts?: { onConflict?: string },
    ) => Promise<{ error: DbError }>;
  };
};

function isMissingTableError(error: DbError): boolean {
  if (!error) return false;
  const code = error.code ?? "";
  const msg = (error.message ?? "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the table")
  );
}

async function getSupabaseTableClient(): Promise<B2MirrorTableClient | null> {
  const cfg = resolveServerSupabaseConfig();
  if (!cfg.configured || !getServerEnv("SUPABASE_SERVICE_ROLE_KEY")) {
    return null;
  }
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as B2MirrorTableClient;
}

async function ensureBackblazeMirrorsTable(): Promise<boolean> {
  if (globalB2State.__msSwB2DbAvailable === true) return true;
  if (
    globalB2State.__msSwB2DbRetryAfterMs &&
    Date.now() < globalB2State.__msSwB2DbRetryAfterMs
  ) {
    return false;
  }
  if (globalB2State.__msSwB2BootstrapPromise) {
    return globalB2State.__msSwB2BootstrapPromise;
  }

  globalB2State.__msSwB2BootstrapPromise = (async () => {
    try {
      const client = await getSupabaseTableClient();
      if (!client) {
        globalB2State.__msSwB2DbAvailable = false;
        globalB2State.__msSwB2DbRetryAfterMs = Date.now() + 60_000;
        return false;
      }

      const probe = await client
        .from("softwatch_backblaze_mirrors")
        .select("id")
        .order("updated_at", { ascending: false })
        .limit(1);

      if (!probe.error) {
        globalB2State.__msSwB2DbAvailable = true;
        return true;
      }

      if (isMissingTableError(probe.error) && getResolvedDatabaseUrl()) {
        await executeDatabaseSql(SOFTWATCH_BACKBLAZE_MIRRORS_SETUP_SQL);
        globalB2State.__msSwB2DbAvailable = true;
        return true;
      }

      globalB2State.__msSwB2DbAvailable = false;
      globalB2State.__msSwB2DbRetryAfterMs = Date.now() + 60_000;
      return false;
    } catch {
      globalB2State.__msSwB2DbAvailable = false;
      globalB2State.__msSwB2DbRetryAfterMs = Date.now() + 60_000;
      return false;
    } finally {
      globalB2State.__msSwB2BootstrapPromise = null;
    }
  })();

  return globalB2State.__msSwB2BootstrapPromise;
}

export async function listAllSoftwatchBackblazeMirrors(
  limit = 5000,
): Promise<SoftwatchBackblazeMirrorRecord[]> {
  const dbReady = await ensureBackblazeMirrorsTable();
  if (dbReady) {
    try {
      const client = await getSupabaseTableClient();
      if (client) {
        const { data, error } = await client
          .from("softwatch_backblaze_mirrors")
          .select("*")
          .order("updated_at", { ascending: false })
          .limit(limit);
        if (!error && Array.isArray(data)) {
          // Keep local mirror store warm too
          const store = getFallbackStore();
          for (const row of data) {
            store.set(makeRecordMapKey(row.media_type, row.external_id), row);
          }
          return data;
        }
      }
    } catch {
      // fall through to local store
    }
  }

  return [...getFallbackStore().values()]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, limit);
}

async function saveSoftwatchBackblazeMirror(
  record: SoftwatchBackblazeMirrorRecord,
): Promise<void> {
  const store = getFallbackStore();
  store.set(makeRecordMapKey(record.media_type, record.external_id), record);

  const cache = getLookupCache();
  cache.set(makeRecordMapKey(record.media_type, record.external_id), {
    record: record.status === "ready" ? record : null,
    expiresAtMs: Date.now() + LOOKUP_CACHE_TTL_MS,
  });

  const dbReady = await ensureBackblazeMirrorsTable();
  if (!dbReady) return;

  try {
    const client = await getSupabaseTableClient();
    if (!client) return;
    const payload: Record<string, unknown> = {
      external_id: record.external_id,
      media_type: record.media_type,
      title: record.title,
      series_id: record.series_id,
      series_title: record.series_title,
      season_number: record.season_number,
      episode_number: record.episode_number,
      vj_name: record.vj_name,
      description: record.description,
      release_year: record.release_year,
      genres: record.genres,
      duration_minutes: record.duration_minutes,
      language: record.language,
      rating: record.rating,
      quality: record.quality,
      file_size: record.file_size,
      metadata_json: record.metadata_json,
      b2_bucket: record.b2_bucket,
      b2_video_key: record.b2_video_key,
      b2_video_url: record.b2_video_url,
      b2_poster_key: record.b2_poster_key,
      b2_poster_url: record.b2_poster_url,
      b2_backdrop_key: record.b2_backdrop_key,
      b2_backdrop_url: record.b2_backdrop_url,
      b2_metadata_key: record.b2_metadata_key,
      b2_metadata_url: record.b2_metadata_url,
      bytes_uploaded: record.bytes_uploaded,
      content_type: record.content_type,
      status: record.status,
      progress_pct: record.progress_pct,
      source_url_host: record.source_url_host,
      dedupe_key: record.dedupe_key,
      source_url_hash: record.source_url_hash,
      last_error: record.last_error,
      updated_at: record.updated_at,
    };
    const { error } = await client
      .from("softwatch_backblaze_mirrors")
      .upsert(payload, { onConflict: "external_id,media_type" });
    if (error && isMissingTableError(error)) {
      globalB2State.__msSwB2DbAvailable = false;
    }
  } catch {
    // Non-fatal: already persisted in memory cache
  }
}

async function findExistingMirror(params: {
  externalId: string;
  mediaType: SoftwatchB2MediaType;
  dedupeKey: string;
  sourceUrlHash?: string | null;
}): Promise<SoftwatchBackblazeMirrorRecord | null> {
  const store = getFallbackStore();
  const byId = store.get(makeRecordMapKey(params.mediaType, params.externalId));
  if (byId) return byId;

  for (const row of store.values()) {
    if (row.dedupe_key && row.dedupe_key === params.dedupeKey) return row;
    if (params.sourceUrlHash && row.source_url_hash && row.source_url_hash === params.sourceUrlHash) {
      return row;
    }
  }

  const dbReady = await ensureBackblazeMirrorsTable();
  if (!dbReady) return null;

  try {
    const client = await getSupabaseTableClient();
    if (!client) return null;

    const direct = await client
      .from("softwatch_backblaze_mirrors")
      .select("*")
      .eq("external_id", params.externalId)
      .eq("media_type", params.mediaType)
      .maybeSingle();
    if (!direct.error && direct.data) return direct.data;

    const byDedupe = await client
      .from("softwatch_backblaze_mirrors")
      .select("*")
      .eq("dedupe_key", params.dedupeKey)
      .maybeSingle();
    if (!byDedupe.error && byDedupe.data) return byDedupe.data;

    if (params.sourceUrlHash) {
      const byHash = await client
        .from("softwatch_backblaze_mirrors")
        .select("*")
        .eq("source_url_hash", params.sourceUrlHash)
        .maybeSingle();
      if (!byHash.error && byHash.data) return byHash.data;
    }
  } catch {
    // fallback already checked
  }

  return null;
}

// =============================================================================
// Artwork & Full Movie Import Engine
// =============================================================================

function parseYearInt(raw: string | number | null | undefined): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1900 && raw <= 2100) {
    return Math.floor(raw);
  }
  if (typeof raw === "string") {
    const m = /\b(19\d{2}|20\d{2})\b/.exec(raw);
    if (m) return Number(m[1]);
  }
  return null;
}

async function mirrorImageToBackblaze(params: {
  config: BackblazeB2Config;
  imageUrl: string | null | undefined;
  folderPrefix: string;
  baseName: "poster" | "backdrop";
  fetchImpl?: typeof fetch;
}): Promise<{ objectKey: string; publicUrl: string | null } | null> {
  const safeUrl = normalizeSoftwatchRemoteUrl(params.imageUrl);
  if (!safeUrl) return null;

  try {
    const { response, finalUrl } = await fetchPublicRemoteResource(safeUrl, {
      timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
      accept: "image/webp,image/avif,image/jpeg,image/png,*/*;q=0.5",
      fetchImpl: params.fetchImpl,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType && !contentType.toLowerCase().startsWith("image/")) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const arrayBuf = await response.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_IMAGE_BYTES) {
      return null;
    }

    const { ext, mime } = inferImageExtension(finalUrl, contentType);
    const objectKey = `${params.folderPrefix}/${params.baseName}.${ext}`;
    const uploaded = await putBackblazeObject({
      config: params.config,
      objectKey,
      body: new Uint8Array(arrayBuf),
      contentType: mime,
      cacheControl: "public, max-age=31536000, immutable",
      fetchImpl: params.fetchImpl,
    });
    return { objectKey: uploaded.objectKey, publicUrl: uploaded.publicUrl };
  } catch {
    return null;
  }
}

function buildFullMovieMetadataDocument(params: {
  entry: SoftwatchMirrorCatalogEntry;
  dedupeKey: string;
  sourceUrlHash: string;
  sourceUrlHost: string;
  bucketName: string;
  videoKey: string;
  videoUrl: string | null;
  posterKey: string | null;
  posterUrl: string | null;
  backdropKey: string | null;
  backdropUrl: string | null;
  bytesUploaded: number;
  contentType: string;
}): Record<string, unknown> {
  const { entry } = params;
  return {
    schemaVersion: 1,
    source: "softwatch",
    externalId: entry.externalId,
    mediaType: entry.mediaType,
    title: entry.title,
    description: entry.description,
    series:
      entry.mediaType === "episode"
        ? {
            seriesId: entry.seriesId,
            seriesTitle: entry.seriesTitle,
            seriesDescription: entry.seriesDescription,
            seasonNumber: entry.seasonNumber,
            episodeNumber: entry.episodeNumber,
            seasonsCount: entry.seasonsCount,
            totalEpisodesCount: entry.totalEpisodesCount,
          }
        : null,
    translatorVj: entry.vjName,
    releaseYear: parseYearInt(entry.releaseYear),
    genres: entry.genres,
    durationMinutes: entry.durationMinutes,
    rawDuration: entry.rawDuration,
    language: entry.language,
    rating: entry.rating,
    quality: entry.quality,
    reportedSize: entry.size,
    requiresVip: entry.requiresVip,
    director: entry.director,
    country: entry.country,
    ageRating: entry.ageRating,
    trailerUrl: entry.trailerUrl,
    castMembers: entry.castMembers,
    originalArtwork: {
      posterUrl: entry.posterUrl,
      backdropUrl: entry.backdropUrl,
    },
    storage: {
      provider: "backblaze-b2",
      bucket: params.bucketName,
      videoKey: params.videoKey,
      videoUrl: params.videoUrl,
      posterKey: params.posterKey,
      posterUrl: params.posterUrl,
      backdropKey: params.backdropKey,
      backdropUrl: params.backdropUrl,
      bytesUploaded: params.bytesUploaded,
      contentType: params.contentType,
    },
    dedupeKey: params.dedupeKey,
    sourceUrlHash: params.sourceUrlHash,
    sourceUrlHost: params.sourceUrlHost,
    importedAt: new Date().toISOString(),
  };
}

/**
 * Imports a single SoftWatch movie or series episode (full video stream + poster + backdrop +
 * rich `metadata.json`) into Backblaze B2 with deduplication and live progress tracking.
 */
export async function importSoftwatchItemToBackblaze(params: {
  entry: SoftwatchMirrorCatalogEntry;
  config?: BackblazeB2Config;
  prefix?: string;
  forceReimport?: boolean;
  skipLiveEnrich?: boolean;
  partSizeBytes?: number;
  partConcurrency?: number;
  fetchImpl?: typeof fetch;
}): Promise<SoftwatchBackblazeImportItemResult> {
  const settings = getSoftwatchBackblazeSettings();
  const config =
    params.config ?? (await resolveSafeBackblazeConfig(process.env, params.fetchImpl));
  if (!config) {
    return {
      ok: false,
      action: "failed",
      externalId: params.entry.externalId,
      mediaType: params.entry.mediaType,
      title: params.entry.title,
      videoKey: null,
      metadataKey: null,
      bytesUploaded: 0,
      error: "Backblaze B2 credentials are not configured on the server.",
    };
  }

  const prefix = sanitizeB2ObjectKey(params.prefix ?? settings.prefix) ?? "softwatch";
  const inFlightKey = makeRecordMapKey(params.entry.mediaType, params.entry.externalId);
  const inFlight = getInFlightKeys();
  if (inFlight.has(inFlightKey)) {
    return {
      ok: true,
      action: "skipped_duplicate",
      externalId: params.entry.externalId,
      mediaType: params.entry.mediaType,
      title: params.entry.title,
      videoKey: null,
      metadataKey: null,
      bytesUploaded: 0,
    };
  }
  inFlight.add(inFlightKey);

  const startedAtIso = new Date().toISOString();
  let videoStreamStartedAtMs = 0;
  const activeUploads = getActiveUploadsMap();
  const setActiveStage = (
    stage: SoftwatchBackblazeActiveUpload["stage"],
    bytesUploaded = 0,
    totalBytes: number | null = null,
  ) => {
    if (stage === "streaming-video" && videoStreamStartedAtMs === 0) {
      videoStreamStartedAtMs = Date.now();
    }
    const elapsedSec =
      videoStreamStartedAtMs > 0 ? (Date.now() - videoStreamStartedAtMs) / 1000 : 0;
    const bytesPerSecond =
      stage === "streaming-video" && bytesUploaded > 0 && elapsedSec > 0.25
        ? Math.round(bytesUploaded / elapsedSec)
        : 0;
    const pct =
      totalBytes && totalBytes > 0
        ? Math.min(99, Math.max(1, Math.round((bytesUploaded / totalBytes) * 100)))
        : stage === "metadata"
          ? 96
          : stage === "artwork"
            ? 5
            : 2;
    activeUploads.set(inFlightKey, {
      externalId: params.entry.externalId,
      mediaType: params.entry.mediaType,
      title: params.entry.title,
      stage,
      bytesUploaded,
      totalBytes,
      progressPct: pct,
      bytesPerSecond,
      startedAt: startedAtIso,
    });
  };

  let entry: SoftwatchMirrorCatalogEntry = { ...params.entry };
  const dedupeKey = buildSoftwatchB2DedupeKey(entry);
  const folderPrefix = buildSoftwatchB2FolderPrefix(prefix, entry);
  const metadataKey = `${folderPrefix}/metadata.json`;
  let videoKey = `${folderPrefix}/video.mp4`;
  let sourceUrlHost: string | null = null;
  let sourceUrlHash: string | null = null;

  try {
    // 1. Check existing ready mirror before making any network calls
    const existing = await findExistingMirror({
      externalId: entry.externalId,
      mediaType: entry.mediaType,
      dedupeKey,
    });
    if (!params.forceReimport && existing?.status === "ready") {
      globalB2State.__msSwB2TotalDupes = (globalB2State.__msSwB2TotalDupes ?? 0) + 1;
      return {
        ok: true,
        action: "skipped_duplicate",
        externalId: entry.externalId,
        mediaType: entry.mediaType,
        title: entry.title,
        videoKey: existing.b2_video_key,
        metadataKey: existing.b2_metadata_key,
        bytesUploaded: existing.bytes_uploaded,
      };
    }

    // 2. Enrich incomplete movie/episode metadata from live SoftWatch when needed
    setActiveStage("enriching");
    const needsEnrich =
      !params.skipLiveEnrich &&
      (!entry.description || entry.genres.length === 0 || !entry.backdropUrl || !entry.director);
    if (needsEnrich) {
      const liveDetails = await fetchSoftwatchLiveItemDetails({
        externalId: entry.externalId,
        mediaType: entry.mediaType,
        seriesId: entry.seriesId,
      }).catch(() => null);
      if (liveDetails) {
        entry = {
          ...entry,
          description: entry.description || liveDetails.description || null,
          seriesDescription: entry.seriesDescription || liveDetails.seriesDescription || null,
          posterUrl: entry.posterUrl || liveDetails.posterUrl || null,
          backdropUrl: entry.backdropUrl || liveDetails.backdropUrl || null,
          releaseYear: entry.releaseYear ?? liveDetails.releaseYear ?? null,
          genres: entry.genres.length > 0 ? entry.genres : (liveDetails.genres ?? []),
          durationMinutes: entry.durationMinutes ?? liveDetails.durationMinutes ?? null,
          rawDuration: entry.rawDuration || liveDetails.rawDuration || null,
          language: entry.language || liveDetails.language || null,
          vjName: entry.vjName || liveDetails.vjName || null,
          rating: entry.rating ?? liveDetails.rating ?? null,
          quality: entry.quality || liveDetails.quality || null,
          size: entry.size || liveDetails.size || null,
          director: entry.director || liveDetails.director || null,
          country: entry.country || liveDetails.country || null,
          ageRating: entry.ageRating || liveDetails.ageRating || null,
          trailerUrl: entry.trailerUrl || liveDetails.trailerUrl || null,
          castMembers:
            entry.castMembers.length > 0 ? entry.castMembers : (liveDetails.castMembers ?? []),
          seasonsCount: entry.seasonsCount ?? liveDetails.seasonsCount ?? null,
          totalEpisodesCount: entry.totalEpisodesCount ?? liveDetails.totalEpisodesCount ?? null,
        };
      }
    }

    // 3. Resolve a verified, healthy upstream SoftWatch video URL
    let resolvedVideoUrl = normalizeSoftwatchRemoteUrl(entry.sourceUrl);
    if (!resolvedVideoUrl || isKnownOfflineBackupMediaUrl(resolvedVideoUrl)) {
      const liveResolved = await resolveSoftwatchBackupPlayUrl(
        entry.externalId,
        isSafeSoftwatchMediaUrl,
      ).catch(() => null);
      const liveCandidate = normalizeSoftwatchRemoteUrl(liveResolved?.resolvedUrl);
      if (liveCandidate && !isKnownOfflineBackupMediaUrl(liveCandidate)) {
        resolvedVideoUrl = liveCandidate;
      }
    }

    if (!resolvedVideoUrl || isKnownOfflineBackupMediaUrl(resolvedVideoUrl)) {
      throw new Error("No healthy playable SoftWatch video URL found for this title.");
    }

    sourceUrlHost = new URL(resolvedVideoUrl).hostname.toLowerCase();
    sourceUrlHash = hashSourceMediaUrl(resolvedVideoUrl);

    // 4. Secondary deduplication by canonical source URL hash
    if (!params.forceReimport) {
      const dupByHash = await findExistingMirror({
        externalId: entry.externalId,
        mediaType: entry.mediaType,
        dedupeKey,
        sourceUrlHash,
      });
      if (dupByHash?.status === "ready") {
        globalB2State.__msSwB2TotalDupes = (globalB2State.__msSwB2TotalDupes ?? 0) + 1;
        return {
          ok: true,
          action: "skipped_duplicate",
          externalId: entry.externalId,
          mediaType: entry.mediaType,
          title: entry.title,
          videoKey: dupByHash.b2_video_key,
          metadataKey: dupByHash.b2_metadata_key,
          bytesUploaded: dupByHash.bytes_uploaded,
        };
      }
    }

    // Determine expected video extension before checking B2 HEAD
    const guessedVideo = inferVideoExtension(resolvedVideoUrl, null);
    videoKey = `${folderPrefix}/video.${guessedVideo.ext}`;

    // 5. Check if the video object already exists in Backblaze B2 (adopt without re-uploading)
    let adoptedExisting = false;
    let bytesUploaded = 0;
    let finalContentType = guessedVideo.mime;
    let finalVideoUrl = buildBackblazePublicObjectUrl(config, videoKey);

    if (!params.forceReimport) {
      const head = await headBackblazeObject({
        config,
        objectKey: videoKey,
        fetchImpl: params.fetchImpl,
      }).catch(() => ({ exists: false, contentLength: null, contentType: null, etag: null }));
      if (head.exists && (head.contentLength ?? 0) > 0) {
        adoptedExisting = true;
        bytesUploaded = head.contentLength ?? 0;
        finalContentType = head.contentType || guessedVideo.mime;
      }
    }

    const nowIso = new Date().toISOString();
    const baseRecord: SoftwatchBackblazeMirrorRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      external_id: entry.externalId,
      media_type: entry.mediaType,
      title: entry.title,
      series_id: entry.seriesId,
      series_title: entry.seriesTitle,
      season_number: entry.seasonNumber,
      episode_number: entry.episodeNumber,
      vj_name: entry.vjName,
      description: entry.description,
      release_year: parseYearInt(entry.releaseYear),
      genres: entry.genres.length > 0 ? entry.genres : null,
      duration_minutes: entry.durationMinutes,
      language: entry.language,
      rating: entry.rating,
      quality: entry.quality,
      file_size: entry.size,
      metadata_json: existing?.metadata_json ?? null,
      b2_bucket: config.bucketName,
      b2_video_key: videoKey,
      b2_video_url: finalVideoUrl,
      b2_poster_key: existing?.b2_poster_key ?? null,
      b2_poster_url: existing?.b2_poster_url ?? null,
      b2_backdrop_key: existing?.b2_backdrop_key ?? null,
      b2_backdrop_url: existing?.b2_backdrop_url ?? null,
      b2_metadata_key: metadataKey,
      b2_metadata_url: buildBackblazePublicObjectUrl(config, metadataKey),
      bytes_uploaded: bytesUploaded,
      content_type: finalContentType,
      status: "uploading",
      progress_pct: adoptedExisting ? 85 : 2,
      source_url_host: sourceUrlHost,
      dedupe_key: dedupeKey,
      source_url_hash: sourceUrlHash,
      last_error: null,
      created_at: existing?.created_at ?? nowIso,
      updated_at: nowIso,
    };

    await saveSoftwatchBackblazeMirror(baseRecord);

    // 6. Launch Poster & Backdrop artwork mirroring concurrently so it overlaps with video streaming
    setActiveStage("artwork", 0, null);
    const artworkPromise = (async () => {
      const hasDistinctBackdrop = Boolean(
        entry.backdropUrl && entry.backdropUrl !== entry.posterUrl,
      );
      const [posterRes, backdropRes] = await Promise.all([
        mirrorImageToBackblaze({
          config,
          imageUrl: entry.posterUrl,
          folderPrefix,
          baseName: "poster",
          fetchImpl: params.fetchImpl,
        }).catch(() => null),
        hasDistinctBackdrop
          ? mirrorImageToBackblaze({
              config,
              imageUrl: entry.backdropUrl,
              folderPrefix,
              baseName: "backdrop",
              fetchImpl: params.fetchImpl,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      return {
        posterMirror: posterRes,
        backdropMirror: hasDistinctBackdrop ? backdropRes : posterRes,
      };
    })();

    // 7. Stream full video file directly from SoftWatch CDN into Backblaze B2 (parallel multipart, bounded memory)
    if (!adoptedExisting) {
      let fetched = await fetchPublicRemoteResource(resolvedVideoUrl, {
        timeoutMs: UPSTREAM_HEADERS_TIMEOUT_MS,
        accept: "video/*,application/octet-stream,*/*;q=0.5",
        fetchImpl: params.fetchImpl,
      });

      const isBadUpstream = (res: Response): boolean => {
        if (!res.ok || !res.body) return true;
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        return ct.includes("text/html");
      };

      // If cached SoftWatch CDN link returned 404/403/5xx or HTML, try rescuing a live working URL once
      if (isBadUpstream(fetched.response)) {
        const failedStatus = fetched.response.status;
        await fetched.response.body?.cancel().catch(() => {});
        const rescued = await resolveSoftwatchBackupPlayUrl(
          entry.externalId,
          isSafeSoftwatchMediaUrl,
        ).catch(() => null);
        const rescuedUrl = normalizeSoftwatchRemoteUrl(rescued?.resolvedUrl);
        if (
          rescuedUrl &&
          rescuedUrl !== resolvedVideoUrl &&
          !isKnownOfflineBackupMediaUrl(rescuedUrl)
        ) {
          resolvedVideoUrl = rescuedUrl;
          sourceUrlHost = new URL(resolvedVideoUrl).hostname.toLowerCase();
          sourceUrlHash = hashSourceMediaUrl(resolvedVideoUrl);
          fetched = await fetchPublicRemoteResource(resolvedVideoUrl, {
            timeoutMs: UPSTREAM_HEADERS_TIMEOUT_MS,
            accept: "video/*,application/octet-stream,*/*;q=0.5",
            fetchImpl: params.fetchImpl,
          });
        } else {
          throw new Error(
            failedStatus >= 400
              ? `Upstream video download failed (HTTP ${failedStatus}).`
              : "Upstream returned an HTML error page instead of a video stream.",
          );
        }
      }

      const { response: videoResponse, finalUrl } = fetched;
      if (!videoResponse.ok || !videoResponse.body) {
        await videoResponse.body?.cancel().catch(() => {});
        throw new Error(`Upstream video download failed (HTTP ${videoResponse.status}).`);
      }

      const upstreamContentType = videoResponse.headers.get("content-type") ?? "";
      if (upstreamContentType.toLowerCase().includes("text/html")) {
        await videoResponse.body.cancel().catch(() => {});
        throw new Error("Upstream returned an HTML error page instead of a video stream.");
      }

      const rawLength = Number(videoResponse.headers.get("content-length") ?? "0");
      const expectedTotalBytes = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : null;
      if (expectedTotalBytes !== null && expectedTotalBytes > MAX_VIDEO_BYTES) {
        await videoResponse.body.cancel().catch(() => {});
        throw new Error(`Upstream video exceeds ${Math.round(MAX_VIDEO_BYTES / (1024 ** 3))} GiB cap.`);
      }

      const detected = inferVideoExtension(finalUrl, upstreamContentType);
      videoKey = `${folderPrefix}/video.${detected.ext}`;
      finalContentType = detected.mime;

      setActiveStage("streaming-video", 0, expectedTotalBytes);

      const uploadResult = await uploadBackblazeStream({
        config,
        objectKey: videoKey,
        stream: videoResponse.body,
        contentType: finalContentType,
        cacheControl: "public, max-age=31536000, immutable",
        expectedTotalBytes,
        partSizeBytes: params.partSizeBytes,
        partConcurrency: params.partConcurrency ?? settings.partConcurrency,
        maxBytes: MAX_VIDEO_BYTES,
        fetchImpl: params.fetchImpl,
        onProgress: (uploadedNow, total) => {
          setActiveStage("streaming-video", uploadedNow, total);
        },
      });

      bytesUploaded = uploadResult.bytesUploaded;
      finalVideoUrl = uploadResult.publicUrl;
      globalB2State.__msSwB2TotalImported = (globalB2State.__msSwB2TotalImported ?? 0) + 1;
      globalB2State.__msSwB2TotalBytes = (globalB2State.__msSwB2TotalBytes ?? 0) + bytesUploaded;
    } else {
      globalB2State.__msSwB2TotalAdopted = (globalB2State.__msSwB2TotalAdopted ?? 0) + 1;
    }

    const { posterMirror, backdropMirror } = await artworkPromise;

    // 8. Upload full movie/episode `metadata.json` to Backblaze B2
    setActiveStage("metadata", bytesUploaded, bytesUploaded);
    const metadataDoc = buildFullMovieMetadataDocument({
      entry,
      dedupeKey,
      sourceUrlHash,
      sourceUrlHost,
      bucketName: config.bucketName,
      videoKey,
      videoUrl: finalVideoUrl,
      posterKey: posterMirror?.objectKey ?? baseRecord.b2_poster_key,
      posterUrl: posterMirror?.publicUrl ?? baseRecord.b2_poster_url,
      backdropKey: backdropMirror?.objectKey ?? baseRecord.b2_backdrop_key,
      backdropUrl: backdropMirror?.publicUrl ?? baseRecord.b2_backdrop_url,
      bytesUploaded,
      contentType: finalContentType,
    });

    const metaUpload = await putBackblazeObject({
      config,
      objectKey: metadataKey,
      body: JSON.stringify(metadataDoc, null, 2),
      contentType: "application/json; charset=utf-8",
      cacheControl: "public, max-age=300",
      fetchImpl: params.fetchImpl,
    });

    // 9. Persist final READY record
    const readyRecord: SoftwatchBackblazeMirrorRecord = {
      ...baseRecord,
      b2_video_key: videoKey,
      b2_video_url: finalVideoUrl,
      b2_poster_key: posterMirror?.objectKey ?? baseRecord.b2_poster_key,
      b2_poster_url: posterMirror?.publicUrl ?? baseRecord.b2_poster_url,
      b2_backdrop_key: backdropMirror?.objectKey ?? baseRecord.b2_backdrop_key,
      b2_backdrop_url: backdropMirror?.publicUrl ?? baseRecord.b2_backdrop_url,
      b2_metadata_key: metaUpload.objectKey,
      b2_metadata_url: metaUpload.publicUrl,
      metadata_json: metadataDoc,
      bytes_uploaded: bytesUploaded,
      content_type: finalContentType,
      status: "ready",
      progress_pct: 100,
      last_error: null,
      updated_at: new Date().toISOString(),
    };
    await saveSoftwatchBackblazeMirror(readyRecord);

    return {
      ok: true,
      action: adoptedExisting ? "adopted" : "imported",
      externalId: entry.externalId,
      mediaType: entry.mediaType,
      title: entry.title,
      videoKey,
      metadataKey: metaUpload.objectKey,
      bytesUploaded,
    };
  } catch (err) {
    const safeError = sanitizeServerError(err, "Failed to import movie to Backblaze B2.");
    const nowIso = new Date().toISOString();
    const failedRecord: SoftwatchBackblazeMirrorRecord = {
      id: crypto.randomUUID(),
      external_id: entry.externalId,
      media_type: entry.mediaType,
      title: entry.title,
      series_id: entry.seriesId,
      series_title: entry.seriesTitle,
      season_number: entry.seasonNumber,
      episode_number: entry.episodeNumber,
      vj_name: entry.vjName,
      description: entry.description,
      release_year: parseYearInt(entry.releaseYear),
      genres: entry.genres.length > 0 ? entry.genres : null,
      duration_minutes: entry.durationMinutes,
      language: entry.language,
      rating: entry.rating,
      quality: entry.quality,
      file_size: entry.size,
      metadata_json: null,
      b2_bucket: config.bucketName,
      b2_video_key: videoKey,
      b2_video_url: null,
      b2_poster_key: null,
      b2_poster_url: null,
      b2_backdrop_key: null,
      b2_backdrop_url: null,
      b2_metadata_key: metadataKey,
      b2_metadata_url: null,
      bytes_uploaded: 0,
      content_type: null,
      status: "failed",
      progress_pct: 0,
      source_url_host: sourceUrlHost,
      dedupe_key: dedupeKey,
      source_url_hash: sourceUrlHash,
      last_error: safeError,
      created_at: nowIso,
      updated_at: nowIso,
    };
    await saveSoftwatchBackblazeMirror(failedRecord);

    return {
      ok: false,
      action: "failed",
      externalId: entry.externalId,
      mediaType: entry.mediaType,
      title: entry.title,
      videoKey: null,
      metadataKey: null,
      bytesUploaded: 0,
      error: safeError,
    };
  } finally {
    inFlight.delete(inFlightKey);
    activeUploads.delete(inFlightKey);
  }
}

/**
 * Publishes a consolidated `{prefix}/catalog/index.json` manifest of all ready SoftWatch
 * movies & episodes backed up in Backblaze B2.
 */
export async function syncSoftwatchBackblazeCatalogIndex(options?: {
  config?: BackblazeB2Config;
  prefix?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; objectKey: string | null; itemCount: number; error?: string }> {
  const config =
    options?.config ?? (await resolveSafeBackblazeConfig(process.env, options?.fetchImpl));
  if (!config) {
    return { ok: false, objectKey: null, itemCount: 0, error: "Backblaze B2 is not configured." };
  }
  const settings = getSoftwatchBackblazeSettings();
  const prefix = sanitizeB2ObjectKey(options?.prefix ?? settings.prefix) ?? "softwatch";
  const indexKey = `${prefix}/catalog/index.json`;

  try {
    const rows = await listAllSoftwatchBackblazeMirrors(5000);
    const ready = rows.filter((r) => r.status === "ready");
    const moviesCount = ready.filter((r) => r.media_type === "movie").length;
    const episodesCount = ready.filter((r) => r.media_type === "episode").length;
    const totalBytes = ready.reduce((acc, r) => acc + (Number(r.bytes_uploaded) || 0), 0);

    const payload = {
      schemaVersion: 1,
      source: "softwatch",
      bucket: config.bucketName,
      prefix,
      updatedAt: new Date().toISOString(),
      totals: {
        items: ready.length,
        movies: moviesCount,
        episodes: episodesCount,
        bytes: totalBytes,
      },
      items: ready.map((r) => ({
        externalId: r.external_id,
        mediaType: r.media_type,
        title: r.title,
        seriesId: r.series_id,
        seriesTitle: r.series_title,
        seasonNumber: r.season_number,
        episodeNumber: r.episode_number,
        vjName: r.vj_name,
        releaseYear: r.release_year,
        genres: r.genres ?? [],
        durationMinutes: r.duration_minutes,
        rating: r.rating,
        quality: r.quality,
        bytesUploaded: r.bytes_uploaded,
        contentType: r.content_type,
        videoKey: r.b2_video_key,
        videoUrl: r.b2_video_url,
        posterKey: r.b2_poster_key,
        posterUrl: r.b2_poster_url,
        backdropKey: r.b2_backdrop_key,
        backdropUrl: r.b2_backdrop_url,
        metadataKey: r.b2_metadata_key,
        metadataUrl: r.b2_metadata_url,
        updatedAt: r.updated_at,
      })),
    };

    const uploaded = await putBackblazeObject({
      config,
      objectKey: indexKey,
      body: JSON.stringify(payload),
      contentType: "application/json; charset=utf-8",
      cacheControl: "public, max-age=120",
      fetchImpl: options?.fetchImpl,
    });

    return { ok: true, objectKey: uploaded.objectKey, itemCount: ready.length };
  } catch (err) {
    return {
      ok: false,
      objectKey: null,
      itemCount: 0,
      error: sanitizeServerError(err, "Failed to update Backblaze catalog index."),
    };
  }
}

// =============================================================================
// Automatic Batch Runner & Background Scheduler
// =============================================================================

export async function runSoftwatchBackblazeAutoTick(options?: {
  trigger?: "boot" | "scheduled" | "cron" | "manual";
  maxBatch?: number;
  includeEpisodes?: boolean;
  retryFailed?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<SoftwatchBackblazeAutoTickResult> {
  const trigger = options?.trigger ?? "scheduled";
  const settings = getSoftwatchBackblazeSettings();
  const config = await resolveSafeBackblazeConfig(process.env, options?.fetchImpl);

  if (!config) {
    return {
      ok: false,
      skippedReason: "Backblaze B2 credentials (B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_NAME) are not configured.",
      trigger,
      importedCount: 0,
      adoptedCount: 0,
      duplicatesSkippedCount: 0,
      failedCount: 0,
      bytesUploaded: 0,
      indexUpdated: false,
      remainingEstimate: 0,
      finishedAt: new Date().toISOString(),
    };
  }

  if (trigger !== "manual" && trigger !== "cron" && !settings.autoEnabled) {
    return {
      ok: true,
      skippedReason: "B2_SOFTWATCH_AUTO_ENABLED is false.",
      trigger,
      importedCount: 0,
      adoptedCount: 0,
      duplicatesSkippedCount: 0,
      failedCount: 0,
      bytesUploaded: 0,
      indexUpdated: false,
      remainingEstimate: 0,
      finishedAt: new Date().toISOString(),
    };
  }

  if (globalB2State.__msSwB2InFlightTick) {
    return globalB2State.__msSwB2InFlightTick;
  }

  const work = (async (): Promise<SoftwatchBackblazeAutoTickResult> => {
    const maxBatch = Math.max(1, Math.min(12, Math.floor(options?.maxBatch ?? settings.maxBatch)));
    const includeEpisodes = options?.includeEpisodes ?? settings.includeEpisodes;
    const retryFailed = options?.retryFailed ?? false;

    const [rawCatalog, existingRows] = await Promise.all([
      getSoftwatchCatalogForMirror(isSafeSoftwatchMediaUrl),
      listAllSoftwatchBackblazeMirrors(6000),
    ]);

    const { unique: catalog } = deduplicateSoftwatchCatalogEntries(rawCatalog);
    const byId = new Map<string, SoftwatchBackblazeMirrorRecord>();
    const byDedupe = new Map<string, SoftwatchBackblazeMirrorRecord>();
    for (const row of existingRows) {
      byId.set(makeRecordMapKey(row.media_type, row.external_id), row);
      if (row.dedupe_key) byDedupe.set(row.dedupe_key, row);
    }

    const nowMs = Date.now();
    const eligible: SoftwatchMirrorCatalogEntry[] = [];
    for (const entry of catalog) {
      if (!includeEpisodes && entry.mediaType === "episode") continue;
      if (entry.sourceUrl && isKnownOfflineBackupMediaUrl(entry.sourceUrl)) continue;

      const dedupeKey = buildSoftwatchB2DedupeKey(entry);
      const existing =
        byId.get(makeRecordMapKey(entry.mediaType, entry.externalId)) ??
        byDedupe.get(dedupeKey) ??
        null;

      if (existing) {
        if (existing.status === "ready") continue;
        const updatedMs = Date.parse(existing.updated_at) || 0;
        if (existing.status === "uploading" && nowMs - updatedMs < STALE_UPLOADING_TIMEOUT_MS) {
          continue;
        }
        const isConfigBugFailure =
          existing.status === "failed" &&
          existing.bytes_uploaded === 0 &&
          Boolean(
            existing.last_error &&
              /undefined|not configured|cannot read properties/i.test(existing.last_error),
          );
        if (
          existing.status === "failed" &&
          !retryFailed &&
          !isConfigBugFailure &&
          nowMs - updatedMs < FAILED_RETRY_COOLDOWN_MS
        ) {
          continue;
        }
      }

      eligible.push(entry);
    }

    // Prioritize movies with ready direct URLs before episodes
    eligible.sort((a, b) => {
      if (a.mediaType !== b.mediaType) return a.mediaType === "movie" ? -1 : 1;
      const aHasUrl = a.sourceUrl ? 1 : 0;
      const bHasUrl = b.sourceUrl ? 1 : 0;
      if (aHasUrl !== bHasUrl) return bHasUrl - aHasUrl;
      return a.title.localeCompare(b.title);
    });

    const batch = eligible.slice(0, maxBatch);
    let importedCount = 0;
    let adoptedCount = 0;
    let duplicatesSkippedCount = 0;
    let failedCount = 0;
    let bytesUploaded = 0;

    // Upload multiple movies concurrently while keeping total in-flight memory bounded
    const workerCount = Math.max(1, Math.min(settings.concurrentMovies, batch.length));
    const perMoviePartConcurrency =
      workerCount > 1
        ? Math.max(2, Math.min(settings.partConcurrency, 4))
        : settings.partConcurrency;

    let cursor = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < batch.length) {
        const entry = batch[cursor++];
        if (!entry) break;
        const res = await importSoftwatchItemToBackblaze({
          entry,
          config,
          prefix: settings.prefix,
          partConcurrency: perMoviePartConcurrency,
          fetchImpl: options?.fetchImpl,
        });
        if (res.action === "imported") {
          importedCount += 1;
          bytesUploaded += res.bytesUploaded;
        } else if (res.action === "adopted") {
          adoptedCount += 1;
          bytesUploaded += res.bytesUploaded;
        } else if (res.action === "skipped_duplicate") {
          duplicatesSkippedCount += 1;
        } else {
          failedCount += 1;
        }
      }
    });
    await Promise.all(workers);

    let indexUpdated = false;
    if (importedCount > 0 || adoptedCount > 0) {
      const idxRes = await syncSoftwatchBackblazeCatalogIndex({
        config,
        prefix: settings.prefix,
        fetchImpl: options?.fetchImpl,
      });
      indexUpdated = idxRes.ok;
    }

    const finishedAt = new Date().toISOString();
    const result: SoftwatchBackblazeAutoTickResult = {
      ok: true,
      trigger,
      importedCount,
      adoptedCount,
      duplicatesSkippedCount,
      failedCount,
      bytesUploaded,
      indexUpdated,
      remainingEstimate: Math.max(0, eligible.length - batch.length),
      finishedAt,
    };

    globalB2State.__msSwB2LastRunAt = finishedAt;
    globalB2State.__msSwB2LastResult = result;
    return result;
  })();

  globalB2State.__msSwB2InFlightTick = work;
  let tickResult: SoftwatchBackblazeAutoTickResult | null = null;
  try {
    tickResult = await work;
    return tickResult;
  } finally {
    globalB2State.__msSwB2InFlightTick = null;
    const isWorkersRuntime =
      typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
    // Continuously chain the next batch immediately (2s breather) while backlog remains (Node.js only)
    if (
      !isWorkersRuntime &&
      tickResult &&
      (trigger === "boot" || trigger === "scheduled") &&
      tickResult.remainingEstimate > 0 &&
      tickResult.importedCount + tickResult.adoptedCount > 0 &&
      settings.autoEnabled &&
      typeof setTimeout === "function"
    ) {
      if (globalB2State.__msSwB2ChainTimer) {
        clearTimeout(globalB2State.__msSwB2ChainTimer);
      }
      const nextTimer = setTimeout(() => {
        globalB2State.__msSwB2ChainTimer = null;
        void runSoftwatchBackblazeAutoTick({ trigger: "scheduled" }).catch(() => {});
      }, 2_000);
      if (typeof nextTimer === "object" && nextTimer && "unref" in nextTimer) {
        (nextTimer as { unref?: () => void }).unref?.();
      }
      globalB2State.__msSwB2ChainTimer = nextTimer;
    }
  }
}

export function ensureSoftwatchBackblazeAutoScheduler(): void {
  if (typeof process !== "undefined" && process.env["VITEST"]) return;
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") return;
  if (globalB2State.__msSwB2SchedulerStarted) return;
  const settings = getSoftwatchBackblazeSettings();
  const b2Status = getBackblazeB2ConfigStatus();
  if (!b2Status.configured || !settings.autoEnabled) return;

  globalB2State.__msSwB2SchedulerStarted = true;
  const intervalMs = settings.intervalSeconds * 1000;

  if (typeof setTimeout === "function") {
    const bootTimer = setTimeout(() => {
      void runSoftwatchBackblazeAutoTick({ trigger: "boot" }).catch(() => {});
    }, 3_000);
    if (typeof bootTimer === "object" && bootTimer && "unref" in bootTimer) {
      (bootTimer as { unref?: () => void }).unref?.();
    }
  }

  if (typeof setInterval === "function") {
    const loop = setInterval(() => {
      void runSoftwatchBackblazeAutoTick({ trigger: "scheduled" }).catch(() => {});
    }, intervalMs);
    if (typeof loop === "object" && loop && "unref" in loop) {
      (loop as { unref?: () => void }).unref?.();
    }
  }
}

export function getSoftwatchBackblazeAutoStatus(): SoftwatchBackblazeAutoStatus {
  const settings = getSoftwatchBackblazeSettings();
  const configured = getBackblazeB2ConfigStatus().configured;
  const activeUploads = Array.from(getActiveUploadsMap().values());
  return {
    enabled: settings.autoEnabled && configured,
    configured,
    playbackEnabled: settings.playbackEnabled,
    includeEpisodes: settings.includeEpisodes,
    schedulerRunning: Boolean(globalB2State.__msSwB2SchedulerStarted),
    runningNow: Boolean(globalB2State.__msSwB2InFlightTick),
    dbPersisted: globalB2State.__msSwB2DbAvailable === true,
    prefix: settings.prefix,
    intervalSeconds: settings.intervalSeconds,
    maxBatch: settings.maxBatch,
    concurrentMovies: settings.concurrentMovies,
    partConcurrency: settings.partConcurrency,
    lastRunAt: globalB2State.__msSwB2LastRunAt ?? null,
    lastResult: globalB2State.__msSwB2LastResult ?? null,
    activeUpload: activeUploads[0] ?? null,
    activeUploads,
    totalAutoImported: globalB2State.__msSwB2TotalImported ?? 0,
    totalAdoptedExisting: globalB2State.__msSwB2TotalAdopted ?? 0,
    totalDuplicatesPrevented: globalB2State.__msSwB2TotalDupes ?? 0,
    totalBytesUploaded: globalB2State.__msSwB2TotalBytes ?? 0,
  };
}

export async function testSoftwatchBackblazeConnection(): Promise<BackblazeB2ConnectionTestResult> {
  const settings = getSoftwatchBackblazeSettings();
  return testBackblazeB2Connection({
    ...process.env,
    B2_RIVESTREAM_PREFIX: settings.prefix,
  });
}

// =============================================================================
// Playback Resolution (when B2_SOFTWATCH_PLAYBACK_ENABLED=true)
// =============================================================================

export async function lookupReadySoftwatchBackblazeMirror(
  externalId: string,
  mediaType: SoftwatchB2MediaType,
  dedupeKey?: string | null,
): Promise<SoftwatchBackblazeMirrorRecord | null> {
  const cleanId = externalId.trim();
  if (!cleanId) return null;

  const cacheKey = makeRecordMapKey(mediaType, cleanId);
  const cache = getLookupCache();
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.record;
  }

  const found = await findExistingMirror({
    externalId: cleanId,
    mediaType,
    dedupeKey: dedupeKey?.trim() || `${mediaType}:${cleanId}`,
  });

  const ready = found?.status === "ready" ? found : null;
  cache.set(cacheKey, {
    record: ready,
    expiresAtMs: Date.now() + LOOKUP_CACHE_TTL_MS,
  });
  return ready;
}

export async function buildSoftwatchBackblazePlayback(
  record: SoftwatchBackblazeMirrorRecord,
  options?: { expiresInSeconds?: number; config?: BackblazeB2Config | null },
): Promise<SoftwatchBackblazePlaybackResolution | null> {
  if (record.status !== "ready" || !record.b2_video_key) return null;
  const config = options?.config ?? (await resolveSafeBackblazeConfig());
  if (!config) return null;

  const expiresInSeconds = Math.max(60, Math.min(86400, Math.floor(options?.expiresInSeconds ?? 1800)));

  let playbackUrl: string | null = null;
  let signed = false;

  if (config.publicUrl) {
    playbackUrl = buildBackblazePublicObjectUrl(config, record.b2_video_key);
  } else if (config.transport === "s3") {
    playbackUrl = signBackblazePresignedGetUrl({
      config,
      objectKey: record.b2_video_key,
      expiresSeconds: expiresInSeconds,
    });
    signed = true;
  } else if (record.b2_video_url && isSafeSoftwatchMediaUrl(record.b2_video_url)) {
    playbackUrl = record.b2_video_url;
  }

  if (!playbackUrl) return null;

  let preconnectOrigin = "";
  let cdnDomain: string | null = null;
  try {
    const parsed = new URL(playbackUrl);
    preconnectOrigin = parsed.origin;
    cdnDomain = parsed.hostname;
  } catch {
    return null;
  }

  const lowerKey = record.b2_video_key.toLowerCase();
  const videoFormat: SoftwatchBackblazePlaybackResolution["videoFormat"] = lowerKey.endsWith(".m3u8")
    ? "hls"
    : lowerKey.endsWith(".webm")
      ? "webm"
      : lowerKey.endsWith(".mkv")
        ? "mkv"
        : lowerKey.endsWith(".mp4")
          ? "mp4"
          : "unknown";

  return {
    provider: "direct",
    url: playbackUrl,
    cdnDomain,
    videoFormat,
    isHls: videoFormat === "hls",
    preconnectOrigin,
    objectKey: record.b2_video_key,
    signed,
  };
}

/** Test-only reset helper. */
export function resetSoftwatchBackblazeForTests(): void {
  globalB2State.__msSwB2FallbackStore?.clear();
  globalB2State.__msSwB2LookupCache?.clear();
  globalB2State.__msSwB2InFlightKeys?.clear();
  globalB2State.__msSwB2ActiveUploads?.clear();
  if (globalB2State.__msSwB2ChainTimer) {
    clearTimeout(globalB2State.__msSwB2ChainTimer);
    globalB2State.__msSwB2ChainTimer = null;
  }
  globalB2State.__msSwB2BootstrapPromise = null;
  globalB2State.__msSwB2DbAvailable = false;
  globalB2State.__msSwB2DbRetryAfterMs = 0;
  globalB2State.__msSwB2SchedulerStarted = false;
  globalB2State.__msSwB2InFlightTick = null;
  globalB2State.__msSwB2LastRunAt = null;
  globalB2State.__msSwB2LastResult = null;
  globalB2State.__msSwB2TotalImported = 0;
  globalB2State.__msSwB2TotalAdopted = 0;
  globalB2State.__msSwB2TotalDupes = 0;
  globalB2State.__msSwB2TotalBytes = 0;
}
