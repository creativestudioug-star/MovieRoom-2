// Server-only live Munowatch catalog adapter.
// Transforms live responses from `https://mumowatch.ai.studio/<API_KEY>/{dashboard,search,movie/:id,series/:id}`
// into canonical MovieStream Movie, Series, and Episode records with deterministic UUIDs and slugs.
// SECURITY: Never expose `MUNOWATCH_API_KEY` or raw `streamurl` query strings to clients.

import { createHash } from "node:crypto";
import { catalogCache } from "./cache.server";
import { readCachedStreamRef, writeCachedStreamRef } from "./stream-link-cache.server";
import {
  MUNOWATCH_API_DISCONNECTED,
  normalizeVjLabel,
  parseSeriesGenres,
  slugifyCatalogLabel,
  type Movie,
  type SeriesCardItem,
} from "./catalog";
import {
  MunowatchApiError,
  extractReleaseYearFromPlayUrl,
  extractReleaseYearFromTitle,
  fetchMunowatchDashboard,
  fetchMunowatchMovie,
  fetchMunowatchSeries,
  isMunowatchPlaceholderTitle,
  isSafeMunowatchMediaUrl,
  isSoftwatchBackupPrimaryMode,
  normalizeVjName,
  parseMunowatchDurationMinutes,
  sanitizeMunowatchImageUrl,
  searchMunowatch,
  seedMunowatchPlayUrlCache,
  type MunowatchDashboardItem,
  type MunowatchMovieDetail,
  type MunowatchSeriesEpisode,
} from "./munowatch.server";
import {
  isKnownOfflineBackupMediaUrl,
  lookupSoftwatchBackupStreamFast,
} from "./softwatch-backup.server";
import {
  filterPublishedLiveMovies,
  getUnpublishedMoviesSnapshot,
  isLiveMovieUnpublished,
} from "./unpublished-movies.server";

export type LiveMunowatchEpisodeRow = {
  id: string;
  series_id: string;
  season_number: number;
  episode_number: number;
  title: string;
  description: string;
  duration_minutes: number;
  thumbnail_url: string;
  created_at: string;
  munowatch_id: string;
};

export type LiveMunowatchSeriesDetail = {
  id: string;
  slug: string;
  title: string;
  description: string;
  release_year: number;
  age_rating: string;
  rating: number;
  genre: string;
  country: string;
  vj_name: string;
  cast_members: string[];
  cast_details: Array<Record<string, string | number | boolean | null>>;
  crew: Record<string, string | number | boolean | null>;
  imdb_rating_count: number;
  poster_url: string;
  backdrop_url: string;
  trailer_url: string;
  is_featured: boolean;
  published: boolean;
  yocinema_id: string | null;
  yocinema_synced_at: string | null;
  munowatch_id: string | null;
  munowatch_series_code: string | null;
  munowatch_synced_at: string | null;
  created_at: string;
  updated_at: string;
  episodes: LiveMunowatchEpisodeRow[];
};

export type LiveMunowatchStreamRef = {
  kind: "movie" | "episode";
  munowatchId: string;
  title: string;
  slug: string;
  playingurl: string | null;
  seriesAnchorId?: string | null;
  seriesTitle?: string | null;
  vjName?: string | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
};

type RegisteredItem = {
  kind: "movie" | "series" | "episode";
  uuid: string;
  munowatchId: string;
  slug: string;
  title: string;
  vjName: string;
  posterUrl: string;
  description: string;
  durationMinutes: number;
  categoryName: string;
  genres?: string[];
  country?: string;
  releaseYear?: number;
  playingurl: string | null;
  seriesAnchorId?: string | null;
  seriesCode?: string | null;
  seasonNumber?: number;
  episodeNumber?: number;
};

type LiveRegistryState = {
  byUuid: Map<string, RegisteredItem>;
  bySlug: Map<string, RegisteredItem>;
  byMovieId: Map<string, RegisteredItem>;
  bySeriesAnchorId: Map<string, RegisteredItem>;
};

const globalLive = globalThis as unknown as { __msMunowatchLiveRegistry?: LiveRegistryState };

function getRegistry(): LiveRegistryState {
  if (!globalLive.__msMunowatchLiveRegistry) {
    globalLive.__msMunowatchLiveRegistry = {
      byUuid: new Map(),
      bySlug: new Map(),
      byMovieId: new Map(),
      bySeriesAnchorId: new Map(),
    };
  }
  const reg = globalLive.__msMunowatchLiveRegistry;
  if (reg.byUuid.size > 20_000) {
    reg.byUuid.clear();
    reg.bySlug.clear();
    reg.byMovieId.clear();
    reg.bySeriesAnchorId.clear();
  }
  return reg;
}

function deterministicUuid(namespace: string, id: string): string {
  const hex = createHash("sha256").update(`${namespace}:${id}`).digest("hex").slice(0, 32);
  // Format as RFC 4122 UUID v5-compatible string
  const part1 = hex.slice(0, 8);
  const part2 = hex.slice(8, 12);
  const part3 = `5${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  const part4 = `${variantNibble}${hex.slice(17, 20)}`;
  const part5 = hex.slice(20, 32);
  return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}

export function munowatchMovieUuid(munowatchId: string): string {
  return deterministicUuid("moviestream:munowatch:movie", munowatchId.trim());
}

export function munowatchSeriesUuid(anchorId: string): string {
  return deterministicUuid("moviestream:munowatch:series", anchorId.trim());
}

export function munowatchEpisodeUuid(episodeId: string): string {
  return deterministicUuid("moviestream:munowatch:episode", episodeId.trim());
}

export function extractMunowatchIdFromSlug(slugOrId: string | null | undefined): string | null {
  if (!slugOrId) return null;
  const trimmed = slugOrId.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return trimmed;
  const match = /-mw-(\d+)$/i.exec(trimmed);
  return match?.[1] ?? null;
}

function buildCanonicalSlug(title: string, munowatchId: string): string {
  const base = slugifyCatalogLabel(title) || "title";
  return `${base}-mw-${munowatchId}`;
}

const KNOWN_GENRE_NAMES = new Set([
  "action",
  "adventure",
  "animation",
  "biography",
  "comedy",
  "crime",
  "documentary",
  "drama",
  "family",
  "fantasy",
  "history",
  "horror",
  "indian",
  "korean",
  "music",
  "mystery",
  "nollywood",
  "romance",
  "sci fi",
  "sci-fi",
  "science fiction",
  "sport",
  "thriller",
  "ugandan",
  "war",
  "western",
]);

const EDITORIAL_NON_GENRE_LABELS = new Set([
  "featured",
  "you may also like",
  "favourites",
  "favorites",
  "movies",
  "movie",
  "tv series",
  "series",
  "vj translated",
  "translated",
  "popular",
  "trending",
]);

function mapCategoryToGenresAndCategories(
  rawCategory?: string | null,
  explicitGenres?: string[] | null,
): {
  genres: Array<{ id: string; name: string; slug: string }>;
  categories: Array<{ id: string; name: string; slug: string }>;
  genreLabel: string;
} {
  const genres: Array<{ id: string; name: string; slug: string }> = [];
  const seenGenreSlugs = new Set<string>();
  const categories: Array<{ id: string; name: string; slug: string }> = [];
  const seenCatSlugs = new Set<string>();

  const pushGenre = (raw: string) => {
    const cleanG = raw.trim();
    if (!cleanG) return;
    const lowerG = cleanG.toLowerCase();
    if (EDITORIAL_NON_GENRE_LABELS.has(lowerG)) return;
    if (lowerG.includes("latest") || lowerG.includes("most liked")) return;
    const display = lowerG === "sci fi" || lowerG === "science fiction" ? "Sci-Fi" : cleanG;
    const gSlug = slugifyCatalogLabel(display);
    if (!gSlug || seenGenreSlugs.has(gSlug)) return;
    seenGenreSlugs.add(gSlug);
    genres.push({ id: deterministicUuid("mw:genre", gSlug), name: display, slug: gSlug });
  };

  for (const g of explicitGenres ?? []) {
    pushGenre(g);
  }

  const clean = (rawCategory ?? "").trim();
  if (clean) {
    const lower = clean.toLowerCase();
    const slug = slugifyCatalogLabel(clean) || "general";

    if (KNOWN_GENRE_NAMES.has(lower)) {
      pushGenre(clean);
    }

    if (lower.includes("latest")) {
      if (!seenCatSlugs.has("new-releases")) {
        seenCatSlugs.add("new-releases");
        categories.push({ id: deterministicUuid("mw:cat", "new-releases"), name: "New Releases", slug: "new-releases" });
      }
    } else if (lower.includes("most liked") || lower.includes("favourite") || lower.includes("favorite")) {
      if (!seenCatSlugs.has("trending")) {
        seenCatSlugs.add("trending");
        categories.push({ id: deterministicUuid("mw:cat", "trending"), name: "Trending", slug: "trending" });
      }
    } else if (
      !EDITORIAL_NON_GENRE_LABELS.has(lower) &&
      !KNOWN_GENRE_NAMES.has(lower) &&
      !seenCatSlugs.has(slug)
    ) {
      seenCatSlugs.add(slug);
      categories.push({ id: deterministicUuid("mw:cat", slug), name: clean, slug });
    }
  }

  return {
    genres,
    categories,
    genreLabel:
      genres[0]?.name ||
      (!clean || EDITORIAL_NON_GENRE_LABELS.has(clean.toLowerCase()) ? "Translated" : clean),
  };
}

function cleanPlayingUrl(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  // Never store API-origin /stream?api_key= paths as direct URLs
  if (trimmed.includes("api_key=")) return null;
  return isSafeMunowatchMediaUrl(trimmed) ? trimmed : null;
}

function parseReleaseYear(item: {
  title?: string | undefined;
  playingurl?: string | null | undefined;
  release_year?: number | string | null | undefined;
  year?: number | string | null | undefined;
  timestamp?: string | null | undefined;
}): number {
  const currentYear = new Date().getUTCFullYear();
  const rawExplicit = Number(item.release_year ?? item.year ?? 0);
  const explicitValid =
    Number.isInteger(rawExplicit) && rawExplicit >= 1920 && rawExplicit <= currentYear + 1;
  // Trust explicit historical years (< currentYear) directly
  if (explicitValid && rawExplicit < currentYear) {
    return rawExplicit;
  }
  // When upstream stamps currentYear (2026) or omits the year, always check title & playing URL first
  const fromTitle = extractReleaseYearFromTitle(item.title ?? "", currentYear + 1);
  if (fromTitle) return fromTitle;
  const fromUrl = extractReleaseYearFromPlayUrl(item.playingurl ?? "", currentYear + 1);
  if (fromUrl) return fromUrl;
  if (explicitValid) return rawExplicit;
  return currentYear;
}

function registerItem(entry: RegisteredItem): void {
  const reg = getRegistry();
  const prev = reg.byUuid.get(entry.uuid);
  const currentYear = new Date().getUTCFullYear();
  const bestYear =
    entry.releaseYear && entry.releaseYear < currentYear
      ? entry.releaseYear
      : prev?.releaseYear && prev.releaseYear < currentYear
        ? prev.releaseYear
        : entry.releaseYear ?? prev?.releaseYear;
  const bestGenres =
    entry.genres && entry.genres.length > 0
      ? entry.genres
      : prev?.genres && prev.genres.length > 0
        ? prev.genres
        : undefined;
  const merged: RegisteredItem = {
    ...prev,
    ...entry,
    vjName: entry.vjName || prev?.vjName || "",
    posterUrl: entry.posterUrl || prev?.posterUrl || "",
    description: entry.description || prev?.description || "",
    categoryName: entry.categoryName || prev?.categoryName || "",
    ...(bestGenres ? { genres: bestGenres } : {}),
    ...(entry.country || prev?.country ? { country: entry.country || prev?.country || "" } : {}),
    ...(bestYear ? { releaseYear: bestYear } : {}),
    playingurl: entry.playingurl || prev?.playingurl || null,
  };
  reg.byUuid.set(merged.uuid, merged);
  reg.bySlug.set(merged.slug, merged);
  if (merged.kind === "movie") {
    reg.byMovieId.set(merged.munowatchId, merged);
  } else if (merged.kind === "series") {
    reg.bySeriesAnchorId.set(merged.munowatchId, merged);
  }
  if (merged.playingurl && (merged.kind === "movie" || merged.kind === "episode")) {
    // Seed L1 in-memory stream link cache synchronously with zero outbound Redis flood during catalog hydration
    void seedMunowatchPlayUrlCache(merged.munowatchId, merged.playingurl, { memoryOnly: true }).catch(() => {});
  }
}

function cleanVjForCatalog(raw?: string | null): string {
  const normalized = normalizeVjName(raw);
  return normalizeVjLabel(normalized);
}

function dashboardItemToMovie(item: MunowatchDashboardItem, indexOrder = 0): Movie | null {
  const id = String(item.id ?? "").trim();
  const title = (item.title ?? "").trim();
  if (!id || !title || isMunowatchPlaceholderTitle(title)) return null;

  const uuid = munowatchMovieUuid(id);
  const slug = buildCanonicalSlug(title, id);
  const vjName = cleanVjForCatalog(item.vj);
  const posterUrl = sanitizeMunowatchImageUrl(item.image);
  const playingurl = cleanPlayingUrl(item.playingurl);
  const durationMinutes = parseMunowatchDurationMinutes(item.duration) || 95;
  const releaseYear = parseReleaseYear(item);
  const categoryName = (item.category_name || item.section || "").trim();
  const country = (item.country ?? "").trim();
  const { genres, categories } = mapCategoryToGenresAndCategories(categoryName, item.genres);
  const isFeatured =
    categoryName.toLowerCase().includes("latest on munowatch") ||
    categoryName.toLowerCase().includes("most liked") ||
    indexOrder < 6;
  const createdAt = new Date(Date.now() - indexOrder * 60_000).toISOString();

  registerItem({
    kind: "movie",
    uuid,
    munowatchId: id,
    slug,
    title,
    vjName,
    posterUrl,
    description: (item.description ?? "").trim(),
    durationMinutes,
    categoryName,
    ...(genres.length > 0 ? { genres: genres.map((g) => g.name) } : {}),
    ...(country ? { country } : {}),
    releaseYear,
    playingurl,
  });

  return {
    id: uuid,
    slug,
    title,
    description: (item.description ?? "").trim() || `${title}${vjName ? ` translated by VJ ${vjName}` : ""}.`,
    release_year: releaseYear,
    duration_minutes: durationMinutes,
    age_rating: "PG-13",
    rating: typeof item.rating === "number" && item.rating > 0 ? item.rating : 7.5,
    imdb_rating_count: 0,
    country,
    vj_name: vjName,
    cast_members: [],
    cast_details: [],
    crew: {},
    director: "",
    poster_url: posterUrl,
    backdrop_url: posterUrl,
    stills_url: "",
    trailer_url: "",
    qualities: item.quality ? [item.quality] : ["720p", "1080p"],
    view_count: 0,
    is_featured: isFeatured,
    published: true,
    yocinema_id: null,
    yocinema_synced_at: null,
    munowatch_id: id,
    external_movie_id: id,
    created_at: createdAt,
    genres,
    categories,
  };
}

function dashboardItemToSeriesCard(item: MunowatchDashboardItem, indexOrder = 0): SeriesCardItem | null {
  const id = String(item.id ?? "").trim();
  const title = (item.title ?? "").trim();
  if (!id || !title || isMunowatchPlaceholderTitle(title)) return null;

  const uuid = munowatchSeriesUuid(id);
  const slug = buildCanonicalSlug(title, id);
  const vjName = cleanVjForCatalog(item.vj);
  const posterUrl = sanitizeMunowatchImageUrl(item.image);
  const playingurl = cleanPlayingUrl(item.playingurl);
  const releaseYear = parseReleaseYear(item);
  const categoryName = (item.category_name || item.section || "").trim();
  const country = (item.country ?? "").trim();
  const { genres: seriesGenres, genreLabel } = mapCategoryToGenresAndCategories(
    categoryName,
    item.genres,
  );
  const seriesGenreText =
    seriesGenres.length > 0 ? seriesGenres.map((g) => g.name).join(", ") : genreLabel;
  const seriesCode = item.series_code ? String(item.series_code).trim() : null;
  const createdAt = new Date(Date.now() - indexOrder * 60_000).toISOString();

  registerItem({
    kind: "series",
    uuid,
    munowatchId: id,
    slug,
    title,
    vjName,
    posterUrl,
    description: (item.description ?? "").trim(),
    durationMinutes: parseMunowatchDurationMinutes(item.duration) || 45,
    categoryName,
    ...(seriesGenres.length > 0 ? { genres: seriesGenres.map((g) => g.name) } : {}),
    ...(country ? { country } : {}),
    releaseYear,
    playingurl,
    seriesAnchorId: id,
    seriesCode,
  });

  // Also register Episode 1 only when the dashboard item ID itself is an episode anchor (not a separate series container ID)
  if (playingurl && seriesCode !== id) {
    registerItem({
      kind: "episode",
      uuid: munowatchEpisodeUuid(id),
      munowatchId: id,
      slug,
      title: `${title} — Episode 1`,
      vjName,
      posterUrl,
      description: (item.description ?? "").trim(),
      durationMinutes: 45,
      categoryName,
      playingurl,
      seriesAnchorId: id,
      seriesCode,
      seasonNumber: 1,
      episodeNumber: 1,
    });
  }

  return {
    id: uuid,
    slug,
    title,
    description: (item.description ?? "").trim() || `${title}${vjName ? ` translated by VJ ${vjName}` : ""}.`,
    release_year: releaseYear,
    age_rating: "TV-14",
    rating: typeof item.rating === "number" && item.rating > 0 ? item.rating : 7.8,
    genre: seriesGenreText,
    genres: seriesGenres.length > 0 ? seriesGenres.map((g) => ({ name: g.name, slug: g.slug })) : parseSeriesGenres(genreLabel),
    country,
    vj_name: vjName,
    cast_members: [],
    poster_url: posterUrl,
    backdrop_url: posterUrl,
    trailer_url: "",
    is_featured: indexOrder < 4,
    published: true,
    yocinema_id: null,
    created_at: createdAt,
    episode_count: Math.max(1, Number(item.episode_count ?? 1) || 1),
  };
}

function isSeriesItem(item: MunowatchDashboardItem): boolean {
  if (item.is_series === true) return true;
  const t = String(item.type ?? item.media_type ?? "").trim().toUpperCase();
  if (t === "SERIES" || t === "TV" || t === "SHOW") return true;
  if (item.series_code != null && String(item.series_code).trim() !== "" && String(item.series_code).trim() !== "0") {
    return true;
  }
  const catLower = `${item.category_name ?? ""} ${item.section ?? ""}`.toLowerCase();
  if (/\b(?:tv\s*series|series|tv\s*shows?)\b/.test(catLower)) return true;
  return false;
}

const LIVE_DASHBOARD_CACHE_KEY = "munowatch:live:dashboard:v3";
let lastGoodLiveCatalog: {
  movies: Movie[];
  series: SeriesCardItem[];
  savedAt: number;
} | null = null;

/**
 * Loads the live Munowatch `/dashboard` feed and maps it into deduplicated Movie[] and SeriesCardItem[].
 * Preserves the last known good catalog if upstream transiently fails (e.g. HTTP 503) and never
 * poisons the SWR cache with empty results on upstream errors.
 */
export async function loadLiveMunowatchCatalog(options?: {
  includeUnpublished?: boolean;
}): Promise<{
  movies: Movie[];
  series: SeriesCardItem[];
}> {
  if (MUNOWATCH_API_DISCONNECTED) {
    return { movies: [], series: [] };
  }

  const applyModeration = async (raw: {
    movies: Movie[];
    series: SeriesCardItem[];
  }): Promise<{ movies: Movie[]; series: SeriesCardItem[] }> => {
    if (options?.includeUnpublished || raw.movies.length === 0) return raw;
    const unpublished = await getUnpublishedMoviesSnapshot();
    return {
      movies: filterPublishedLiveMovies(raw.movies, unpublished),
      series: raw.series,
    };
  };

  try {
    const result = await catalogCache.getOrLoad(
      LIVE_DASHBOARD_CACHE_KEY,
      async () => {
        const dash = await fetchMunowatchDashboard();
        const dashAny = dash as Record<string, unknown>;
        const rawItems: MunowatchDashboardItem[] = [];

        // Extract section items first so section names (e.g. "TV Series", "Action") are preserved
        if (Array.isArray(dash.sections)) {
          for (const sec of dash.sections) {
            if (!sec || typeof sec !== "object") continue;
            const secTitle = String(sec.title ?? sec.name ?? sec.category ?? "").trim();
            const secItems = [
              ...(Array.isArray(sec.movies) ? sec.movies : []),
              ...(Array.isArray(sec.items) ? sec.items : []),
            ];
            for (const item of secItems) {
              if (!item || typeof item !== "object") continue;
              rawItems.push(
                secTitle
                  ? {
                      ...item,
                      section: item.section || secTitle,
                      category_name: item.category_name || secTitle,
                    }
                  : item,
              );
            }
          }
        }

        if (Array.isArray(dashAny["series"])) {
          for (const s of dashAny["series"] as MunowatchDashboardItem[]) {
            if (s && typeof s === "object") {
              rawItems.push({ ...s, is_series: true });
            }
          }
        }
        if (Array.isArray(dash.movies)) rawItems.push(...dash.movies);
        if (Array.isArray(dashAny["items"])) {
          rawItems.push(...(dashAny["items"] as MunowatchDashboardItem[]));
        }
        if (Array.isArray(dashAny["data"])) {
          rawItems.push(...(dashAny["data"] as MunowatchDashboardItem[]));
        }

        const movieById = new Map<string, Movie>();
        const seriesById = new Map<string, SeriesCardItem>();

        rawItems.forEach((item, idx) => {
          const itemId = String(item.id ?? "").trim();
          if (!itemId) return;

          if (isSeriesItem(item)) {
            if (!seriesById.has(itemId)) {
              const card = dashboardItemToSeriesCard(item, idx);
              if (card) seriesById.set(itemId, card);
            }
            return;
          }

          const mapped = dashboardItemToMovie(item, idx);
          if (!mapped) return;
          const existing = movieById.get(itemId);
          if (!existing) {
            movieById.set(itemId, mapped);
          } else {
            // Merge genres/categories and prefer verified historical release years if the same movie appears in multiple dashboard sections
            const genreMap = new Map(existing.genres.map((g) => [g.slug, g]));
            for (const g of mapped.genres) genreMap.set(g.slug, g);
            const catMap = new Map(existing.categories.map((c) => [c.slug, c]));
            for (const c of mapped.categories) catMap.set(c.slug, c);
            existing.genres = [...genreMap.values()];
            existing.categories = [...catMap.values()];
            const curYear = new Date().getUTCFullYear();
            if (existing.release_year >= curYear && mapped.release_year < curYear) {
              existing.release_year = mapped.release_year;
            }
            if (!existing.country && mapped.country) existing.country = mapped.country;
            if (!existing.vj_name && mapped.vj_name) existing.vj_name = mapped.vj_name;
            if (!existing.poster_url && mapped.poster_url) {
              existing.poster_url = mapped.poster_url;
              existing.backdrop_url = mapped.backdrop_url;
            }
          }
        });

        const parsed = {
          movies: [...movieById.values()],
          series: [...seriesById.values()],
        };
        if (parsed.movies.length > 0 || parsed.series.length > 0) {
          lastGoodLiveCatalog = { ...parsed, savedAt: Date.now() };
        }
        return parsed;
      },
      {
        ttlMs: 5 * 60_000,
        staleTtlMs: 30 * 60_000,
        allowDistributed: false,
        fallbackToStaleOnError: true,
      },
    );

    if (result.movies.length === 0 && result.series.length === 0) {
      catalogCache.invalidate(LIVE_DASHBOARD_CACHE_KEY);
      if (lastGoodLiveCatalog) {
        return applyModeration({
          movies: lastGoodLiveCatalog.movies,
          series: lastGoodLiveCatalog.series,
        });
      }
    }
    return applyModeration(result);
  } catch (err) {
    catalogCache.invalidate(LIVE_DASHBOARD_CACHE_KEY);
    if (typeof process === "undefined" || !process.env?.["VITEST"]) {
      console.info(
        "[Munowatch Live]",
        JSON.stringify({
          level: "warn",
          stage: "dashboard",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    if (lastGoodLiveCatalog) {
      return applyModeration({
        movies: lastGoodLiveCatalog.movies,
        series: lastGoodLiveCatalog.series,
      });
    }
    return { movies: [], series: [] };
  }
}

/**
 * Live search against Munowatch `/search?q=...` (cached 90s per query, shared across media types)
 * so users can discover movies and series across the full catalog without duplicate upstream calls.
 * When `options.maxWaitMs` is provided, returns immediately if upstream exceeds the budget while
 * allowing the background request to finish warming the cache for subsequent queries.
 */
export async function searchLiveMunowatch(
  rawQuery: string,
  type: "all" | "movie" | "series" = "all",
  options: { maxWaitMs?: number; includeUnpublished?: boolean } = {},
): Promise<{ movies: Movie[]; series: SeriesCardItem[] }> {
  if (MUNOWATCH_API_DISCONNECTED) return { movies: [], series: [] };
  const cleanQuery = rawQuery.trim();
  if (cleanQuery.length < 2) return { movies: [], series: [] };

  const cacheKey = `munowatch:live:search:v3:${cleanQuery.toLowerCase()}`;
  const filterByType = async (res: { movies: Movie[]; series: SeriesCardItem[] }) => {
    let movies = type === "series" ? [] : res.movies;
    if (!options.includeUnpublished && movies.length > 0) {
      const unpublished = await getUnpublishedMoviesSnapshot();
      movies = filterPublishedLiveMovies(movies, unpublished);
    }
    return {
      movies,
      series: type === "movie" ? [] : res.series,
    };
  };

  const loadPromise = catalogCache
    .getOrLoad(
      cacheKey,
      async () => {
        // Query `/search?q=<query>` once for all media types so tab switches and quick->full search share one hit
        const res = await searchMunowatch(cleanQuery, "all", { timeoutMs: 900, retries: 0 });
        const resAny = res as Record<string, unknown>;
        const rawItems: MunowatchDashboardItem[] = [];
        if (Array.isArray(res.items)) rawItems.push(...res.items);
        if (Array.isArray(res.movies)) rawItems.push(...res.movies);
        if (Array.isArray(res.series)) {
          for (const s of res.series) {
            if (!s || typeof s !== "object") continue;
            const sAny = s as Record<string, unknown>;
            const sid = String(sAny["id"] ?? s.seed_id ?? s.series_code ?? "").trim();
            if (!sid) continue;
            const item: MunowatchDashboardItem = {
              id: sid,
              title: s.title || s.base_name || "",
              is_series: true,
              type: "SERIES",
            };
            if (s.image) item.image = s.image;
            if (s.vj) item.vj = s.vj;
            if (s.description) item.description = s.description;
            if (s.series_code != null) item.series_code = s.series_code;
            const yr = s.release_year ?? s.year;
            if (yr != null) item.release_year = yr;
            rawItems.push(item);
          }
        }
        if (Array.isArray(resAny["results"])) {
          rawItems.push(...(resAny["results"] as MunowatchDashboardItem[]));
        }
        if (Array.isArray(resAny["data"])) {
          rawItems.push(...(resAny["data"] as MunowatchDashboardItem[]));
        }

        const movieById = new Map<string, Movie>();
        const seriesById = new Map<string, SeriesCardItem>();

        rawItems.forEach((item, idx) => {
          const itemId = String(item.id ?? "").trim();
          if (!itemId) return;
          if (isSeriesItem(item)) {
            if (!seriesById.has(itemId)) {
              const card = dashboardItemToSeriesCard(item, idx);
              if (card) seriesById.set(itemId, card);
            }
          } else {
            if (!movieById.has(itemId)) {
              const m = dashboardItemToMovie(item, idx);
              if (m) movieById.set(itemId, m);
            }
          }
        });

        return {
          movies: [...movieById.values()],
          series: [...seriesById.values()],
        };
      },
      { ttlMs: 90_000, staleTtlMs: 300_000, allowDistributed: false },
    )
    .catch(() => {
      catalogCache.invalidate(cacheKey);
      return { movies: [] as Movie[], series: [] as SeriesCardItem[] };
    });

  const maxWaitMs = options.maxWaitMs;
  if (typeof maxWaitMs === "number" && maxWaitMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raced = await Promise.race([
        loadPromise,
        new Promise<{ movies: Movie[]; series: SeriesCardItem[] }>((resolve) => {
          timer = setTimeout(() => resolve({ movies: [], series: [] }), maxWaitMs);
        }),
      ]);
      return filterByType(raced);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return filterByType(await loadPromise);
}

/**
 * Fetches full movie details for a Munowatch slug (`<slug>-mw-<id>`), UUID, or numeric ID
 * by querying `/movie/:id` and enriching with any cached dashboard/search metadata.
 */
export async function fetchLiveMunowatchMovieBySlugOrId(
  slugOrId: string,
  options?: { includeUnpublished?: boolean; throwOnTransientError?: boolean },
): Promise<Movie | null> {
  if (MUNOWATCH_API_DISCONNECTED) return null;
  const key = slugOrId.trim();
  if (!key) return null;

  const reg = getRegistry();
  let regHit = reg.bySlug.get(key) ?? reg.byUuid.get(key) ?? null;
  let munowatchId = regHit?.munowatchId ?? extractMunowatchIdFromSlug(key);

  // If registry was cold (e.g. direct deep link), warm dashboard once before giving up on UUID lookup
  if (!munowatchId) {
    await loadLiveMunowatchCatalog({ includeUnpublished: true });
    regHit = reg.bySlug.get(key) ?? reg.byUuid.get(key) ?? null;
    munowatchId = regHit?.munowatchId ?? extractMunowatchIdFromSlug(key);
  }
  if (!munowatchId) return null;

  if (!options?.includeUnpublished) {
    const unpublished = await getUnpublishedMoviesSnapshot();
    if (
      isLiveMovieUnpublished(
        { munowatch_id: munowatchId, slug: regHit?.slug ?? key },
        unpublished,
      )
    ) {
      return null;
    }
  }

  const cacheKey = `munowatch:live:movie-detail:v2:${munowatchId}`;
  const result = await catalogCache.getOrLoad(
    cacheKey,
    async () => {
      const existingReg = reg.byMovieId.get(munowatchId) ?? regHit;
      let detail: MunowatchMovieDetail | null = null;
      try {
        detail = await fetchMunowatchMovie(munowatchId, { retries: 1, suppressErrorLog: true });
      } catch (err) {
        const isNotFound =
          err instanceof MunowatchApiError &&
          (err.status === 404 || err.status === 410) &&
          !err.isHtmlHostError;
        if (!isNotFound && !existingReg && options?.throwOnTransientError) {
          throw err;
        }
        detail = null;
      }

      if (!detail && !existingReg) return null;

      const title = (detail?.title ?? existingReg?.title ?? "").trim();
      if (!title) return null;

      const uuid = munowatchMovieUuid(munowatchId);
      const slug = existingReg?.slug || buildCanonicalSlug(title, munowatchId);
      // Notice live `/movie/:id` occasionally returns blank `" "` for `vj` while `/dashboard` has the real VJ name
      const vjName = cleanVjForCatalog(detail?.vj) || existingReg?.vjName || "";
      const posterUrl = sanitizeMunowatchImageUrl(detail?.image) || existingReg?.posterUrl || "";
      const playingurl = cleanPlayingUrl(detail?.playingurl) || existingReg?.playingurl || null;
      const durationMinutes =
        parseMunowatchDurationMinutes(detail?.duration) ||
        parseMunowatchDurationMinutes(detail?.ldur) ||
        existingReg?.durationMinutes ||
        95;
      const description =
        (detail?.description ?? "").trim() ||
        existingReg?.description ||
        `${title}${vjName ? ` translated by VJ ${vjName}` : ""}.`;
      const categoryName = (detail?.category_name || existingReg?.categoryName || "").trim();
      const country = (detail?.country ?? "").trim() || existingReg?.country || "";
      const mergedExplicitGenres =
        detail?.genres && detail.genres.length > 0 ? detail.genres : existingReg?.genres;
      const { genres, categories } = mapCategoryToGenresAndCategories(
        categoryName,
        mergedExplicitGenres,
      );
      const currentYear = new Date().getUTCFullYear();
      const parsedYear = parseReleaseYear({
        title,
        playingurl,
        release_year: detail?.release_year,
        year: detail?.year,
      });
      const releaseYear =
        parsedYear >= currentYear && existingReg?.releaseYear && existingReg.releaseYear < currentYear
          ? existingReg.releaseYear
          : parsedYear;

      registerItem({
        kind: "movie",
        uuid,
        munowatchId,
        slug,
        title,
        vjName,
        posterUrl,
        description,
        durationMinutes,
        categoryName,
        ...(genres.length > 0 ? { genres: genres.map((g) => g.name) } : {}),
        ...(country ? { country } : {}),
        releaseYear,
        playingurl,
      });

      return {
        id: uuid,
        slug,
        title,
        description,
        release_year: releaseYear,
        duration_minutes: durationMinutes,
        age_rating: "PG-13",
        rating: 7.5,
        imdb_rating_count: 0,
        country,
        vj_name: vjName,
        cast_members: [],
        cast_details: [],
        crew: {},
        director: "",
        poster_url: posterUrl,
        backdrop_url: posterUrl,
        stills_url: "",
        trailer_url: "",
        qualities: detail?.quality ? [detail.quality] : ["720p", "1080p"],
        view_count: 0,
        is_featured: false,
        published: true,
        yocinema_id: null,
        yocinema_synced_at: null,
        munowatch_id: munowatchId,
        external_movie_id: munowatchId,
        created_at: new Date().toISOString(),
        genres,
        categories,
      };
    },
    { ttlMs: 86_400_000, staleTtlMs: 604_800_000, allowDistributed: false, fallbackToStaleOnError: true },
  );
  if (result === null) {
    catalogCache.invalidate(cacheKey);
  }
  return result;
}

function parseSeasonAndEpisode(
  title: string,
  playingurl: string | null,
  fallbackSeason: number,
  fallbackEpisode: number,
  providerSeason?: number | null,
  providerEpisode?: number | null,
  isInheritedSeriesTitle = false,
): { season: number; episode: number } {
  const hasProviderSeason = typeof providerSeason === "number" && Number.isFinite(providerSeason) && providerSeason >= 1;
  const hasProviderEpisode = typeof providerEpisode === "number" && Number.isFinite(providerEpisode) && providerEpisode >= 1;

  if (hasProviderSeason && hasProviderEpisode) {
    return {
      season: Math.floor(providerSeason),
      episode: Math.floor(providerEpisode),
    };
  }

  const filePart = playingurl ? decodeURIComponent(playingurl.split("/").pop() ?? "") : "";
  const combined = isInheritedSeriesTitle ? filePart : `${title} ${filePart}`;

  const sxe = /\bS(\d{1,2})\s*E(\d{1,3})\b/i.exec(combined);
  if (sxe?.[1] && sxe[2]) {
    return {
      season: hasProviderSeason ? Math.floor(providerSeason!) : Math.max(1, Number.parseInt(sxe[1], 10) || 1),
      episode: hasProviderEpisode ? Math.floor(providerEpisode!) : Math.max(1, Number.parseInt(sxe[2], 10) || 1),
    };
  }
  if (!hasProviderEpisode) {
    const epMatch = /\b(?:episode|ep|part)\s*(\d{1,3})\b/i.exec(combined);
    if (epMatch?.[1]) {
      return {
        season: hasProviderSeason ? Math.floor(providerSeason!) : fallbackSeason,
        episode: Math.max(1, Number.parseInt(epMatch[1], 10) || fallbackEpisode),
      };
    }
    if (!isInheritedSeriesTitle) {
      const trailingNum = /\s(\d{1,3})$/.exec(title.trim());
      if (trailingNum?.[1]) {
        const num = Number.parseInt(trailingNum[1], 10);
        if (num >= 1 && num <= 500) {
          return {
            season: hasProviderSeason ? Math.floor(providerSeason!) : fallbackSeason,
            episode: num,
          };
        }
      }
    }
  }
  return {
    season: hasProviderSeason ? Math.floor(providerSeason!) : fallbackSeason,
    episode: hasProviderEpisode ? Math.floor(providerEpisode!) : fallbackEpisode,
  };
}

/**
 * Fetches full series metadata and ALL episodes by calling `/series/:anchorId` (with `/serie/:anchorId` fallback)
 * and combining the anchor episode (Episode 1) with the returned episode list.
 */
export async function fetchLiveMunowatchSeriesBySlugOrId(
  slugOrId: string,
): Promise<LiveMunowatchSeriesDetail | null> {
  if (MUNOWATCH_API_DISCONNECTED) return null;
  const key = slugOrId.trim();
  if (!key) return null;

  const reg = getRegistry();
  let regHit = reg.bySlug.get(key) ?? reg.byUuid.get(key) ?? null;
  let anchorId = regHit?.seriesAnchorId ?? regHit?.munowatchId ?? extractMunowatchIdFromSlug(key);

  if (!anchorId) {
    await loadLiveMunowatchCatalog();
    regHit = reg.bySlug.get(key) ?? reg.byUuid.get(key) ?? null;
    anchorId = regHit?.seriesAnchorId ?? regHit?.munowatchId ?? extractMunowatchIdFromSlug(key);
  }
  if (!anchorId) return null;

  return catalogCache.getOrLoad(
    `munowatch:live:series-detail:v2:${anchorId}`,
    async () => {
      const existingReg = reg.bySeriesAnchorId.get(anchorId) ?? regHit;
      const isKnownSeriesContainer = Boolean(existingReg?.seriesCode && existingReg.seriesCode === anchorId);
      let seriesFetchFailed = false;
      const [anchorDetail, seriesRes] = await Promise.all([
        isKnownSeriesContainer
          ? Promise.resolve(null)
          : fetchMunowatchMovie(anchorId, { retries: 0, suppressErrorLog: true }).catch(() => null),
        fetchMunowatchSeries(anchorId).catch(() => {
          seriesFetchFailed = true;
          return null;
        }),
      ]);

      if (seriesFetchFailed && !seriesRes) {
        throw new Error(`Temporary failure fetching series ${anchorId}`);
      }
      if (!anchorDetail && !seriesRes && !existingReg) return null;

      const title = (
        seriesRes?.base_name ||
        seriesRes?.title ||
        anchorDetail?.title ||
        existingReg?.title ||
        ""
      ).trim();
      if (!title) return null;

      const seriesUuid = munowatchSeriesUuid(anchorId);
      const slug = existingReg?.slug || buildCanonicalSlug(title, anchorId);
      const vjName =
        cleanVjForCatalog(seriesRes?.vj) ||
        cleanVjForCatalog(anchorDetail?.vj) ||
        cleanVjForCatalog(seriesRes?.episodes?.[0]?.vj) ||
        existingReg?.vjName ||
        "";
      const posterUrl =
        sanitizeMunowatchImageUrl(seriesRes?.image) ||
        sanitizeMunowatchImageUrl(anchorDetail?.image) ||
        sanitizeMunowatchImageUrl(seriesRes?.episodes?.[0]?.image) ||
        existingReg?.posterUrl ||
        "";
      const description =
        (seriesRes?.description ?? "").trim() ||
        (anchorDetail?.description ?? "").trim() ||
        existingReg?.description ||
        `${title}${vjName ? ` translated by VJ ${vjName}` : ""}.`;
      const seriesCode =
        (seriesRes?.series_code ? String(seriesRes.series_code).trim() : null) ||
        (anchorDetail?.series_code ? String(anchorDetail.series_code).trim() : null) ||
        existingReg?.seriesCode ||
        null;
      const categoryName = (anchorDetail?.category_name || existingReg?.categoryName || "").trim();
      const seriesCountry =
        (seriesRes?.country ?? "").trim() ||
        (anchorDetail?.country ?? "").trim() ||
        existingReg?.country ||
        "";
      const mergedSeriesGenres =
        seriesRes?.genres && seriesRes.genres.length > 0
          ? seriesRes.genres
          : anchorDetail?.genres && anchorDetail.genres.length > 0
            ? anchorDetail.genres
            : existingReg?.genres;
      const { genres: seriesGenres, genreLabel } = mapCategoryToGenresAndCategories(
        categoryName,
        mergedSeriesGenres,
      );
      const seriesGenreText =
        seriesGenres.length > 0 ? seriesGenres.map((g) => g.name).join(", ") : genreLabel;
      const nowIso = new Date().toISOString();

      // Collect Episode 1 (the anchor item itself) + all episodes from /series/:anchorId
      const rawEpList: Array<{
        id: string;
        title: string;
        image?: string | null | undefined;
        duration?: string | number | null | undefined;
        vj?: string | null | undefined;
        playingurl?: string | null | undefined;
        season?: number | undefined;
        episode?: number | undefined;
      }> = [];

      const anchorPlay = cleanPlayingUrl(anchorDetail?.playingurl) || existingReg?.playingurl || null;
      const apiHasEpisodes =
        (seriesRes?.seasons?.some((s) => (s.episodes?.length ?? 0) > 0) ?? false) ||
        (seriesRes?.episodes?.length ?? 0) > 0;
      const apiAlreadyContainsAnchorPlay =
        Boolean(anchorPlay) &&
        ((seriesRes?.episodes?.some((ep) => cleanPlayingUrl(ep.playingurl) === anchorPlay) ?? false) ||
          (seriesRes?.seasons?.some((s) =>
            s.episodes?.some((ep) => cleanPlayingUrl(ep.playingurl) === anchorPlay),
          ) ??
            false));
      const isSeparateSeriesContainer = Boolean(
        apiHasEpisodes && (!anchorDetail || seriesCode === anchorId),
      );
      if ((anchorPlay || anchorDetail) && !apiAlreadyContainsAnchorPlay && !isSeparateSeriesContainer) {
        rawEpList.push({
          id: anchorId,
          title: (anchorDetail?.title ?? `${title} 1`).trim(),
          image: anchorDetail?.image ?? posterUrl,
          duration: anchorDetail?.duration ?? "",
          vj: anchorDetail?.vj ?? vjName,
          playingurl: anchorPlay,
          season: 1,
          episode: 1,
        });
      }

      const pushApiEp = (ep: MunowatchSeriesEpisode, defaultSeason = 1) => {
        const epId = String(ep.id ?? "").trim();
        if (!epId) return;
        rawEpList.push({
          id: epId,
          title: (ep.title ?? `${title}`).trim(),
          image: ep.image ?? posterUrl,
          duration: ep.duration ?? "",
          vj: ep.vj ?? vjName,
          playingurl: cleanPlayingUrl(ep.playingurl),
          season: Number(ep.season ?? ep.season_number ?? defaultSeason) || defaultSeason,
          episode: Number(ep.episode ?? ep.episode_number ?? 0) || undefined,
        });
      };

      for (const s of seriesRes?.seasons ?? []) {
        const sNum = Number(s.season ?? s.season_number ?? 1) || 1;
        for (const ep of s.episodes ?? []) pushApiEp(ep, sNum);
      }
      for (const ep of seriesRes?.episodes ?? []) {
        pushApiEp(ep, 1);
      }

      const seenEpIds = new Set<string>();
      const episodes: LiveMunowatchEpisodeRow[] = [];
      let runningEpIdx = 1;

      for (const item of rawEpList) {
        if (seenEpIds.has(item.id)) continue;
        seenEpIds.add(item.id);
        const isInheritedTitle = Boolean(
          item.title &&
            title &&
            item.title.trim().toLowerCase() === title.trim().toLowerCase(),
        );
        const parsed = parseSeasonAndEpisode(
          item.title,
          item.playingurl ?? null,
          item.season ?? 1,
          item.episode ?? runningEpIdx,
          item.season ?? null,
          item.episode ?? null,
          isInheritedTitle,
        );
        runningEpIdx++;

        const epUuid = munowatchEpisodeUuid(item.id);
        const epThumb = sanitizeMunowatchImageUrl(item.image) || posterUrl;
        const epDuration = Math.min(240, parseMunowatchDurationMinutes(item.duration) || 45);

        registerItem({
          kind: "episode",
          uuid: epUuid,
          munowatchId: item.id,
          slug,
          title: item.title,
          vjName: cleanVjForCatalog(item.vj) || vjName,
          posterUrl: epThumb,
          description,
          durationMinutes: epDuration,
          categoryName,
          playingurl: item.playingurl ?? null,
          seriesAnchorId: anchorId,
          seriesCode,
          seasonNumber: parsed.season,
          episodeNumber: parsed.episode,
        });

        episodes.push({
          id: epUuid,
          series_id: seriesUuid,
          season_number: parsed.season,
          episode_number: parsed.episode,
          title: item.title,
          description,
          duration_minutes: epDuration,
          thumbnail_url: epThumb,
          created_at: nowIso,
          munowatch_id: item.id,
        });
      }

      episodes.sort((a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number);

      registerItem({
        kind: "series",
        uuid: seriesUuid,
        munowatchId: anchorId,
        slug,
        title,
        vjName,
        posterUrl,
        description,
        durationMinutes: 45,
        categoryName,
        playingurl: anchorPlay,
        seriesAnchorId: anchorId,
        seriesCode,
      });

      // Persist episode UUID -> MunoWatch ID mappings to L2 Redis asynchronously in the background
      // so cold Vercel instances resolve /watch/episode/$id without blocking initial series/episode render.
      if (episodes.length > 0) {
        void Promise.all(
          episodes.slice(0, 60).map((ep) =>
            writeCachedStreamRef(ep.id, {
              kind: "episode",
              munowatchId: ep.munowatch_id,
              slug,
              title: ep.title,
              seriesAnchorId: anchorId,
              seriesCode,
              seasonNumber: ep.season_number,
              episodeNumber: ep.episode_number,
            }).catch(() => {}),
          ),
        ).catch(() => {});
      }

      const currentYear = new Date().getUTCFullYear();
      const parsedSeriesYear = parseReleaseYear({
        title,
        playingurl: anchorPlay,
        release_year: seriesRes?.release_year ?? anchorDetail?.release_year,
        year: seriesRes?.year ?? anchorDetail?.year,
      });
      const resolvedSeriesYear =
        parsedSeriesYear >= currentYear &&
        existingReg?.releaseYear &&
        existingReg.releaseYear < currentYear
          ? existingReg.releaseYear
          : parsedSeriesYear;

      return {
        id: seriesUuid,
        slug,
        title,
        description,
        release_year: resolvedSeriesYear,
        age_rating: "TV-14",
        rating: 7.8,
        genre: seriesGenreText,
        country: seriesCountry,
        vj_name: vjName,
        cast_members: [],
        cast_details: [],
        crew: {},
        imdb_rating_count: 0,
        poster_url: posterUrl,
        backdrop_url: posterUrl,
        trailer_url: "",
        is_featured: false,
        published: true,
        yocinema_id: null,
        yocinema_synced_at: null,
        munowatch_id: anchorId,
        munowatch_series_code: seriesCode,
        munowatch_synced_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
        episodes,
      };
    },
    { ttlMs: 120_000, staleTtlMs: 300_000, allowDistributed: false },
  );
}

/**
 * Fetches an individual live Munowatch episode (with parent series and sibling episode list)
 * for `/watch/episode/$id`.
 */
export async function fetchLiveMunowatchEpisodeById(episodeUuidOrId: string) {
  if (MUNOWATCH_API_DISCONNECTED) return null;
  const key = episodeUuidOrId.trim();
  if (!key) return null;

  const reg = getRegistry();
  let epReg = reg.byUuid.get(key) ?? null;
  let seriesAnchorId = epReg?.seriesAnchorId ?? null;
  let epMunowatchId = epReg?.munowatchId ?? null;

  if (!epReg) {
    const cachedRef = await readCachedStreamRef(key).catch(() => null);
    if (cachedRef?.kind === "episode") {
      seriesAnchorId = cachedRef.seriesAnchorId ?? null;
      epMunowatchId = cachedRef.munowatchId;
    } else {
      // Fast O(1) cold-start lookup against SoftWatch full episode index (works across restarts & serverless instances)
      const { lookupSoftwatchBackupEpisodeByUuid } = await import("./softwatch-backup.server");
      const swHit = await lookupSoftwatchBackupEpisodeByUuid(
        key,
        munowatchEpisodeUuid,
        isSafeMunowatchMediaUrl,
      ).catch(() => null);
      if (swHit) {
        seriesAnchorId = swHit.seriesId || null;
        epMunowatchId = swHit.episodeId;
      } else {
        await loadLiveMunowatchCatalog();
        epReg = reg.byUuid.get(key) ?? null;
        seriesAnchorId = epReg?.seriesAnchorId ?? null;
        epMunowatchId = epReg?.munowatchId ?? null;
      }
    }
  }

  if (seriesAnchorId) {
    const parent = await fetchLiveMunowatchSeriesBySlugOrId(seriesAnchorId);
    if (parent) {
      const ep =
        parent.episodes.find(
          (e) => e.id === key || (epMunowatchId && e.munowatch_id === epMunowatchId),
        ) ?? null;
      if (ep) {
        return {
          ...ep,
          series: {
            ...parent,
            episodes: parent.episodes.map((e) => ({
              id: e.id,
              season_number: e.season_number,
              episode_number: e.episode_number,
              title: e.title,
            })),
          },
        };
      }
    }
  }
  return null;
}

/**
 * Resolves a Munowatch numeric ID (and cached CDN `playingurl` if available) for playback
 * given a deterministic UUID, slug (`...-mw-<id>`), or episode UUID.
 * Checks L1 in-memory registry, then L2 Upstash Redis ref index (cross-instance Vercel safe),
 * then SoftWatch full episode index (O(1) cold-start safe), then dashboard hydration.
 */
export async function lookupLiveMunowatchStreamRef(target: {
  movieId?: string | null;
  movieSlug?: string | null;
  episodeId?: string | null;
}): Promise<LiveMunowatchStreamRef | null> {
  if (MUNOWATCH_API_DISCONNECTED) return null;
  const reg = getRegistry();

  if (target.episodeId) {
    const cleanEpId = target.episodeId.trim();
    let hit = reg.byUuid.get(cleanEpId) ?? null;
    if (!hit) {
      const redisRef = await readCachedStreamRef(cleanEpId).catch(() => null);
      if (redisRef?.kind === "episode") {
        const fastBackup = isSoftwatchBackupPrimaryMode()
          ? lookupSoftwatchBackupStreamFast(redisRef.munowatchId, isSafeMunowatchMediaUrl)
          : null;
        return {
          kind: "episode",
          munowatchId: redisRef.munowatchId,
          title: redisRef.title,
          slug: redisRef.slug,
          playingurl: fastBackup?.resolvedUrl ?? null,
          seriesAnchorId: redisRef.seriesAnchorId ?? null,
          seasonNumber: redisRef.seasonNumber ?? null,
          episodeNumber: redisRef.episodeNumber ?? null,
        };
      }

      // Cold-start O(1) lookup against SoftWatch full episode index (includes direct BunnyCDN MP4 URL)
      const { lookupSoftwatchBackupEpisodeByUuid } = await import("./softwatch-backup.server");
      const swHit = await lookupSoftwatchBackupEpisodeByUuid(
        cleanEpId,
        munowatchEpisodeUuid,
        isSafeMunowatchMediaUrl,
      ).catch(() => null);
      if (swHit) {
        const epUuid = munowatchEpisodeUuid(swHit.episodeId);
        const seriesSlug = buildCanonicalSlug(swHit.seriesTitle || swHit.title, swHit.seriesId || swHit.episodeId);
        const vjName = cleanVjForCatalog(swHit.vj);
        registerItem({
          kind: "episode",
          uuid: epUuid,
          munowatchId: swHit.episodeId,
          slug: seriesSlug,
          title: swHit.title,
          vjName,
          posterUrl: sanitizeMunowatchImageUrl(swHit.posterUrl),
          description: "",
          durationMinutes: swHit.durationMinutes ?? 45,
          categoryName: "TV Series",
          playingurl: swHit.playingurl,
          seriesAnchorId: swHit.seriesId || null,
          seriesCode: swHit.seriesId || null,
          seasonNumber: swHit.seasonNumber,
          episodeNumber: swHit.episodeNumber,
        });
        return {
          kind: "episode",
          munowatchId: swHit.episodeId,
          title: swHit.title,
          slug: seriesSlug,
          playingurl: swHit.playingurl,
          seriesAnchorId: swHit.seriesId || null,
          seriesTitle: swHit.seriesTitle || null,
          vjName: vjName || null,
          seasonNumber: swHit.seasonNumber,
          episodeNumber: swHit.episodeNumber,
        };
      }

      await loadLiveMunowatchCatalog();
      hit = reg.byUuid.get(cleanEpId) ?? null;
    }
    if (hit && hit.kind === "episode") {
      return {
        kind: "episode",
        munowatchId: hit.munowatchId,
        title: hit.title,
        slug: hit.slug,
        playingurl: hit.playingurl,
        seriesAnchorId: hit.seriesAnchorId ?? null,
        vjName: hit.vjName || null,
        seasonNumber: hit.seasonNumber ?? null,
        episodeNumber: hit.episodeNumber ?? null,
      };
    }
    return null;
  }

  const keys = [target.movieSlug?.trim(), target.movieId?.trim()].filter((k): k is string => Boolean(k));
  for (const k of keys) {
    const hit = reg.bySlug.get(k) ?? reg.byUuid.get(k) ?? null;
    if (hit && hit.kind === "movie") {
      return {
        kind: "movie",
        munowatchId: hit.munowatchId,
        title: hit.title,
        slug: hit.slug,
        playingurl: hit.playingurl,
      };
    }
    const idFromSlug = extractMunowatchIdFromSlug(k);
    if (idFromSlug) {
      const byNum = reg.byMovieId.get(idFromSlug);
      let playingurl = byNum?.playingurl ?? null;
      let resolvedTitle = byNum?.title ?? null;
      if (
        isSoftwatchBackupPrimaryMode() &&
        (!playingurl || isKnownOfflineBackupMediaUrl(playingurl))
      ) {
        const fastBackup = lookupSoftwatchBackupStreamFast(idFromSlug, isSafeMunowatchMediaUrl);
        if (fastBackup) {
          playingurl = fastBackup.resolvedUrl;
          if (!resolvedTitle && fastBackup.title) {
            resolvedTitle = fastBackup.title;
          }
        }
      }
      return {
        kind: "movie",
        munowatchId: idFromSlug,
        title: resolvedTitle ?? `Movie ${idFromSlug}`,
        slug: byNum?.slug ?? k,
        playingurl,
      };
    }
  }

  // Cross-instance L2 Redis lookup for movie UUIDs before hydrating full dashboard
  if (target.movieId?.trim()) {
    const redisRef = await readCachedStreamRef(target.movieId.trim()).catch(() => null);
    if (redisRef?.kind === "movie") {
      const fastBackup = isSoftwatchBackupPrimaryMode()
        ? lookupSoftwatchBackupStreamFast(redisRef.munowatchId, isSafeMunowatchMediaUrl)
        : null;
      return {
        kind: "movie",
        munowatchId: redisRef.munowatchId,
        title: redisRef.title,
        slug: redisRef.slug,
        playingurl: fastBackup?.resolvedUrl ?? null,
      };
    }
  }

  // Cold-start fallback: hydrate dashboard once and retry UUID lookup
  if (keys.length > 0) {
    await loadLiveMunowatchCatalog();
    for (const k of keys) {
      const hit = reg.bySlug.get(k) ?? reg.byUuid.get(k) ?? null;
      if (hit && hit.kind === "movie") {
        return {
          kind: "movie",
          munowatchId: hit.munowatchId,
          title: hit.title,
          slug: hit.slug,
          playingurl: hit.playingurl,
        };
      }
    }
  }

  return null;
}
