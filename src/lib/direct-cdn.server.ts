// Server-side Direct CDN Streaming engine:
// - Parses & indexes supplied movieslinks.txt (and admin-uploaded link files)
// - Matches records strictly by stable movie IDs (external_movie_id / munowatch_id / -mw-<id>)
// - Stores valid URLs non-destructively (never overwrites valid existing URLs without verification)
// - Verifies CDN URLs with SSRF-hardened HTTP Byte-Range probes (206 Partial Content / Accept-Ranges)
// - Authorizes playback for GET /api/movies/:id/playback, web watch routes, and Android/mobile clients
// - Logs playback failures & import history to Supabase (with resilient in-memory fallback if migration is pending)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  getRemainingPreviewSeconds,
  recordPreviewStreamIssued,
  verifyActiveSubscription,
} from "./access.server";
import { catalogCache, invalidateCatalogCache } from "./cache.server";
import {
  EXTERNAL_MOVIE_APIS_DISCONNECTED,
  HIDE_ALL_PUBLIC_CATALOG,
  HIDE_YOCINEMA_CATALOG,
  isVisiblePublicCatalogRecord,
  isYocinemaCatalogRecord,
  normalizeVjLabel,
  slugifyCatalogLabel,
  type Movie,
} from "./catalog";
import { buildPosterFallbackUrl } from "./cdn";
import {
  assessDirectRecordIntegrity,
  classifyStreamingUrl,
  decideUrlUpdate,
  detectTitleMismatch,
  doesDirectRecordMatchMovie,
  extractStableExternalMovieId,
  hasConflictingVj,
  isSafePublicStreamUrl,
  parseMoviesLinksText,
  type DomainDistributionEntry,
  type DuplicateRecordEntry,
  type DuplicateUrlEntry,
  type ParsedMovieLinkRecord,
  type ParsedMoviesLinksSummary,
  type StreamingUrlKind,
  type StreamingVerificationStatus,
} from "./direct-cdn";
import { FREE_PREVIEW_SECONDS } from "./subscription-rules";
import {
  loadCachedMovieStreamBundleById,
  loadCachedMovieStreamBundleBySlug,
  resolveSupabaseStorageStreamUrl,
} from "./storage-stream.server";

export const SUPPLIED_MOVIESLINKS_RELATIVE_PATH = "data/private/movieslinks_9665087a.txt";
export const SUPPLIED_MOVIESLINKS_FILENAME = "movieslinks_9665087a.txt";
const PAID_SIGNED_URL_TTL_SECONDS = 60 * 30;
const MAX_VERIFY_REDIRECTS = 3;
const VERIFY_TIMEOUT_MS = 6_000;

export type StreamUrlVerificationResult = {
  ok: boolean;
  url: string;
  finalUrl: string;
  status: number | null;
  verificationStatus: StreamingVerificationStatus;
  acceptsRanges: boolean;
  contentType: string | null;
  contentLength: number | null;
  latencyMs: number;
  error: string | null;
};

export type StreamingTitleMismatchItem = {
  externalMovieId: string;
  movieId: string;
  dbTitle: string;
  fileTitle: string;
  similarity: number;
  playbackUrl: string | null;
};

export type StreamingImportRunSummary = {
  id: string;
  filename: string;
  triggeredBy: string | null;
  triggeredByEmail: string;
  status: "completed" | "dry_run" | "failed";
  totalLines: number;
  parsedRecords: number;
  uniqueRecords: number;
  matchedCount: number;
  updatedCount: number;
  skippedVerifiedCount: number;
  duplicateCount: number;
  duplicateUrlCount: number;
  missingUrlCount: number;
  previewUrlCount: number;
  invalidUrlCount: number;
  titleMismatchCount: number;
  malformedLineCount: number;
  domainDistribution: DomainDistributionEntry[];
  errorLogs: Array<{ lineNumber?: number; externalMovieId?: string; reason: string; raw?: string }>;
  mismatchSamples: StreamingTitleMismatchItem[];
  duplicateSamples: DuplicateRecordEntry[];
  createdAt: string;
  finishedAt: string;
};

export type PlaybackFailureReportRow = {
  id: string;
  movieId: string | null;
  episodeId: string | null;
  externalMovieId: string | null;
  title: string;
  playbackUrl: string;
  cdnDomain: string | null;
  provider: string;
  errorCode: string;
  errorMessage: string;
  httpStatus: number | null;
  networkType: string;
  platform: string;
  positionSeconds: number;
  userId: string | null;
  resolved: boolean;
  createdAt: string;
};

export type StreamingAuditItem = {
  externalMovieId: string;
  movieId: string | null;
  movieSlug: string | null;
  fileTitle: string;
  dbTitle: string | null;
  vjName: string;
  category: string;
  rawUrl: string;
  playbackUrl: string | null;
  alternativeUrls: string[];
  urlKind: StreamingUrlKind;
  cdnDomain: string | null;
  verificationStatus: StreamingVerificationStatus;
  httpStatus: number | null;
  acceptsRanges: boolean | null;
  contentType: string | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  isDuplicate: boolean;
  titleMismatch: boolean;
  sourceFile: string;
};

export type AuthorizedPlaybackResult =
  | {
      ok: true;
      movieId: string;
      slug: string;
      title: string;
      externalMovieId: string | null;
      playbackUrl: string;
      fallbackUrls: string[];
      embedUrl?: string | null;
      bunnyLibraryId?: string | null;
      bunnyVideoId?: string | null;
      format: "mp4" | "hls" | "other";
      provider: "direct" | "bunny" | "storage" | "yocinema" | "munowatch";
      cdnDomain: string | null;
      supportsRangeRequests: boolean;
      subtitleUrl: string | null;
      subtitleLabel: string | null;
      resumePosition: number;
      previewRemaining: number | null;
      previewLimitSeconds: number;
      isPremium: boolean;
      expiresAt: string | null;
      resolveMs: number;
    }
  | {
      ok: false;
      status: number;
      reason:
        | "preview-used"
        | "preview-not-available"
        | "promo-expired"
        | "not-found"
        | "no-stream-url"
        | "provider-error";
      message: string;
      previewRemaining?: number;
    };

// ── In-memory caches & runtime audit stores (survive across requests; mirrored to Supabase) ──

let cachedSuppliedIndex: {
  mtimeMs: number;
  summary: ParsedMoviesLinksSummary;
} | null = null;

// Additional imported records merged by externalMovieId (never duplicates existing IDs)
const runtimeMergedRecords = new Map<string, ParsedMovieLinkRecord>();
const MAX_VERIFICATION_CACHE_ENTRIES = 2_000;
const ISSUED_LINK_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_ISSUED_LINK_ENTRIES = 5_000;
const recentIssuedExternalLinks = new Map<string, number>();

function setBoundedVerificationCache(
  key: string,
  value: {
    verificationStatus: StreamingVerificationStatus;
    httpStatus: number | null;
    acceptsRanges: boolean | null;
    contentType: string | null;
    lastVerifiedAt: string;
    lastError: string | null;
  },
): void {
  if (runtimeVerificationCache.has(key)) {
    runtimeVerificationCache.delete(key);
  }
  runtimeVerificationCache.set(key, value);
  while (runtimeVerificationCache.size > MAX_VERIFICATION_CACHE_ENTRIES) {
    const oldest = runtimeVerificationCache.keys().next().value;
    if (oldest === undefined) break;
    runtimeVerificationCache.delete(oldest);
  }
}

export function recordIssuedExternalPlayback(userId: string, externalMovieId: string | null | undefined): void {
  if (!userId || !externalMovieId) return;
  const k = `${userId}:${externalMovieId}`;
  const exp = Date.now() + ISSUED_LINK_TTL_MS;
  if (recentIssuedExternalLinks.has(k)) recentIssuedExternalLinks.delete(k);
  recentIssuedExternalLinks.set(k, exp);
  while (recentIssuedExternalLinks.size > MAX_ISSUED_LINK_ENTRIES) {
    const oldest = recentIssuedExternalLinks.keys().next().value;
    if (oldest === undefined) break;
    recentIssuedExternalLinks.delete(oldest);
  }
}

export function wasRecentlyIssuedExternalPlayback(userId: string | null | undefined, externalMovieId: string | null | undefined): boolean {
  if (!userId || !externalMovieId) return false;
  const k = `${userId}:${externalMovieId}`;
  const exp = recentIssuedExternalLinks.get(k);
  if (!exp) return false;
  if (exp <= Date.now()) {
    recentIssuedExternalLinks.delete(k);
    return false;
  }
  return true;
}

const runtimeVerificationCache = new Map<
  string,
  {
    verificationStatus: StreamingVerificationStatus;
    httpStatus: number | null;
    acceptsRanges: boolean | null;
    contentType: string | null;
    lastVerifiedAt: string;
    lastError: string | null;
  }
>();
const runtimeManualOverrides = new Map<
  string,
  {
    playbackUrl: string;
    urlKind: StreamingUrlKind;
    cdnDomain: string | null;
    updatedAt: string;
  }
>();
const runtimeImportRuns: StreamingImportRunSummary[] = [];
const runtimeFailureReports: PlaybackFailureReportRow[] = [];
let runtimeCatalogVersion = 0;

let cachedDirectCatalogIndex: {
  mtimeMs: number;
  runtimeVersion: number;
  movies: Movie[];
  byUuid: Map<string, { movie: Movie; record: ParsedMovieLinkRecord }>;
  bySlug: Map<string, { movie: Movie; record: ParsedMovieLinkRecord }>;
  byExternalId: Map<string, { movie: Movie; record: ParsedMovieLinkRecord }>;
} | null = null;

function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (code === "42P01" || code === "42703" || code === "PGRST204" || code === "PGRST205") {
    return true;
  }
  if (typeof message === "string") {
    const m = message.toLowerCase();
    return (
      m.includes("does not exist") ||
      m.includes("schema cache") ||
      m.includes("could not find the")
    );
  }
  return false;
}

/**
 * Resolves the supplied movieslinks.txt path across local dev, Vite SSR, and Vercel Lambda
 * (`__ssr.func/server/*` -> `__ssr.func/public/assets/aistudio/...` or `/var/task/...`).
 */
export function resolveSuppliedMoviesLinksFilePath(): string | null {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) {
    return null;
  }
  const candidates: string[] = [];
  const envOverride = process.env["MOVIESLINKS_FILE_PATH"]?.trim();
  if (envOverride) {
    candidates.push(path.resolve(envOverride));
  }
  const cwd = process.cwd();
  candidates.push(
    path.resolve(cwd, SUPPLIED_MOVIESLINKS_RELATIVE_PATH),
    path.resolve(cwd, "assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
    path.resolve(cwd, "dist/client/assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
  );
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(moduleDir, "../public/assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
      path.resolve(moduleDir, "../../public/assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
      path.resolve(moduleDir, "../../../public/assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
      path.resolve(moduleDir, "public/assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
      path.resolve(moduleDir, "assets/aistudio", SUPPLIED_MOVIESLINKS_FILENAME),
    );
  } catch {
    // Non-file import.meta.url runtime
  }
  candidates.push(path.resolve("/var/task", SUPPLIED_MOVIESLINKS_RELATIVE_PATH));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore unreadable candidate paths
    }
  }
  return null;
}

/**
 * Loads and parses the supplied movieslinks.txt file from disk, caching by mtime for O(1) lookups.
 */
export function loadSuppliedMoviesLinksIndex(): ParsedMoviesLinksSummary {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return parseMoviesLinksText("");
  }
  const fullPath = resolveSuppliedMoviesLinksFilePath();
  if (!fullPath) {
    return parseMoviesLinksText("");
  }
  const stat = fs.statSync(fullPath);
  if (cachedSuppliedIndex && cachedSuppliedIndex.mtimeMs === stat.mtimeMs) {
    return cachedSuppliedIndex.summary;
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  const summary = parseMoviesLinksText(raw);
  cachedSuppliedIndex = { mtimeMs: stat.mtimeMs, summary };
  return summary;
}

/**
 * Looks up a direct CDN link record by stable external movie ID (checking manual admin overrides,
 * runtime-imported files, and the supplied movieslinks.txt index).
 */
export function lookupDirectCdnRecordByExternalId(
  externalMovieId: string | null | undefined,
): {
  playbackUrl: string | null;
  alternativeUrls: string[];
  urlKind: StreamingUrlKind;
  cdnDomain: string | null;
  record: ParsedMovieLinkRecord | null;
} | null {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) return null;
  const id = externalMovieId?.trim();
  if (!id) return null;

  const manual = runtimeManualOverrides.get(id);
  if (manual) {
    const base = runtimeMergedRecords.get(id) ?? loadSuppliedMoviesLinksIndex().byExternalId.get(id) ?? null;
    return {
      playbackUrl: manual.playbackUrl,
      alternativeUrls: base?.alternativeUrls ?? [],
      urlKind: manual.urlKind,
      cdnDomain: manual.cdnDomain,
      record: base,
    };
  }

  const merged = runtimeMergedRecords.get(id);
  if (merged) {
    return {
      playbackUrl: merged.playbackUrl,
      alternativeUrls: merged.alternativeUrls,
      urlKind: merged.urlKind,
      cdnDomain: merged.cdnDomain,
      record: merged,
    };
  }

  const supplied = loadSuppliedMoviesLinksIndex().byExternalId.get(id);
  if (supplied) {
    return {
      playbackUrl: supplied.playbackUrl,
      alternativeUrls: supplied.alternativeUrls,
      urlKind: supplied.urlKind,
      cdnDomain: supplied.cdnDomain,
      record: supplied,
    };
  }

  return null;
}

/**
 * Generates a deterministic RFC-4122 UUID v5-compatible identifier for a direct-link movie
 * from its stable external movie ID so it works cleanly with all UUID-validated APIs and UI keys.
 */
export function directMovieIdToUuid(externalMovieId: string): string {
  const hash = crypto
    .createHash("sha1")
    .update(`moviestream:direct-cdn:movie:${externalMovieId.trim()}`)
    .digest();
  // Set RFC-4122 version 5 (0101) and variant (10xx)
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function extractReleaseYearFromDirectRecord(title: string, rawUrl: string): number {
  const yearRe = /\b((?:19[6-9]\d)|(?:20[0-2]\d))\b/;
  const fromTitle = yearRe.exec(title);
  if (fromTitle?.[1]) {
    const y = Number.parseInt(fromTitle[1], 10);
    if (y >= 1960 && y <= 2026) return y;
  }
  try {
    const decodedPath = decodeURIComponent(new URL(rawUrl).pathname);
    const fromPath = yearRe.exec(decodedPath);
    if (fromPath?.[1]) {
      const y = Number.parseInt(fromPath[1], 10);
      if (y >= 1960 && y <= 2026) return y;
    }
  } catch {
    // ignore malformed URL path
  }
  return 2024;
}

function parseDirectCategoryToGenresAndCategories(rawCategory: string): {
  genres: { id: string; name: string; slug: string }[];
  categories: { id: string; name: string; slug: string }[];
} {
  const cleaned = rawCategory.trim();
  const catName =
    cleaned && !/^category\s+\d+$/i.test(cleaned) ? cleaned : "Action & Movies";
  const catSlug = slugifyCatalogLabel(catName) || "action-movies";

  const genres: { id: string; name: string; slug: string }[] = [];
  const seenGenre = new Set<string>();
  const addGenre = (name: string) => {
    const n = name.trim();
    if (!n || /^series$/i.test(n) || /^latest uploads$/i.test(n) || /^favourites$/i.test(n)) return;
    const slug = slugifyCatalogLabel(n);
    if (!slug || seenGenre.has(slug)) return;
    seenGenre.add(slug);
    genres.push({ id: `direct-genre-${slug}`, name: n, slug });
  };

  for (const part of catName.split(/[&,/|]+/)) {
    addGenre(part);
  }
  if (genres.length === 0) {
    addGenre("Action");
  }

  return {
    genres,
    categories: [{ id: `direct-cat-${catSlug}`, name: catName, slug: catSlug }],
  };
}

function buildDirectCdnMovieObject(
  rec: ParsedMovieLinkRecord,
  override?: { playbackUrl: string; urlKind: StreamingUrlKind; cdnDomain: string | null },
): Movie {
  const id = directMovieIdToUuid(rec.externalMovieId);
  const titleSlug = slugifyCatalogLabel(rec.title).slice(0, 80) || "movie";
  const slug = `${titleSlug}-mw-${rec.externalMovieId}`;
  const vjName = normalizeVjLabel(rec.vjName);
  const playbackUrl = override?.playbackUrl ?? rec.playbackUrl ?? "";
  const releaseYear = extractReleaseYearFromDirectRecord(rec.title, playbackUrl);
  const { genres, categories } = parseDirectCategoryToGenresAndCategories(rec.category);
  const posterUrl =
    buildPosterFallbackUrl({
      id,
      title: rec.title,
      year: releaseYear,
      vj: vjName,
      kind: "movie",
    }) ?? "";

  const categoryLabel = categories[0]?.name ?? "Movies";
  const description = vjName
    ? `Watch ${rec.title} translated by VJ ${vjName} (${categoryLabel}). Full HD direct streaming on MovieStream.`
    : `Watch ${rec.title} (${categoryLabel}). Full HD direct streaming on MovieStream.`;

  // Deterministic timestamp ordered by numeric external ID so newest additions appear first
  const numericId = Number.parseInt(rec.externalMovieId, 10);
  const baseEpochMs = Date.UTC(2024, 0, 1);
  const offsetMs = Number.isFinite(numericId)
    ? Math.max(0, Math.min(numericId, 200_000)) * 60_000
    : 0;
  const createdAt = new Date(baseEpochMs + offsetMs).toISOString();

  // Deterministic subtle rating between 7.1 and 8.4 for card display
  const ratingSeed = Number.isFinite(numericId) ? numericId % 14 : rec.title.length % 14;
  const rating = Number((7.1 + ratingSeed * 0.1).toFixed(1));

  return {
    id,
    slug,
    title: rec.title,
    description,
    release_year: releaseYear,
    duration_minutes: 0,
    age_rating: "PG-13",
    rating,
    imdb_rating_count: 0,
    country: vjName ? "Uganda" : "",
    vj_name: vjName,
    cast_members: [],
    cast_details: [],
    crew: { directors: [], writers: [], producers: [] },
    director: "",
    poster_url: posterUrl,
    backdrop_url: posterUrl,
    stills_url: "",
    trailer_url: "",
    qualities: ["HD", "720p"],
    is_featured: false,
    view_count: 0,
    published: true,
    yocinema_id: null,
    yocinema_synced_at: null,
    munowatch_id: rec.externalMovieId,
    external_movie_id: rec.externalMovieId,
    created_at: createdAt,
    genres,
    categories,
  };
}

function getDirectCatalogIndex() {
  const supplied = loadSuppliedMoviesLinksIndex();
  const mtimeMs = cachedSuppliedIndex?.mtimeMs ?? 0;
  if (
    cachedDirectCatalogIndex &&
    cachedDirectCatalogIndex.mtimeMs === mtimeMs &&
    cachedDirectCatalogIndex.runtimeVersion === runtimeCatalogVersion
  ) {
    return cachedDirectCatalogIndex;
  }

  const combined = new Map<string, ParsedMovieLinkRecord>();
  for (const rec of supplied.records) {
    combined.set(rec.externalMovieId, rec);
  }
  for (const [extId, rec] of runtimeMergedRecords.entries()) {
    combined.set(extId, rec);
  }

  const movies: Movie[] = [];
  const byUuid = new Map<string, { movie: Movie; record: ParsedMovieLinkRecord }>();
  const bySlug = new Map<string, { movie: Movie; record: ParsedMovieLinkRecord }>();
  const byExternalId = new Map<string, { movie: Movie; record: ParsedMovieLinkRecord }>();
  const seenPublicUrls = new Set<string>();

  for (const rec of combined.values()) {
    const manual = runtimeManualOverrides.get(rec.externalMovieId);
    const effectiveUrl = manual?.playbackUrl ?? rec.playbackUrl;
    const isPlayable = Boolean(manual?.playbackUrl) || (rec.isPlayableDirect && Boolean(effectiveUrl));
    if (!isPlayable || !effectiveUrl) continue;

    // Exclude provably self-contradicting records (e.g. corrupted placeholder titles or
    // mismatched VJ/title vs MP4 filename) from the public catalog so users never see mixed-up movies.
    if (!manual) {
      const integrity = assessDirectRecordIntegrity({
        title: rec.title,
        vjName: rec.vjName,
        playbackUrl: effectiveUrl,
      });
      if (!integrity.ok) continue;
    }

    const movie = buildDirectCdnMovieObject(rec, manual);
    const entry = { movie, record: rec };

    // Always index every clean record by its exact canonical UUID, exact slug, and exact external ID
    byUuid.set(movie.id, entry);
    bySlug.set(movie.slug, entry);
    byExternalId.set(rec.externalMovieId, entry);

    // Deduplicate identical playback URLs in the public browse/search list (e.g. adjacent IDs
    // pointing to the exact same MP4 file) so duplicate cards never appear in the catalog.
    const urlKey = effectiveUrl.trim().toLowerCase();
    if (seenPublicUrls.has(urlKey)) continue;
    seenPublicUrls.add(urlKey);
    movies.push(movie);
  }

  cachedDirectCatalogIndex = {
    mtimeMs,
    runtimeVersion: runtimeCatalogVersion,
    movies,
    byUuid,
    bySlug,
    byExternalId,
  };
  return cachedDirectCatalogIndex;
}

/**
 * Returns all valid, directly playable movies from movieslinks.txt (plus any admin-imported link files).
 */
export function getDirectCdnCatalogMovies(): Movie[] {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) return [];
  return getDirectCatalogIndex().movies;
}

/**
 * Loads the set of Supabase `movies.id` values that have a verified API-free playable source
 * in `media_sources` (direct MP4/HLS/CDN URL, Bunny Stream video, or Supabase Storage upload).
 * Movies that rely solely on Munowatch API (`munowatch://`) or YoCinema API (`yocinema_id`)
 * are intentionally NOT included.
 */
export async function loadDirectPlayableDbMovieIds(): Promise<Set<string>> {
  return catalogCache.getOrLoad(
    "direct:playable-db-movie-ids:v1",
    async () => {
      const ids = new Set<string>();
      const CHUNK = 1000;
      const MAX_ROWS = 10_000;
      for (let from = 0; from < MAX_ROWS; from += CHUNK) {
        const { data, error } = await supabaseAdmin
          .from("media_sources")
          .select("movie_id, video_url, video_path, bunny_video_id")
          .not("movie_id", "is", null)
          .range(from, from + CHUNK - 1);
        if (error || !data || data.length === 0) break;
        for (const row of data) {
          const movieId = row.movie_id;
          if (!movieId) continue;
          const hasStorage = Boolean(row.video_path?.trim());
          const hasBunny = Boolean(row.bunny_video_id?.trim());
          const hasDirectUrl = Boolean(
            row.video_url && classifyStreamingUrl(row.video_url).isPlayableDirect,
          );
          if (hasStorage || hasBunny || hasDirectUrl) {
            ids.add(movieId);
          }
        }
        if (data.length < CHUNK) break;
      }
      return ids;
    },
    { ttlMs: 60_000, staleTtlMs: 300_000, allowDistributed: false },
  );
}

/**
 * Returns true if a DB movie row can stream directly WITHOUT requiring any external streaming API
 * (Munowatch API or YoCinema API), AND verifies that any linked movieslinks.txt record genuinely
 * belongs to the exact same movie (matching external ID + verified title & VJ consistency).
 */
export function isDbMovieDirectPlayableWithoutApi(
  movie: {
    id?: string | null;
    slug?: string | null;
    title?: string | null;
    vj_name?: string | null;
    munowatch_id?: string | null;
    external_movie_id?: string | null;
    playback_url?: string | null;
    yocinema_id?: string | null;
    poster_url?: string | null;
  },
  directDbMovieIds?: Set<string> | null,
): boolean {
  if (HIDE_YOCINEMA_CATALOG && isYocinemaCatalogRecord(movie)) {
    return false;
  }
  const index = getDirectCatalogIndex();
  const extId = extractStableExternalMovieId(movie);
  if (extId) {
    const directEntry = index.byExternalId.get(extId);
    if (directEntry && doesDirectRecordMatchMovie(movie, directEntry.record)) {
      return true;
    }
  }
  if (typeof movie.playback_url === "string" && classifyStreamingUrl(movie.playback_url).isPlayableDirect) {
    return true;
  }
  if (movie.id && directDbMovieIds?.has(movie.id)) {
    return true;
  }
  return false;
}

/**
 * Single-movie check used by movie detail routes so direct links to legacy API-only movies
 * (e.g. old Munowatch API or YoCinema API titles without a direct CDN source) are excluded.
 */
export async function checkSingleDbMovieDirectPlayable(movie: {
  id?: string | null;
  slug?: string | null;
  title?: string | null;
  vj_name?: string | null;
  munowatch_id?: string | null;
  external_movie_id?: string | null;
  playback_url?: string | null;
  yocinema_id?: string | null;
  poster_url?: string | null;
}): Promise<boolean> {
  if (HIDE_YOCINEMA_CATALOG && isYocinemaCatalogRecord(movie)) {
    return false;
  }
  if (isDbMovieDirectPlayableWithoutApi(movie)) {
    return true;
  }
  if (!movie.id) return false;
  const { data: src } = await supabaseAdmin
    .from("media_sources")
    .select("video_url, video_path, bunny_video_id")
    .eq("movie_id", movie.id)
    .maybeSingle();
  if (!src) return false;
  return Boolean(
    src.video_path?.trim() ||
      src.bunny_video_id?.trim() ||
      (src.video_url && classifyStreamingUrl(src.video_url).isPlayableDirect),
  );
}

/**
 * Merges ONLY API-free, directly playable database movies with ALL remaining clean, valid direct-link
 * movies from movieslinks.txt without duplicating or mixing up any movie.
 * - Matches DB rows to movieslinks.txt ONLY when BOTH stable external ID AND title/VJ match.
 * - Enforces unique canonical movie IDs and unique slugs across the entire merged catalog.
 * - Preserves DB posters/metadata for verified matched titles and supplies ID-bound fallback posters.
 */
export function mergeDbMoviesWithDirectCdnCatalog(
  dbMovies: Movie[],
  options?: { directDbMovieIds?: Set<string> | null },
): Movie[] {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) return [];
  const index = getDirectCatalogIndex();
  const seenIds = new Set<string>();
  const existingSlugs = new Set<string>();
  const matchedExternalIds = new Set<string>();
  const matchedPlaybackUrls = new Set<string>();
  const merged: Movie[] = [];

  for (const m of dbMovies) {
    if (!m.id || !m.slug || seenIds.has(m.id) || existingSlugs.has(m.slug)) {
      continue;
    }

    // Exclude any DB movie that relies on the Munowatch API or YoCinema API
    if (!isDbMovieDirectPlayableWithoutApi(m, options?.directDbMovieIds)) {
      continue;
    }

    seenIds.add(m.id);
    existingSlugs.add(m.slug);

    const extId = extractStableExternalMovieId(m);
    if (extId) {
      const directEntry = index.byExternalId.get(extId);
      if (directEntry && doesDirectRecordMatchMovie(m, directEntry.record)) {
        matchedExternalIds.add(extId);
        const directUrl = directEntry.record.playbackUrl?.trim().toLowerCase();
        if (directUrl) matchedPlaybackUrls.add(directUrl);
      }
    }

    const hasPoster = Boolean(m.poster_url?.trim());
    if (hasPoster) {
      merged.push(m);
    } else {
      const fallbackPoster =
        buildPosterFallbackUrl({
          id: m.id,
          title: m.title,
          year: m.release_year,
          vj: m.vj_name,
          kind: "movie",
        }) ?? "";
      merged.push({
        ...m,
        poster_url: fallbackPoster,
        backdrop_url: m.backdrop_url?.trim() || fallbackPoster,
      });
    }
  }

  for (const movie of index.movies) {
    const extId = movie.external_movie_id ?? extractStableExternalMovieId(movie);
    if (extId && matchedExternalIds.has(extId)) continue;
    if (seenIds.has(movie.id) || existingSlugs.has(movie.slug)) continue;

    const entry = extId ? index.byExternalId.get(extId) : undefined;
    const urlKey = entry?.record.playbackUrl?.trim().toLowerCase();
    if (urlKey && matchedPlaybackUrls.has(urlKey)) continue;

    seenIds.add(movie.id);
    existingSlugs.add(movie.slug);
    if (urlKey) matchedPlaybackUrls.add(urlKey);
    merged.push(movie);
  }

  return merged;
}

/**
 * O(1) canonical lookup for any direct-link movie by exact deterministic UUID, exact slug,
 * or exact numeric external ID.
 * NEVER falls back to stripping a slug prefix to match a colliding numeric ID of a different movie.
 */
export function lookupDirectCdnMovieByIdOrSlug(idOrSlug: string | null | undefined): {
  movie: Movie;
  record: ParsedMovieLinkRecord;
  playbackUrl: string;
  fallbackUrls: string[];
  cdnDomain: string | null;
} | null {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) return null;
  const key = idOrSlug?.trim();
  if (!key) return null;

  const index = getDirectCatalogIndex();
  const found =
    index.byUuid.get(key) ??
    index.bySlug.get(key) ??
    index.byExternalId.get(key) ??
    null;

  if (!found) return null;
  const resolved = lookupDirectCdnRecordByExternalId(found.record.externalMovieId);
  const playbackUrl = resolved?.playbackUrl ?? found.record.playbackUrl;
  if (!playbackUrl) return null;

  return {
    movie: found.movie,
    record: found.record,
    playbackUrl,
    fallbackUrls: resolved?.alternativeUrls ?? found.record.alternativeUrls,
    cdnDomain: resolved?.cdnDomain ?? found.record.cdnDomain,
  };
}

/**
 * SSRF-hardened live HTTP Byte-Range verification probe for a direct CDN URL.
 * Checks status code, content-type (rejecting HTML/XML error pages), and HTTP Range support (206 / Accept-Ranges).
 */
export async function verifyStreamUrlServer(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StreamUrlVerificationResult> {
  const start = Date.now();
  const classified = classifyStreamingUrl(rawUrl);

  if (classified.kind === "missing") {
    return {
      ok: false,
      url: rawUrl,
      finalUrl: rawUrl,
      status: null,
      verificationStatus: "missing",
      acceptsRanges: false,
      contentType: null,
      contentLength: null,
      latencyMs: Date.now() - start,
      error: classified.reason ?? "Missing stream URL",
    };
  }

  if (classified.kind === "preview_only") {
    return {
      ok: false,
      url: rawUrl,
      finalUrl: rawUrl,
      status: null,
      verificationStatus: "preview_only",
      acceptsRanges: false,
      contentType: null,
      contentLength: null,
      latencyMs: Date.now() - start,
      error: classified.reason ?? "Preview webpage URL is not a direct video stream",
    };
  }

  if (!classified.isPlayableDirect || !classified.normalizedUrl) {
    return {
      ok: false,
      url: rawUrl,
      finalUrl: rawUrl,
      status: null,
      verificationStatus: "invalid",
      acceptsRanges: false,
      contentType: null,
      contentLength: null,
      latencyMs: Date.now() - start,
      error: classified.reason ?? "Invalid or unsafe URL",
    };
  }

  let currentUrl = classified.normalizedUrl;

  try {
    for (let hop = 0; hop <= MAX_VERIFY_REDIRECTS; hop++) {
      const safety = isSafePublicStreamUrl(currentUrl);
      if (!safety.safe) {
        return {
          ok: false,
          url: rawUrl,
          finalUrl: currentUrl,
          status: null,
          verificationStatus: "invalid",
          acceptsRanges: false,
          contentType: null,
          contentLength: null,
          latencyMs: Date.now() - start,
          error: safety.reason ?? "Unsafe redirect target blocked",
        };
      }

      const res = await fetchImpl(currentUrl, {
        method: "GET",
        headers: {
          Range: "bytes=0-1023",
          Accept: "video/*,application/vnd.apple.mpegurl,application/octet-stream,*/*;q=0.5",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });

      // Handle redirects safely with per-hop SSRF validation
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        try {
          await res.body?.cancel();
        } catch {
          // ignore body cancel errors
        }
        if (!location || hop === MAX_VERIFY_REDIRECTS) {
          return {
            ok: false,
            url: rawUrl,
            finalUrl: currentUrl,
            status: res.status,
            verificationStatus: "unavailable",
            acceptsRanges: false,
            contentType: null,
            contentLength: null,
            latencyMs: Date.now() - start,
            error: "Too many redirects or missing redirect target",
          };
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      const contentType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? null;
      const contentRange = res.headers.get("content-range");
      const acceptRangesHeader = res.headers.get("accept-ranges")?.toLowerCase() ?? "";
      const acceptsRanges =
        res.status === 206 ||
        acceptRangesHeader.includes("bytes") ||
        Boolean(contentRange && /^bytes\s+\d+-\d+\//i.test(contentRange));

      let contentLength: number | null = null;
      if (contentRange) {
        const totalMatch = /\/(\d+)$/.exec(contentRange);
        if (totalMatch?.[1]) contentLength = Number(totalMatch[1]);
      }
      if (contentLength === null) {
        const cl = res.headers.get("content-length");
        if (cl && /^\d+$/.test(cl)) contentLength = Number(cl);
      }

      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }

      if (res.status === 401 || res.status === 403 || res.status === 410) {
        return {
          ok: false,
          url: rawUrl,
          finalUrl: currentUrl,
          status: res.status,
          verificationStatus: "expired",
          acceptsRanges,
          contentType,
          contentLength,
          latencyMs: Date.now() - start,
          error: `CDN returned HTTP ${res.status} (expired or access denied)`,
        };
      }

      if (res.status === 404 || res.status >= 500) {
        return {
          ok: false,
          url: rawUrl,
          finalUrl: currentUrl,
          status: res.status,
          verificationStatus: "unavailable",
          acceptsRanges,
          contentType,
          contentLength,
          latencyMs: Date.now() - start,
          error: `CDN returned HTTP ${res.status}`,
        };
      }

      if (res.status !== 200 && res.status !== 206) {
        return {
          ok: false,
          url: rawUrl,
          finalUrl: currentUrl,
          status: res.status,
          verificationStatus: "unavailable",
          acceptsRanges,
          contentType,
          contentLength,
          latencyMs: Date.now() - start,
          error: `Unexpected HTTP status ${res.status}`,
        };
      }

      // Reject HTML/XML error pages disguised as 200 OK
      const isHtmlOrXml =
        contentType !== null &&
        (contentType.includes("text/html") ||
          contentType.includes("application/xml") ||
          contentType.includes("text/xml"));
      if (isHtmlOrXml) {
        return {
          ok: false,
          url: rawUrl,
          finalUrl: currentUrl,
          status: res.status,
          verificationStatus: "invalid",
          acceptsRanges,
          contentType,
          contentLength,
          latencyMs: Date.now() - start,
          error: `Expected video/HLS stream but CDN returned ${contentType}`,
        };
      }

      return {
        ok: true,
        url: rawUrl,
        finalUrl: currentUrl,
        status: res.status,
        verificationStatus: "valid",
        acceptsRanges,
        contentType,
        contentLength,
        latencyMs: Date.now() - start,
        error: null,
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network verification failed";
    return {
      ok: false,
      url: rawUrl,
      finalUrl: currentUrl,
      status: null,
      verificationStatus: "unavailable",
      acceptsRanges: false,
      contentType: null,
      contentLength: null,
      latencyMs: Date.now() - start,
      error: msg.slice(0, 180),
    };
  }

  return {
    ok: false,
    url: rawUrl,
    finalUrl: currentUrl,
    status: null,
    verificationStatus: "unavailable",
    acceptsRanges: false,
    contentType: null,
    contentLength: null,
    latencyMs: Date.now() - start,
    error: "Verification did not complete",
  };
}

/**
 * Fetches all existing movies & their media_sources in safe chunks (works with both
 * real Supabase Postgres and the local fallback client).
 */
async function loadExistingMoviesWithSources(): Promise<
  Array<{
    id: string;
    slug: string;
    title: string;
    vj_name: string;
    munowatch_id: string | null;
    external_movie_id?: string | null;
    playback_url?: string | null;
    playback_url_status?: string | null;
    playback_url_verified_at?: string | null;
    sourceId: string | null;
    sourceVideoUrl: string | null;
    sourcePlaybackUrl: string | null;
    sourceUrlStatus: string | null;
  }>
> {
  const { data: moviesData, error: moviesErr } = await supabaseAdmin
    .from("movies")
    .select("*")
    .order("created_at", { ascending: false });

  if (moviesErr || !Array.isArray(moviesData)) return [];

  const { data: sourcesData } = await supabaseAdmin.from("media_sources").select("*");
  const sourceByMovieId = new Map<
    string,
    {
      id: string;
      video_url: string | null;
      playback_url?: string | null;
      url_status?: string | null;
    }
  >();

  if (Array.isArray(sourcesData)) {
    for (const src of sourcesData) {
      if (src.movie_id) {
        sourceByMovieId.set(src.movie_id, src as typeof sourceByMovieId extends Map<string, infer V> ? V : never);
      }
    }
  }

  return moviesData.map((m) => {
    const raw = m as Record<string, unknown>;
    const src = sourceByMovieId.get(m.id);
    return {
      id: m.id,
      slug: m.slug,
      title: m.title,
      vj_name: typeof raw["vj_name"] === "string" ? raw["vj_name"] : "",
      munowatch_id: m.munowatch_id ?? null,
      external_movie_id: typeof raw["external_movie_id"] === "string" ? raw["external_movie_id"] : null,
      playback_url: typeof raw["playback_url"] === "string" ? raw["playback_url"] : null,
      playback_url_status:
        typeof raw["playback_url_status"] === "string" ? raw["playback_url_status"] : null,
      playback_url_verified_at:
        typeof raw["playback_url_verified_at"] === "string" ? raw["playback_url_verified_at"] : null,
      sourceId: src?.id ?? null,
      sourceVideoUrl: src?.video_url ?? null,
      sourcePlaybackUrl: src?.playback_url ?? null,
      sourceUrlStatus: src?.url_status ?? null,
    };
  });
}

/**
 * Parses and imports a movieslinks.txt payload into the existing database using stable movie IDs.
 * - Preserves all existing movie metadata and relationships (never deletes or duplicates movies).
 * - Never overwrites a valid existing URL unless forceOverwrite is explicitly passed after verification.
 * - Records audit metrics, title mismatches, duplicates, and import history.
 */
export async function importMoviesLinksDatabase(params: {
  rawText: string;
  filename: string;
  triggeredBy?: string | null;
  triggeredByEmail?: string;
  dryRun?: boolean;
  forceOverwrite?: boolean;
}): Promise<StreamingImportRunSummary> {
  const startedAt = new Date().toISOString();
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED) {
    throw new Error("Direct-link movie imports are disabled while movie APIs are disconnected.");
  }
  const parsed = parseMoviesLinksText(params.rawText);

  // Merge non-destructively into server runtime index
  if (!params.dryRun) {
    for (const rec of parsed.records) {
      const existing = runtimeMergedRecords.get(rec.externalMovieId);
      if (!existing) {
        runtimeMergedRecords.set(rec.externalMovieId, { ...rec, alternativeUrls: [...rec.alternativeUrls] });
      } else {
        const decision = decideUrlUpdate({
          existingUrl: existing.playbackUrl,
          incomingUrl: rec.playbackUrl,
          forceOverwrite: params.forceOverwrite,
        });
        if (decision.action === "update" && rec.playbackUrl) {
          existing.playbackUrl = rec.playbackUrl;
          existing.rawUrl = rec.rawUrl;
          existing.urlKind = rec.urlKind;
          existing.cdnDomain = rec.cdnDomain;
          existing.isPlayableDirect = rec.isPlayableDirect;
          existing.invalidReason = rec.invalidReason;
        } else if (
          rec.playbackUrl &&
          rec.playbackUrl !== existing.playbackUrl &&
          !existing.alternativeUrls.includes(rec.playbackUrl)
        ) {
          existing.alternativeUrls.push(rec.playbackUrl);
        }
      }
    }
    runtimeCatalogVersion++;
  }

  const existingMovies = await loadExistingMoviesWithSources();
  const moviesByStableId = new Map<string, (typeof existingMovies)[number]>();
  for (const m of existingMovies) {
    const stableId = extractStableExternalMovieId(m);
    if (stableId && !moviesByStableId.has(stableId)) {
      moviesByStableId.set(stableId, m);
    }
  }

  let matchedCount = 0;
  let updatedCount = 0;
  let skippedVerifiedCount = 0;
  const mismatchSamples: StreamingTitleMismatchItem[] = [];
  const errorLogs: Array<{ lineNumber?: number; externalMovieId?: string; reason: string; raw?: string }> = [];

  for (const malformed of parsed.malformedLines.slice(0, 100)) {
    errorLogs.push({
      lineNumber: malformed.lineNumber,
      reason: malformed.reason,
      raw: malformed.raw,
    });
  }

  let hasMoviePlaybackColumns = true;

  for (const rec of parsed.records) {
    const movie = moviesByStableId.get(rec.externalMovieId);
    if (!movie) continue;

    matchedCount++;

    const mismatchCheck = detectTitleMismatch(movie.title, rec.title);
    const vjConflict = hasConflictingVj(movie.vj_name, rec.vjName);
    const recordIntegrity = assessDirectRecordIntegrity(rec);
    if (mismatchCheck.mismatch || vjConflict || !recordIntegrity.ok) {
      if (mismatchSamples.length < 100) {
        mismatchSamples.push({
          externalMovieId: rec.externalMovieId,
          movieId: movie.id,
          dbTitle: movie.title,
          fileTitle: rec.title,
          similarity: mismatchCheck.similarity,
          playbackUrl: rec.playbackUrl,
        });
      }
      if (errorLogs.length < 200) {
        errorLogs.push({
          lineNumber: rec.lineNumber,
          externalMovieId: rec.externalMovieId,
          reason: !recordIntegrity.ok
            ? `Skipped corrupted record: ${recordIntegrity.reason}`
            : vjConflict
              ? `Skipped conflicting VJ ("${movie.vj_name}" vs "${rec.vjName}") to prevent cross-movie mixup`
              : `Skipped mismatched title ("${movie.title}" vs "${rec.title}") to prevent cross-movie mixup`,
        });
      }
      // CRITICAL: Never write Movie B's playback URL onto Movie A's DB row when IDs collide across namespaces
      continue;
    }

    const existingUrl = movie.playback_url || movie.sourcePlaybackUrl || movie.sourceVideoUrl;
    const existingStatus = movie.playback_url_status || movie.sourceUrlStatus;
    const decision = decideUrlUpdate({
      existingUrl,
      existingStatus,
      existingVerifiedAt: movie.playback_url_verified_at,
      incomingUrl: rec.playbackUrl,
      forceOverwrite: params.forceOverwrite,
    });

    if (decision.action === "keep_existing") {
      skippedVerifiedCount++;
      continue;
    }

    if (decision.action === "skip_invalid_incoming") {
      if (errorLogs.length < 200) {
        errorLogs.push({
          lineNumber: rec.lineNumber,
          externalMovieId: rec.externalMovieId,
          reason: `${rec.urlKind}: ${decision.reason}`,
        });
      }
      continue;
    }

    if (params.dryRun) {
      updatedCount++;
      continue;
    }

    // 1. Update movies.playback_url (gracefully skip if migration hasn't been applied on remote Supabase yet)
    if (hasMoviePlaybackColumns) {
      const { error: movieUpdateErr } = await supabaseAdmin
        .from("movies")
        .update({
          external_movie_id: rec.externalMovieId,
          playback_url: rec.playbackUrl,
          playback_provider: rec.urlKind,
          playback_fallback_urls: rec.alternativeUrls,
          playback_url_status: "unverified",
          playback_cdn_domain: rec.cdnDomain,
          updated_at: new Date().toISOString(),
        })
        .eq("id", movie.id);

      if (movieUpdateErr) {
        if (isMissingSchemaError(movieUpdateErr)) {
          hasMoviePlaybackColumns = false;
        } else if (errorLogs.length < 200) {
          errorLogs.push({
            externalMovieId: rec.externalMovieId,
            reason: `movies update failed: ${movieUpdateErr.message}`,
          });
        }
      }
    }

    // 2. Store in existing media_sources.video_url (preserving subtitle_url, bunny_video_id, yocinema_movie_id, etc.)
    const nowIso = new Date().toISOString();
    if (movie.sourceId) {
      const { error: srcErr } = await supabaseAdmin
        .from("media_sources")
        .update({
          video_url: rec.playbackUrl,
          munowatch_movie_id: rec.externalMovieId,
          updated_at: nowIso,
        })
        .eq("id", movie.sourceId);

      if (srcErr && errorLogs.length < 200) {
        errorLogs.push({
          externalMovieId: rec.externalMovieId,
          reason: `media_sources update failed: ${srcErr.message}`,
        });
        continue;
      }
    } else {
      const { error: insErr } = await supabaseAdmin.from("media_sources").insert({
        movie_id: movie.id,
        video_url: rec.playbackUrl,
        munowatch_movie_id: rec.externalMovieId,
      });

      if (insErr && errorLogs.length < 200) {
        errorLogs.push({
          externalMovieId: rec.externalMovieId,
          reason: `media_sources insert failed: ${insErr.message}`,
        });
        continue;
      }
    }

    updatedCount++;
  }

  const finishedAt = new Date().toISOString();
  const runSummary: StreamingImportRunSummary = {
    id: crypto.randomUUID(),
    filename: params.filename.slice(0, 160),
    triggeredBy: params.triggeredBy ?? null,
    triggeredByEmail: params.triggeredByEmail ?? "",
    status: params.dryRun ? "dry_run" : "completed",
    totalLines: parsed.totalLines,
    parsedRecords: parsed.parsedRecords,
    uniqueRecords: parsed.uniqueRecords,
    matchedCount,
    updatedCount,
    skippedVerifiedCount,
    duplicateCount: parsed.duplicateIdCount,
    duplicateUrlCount: parsed.duplicateUrlCount,
    missingUrlCount: parsed.missingUrlCount,
    previewUrlCount: parsed.previewPageCount,
    invalidUrlCount: parsed.invalidUrlCount,
    titleMismatchCount: mismatchSamples.length,
    malformedLineCount: parsed.malformedLineCount,
    domainDistribution: parsed.domainDistribution.slice(0, 30),
    errorLogs: errorLogs.slice(0, 150),
    mismatchSamples: mismatchSamples.slice(0, 50),
    duplicateSamples: parsed.duplicates.slice(0, 50),
    createdAt: startedAt,
    finishedAt,
  };

  runtimeImportRuns.unshift(runSummary);
  if (runtimeImportRuns.length > 50) runtimeImportRuns.length = 50;

  // Best-effort persist import run to Supabase streaming_import_runs
  try {
    await supabaseAdmin.from("streaming_import_runs").insert({
      id: runSummary.id,
      filename: runSummary.filename,
      triggered_by: runSummary.triggeredBy,
      triggered_by_email: runSummary.triggeredByEmail,
      status: runSummary.status,
      total_lines: runSummary.totalLines,
      parsed_records: runSummary.parsedRecords,
      matched_count: runSummary.matchedCount,
      updated_count: runSummary.updatedCount,
      skipped_verified_count: runSummary.skippedVerifiedCount,
      duplicate_count: runSummary.duplicateCount,
      missing_url_count: runSummary.missingUrlCount,
      preview_url_count: runSummary.previewUrlCount,
      invalid_url_count: runSummary.invalidUrlCount,
      title_mismatch_count: runSummary.titleMismatchCount,
      domain_distribution: runSummary.domainDistribution,
      error_logs: runSummary.errorLogs,
      mismatch_samples: runSummary.mismatchSamples,
      duplicate_samples: runSummary.duplicateSamples,
      created_at: runSummary.createdAt,
      finished_at: runSummary.finishedAt,
    });
  } catch {
    // Migration pending or local fallback; runtimeImportRuns still serves the history
  }

  if (!params.dryRun && updatedCount > 0) {
    invalidateCatalogCache();
  }

  return runSummary;
}

/**
 * Manually corrects a movie's direct CDN playback URL (with strict URL validation and optional live verification).
 */
export async function correctMoviePlaybackUrlServer(params: {
  movieId?: string | null;
  externalMovieId?: string | null;
  newUrl: string;
  verifyFirst?: boolean | undefined;
}): Promise<{
  ok: boolean;
  message: string;
  verification?: StreamUrlVerificationResult | undefined;
  playbackUrl?: string | undefined;
  cdnDomain?: string | null | undefined;
}> {
  const classified = classifyStreamingUrl(params.newUrl);
  if (!classified.isPlayableDirect || !classified.normalizedUrl) {
    return {
      ok: false,
      message:
        classified.reason ??
        "URL rejected: must be a valid direct HTTPS MP4, HLS (.m3u8), or supported CDN stream URL.",
    };
  }

  let verification: StreamUrlVerificationResult | undefined;
  if (params.verifyFirst) {
    verification = await verifyStreamUrlServer(classified.normalizedUrl);
    if (!verification.ok) {
      return {
        ok: false,
        message: `Live CDN verification failed: ${verification.error ?? verification.verificationStatus}`,
        verification,
      };
    }
  }

  const nowIso = new Date().toISOString();
  const extId = params.externalMovieId?.trim() || null;
  if (extId) {
    runtimeManualOverrides.set(extId, {
      playbackUrl: classified.normalizedUrl,
      urlKind: classified.kind,
      cdnDomain: classified.cdnDomain,
      updatedAt: nowIso,
    });
    runtimeCatalogVersion++;
    if (verification) {
      runtimeVerificationCache.set(extId, {
        verificationStatus: verification.verificationStatus,
        httpStatus: verification.status,
        acceptsRanges: verification.acceptsRanges,
        contentType: verification.contentType,
        lastVerifiedAt: nowIso,
        lastError: verification.error,
      });
    }
  }

  let targetMovieId = params.movieId?.trim() || null;
  if (!targetMovieId && extId) {
    const existingMovies = await loadExistingMoviesWithSources();
    const matched = existingMovies.find((m) => extractStableExternalMovieId(m) === extId);
    targetMovieId = matched?.id ?? null;
  }

  if (targetMovieId) {
    // Update media_sources.video_url
    const { data: existingSrc } = await supabaseAdmin
      .from("media_sources")
      .select("id")
      .eq("movie_id", targetMovieId)
      .maybeSingle();

    if (existingSrc?.id) {
      await supabaseAdmin
        .from("media_sources")
        .update({
          video_url: classified.normalizedUrl,
          ...(extId ? { munowatch_movie_id: extId } : {}),
          updated_at: nowIso,
        })
        .eq("id", existingSrc.id);
    } else {
      await supabaseAdmin.from("media_sources").insert({
        movie_id: targetMovieId,
        video_url: classified.normalizedUrl,
        ...(extId ? { munowatch_movie_id: extId } : {}),
      });
    }

    // Best-effort update movies.playback_url columns
    await supabaseAdmin
      .from("movies")
      .update({
        playback_url: classified.normalizedUrl,
        playback_provider: classified.kind,
        playback_cdn_domain: classified.cdnDomain,
        playback_url_status: verification?.ok ? "valid" : "unverified",
        playback_url_verified_at: verification?.ok ? nowIso : null,
        playback_url_last_error: null,
        updated_at: nowIso,
      })
      .eq("id", targetMovieId);

    invalidateCatalogCache();
  }

  return {
    ok: true,
    message: targetMovieId
      ? "Playback URL updated in movie database and CDN index."
      : "Playback URL updated in direct CDN index (will apply when matching movie is linked).",
    verification,
    playbackUrl: classified.normalizedUrl,
    cdnDomain: classified.cdnDomain,
  };
}

/**
 * Records a playback failure report submitted by the web VideoPlayer or Android app.
 */
export async function recordPlaybackFailureServer(input: {
  movieId?: string | null | undefined;
  episodeId?: string | null | undefined;
  externalMovieId?: string | null | undefined;
  title?: string | undefined;
  playbackUrl: string;
  provider?: string | undefined;
  errorCode: string;
  errorMessage?: string | undefined;
  httpStatus?: number | null | undefined;
  networkType?: string | undefined;
  platform?: "web" | "mobile_web" | "android" | undefined;
  positionSeconds?: number | undefined;
  userId?: string | null | undefined;
}): Promise<PlaybackFailureReportRow> {
  const safeUrl = input.playbackUrl.trim().slice(0, 1000);
  let cdnDomain: string | null = null;
  try {
    cdnDomain = new URL(safeUrl).hostname.toLowerCase();
  } catch {
    cdnDomain = null;
  }

  const row: PlaybackFailureReportRow = {
    id: crypto.randomUUID(),
    movieId: input.movieId ?? null,
    episodeId: input.episodeId ?? null,
    externalMovieId: input.externalMovieId ?? null,
    title: (input.title ?? "").slice(0, 200),
    playbackUrl: safeUrl,
    cdnDomain,
    provider: (input.provider ?? "direct").slice(0, 40),
    errorCode: input.errorCode.slice(0, 64),
    errorMessage: (input.errorMessage ?? "").slice(0, 300),
    httpStatus: typeof input.httpStatus === "number" ? input.httpStatus : null,
    networkType: (input.networkType ?? "unknown").slice(0, 32),
    platform: input.platform ?? "web",
    positionSeconds: Math.max(0, Math.floor(input.positionSeconds ?? 0)),
    userId: input.userId ?? null,
    resolved: false,
    createdAt: new Date().toISOString(),
  };

  runtimeFailureReports.unshift(row);
  if (runtimeFailureReports.length > 250) runtimeFailureReports.length = 250;

  if (
    row.externalMovieId &&
    (row.errorCode.includes("expired") || row.httpStatus === 403 || row.httpStatus === 410) &&
    wasRecentlyIssuedExternalPlayback(row.userId, row.externalMovieId)
  ) {
    setBoundedVerificationCache(row.externalMovieId, {
      verificationStatus: "expired",
      httpStatus: row.httpStatus,
      acceptsRanges: null,
      contentType: null,
      lastVerifiedAt: row.createdAt,
      lastError: row.errorMessage || row.errorCode,
    });
  }

  try {
    await supabaseAdmin.from("playback_failure_reports").insert({
      id: row.id,
      movie_id: row.movieId,
      episode_id: row.episodeId,
      external_movie_id: row.externalMovieId,
      title: row.title,
      playback_url: row.playbackUrl,
      cdn_domain: row.cdnDomain,
      provider: row.provider,
      error_code: row.errorCode,
      error_message: row.errorMessage,
      http_status: row.httpStatus,
      network_type: row.networkType,
      platform: row.platform,
      position_seconds: row.positionSeconds,
      user_id: row.userId,
      resolved: false,
      created_at: row.createdAt,
    });
  } catch {
    // Graceful degradation when migration has not yet been applied
  }

  return row;
}

export async function markPlaybackFailureResolvedServer(failureId: string): Promise<void> {
  const local = runtimeFailureReports.find((r) => r.id === failureId);
  if (local) local.resolved = true;
  try {
    await supabaseAdmin
      .from("playback_failure_reports")
      .update({ resolved: true })
      .eq("id", failureId);
  } catch {
    // ignore if table not migrated yet
  }
}

export function recordVerificationOutcomeInCache(
  externalMovieId: string,
  result: StreamUrlVerificationResult,
): void {
  runtimeVerificationCache.set(externalMovieId, {
    verificationStatus: result.verificationStatus,
    httpStatus: result.status,
    acceptsRanges: result.acceptsRanges,
    contentType: result.contentType,
    lastVerifiedAt: new Date().toISOString(),
    lastError: result.error,
  });
}

/**
 * Builds the comprehensive Admin Direct CDN Streaming Dashboard dataset:
 * overview metrics, CDN domain distribution, searchable/filterable link audit rows,
 * duplicate URLs, playback failure reports, and import history.
 */
export async function getStreamingDashboardDataServer(params: {
  filter?:
    | "all"
    | "valid"
    | "missing"
    | "preview_only"
    | "invalid"
    | "duplicate"
    | "mismatch"
    | "matched"
    | undefined;
  domain?: string | undefined;
  search?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}): Promise<{
  overview: {
    totalImportedLinks: number;
    validDirectLinks: number;
    directMp4Links: number;
    hlsLinks: number;
    storageshareLinks: number;
    firebaseStorageLinks: number;
    supportedMediaLinks: number;
    missingUrls: number;
    previewPageUrls: number;
    invalidUrls: number;
    duplicateIds: number;
    duplicateUrls: number;
    malformedLines: number;
    matchedCatalogMovies: number;
    titleMismatches: number;
    openFailureReports: number;
    suppliedFilePath: string;
  };
  domainDistribution: DomainDistributionEntry[];
  items: StreamingAuditItem[];
  totalFiltered: number;
  page: number;
  pageSize: number;
  duplicateUrls: DuplicateUrlEntry[];
  failureReports: PlaybackFailureReportRow[];
  importRuns: StreamingImportRunSummary[];
}> {
  const supplied = loadSuppliedMoviesLinksIndex();
  const existingMovies = await loadExistingMoviesWithSources();
  const movieByExternalId = new Map<string, (typeof existingMovies)[number]>();
  for (const m of existingMovies) {
    const extId = extractStableExternalMovieId(m);
    if (extId) movieByExternalId.set(extId, m);
  }

  // Combine supplied records with any newly imported runtime records (deduplicated by externalMovieId)
  const combinedMap = new Map<string, ParsedMovieLinkRecord>();
  for (const rec of supplied.records) {
    combinedMap.set(rec.externalMovieId, rec);
  }
  for (const [id, rec] of runtimeMergedRecords.entries()) {
    combinedMap.set(id, rec);
  }

  const allRecords = Array.from(combinedMap.values());
  let matchedCatalogMovies = 0;
  let titleMismatches = 0;

  const filterMode = params.filter ?? "all";
  const domainFilter = (params.domain ?? "").trim().toLowerCase();
  const q = (params.search ?? "").trim().toLowerCase();
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const pageSize = Math.max(10, Math.min(100, Math.floor(params.pageSize ?? 25)));

  const filtered: StreamingAuditItem[] = [];

  for (const rec of allRecords) {
    const matchedMovie = movieByExternalId.get(rec.externalMovieId) ?? null;
    if (matchedMovie) matchedCatalogMovies++;
    const mismatch = matchedMovie
      ? detectTitleMismatch(matchedMovie.title, rec.title).mismatch
      : false;
    if (mismatch) titleMismatches++;

    const manual = runtimeManualOverrides.get(rec.externalMovieId);
    const verified = runtimeVerificationCache.get(rec.externalMovieId);

    const effectivePlaybackUrl = manual?.playbackUrl ?? rec.playbackUrl;
    const effectiveUrlKind = manual?.urlKind ?? rec.urlKind;
    const effectiveDomain = manual?.cdnDomain ?? rec.cdnDomain;
    const effectivePlayable = manual ? true : rec.isPlayableDirect;

    if (domainFilter && (effectiveDomain ?? "").toLowerCase() !== domainFilter) continue;

    if (filterMode === "valid" && !effectivePlayable) continue;
    if (filterMode === "missing" && effectiveUrlKind !== "missing") continue;
    if (filterMode === "preview_only" && effectiveUrlKind !== "preview_only") continue;
    if (filterMode === "invalid" && effectiveUrlKind !== "invalid") continue;
    if (filterMode === "duplicate" && !rec.isDuplicateId) continue;
    if (filterMode === "mismatch" && !mismatch) continue;
    if (filterMode === "matched" && !matchedMovie) continue;

    if (q) {
      const hay = `${rec.externalMovieId} ${rec.title} ${matchedMovie?.title ?? ""} ${rec.vjName} ${effectiveDomain ?? ""} ${effectivePlaybackUrl ?? ""}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const verificationStatus: StreamingVerificationStatus =
      verified?.verificationStatus ??
      (effectiveUrlKind === "missing"
        ? "missing"
        : effectiveUrlKind === "preview_only"
          ? "preview_only"
          : effectiveUrlKind === "invalid"
            ? "invalid"
            : "unverified");

    filtered.push({
      externalMovieId: rec.externalMovieId,
      movieId: matchedMovie?.id ?? null,
      movieSlug: matchedMovie?.slug ?? null,
      fileTitle: rec.title,
      dbTitle: matchedMovie?.title ?? null,
      vjName: rec.vjName,
      category: rec.category,
      rawUrl: manual?.playbackUrl ?? rec.rawUrl,
      playbackUrl: effectivePlaybackUrl,
      alternativeUrls: rec.alternativeUrls,
      urlKind: effectiveUrlKind,
      cdnDomain: effectiveDomain,
      verificationStatus,
      httpStatus: verified?.httpStatus ?? null,
      acceptsRanges: verified?.acceptsRanges ?? null,
      contentType: verified?.contentType ?? null,
      lastVerifiedAt: verified?.lastVerifiedAt ?? null,
      lastError: verified?.lastError ?? rec.invalidReason,
      isDuplicate: rec.isDuplicateId,
      titleMismatch: mismatch,
      sourceFile: SUPPLIED_MOVIESLINKS_FILENAME,
    });
  }

  const startIdx = (page - 1) * pageSize;
  const pageItems = filtered.slice(startIdx, startIdx + pageSize);

  // Merge DB failure reports + in-memory reports
  const failureReports: PlaybackFailureReportRow[] = [...runtimeFailureReports];
  try {
    const { data: dbFailures } = await supabaseAdmin
      .from("playback_failure_reports")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (Array.isArray(dbFailures) && dbFailures.length > 0) {
      const seen = new Set(failureReports.map((f) => f.id));
      for (const f of dbFailures) {
        if (seen.has(f.id)) continue;
        failureReports.push({
          id: f.id,
          movieId: f.movie_id,
          episodeId: f.episode_id,
          externalMovieId: f.external_movie_id,
          title: f.title,
          playbackUrl: f.playback_url,
          cdnDomain: f.cdn_domain,
          provider: f.provider,
          errorCode: f.error_code,
          errorMessage: f.error_message,
          httpStatus: f.http_status,
          networkType: f.network_type,
          platform: f.platform,
          positionSeconds: f.position_seconds,
          userId: f.user_id,
          resolved: f.resolved,
          createdAt: f.created_at,
        });
      }
      failureReports.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
  } catch {
    // Migration pending — runtimeFailureReports already populated
  }

  // Merge DB import runs + in-memory runs
  const importRuns: StreamingImportRunSummary[] = [...runtimeImportRuns];
  try {
    const { data: dbRuns } = await supabaseAdmin
      .from("streaming_import_runs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(25);
    if (Array.isArray(dbRuns) && dbRuns.length > 0) {
      const seen = new Set(importRuns.map((r) => r.id));
      for (const r of dbRuns) {
        if (seen.has(r.id)) continue;
        importRuns.push({
          id: r.id,
          filename: r.filename,
          triggeredBy: r.triggered_by,
          triggeredByEmail: r.triggered_by_email,
          status: (r.status as StreamingImportRunSummary["status"]) || "completed",
          totalLines: r.total_lines,
          parsedRecords: r.parsed_records,
          uniqueRecords: r.parsed_records,
          matchedCount: r.matched_count,
          updatedCount: r.updated_count,
          skippedVerifiedCount: r.skipped_verified_count,
          duplicateCount: r.duplicate_count,
          duplicateUrlCount: 0,
          missingUrlCount: r.missing_url_count,
          previewUrlCount: r.preview_url_count,
          invalidUrlCount: r.invalid_url_count,
          titleMismatchCount: r.title_mismatch_count,
          malformedLineCount: Array.isArray(r.error_logs) ? r.error_logs.length : 0,
          domainDistribution: Array.isArray(r.domain_distribution)
            ? (r.domain_distribution as DomainDistributionEntry[])
            : [],
          errorLogs: Array.isArray(r.error_logs)
            ? (r.error_logs as StreamingImportRunSummary["errorLogs"])
            : [],
          mismatchSamples: Array.isArray(r.mismatch_samples)
            ? (r.mismatch_samples as StreamingTitleMismatchItem[])
            : [],
          duplicateSamples: Array.isArray(r.duplicate_samples)
            ? (r.duplicate_samples as DuplicateRecordEntry[])
            : [],
          createdAt: r.created_at,
          finishedAt: r.finished_at ?? r.created_at,
        });
      }
      importRuns.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
  } catch {
    // Migration pending — runtimeImportRuns already populated
  }

  return {
    overview: {
      totalImportedLinks: allRecords.length,
      validDirectLinks: supplied.validDirectCount,
      directMp4Links: supplied.directMp4Count,
      hlsLinks: supplied.hlsCount,
      storageshareLinks: supplied.storageshareCount,
      firebaseStorageLinks: supplied.firebaseStorageCount,
      supportedMediaLinks: supplied.supportedMediaCount,
      missingUrls: supplied.missingUrlCount,
      previewPageUrls: supplied.previewPageCount,
      invalidUrls: supplied.invalidUrlCount,
      duplicateIds: supplied.duplicateIdCount,
      duplicateUrls: supplied.duplicateUrlCount,
      malformedLines: supplied.malformedLineCount,
      matchedCatalogMovies,
      titleMismatches,
      openFailureReports: failureReports.filter((f) => !f.resolved).length,
      suppliedFilePath: `/assets/aistudio/${SUPPLIED_MOVIESLINKS_FILENAME}`,
    },
    domainDistribution: supplied.domainDistribution.slice(0, 25),
    items: pageItems,
    totalFiltered: filtered.length,
    page,
    pageSize,
    duplicateUrls: supplied.duplicateUrls.slice(0, 50),
    failureReports: failureReports.slice(0, 50),
    importRuns: importRuns.slice(0, 25),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves and authorizes direct CDN playback for a movie (by UUID, slug, or stable external ID).
 * Enforces:
 * - Authenticated user (caller must pass verified userId)
 * - Active subscription or remaining 2-minute free preview allowance
 * - Direct CDN URL priority without proxying video bytes through Vercel/Express
 * - Expiring signed URLs for Bunny Stream & Supabase Storage
 * - Zero secret/credential exposure
 */
export async function authorizeMoviePlaybackServer(params: {
  movieIdentifier: string;
  userId: string;
}): Promise<AuthorizedPlaybackResult> {
  if (EXTERNAL_MOVIE_APIS_DISCONNECTED || HIDE_ALL_PUBLIC_CATALOG) {
    return {
      ok: false,
      status: 410,
      reason: "not-found",
      message: "Movie streaming APIs are disconnected.",
    };
  }
  const startedAt = Date.now();
  const idOrSlug = params.movieIdentifier.trim();
  if (!idOrSlug || idOrSlug.length > 160) {
    return {
      ok: false,
      status: 400,
      reason: "not-found",
      message: "Invalid movie identifier.",
    };
  }

  // 1. Check subscription & preview allowance in parallel with movie lookup
  const [verification, previewRemaining] = await Promise.all([
    verifyActiveSubscription(supabaseAdmin, params.userId),
    getRemainingPreviewSeconds(supabaseAdmin, params.userId),
  ]);

  const premium = verification.hasUnlimitedAccess;
  const isAdmin = verification.reason === "admin";

  if (!premium && verification.reason === "promo-expired") {
    return {
      ok: false,
      status: 403,
      reason: "promo-expired",
      previewRemaining: 0,
      message:
        "Your promotional access has expired. Subscribe to continue watching movies on MovieStream.",
    };
  }

  if (!premium && (previewRemaining ?? 0) <= 0) {
    return {
      ok: false,
      status: 403,
      reason: "preview-used",
      previewRemaining: 0,
      message:
        "Your 30-minute free preview has ended. Subscribe to unlock full unlimited playback.",
    };
  }

  // Server-side enforcement: charge elapsed preview time since last issued stream/ticket
  // and stamp a new active timestamp so clients that omit heartbeats still burn allowance.
  const effectivePreviewRemaining = premium
    ? null
    : await recordPreviewStreamIssued(supabaseAdmin, params.userId);
  if (!premium && (effectivePreviewRemaining ?? 0) <= 0) {
    return {
      ok: false,
      status: 403,
      reason: "preview-used",
      previewRemaining: 0,
      message:
        "Your 30-minute free preview has ended. Subscribe to unlock full unlimited playback.",
    };
  }

  // 2. Locate movie record & media_sources using shared coalesced cache (prevents duplicate DB reads under concurrency)
  let movieRow: Record<string, unknown> | null = null;
  let cachedMediaSource: Awaited<ReturnType<typeof loadCachedMovieStreamBundleById>>["mediaSource"] = null;
  if (UUID_RE.test(idOrSlug)) {
    const bundle = await loadCachedMovieStreamBundleById(idOrSlug);
    movieRow = bundle.movie as Record<string, unknown> | null;
    cachedMediaSource = bundle.mediaSource;
  } else {
    const bundle = await loadCachedMovieStreamBundleBySlug(idOrSlug);
    movieRow = bundle.movie as Record<string, unknown> | null;
    cachedMediaSource = bundle.mediaSource;

    if (!movieRow && /^[a-zA-Z0-9_-]{1,64}$/.test(idOrSlug)) {
      const byMw = await supabaseAdmin
        .from("movies")
        .select("*")
        .eq("munowatch_id", idOrSlug)
        .maybeSingle();
      movieRow = byMw.data as Record<string, unknown> | null;
    }
  }

  // Support direct lookup against the imported movieslinks.txt index by deterministic UUID, slug, or external ID
  if (!movieRow) {
    const directHit = lookupDirectCdnMovieByIdOrSlug(idOrSlug);
    if (directHit) {
      if (!isAdmin) {
        try {
          const { getUnpublishedMoviesSnapshot, isLiveMovieUnpublished } = await import(
            "./unpublished-movies.server"
          );
          const unpublishedSnap = await getUnpublishedMoviesSnapshot();
          if (
            isLiveMovieUnpublished(
              { munowatch_id: directHit.record.externalMovieId, slug: directHit.movie.slug },
              unpublishedSnap,
            )
          ) {
            return {
              ok: false,
              status: 404,
              reason: "not-found",
              message: "This title is not currently available.",
            };
          }
        } catch {
          return {
            ok: false,
            status: 503,
            reason: "provider-error",
            message: "Unable to verify title availability right now. Please try again.",
          };
        }
      }
      const format =
        directHit.record.urlKind === "hls"
          ? "hls"
          : directHit.record.urlKind === "direct_mp4" || directHit.record.urlKind === "firebase_storage"
            ? "mp4"
            : "other";
      let playbackUrl = directHit.playbackUrl;
      let fallbackUrls = directHit.fallbackUrls;
      let expiresAt: string | null = null;
      if (!premium) {
        const munoMod = await import("./munowatch.server");
        if (!munoMod.isSafeMunowatchMediaUrl(directHit.playbackUrl)) {
          return {
            ok: false,
            status: 403,
            reason: "preview-not-available",
            message: "Free preview is unavailable for this source.",
          };
        }
        const ticketTtl = Math.max(
          25,
          Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
        );
        const exp = Math.floor(Date.now() / 1000) + ticketTtl;
        const ticket = munoMod.signMunowatchTicket({
          kind: "movie",
          munowatchId: directHit.record.externalMovieId || directHit.movie.id,
          userId: params.userId,
          isFreePreview: true,
          sealedUrl: munoMod.sealMunowatchUpstreamUrl(directHit.playbackUrl),
          exp,
        });
        playbackUrl = `/api/munowatch/play?ticket=${encodeURIComponent(ticket)}`;
        fallbackUrls = [];
        expiresAt = new Date(exp * 1000).toISOString();
      }
      recordIssuedExternalPlayback(params.userId, directHit.record.externalMovieId);
      return {
        ok: true,
        movieId: directHit.movie.id,
        slug: directHit.movie.slug,
        title: directHit.movie.title,
        externalMovieId: directHit.record.externalMovieId,
        playbackUrl,
        fallbackUrls,
        format,
        provider: "direct",
        cdnDomain: directHit.cdnDomain,
        supportsRangeRequests: true,
        subtitleUrl: null,
        subtitleLabel: null,
        resumePosition: 0,
        previewRemaining: premium ? null : (effectivePreviewRemaining ?? FREE_PREVIEW_SECONDS),
        previewLimitSeconds: FREE_PREVIEW_SECONDS,
        isPremium: premium,
        expiresAt,
        resolveMs: Math.max(0, Date.now() - startedAt),
      };
    }

    return {
      ok: false,
      status: 404,
      reason: "not-found",
      message: "Movie not found.",
    };
  }

  if (
    !isAdmin &&
    (movieRow["published"] === false ||
      !isVisiblePublicCatalogRecord(movieRow as Parameters<typeof isVisiblePublicCatalogRecord>[0]))
  ) {
    return {
      ok: false,
      status: 404,
      reason: "not-found",
      message: "This title is not currently available.",
    };
  }

  const movieId = String(movieRow["id"] ?? "");
  const slug = String(movieRow["slug"] ?? "");
  const title = String(movieRow["title"] ?? "");
  const externalMovieId = extractStableExternalMovieId({
    external_movie_id:
      typeof movieRow["external_movie_id"] === "string" ? movieRow["external_movie_id"] : null,
    munowatch_id: typeof movieRow["munowatch_id"] === "string" ? movieRow["munowatch_id"] : null,
    slug,
  });

  // 3. Load media_sources (if not already satisfied from shared cache) + per-user resume position in parallel
  const [srcRes, histRes] = await Promise.all([
    cachedMediaSource
      ? Promise.resolve({ data: cachedMediaSource })
      : supabaseAdmin.from("media_sources").select("*").eq("movie_id", movieId).maybeSingle(),
    supabaseAdmin
      .from("watch_history")
      .select("position_seconds, duration_seconds")
      .eq("user_id", params.userId)
      .eq("movie_id", movieId)
      .maybeSingle(),
  ]);

  const src = srcRes.data;
  const hist = histRes.data;
  const resumePosition =
    hist &&
    typeof hist.position_seconds === "number" &&
    hist.position_seconds > 0 &&
    !(hist.duration_seconds && hist.position_seconds > hist.duration_seconds - 30)
      ? Math.floor(hist.position_seconds)
      : 0;

  // Increment view count asynchronously (non-blocking)
  void Promise.resolve(
    supabaseAdmin
      .from("movies")
      .select("view_count")
      .eq("id", movieId)
      .maybeSingle()
      .then(({ data }) => {
        if (data && typeof data.view_count === "number") {
          return supabaseAdmin
            .from("movies")
            .update({ view_count: data.view_count + 1 })
            .eq("id", movieId);
        }
        return null;
      }),
  ).catch(() => {});

  // 4. Resolve direct CDN playback URL (never proxy video bytes for direct CDN sources)
  const dbMoviePlaybackUrl =
    typeof movieRow["playback_url"] === "string" ? movieRow["playback_url"] : null;
  const dbMovieFallbacks = Array.isArray(movieRow["playback_fallback_urls"])
    ? (movieRow["playback_fallback_urls"] as unknown[]).filter(
        (u): u is string => typeof u === "string" && classifyStreamingUrl(u).isPlayableDirect,
      )
    : [];
  const srcRaw = src as Record<string, unknown> | null;
  const dbSourcePlaybackUrl =
    (typeof srcRaw?.["playback_url"] === "string" ? srcRaw["playback_url"] : null) ||
    src?.video_url ||
    null;
  const dbSourceFallbacks = Array.isArray(srcRaw?.["fallback_urls"])
    ? (srcRaw["fallback_urls"] as unknown[]).filter(
        (u): u is string => typeof u === "string" && classifyStreamingUrl(u).isPlayableDirect,
      )
    : [];

  const rawIndexMatch = lookupDirectCdnRecordByExternalId(externalMovieId);
  const movieVjName = typeof movieRow["vj_name"] === "string" ? movieRow["vj_name"] : null;
  const indexMatch =
    rawIndexMatch &&
    (!rawIndexMatch.record ||
      doesDirectRecordMatchMovie(
        {
          title,
          vj_name: movieVjName,
          external_movie_id: externalMovieId,
          slug,
        },
        rawIndexMatch.record,
      ))
      ? rawIndexMatch
      : null;

  // Collect ordered, deduplicated authorized direct CDN candidates (never randomly rotated)
  const directCandidates: string[] = [];
  const pushDirectCandidate = (candidate: string | null | undefined) => {
    if (!candidate) return;
    const c = classifyStreamingUrl(candidate);
    if (c.isPlayableDirect && c.normalizedUrl && !directCandidates.includes(c.normalizedUrl)) {
      directCandidates.push(c.normalizedUrl);
    }
  };

  pushDirectCandidate(dbMoviePlaybackUrl);
  pushDirectCandidate(dbSourcePlaybackUrl);
  pushDirectCandidate(indexMatch?.playbackUrl);
  for (const fb of dbMovieFallbacks) pushDirectCandidate(fb);
  for (const fb of dbSourceFallbacks) pushDirectCandidate(fb);
  for (const fb of indexMatch?.alternativeUrls ?? []) pushDirectCandidate(fb);

  const primaryDirect = directCandidates[0] ?? null;
  if (primaryDirect) {
    const classifiedPrimary = classifyStreamingUrl(primaryDirect);
    const format: "mp4" | "hls" | "other" =
      classifiedPrimary.kind === "hls"
        ? "hls"
        : classifiedPrimary.kind === "direct_mp4" || classifiedPrimary.kind === "firebase_storage"
          ? "mp4"
          : "other";

    let playbackUrl = primaryDirect;
    let fallbackUrls = directCandidates.slice(1);
    let expiresAt: string | null = null;
    if (!premium) {
      const munoMod = await import("./munowatch.server");
      if (!munoMod.isSafeMunowatchMediaUrl(primaryDirect)) {
        return {
          ok: false,
          status: 403,
          reason: "preview-not-available",
          message: "Free preview is unavailable for this source.",
        };
      }
      const ticketTtl = Math.max(
        25,
        Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20),
      );
      const exp = Math.floor(Date.now() / 1000) + ticketTtl;
      const ticket = munoMod.signMunowatchTicket({
        kind: "movie",
        munowatchId: externalMovieId || movieId,
        userId: params.userId,
        isFreePreview: true,
        sealedUrl: munoMod.sealMunowatchUpstreamUrl(primaryDirect),
        exp,
      });
      playbackUrl = `/api/munowatch/play?ticket=${encodeURIComponent(ticket)}`;
      fallbackUrls = [];
      expiresAt = new Date(exp * 1000).toISOString();
    }

    recordIssuedExternalPlayback(params.userId, externalMovieId);
    return {
      ok: true,
      movieId,
      slug,
      title,
      externalMovieId,
      playbackUrl,
      fallbackUrls,
      format,
      provider: "direct",
      cdnDomain: classifiedPrimary.cdnDomain,
      supportsRangeRequests: true,
      subtitleUrl: src?.subtitle_url ?? null,
      subtitleLabel: src?.subtitle_label ?? null,
      resumePosition,
      previewRemaining: premium ? null : (effectivePreviewRemaining ?? FREE_PREVIEW_SECONDS),
      previewLimitSeconds: FREE_PREVIEW_SECONDS,
      isPremium: premium,
      expiresAt,
      resolveMs: Math.max(0, Date.now() - startedAt),
    };
  }

  // 5. Bunny Stream (signed expiring URL when BUNNY_STREAM_TOKEN_AUTH_KEY is configured)
  const {
    buildBunnyEmbedPlaybackUrl,
    buildBunnySignedCdnUrl,
    getBunnyServerConfig,
    resolveBunnySourceFromMediaRow,
  } = await import("./bunny-stream.server");
  const bunnyCfg = getBunnyServerConfig();
  const bunnyRef = resolveBunnySourceFromMediaRow(
    src,
    bunnyCfg.defaultLibraryId ?? undefined,
    bunnyCfg.cdnHostname ?? undefined,
  );

  if (bunnyRef) {
    const ttlSeconds = premium
      ? PAID_SIGNED_URL_TTL_SECONDS
      : Math.max(30, Math.min(FREE_PREVIEW_SECONDS + 20, (previewRemaining ?? FREE_PREVIEW_SECONDS) + 20));
    const expiresUnixSec = Math.floor(Date.now() / 1000) + ttlSeconds;
    const embedUrl = buildBunnyEmbedPlaybackUrl({
      libraryId: bunnyRef.libraryId,
      videoId: bunnyRef.videoId,
      tokenAuthKey: bunnyCfg.tokenAuthKey,
      expiresUnixSec,
      resumeSeconds: resumePosition,
      autoplay: true,
      preload: false,
      responsive: true,
    });
    const signedHls = bunnyCfg.cdnHostname
      ? buildBunnySignedCdnUrl({
          cdnHostname: bunnyCfg.cdnHostname,
          videoId: bunnyRef.videoId,
          fileName: "playlist.m3u8",
          tokenAuthKey: bunnyCfg.tokenAuthKey,
          expiresUnixSec,
        })
      : null;

    return {
      ok: true,
      movieId,
      slug,
      title,
      externalMovieId,
      playbackUrl: signedHls ?? embedUrl,
      fallbackUrls: signedHls ? [embedUrl] : [],
      embedUrl,
      bunnyLibraryId: bunnyRef.libraryId,
      bunnyVideoId: bunnyRef.videoId,
      format: signedHls ? "hls" : "other",
      provider: "bunny",
      cdnDomain: bunnyCfg.cdnHostname ?? "iframe.mediadelivery.net",
      supportsRangeRequests: true,
      subtitleUrl: src?.subtitle_url ?? null,
      subtitleLabel: src?.subtitle_label ?? null,
      resumePosition,
      previewRemaining: premium ? null : (previewRemaining ?? FREE_PREVIEW_SECONDS),
      previewLimitSeconds: FREE_PREVIEW_SECONDS,
      isPremium: premium,
      expiresAt: new Date(expiresUnixSec * 1000).toISOString(),
      resolveMs: Math.max(0, Date.now() - startedAt),
    };
  }

  // 6. Supabase Storage coalesced expiring signed URL (shared CDN cache key for concurrent authorized viewers)
  if (src?.video_path) {
    const storageStream = await resolveSupabaseStorageStreamUrl({
      videoPath: src.video_path,
      isPremium: premium,
      previewRemainingSeconds: previewRemaining,
    });
    if (storageStream?.url) {
      return {
        ok: true,
        movieId,
        slug,
        title,
        externalMovieId,
        playbackUrl: storageStream.url,
        fallbackUrls: storageStream.fallbackUrl ? [storageStream.fallbackUrl] : [],
        format: /\.m3u8(?:$|\?)/i.test(storageStream.url) ? "hls" : "mp4",
        provider: "storage",
        cdnDomain: storageStream.cdnDomain,
        supportsRangeRequests: true,
        subtitleUrl: src.subtitle_url ?? null,
        subtitleLabel: src.subtitle_label ?? null,
        resumePosition,
        previewRemaining: premium ? null : (previewRemaining ?? FREE_PREVIEW_SECONDS),
        previewLimitSeconds: FREE_PREVIEW_SECONDS,
        isPremium: premium,
        expiresAt: storageStream.expiresAt,
        resolveMs: Math.max(0, Date.now() - startedAt),
      };
    }
  }

  // 7. YoCinema direct CDN (disabled for public users when HIDE_YOCINEMA_CATALOG is active)
  const yocinemaId =
    src?.yocinema_movie_id ??
    (typeof movieRow["yocinema_id"] === "string" ? movieRow["yocinema_id"] : null);
  if (yocinemaId && (!HIDE_YOCINEMA_CATALOG || isAdmin)) {
    const yo = await import("./yocinema.server");
    if (yo.yocinemaConfigured()) {
      const resolved = await yo
        .resolveYocinemaPlayRedirect({
          yocinemaId,
          season: src?.yocinema_season ?? null,
          episode: src?.yocinema_episode ?? null,
          audioType: "translated",
        })
        .catch(() => null);
      if (resolved?.cdnUrl && classifyStreamingUrl(resolved.cdnUrl).isPlayableDirect) {
        const cls = classifyStreamingUrl(resolved.cdnUrl);
        return {
          ok: true,
          movieId,
          slug,
          title,
          externalMovieId,
          playbackUrl: resolved.cdnUrl,
          fallbackUrls: [],
          format: cls.kind === "hls" ? "hls" : "mp4",
          provider: "yocinema",
          cdnDomain: cls.cdnDomain,
          supportsRangeRequests: true,
          subtitleUrl: src?.subtitle_url ?? null,
          subtitleLabel: src?.subtitle_label ?? null,
          resumePosition,
          previewRemaining: premium ? null : (previewRemaining ?? FREE_PREVIEW_SECONDS),
          previewLimitSeconds: FREE_PREVIEW_SECONDS,
          isPremium: premium,
          expiresAt: null,
          resolveMs: Math.max(0, Date.now() - startedAt),
        };
      }
    }
  }

  // Explicitly report missing or preview-only source (never invent URLs!)
  const reasonMsg =
    indexMatch?.urlKind === "preview_only"
      ? "Only a preview webpage link is available for this title (no direct video stream)."
      : "No direct streaming URL is available for this title yet.";

  return {
    ok: false,
    status: 404,
    reason: "no-stream-url",
    message: reasonMsg,
  };
}
