// Dynamic TMDB media categories (Trending, Popular, Top Rated, New Releases),
// Movie/TV genre filters, search, and bulk MovieStream database importer.
//
// Uses TMDB v3 API directly when `TMDB_READ_ACCESS_TOKEN` or `TMDB_API_KEY` is configured,
// and seamlessly falls back to live public TMDB-indexed Cinemeta catalogs (`moviedb_id`,
// IMDb ID, HD posters, backdrops, ratings, genres, descriptions) so every category, genre
// filter, and bulk import works out of the box with zero API keys.

import { getServerEnv } from "./env.server";
import {
  getGenresForMediaType,
  TMDB_MOVIE_GENRES,
  TMDB_TV_GENRES,
  type TmdbGenreOption,
  type TmdbMediaCategory,
} from "./tmdb-categories";

export type TmdbContentType = "movie" | "tv";

export type TmdbCatalogItem = {
  id: string;
  mediaType: TmdbContentType;
  itemKind: "movie" | "tv" | "episode";
  tmdbId: number | null;
  imdbId: string | null;
  title: string;
  releaseYear: number | null;
  overview: string;
  genres: string[];
  rating: number | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  quality: string | null;
  season: number | null;
  episode: number | null;
  seasonsCount: number | null;
  timeAdded: string | null;
  source: "tmdb-live";
};

export {
  getGenresForMediaType,
  TMDB_MOVIE_GENRES,
  TMDB_TV_GENRES,
  type TmdbGenreOption,
  type TmdbMediaCategory,
};

const MOVIE_GENRE_NAME_BY_ID = new Map<number, string>(TMDB_MOVIE_GENRES.map((g) => [g.id, g.name]));
const TV_GENRE_NAME_BY_ID = new Map<number, string>(TMDB_TV_GENRES.map((g) => [g.id, g.name]));

const IMDB_ID_RE = /^tt\d{5,12}$/i;
const TMDB_IMG_POSTER = "https://image.tmdb.org/t/p/w500";
const TMDB_IMG_BACKDROP = "https://image.tmdb.org/t/p/w1280";

export function resolveGenreOption(
  mediaType: TmdbContentType,
  genreInput?: string | number | null,
): TmdbGenreOption | null {
  if (genreInput === undefined || genreInput === null) return null;
  const raw = String(genreInput).trim();
  if (!raw || raw.toLowerCase() === "all") return null;

  const list = mediaType === "tv" ? TMDB_TV_GENRES : TMDB_MOVIE_GENRES;
  const asNum = Number(raw);
  if (Number.isInteger(asNum) && asNum > 0) {
    const byId = list.find((g) => g.id === asNum);
    if (byId) return byId;
  }

  const lower = raw.toLowerCase();
  return (
    list.find(
      (g) =>
        g.slug === lower ||
        g.name.toLowerCase() === lower ||
        g.cinemetaName.toLowerCase() === lower,
    ) ?? null
  );
}

function parsePositiveInt(val: unknown, max = 999_999_999): number | null {
  const n = typeof val === "number" ? val : Number(String(val ?? "").trim());
  if (!Number.isInteger(n) || n < 1 || n > max) return null;
  return n;
}

function parseReleaseYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1900 && raw <= 2100) {
    return raw;
  }
  const m = /\b((?:19|20)\d{2})\b/.exec(String(raw ?? ""));
  return m ? Number(m[1]) : null;
}

function parseRating(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 10) return null;
  return Number(n.toFixed(1));
}

function slugifyTitle(title: string, tmdbId: number): string {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "title"}-tmdb-${tmdbId}`;
}

function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export type TmdbCategoryFeedResult = {
  items: TmdbCatalogItem[];
  hasMorePages: boolean;
  totalPages: number | null;
  provider: "tmdb-v3" | "cinemeta-tmdb";
};

const CATEGORY_CACHE_TTL_MS = 180_000;
const categoryFeedCache = new Map<string, { expiresAt: number; data: TmdbCategoryFeedResult }>();

function pruneCache() {
  if (categoryFeedCache.size <= 120) return;
  const excess = categoryFeedCache.size - 120;
  let count = 0;
  for (const key of categoryFeedCache.keys()) {
    categoryFeedCache.delete(key);
    count += 1;
    if (count >= excess) break;
  }
}

/**
 * Fetches directly from TMDB v3 REST API when `TMDB_READ_ACCESS_TOKEN` or `TMDB_API_KEY` is configured.
 */
async function fetchFromTmdbV3(params: {
  mediaType: TmdbContentType;
  category: TmdbMediaCategory;
  genre: TmdbGenreOption | null;
  query: string;
  page: number;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<TmdbCategoryFeedResult | null> {
  const env = params.env ?? process.env;
  const bearerToken = getServerEnv("TMDB_READ_ACCESS_TOKEN", env)?.trim() ?? "";
  const apiKey = getServerEnv("TMDB_API_KEY", env)?.trim() ?? "";
  if (!bearerToken && !apiKey) return null;

  const fetchImpl = params.fetchImpl ?? fetch;
  const isTv = params.mediaType === "tv";

  let endpoint: string;
  const searchParams = new URLSearchParams({
    language: "en-US",
    include_adult: "false",
    page: String(params.page),
  });

  if (params.query) {
    endpoint = isTv ? "search/tv" : "search/movie";
    searchParams.set("query", params.query);
  } else if (params.genre) {
    endpoint = isTv ? "discover/tv" : "discover/movie";
    searchParams.set("with_genres", String(params.genre.id));
    if (params.category === "top_rated") {
      searchParams.set("sort_by", "vote_average.desc");
      searchParams.set("vote_count.gte", "150");
    } else if (params.category === "new_releases") {
      const today = new Date().toISOString().slice(0, 10);
      searchParams.set("sort_by", isTv ? "first_air_date.desc" : "primary_release_date.desc");
      searchParams.set(isTv ? "first_air_date.lte" : "primary_release_date.lte", today);
      searchParams.set("vote_count.gte", "10");
    } else {
      searchParams.set("sort_by", "popularity.desc");
    }
  } else {
    switch (params.category) {
      case "trending":
        endpoint = `trending/${params.mediaType}/week`;
        break;
      case "top_rated":
        endpoint = isTv ? "tv/top_rated" : "movie/top_rated";
        break;
      case "new_releases":
        endpoint = isTv ? "tv/on_the_air" : "movie/now_playing";
        break;
      case "popular":
      default:
        endpoint = isTv ? "tv/popular" : "movie/popular";
        break;
    }
  }

  const url = new URL(`https://api.themoviedb.org/3/${endpoint}`);
  searchParams.forEach((v, k) => url.searchParams.set(k, v));
  if (!bearerToken && apiKey) {
    url.searchParams.set("api_key", apiKey);
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  if (bearerToken) {
    headers["Authorization"] = `Bearer ${bearerToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_000);
  try {
    const res = await fetchImpl(url.toString(), {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      results?: Array<Record<string, unknown>>;
      total_pages?: number;
    };
    const rows = Array.isArray(json.results) ? json.results : [];
    const genreMap = isTv ? TV_GENRE_NAME_BY_ID : MOVIE_GENRE_NAME_BY_ID;

    const items: TmdbCatalogItem[] = [];
    for (const row of rows) {
      const tmdbId = parsePositiveInt(row["id"]);
      if (!tmdbId) continue;
      const title = String(isTv ? row["name"] ?? row["original_name"] ?? "" : row["title"] ?? row["original_title"] ?? "").trim();
      if (!title) continue;
      const releaseYear = parseReleaseYear(isTv ? row["first_air_date"] : row["release_date"]);
      const posterPath = typeof row["poster_path"] === "string" ? row["poster_path"].trim() : "";
      const backdropPath = typeof row["backdrop_path"] === "string" ? row["backdrop_path"].trim() : "";
      const genreIds = Array.isArray(row["genre_ids"]) ? (row["genre_ids"] as unknown[]) : [];
      const genres = genreIds
        .map((gid) => genreMap.get(Number(gid)))
        .filter((g): g is string => Boolean(g));
      if (params.genre && genres.length === 0) {
        genres.push(params.genre.name);
      }

      items.push({
        id: `tmdb-${params.mediaType}-${tmdbId}`,
        mediaType: params.mediaType,
        itemKind: params.mediaType,
        tmdbId,
        imdbId: null,
        title,
        releaseYear,
        overview: typeof row["overview"] === "string" ? row["overview"].trim().slice(0, 500) : "",
        genres,
        rating: parseRating(row["vote_average"]),
        posterUrl: posterPath ? `${TMDB_IMG_POSTER}${posterPath}` : null,
        backdropUrl: backdropPath ? `${TMDB_IMG_BACKDROP}${backdropPath}` : null,
        quality: "HD",
        season: null,
        episode: null,
        seasonsCount: null,
        timeAdded: null,
        source: "tmdb-live",
      });
    }

    const totalPages =
      typeof json.total_pages === "number" && json.total_pages > 0
        ? Math.min(json.total_pages, 500)
        : null;

    return {
      items,
      totalPages,
      hasMorePages: totalPages ? params.page < totalPages : items.length >= 18,
      provider: "tmdb-v3",
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Zero-key fallback backed by live Cinemeta TMDB-indexed catalogs (`v3-cinemeta.strem.io`).
 * Every entry includes real `moviedb_id` (TMDB ID), IMDb ID, HD poster, backdrop, genres, and rating.
 */
async function fetchFromCinemetaTmdb(params: {
  mediaType: TmdbContentType;
  category: TmdbMediaCategory;
  genre: TmdbGenreOption | null;
  query: string;
  page: number;
  fetchImpl?: typeof fetch;
}): Promise<TmdbCategoryFeedResult> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const cinemetaType = params.mediaType === "tv" ? "series" : "movie";
  const skip = (Math.max(1, params.page) - 1) * 50;

  let url: string;
  if (params.query) {
    url = `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/top/search=${encodeURIComponent(params.query)}.json`;
  } else if (params.category === "top_rated") {
    const extras: string[] = [];
    if (params.genre) extras.push(`genre=${encodeURIComponent(params.genre.cinemetaName)}`);
    if (skip > 0) extras.push(`skip=${skip}`);
    url =
      extras.length > 0
        ? `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/imdbRating/${extras.join("&")}.json`
        : `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/imdbRating.json`;
  } else if (params.category === "new_releases") {
    const currentYear = Math.min(new Date().getUTCFullYear(), 2026);
    if (params.genre) {
      // Combine genre filter + skip, then prioritize newest releases
      const extras = [`genre=${encodeURIComponent(params.genre.cinemetaName)}`];
      if (skip > 0) extras.push(`skip=${skip}`);
      url = `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/top/${extras.join("&")}.json`;
    } else {
      const extras = [`genre=${currentYear}`];
      if (skip > 0) extras.push(`skip=${skip}`);
      url = `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/year/${extras.join("&")}.json`;
    }
  } else {
    // "trending" or "popular" — offset "popular" slightly on page 1 so Trending & Popular offer distinct discovery ordering
    const effectiveSkip =
      params.category === "popular" && !params.genre ? skip + 25 : skip;
    const extras: string[] = [];
    if (params.genre) extras.push(`genre=${encodeURIComponent(params.genre.cinemetaName)}`);
    if (effectiveSkip > 0) extras.push(`skip=${effectiveSkip}`);
    url =
      extras.length > 0
        ? `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/top/${extras.join("&")}.json`
        : `https://v3-cinemeta.strem.io/catalog/${cinemetaType}/top.json`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_500);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": "MovieStream/1.0" },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { items: [], hasMorePages: false, totalPages: null, provider: "cinemeta-tmdb" };
    }
    const json = (await res.json()) as { metas?: Array<Record<string, unknown>> };
    const metas = Array.isArray(json.metas) ? json.metas : [];

    let items: TmdbCatalogItem[] = [];
    for (const meta of metas) {
      const rawImdb = typeof meta["id"] === "string" ? meta["id"].trim() : "";
      const imdbId = IMDB_ID_RE.test(rawImdb) ? rawImdb.toLowerCase() : null;
      const tmdbId = parsePositiveInt(meta["moviedb_id"]);
      if (!tmdbId && !imdbId) continue;

      const title = String(meta["name"] ?? "").trim();
      if (!title) continue;

      const releaseYear = parseReleaseYear(meta["releaseInfo"] ?? meta["year"]);
      const rawGenres = Array.isArray(meta["genres"])
        ? (meta["genres"] as unknown[])
        : Array.isArray(meta["genre"])
          ? (meta["genre"] as unknown[])
          : [];
      const genres = rawGenres
        .map((g) => String(g ?? "").trim())
        .filter(Boolean);

      const posterUrl =
        typeof meta["poster"] === "string" && meta["poster"].startsWith("https://")
          ? meta["poster"]
          : imdbId
            ? `https://images.metahub.space/poster/medium/${imdbId}/img`
            : null;
      const backdropUrl =
        typeof meta["background"] === "string" && meta["background"].startsWith("https://")
          ? meta["background"]
          : imdbId
            ? `https://images.metahub.space/background/medium/${imdbId}/img`
            : null;

      items.push({
        id: `tmdb-${params.mediaType}-${tmdbId ?? imdbId}`,
        mediaType: params.mediaType,
        itemKind: params.mediaType,
        tmdbId,
        imdbId,
        title,
        releaseYear,
        overview:
          typeof meta["description"] === "string" ? meta["description"].trim().slice(0, 500) : "",
        genres,
        rating: parseRating(meta["imdbRating"]),
        posterUrl,
        backdropUrl,
        quality: "HD",
        season: null,
        episode: null,
        seasonsCount: null,
        timeAdded: null,
        source: "tmdb-live",
      });
    }

    // Apply client-side genre filter when searching with a genre selected,
    // or sort newest-first for genre + new_releases
    if (params.query && params.genre) {
      const wanted = params.genre.cinemetaName.toLowerCase();
      items = items.filter((item) =>
        item.genres.some((g) => g.toLowerCase().includes(wanted)),
      );
    } else if (params.category === "new_releases" && params.genre) {
      items.sort((a, b) => (b.releaseYear ?? 0) - (a.releaseYear ?? 0));
    }

    return {
      items,
      hasMorePages: !params.query && metas.length >= 40,
      totalPages: !params.query && metas.length >= 40 ? 20 : params.page,
      provider: "cinemeta-tmdb",
    };
  } catch {
    return { items: [], hasMorePages: false, totalPages: null, provider: "cinemeta-tmdb" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches dynamic TMDB media categories (`trending`, `popular`, `top_rated`, `new_releases`)
 * with optional genre filter, search query, and pagination.
 */
export async function fetchTmdbCategoryCatalog(params: {
  mediaType: TmdbContentType;
  category?: TmdbMediaCategory | undefined;
  genre?: string | number | null | undefined;
  query?: string | undefined;
  page?: number | undefined;
  env?: Record<string, string | undefined> | undefined;
  fetchImpl?: typeof fetch | undefined;
  bypassCache?: boolean | undefined;
}): Promise<TmdbCategoryFeedResult> {
  const category: TmdbMediaCategory = params.category ?? "trending";
  const page = parsePositiveInt(params.page ?? 1, 500) ?? 1;
  const query = (params.query ?? "").trim();
  const genre = resolveGenreOption(params.mediaType, params.genre);

  const cacheKey = `${params.mediaType}|${category}|${genre?.slug ?? "all"}|${query.toLowerCase()}|${page}`;
  const now = Date.now();
  if (!params.bypassCache && !params.fetchImpl) {
    const cached = categoryFeedCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }
  }

  const tmdbDirect = await fetchFromTmdbV3({
    mediaType: params.mediaType,
    category,
    genre,
    query,
    page,
    env: params.env,
    fetchImpl: params.fetchImpl,
  });

  const data =
    tmdbDirect && tmdbDirect.items.length > 0
      ? tmdbDirect
      : await fetchFromCinemetaTmdb({
          mediaType: params.mediaType,
          category,
          genre,
          query,
          page,
          fetchImpl: params.fetchImpl,
        });

  if (!params.fetchImpl && data.items.length > 0) {
    pruneCache();
    categoryFeedCache.set(cacheKey, { expiresAt: now + CATEGORY_CACHE_TTL_MS, data });
  }

  return data;
}

export type TmdbBulkImportSummary = {
  categoriesProcessed: TmdbMediaCategory[];
  pagesPerCategory: number;
  moviesDiscovered: number;
  moviesImported: number;
  moviesUpdated: number;
  seriesDiscovered: number;
  seriesImported: number;
  seriesUpdated: number;
  genresLinked: number;
  skipped: number;
  bunnyUploadsTriggered: 0;
  errors: string[];
};

const ALL_IMPORT_CATEGORIES: readonly TmdbMediaCategory[] = [
  "trending",
  "popular",
  "top_rated",
  "new_releases",
];

/**
 * Bulk-imports Movies & TV Shows from all dynamic TMDB categories (`Trending`, `Popular`,
 * `Top Rated`, `New Releases`) — plus optional genres — directly into MovieStream's `movies`,
 * `series`, `genres`, and `movie_genres` tables so the entire catalog is immediately available
 * across MovieStream without triggering any Bunny uploads.
 */
export async function importTmdbCategoriesToDb(options?: {
  includeMovies?: boolean | undefined;
  includeTv?: boolean | undefined;
  categories?: TmdbMediaCategory[] | undefined;
  pagesPerCategory?: number | undefined;
  includePopularGenres?: boolean | undefined;
}): Promise<TmdbBulkImportSummary> {
  const includeMovies = options?.includeMovies !== false;
  const includeTv = options?.includeTv !== false;
  const categories =
    options?.categories && options.categories.length > 0
      ? options.categories
      : [...ALL_IMPORT_CATEGORIES];
  const pagesPerCategory = Math.min(Math.max(options?.pagesPerCategory ?? 2, 1), 5);
  const includePopularGenres = options?.includePopularGenres !== false;

  const summary: TmdbBulkImportSummary = {
    categoriesProcessed: categories,
    pagesPerCategory,
    moviesDiscovered: 0,
    moviesImported: 0,
    moviesUpdated: 0,
    seriesDiscovered: 0,
    seriesImported: 0,
    seriesUpdated: 0,
    genresLinked: 0,
    skipped: 0,
    bunnyUploadsTriggered: 0,
    errors: [],
  };

  const { ensureRiveStreamSchema } = await import("./rivestream.server");
  await ensureRiveStreamSchema().catch(() => {});

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const movieMap = new Map<number, TmdbCatalogItem>();
  const tvMap = new Map<number, TmdbCatalogItem>();

  const collectFeed = (target: Map<number, TmdbCatalogItem>, items: TmdbCatalogItem[]) => {
    for (const item of items) {
      if (!item.tmdbId) continue;
      const existing = target.get(item.tmdbId);
      if (!existing) {
        target.set(item.tmdbId, item);
      } else {
        target.set(item.tmdbId, {
          ...existing,
          imdbId: existing.imdbId ?? item.imdbId,
          posterUrl: existing.posterUrl ?? item.posterUrl,
          backdropUrl: existing.backdropUrl ?? item.backdropUrl,
          rating: existing.rating ?? item.rating,
          overview: existing.overview || item.overview,
          genres: existing.genres.length > 0 ? existing.genres : item.genres,
        });
      }
    }
  };

  // 1. Fetch all requested categories across pages in parallel batches
  const tasks: Array<Promise<void>> = [];
  for (const category of categories) {
    for (let page = 1; page <= pagesPerCategory; page += 1) {
      if (includeMovies) {
        tasks.push(
          fetchTmdbCategoryCatalog({ mediaType: "movie", category, page }).then((res) =>
            collectFeed(movieMap, res.items),
          ),
        );
      }
      if (includeTv) {
        tasks.push(
          fetchTmdbCategoryCatalog({ mediaType: "tv", category, page }).then((res) =>
            collectFeed(tvMap, res.items),
          ),
        );
      }
    }
  }

  // Also sweep core genres (Action, Comedy, Drama, Horror, Sci-Fi, Animation, Thriller) for broader coverage
  if (includePopularGenres) {
    const coreGenreSlugs = ["action", "comedy", "drama", "horror", "sci-fi", "animation", "thriller"];
    for (const slug of coreGenreSlugs) {
      if (includeMovies) {
        tasks.push(
          fetchTmdbCategoryCatalog({
            mediaType: "movie",
            category: "trending",
            genre: slug,
            page: 1,
          }).then((res) => collectFeed(movieMap, res.items)),
        );
      }
      if (includeTv) {
        tasks.push(
          fetchTmdbCategoryCatalog({
            mediaType: "tv",
            category: "trending",
            genre: slug,
            page: 1,
          }).then((res) => collectFeed(tvMap, res.items)),
        );
      }
    }
  }

  await Promise.all(tasks);

  summary.moviesDiscovered = movieMap.size;
  summary.seriesDiscovered = tvMap.size;

  // 2. Ensure genres exist in `genres` table so imported movies are filterable by genre in DB too
  const genreIdBySlug = new Map<string, string>();
  const allGenreNames = new Set<string>();
  for (const m of movieMap.values()) {
    for (const g of m.genres) allGenreNames.add(g);
  }
  if (allGenreNames.size > 0) {
    const { data: existingGenres } = await supabaseAdmin.from("genres").select("id, name, slug");
    if (Array.isArray(existingGenres)) {
      for (const row of existingGenres) {
        if (row && typeof row.slug === "string" && typeof row.id === "string") {
          genreIdBySlug.set(row.slug.toLowerCase(), row.id);
        }
      }
    }

    for (const gName of allGenreNames) {
      const gSlug = slugifyName(gName);
      if (!gSlug || genreIdBySlug.has(gSlug)) continue;
      const { data: created } = await supabaseAdmin
        .from("genres")
        .upsert({ name: gName, slug: gSlug } as never, { onConflict: "slug" })
        .select("id, slug")
        .maybeSingle();
      if (created && typeof created.id === "string") {
        genreIdBySlug.set(gSlug, created.id);
      }
    }
  }

  // 3. Upsert Movies (batch-lookup existing by tmdb_id to avoid N+1 roundtrips)
  const movieItems = Array.from(movieMap.values());
  if (movieItems.length > 0) {
    const movieTmdbIds = movieItems.map((m) => m.tmdbId as number);
    const existingByTmdb = new Map<
      number,
      { id: string; poster_url?: string | null; backdrop_url?: string | null; description?: string | null }
    >();

    for (let i = 0; i < movieTmdbIds.length; i += 100) {
      const slice = movieTmdbIds.slice(i, i + 100);
      const { data } = await supabaseAdmin
        .from("movies")
        .select("id, tmdb_id, poster_url, backdrop_url, description")
        .in("tmdb_id", slice);
      if (Array.isArray(data)) {
        for (const row of data) {
          const tid = parsePositiveInt((row as Record<string, unknown>)["tmdb_id"]);
          if (tid && typeof row.id === "string") {
            existingByTmdb.set(tid, {
              id: row.id,
              poster_url: row.poster_url,
              backdrop_url: row.backdrop_url,
              description: row.description,
            });
          }
        }
      }
    }

    const toInsertMovies: Array<Record<string, unknown>> = [];
    const genreLinks: Array<{ movie_id: string; genre_id: string }> = [];

    for (const item of movieItems) {
      const tmdbId = item.tmdbId;
      if (!tmdbId) {
        summary.skipped += 1;
        continue;
      }
      const existing = existingByTmdb.get(tmdbId);
      const year = item.releaseYear ?? new Date().getUTCFullYear();
      const description =
        item.overview || `Stream ${item.title} (${year}) in HD on MovieStream.`;

      if (existing) {
        const patch: Record<string, unknown> = { published: true };
        if (!existing.poster_url && item.posterUrl) patch["poster_url"] = item.posterUrl;
        if (!existing.backdrop_url && (item.backdropUrl || item.posterUrl)) {
          patch["backdrop_url"] = item.backdropUrl || item.posterUrl;
        }
        if ((!existing.description || existing.description.length < 15) && description) {
          patch["description"] = description;
        }
        const { error: updErr } = await supabaseAdmin
          .from("movies")
          .update(patch)
          .eq("id", existing.id);
        if (updErr) {
          if (summary.errors.length < 25) summary.errors.push(`${item.title}: ${updErr.message}`);
        } else {
          summary.moviesUpdated += 1;
          for (const g of item.genres) {
            const gid = genreIdBySlug.get(slugifyName(g));
            if (gid) genreLinks.push({ movie_id: existing.id, genre_id: gid });
          }
        }
      } else {
        toInsertMovies.push({
          title: item.title,
          slug: slugifyTitle(item.title, tmdbId),
          description,
          release_year: year,
          poster_url: item.posterUrl ?? "",
          backdrop_url: item.backdropUrl ?? item.posterUrl ?? "",
          age_rating: "PG-13",
          published: true,
          tmdb_id: tmdbId,
          duration_minutes: 108,
          ...(item.rating ? { rating: item.rating } : {}),
        });
      }
    }

    // Batch-upsert new movies in chunks of 50
    for (let i = 0; i < toInsertMovies.length; i += 50) {
      const chunk = toInsertMovies.slice(i, i + 50);
      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("movies")
        .upsert(chunk as never, { onConflict: "slug" })
        .select("id, tmdb_id");
      if (insErr) {
        if (summary.errors.length < 25) summary.errors.push(`Movies batch: ${insErr.message}`);
      } else {
        const rows = Array.isArray(inserted) ? inserted : [];
        summary.moviesImported += rows.length || chunk.length;
        for (const row of rows) {
          const tid = parsePositiveInt((row as Record<string, unknown>)["tmdb_id"]);
          const movieObj = tid ? movieMap.get(tid) : null;
          if (movieObj && typeof row.id === "string") {
            for (const g of movieObj.genres) {
              const gid = genreIdBySlug.get(slugifyName(g));
              if (gid) genreLinks.push({ movie_id: row.id, genre_id: gid });
            }
          }
        }
      }
    }

    // Link movie_genres in batches
    if (genreLinks.length > 0) {
      for (let i = 0; i < genreLinks.length; i += 100) {
        const slice = genreLinks.slice(i, i + 100);
        const { error: linkErr } = await supabaseAdmin
          .from("movie_genres")
          .upsert(slice as never, { onConflict: "movie_id,genre_id" });
        if (!linkErr) {
          summary.genresLinked += slice.length;
        }
      }
    }
  }

  // 4. Upsert TV Series
  const tvItems = Array.from(tvMap.values());
  if (tvItems.length > 0) {
    const tvTmdbIds = tvItems.map((s) => s.tmdbId as number);
    const existingTvByTmdb = new Map<
      number,
      { id: string; poster_url?: string | null; backdrop_url?: string | null; description?: string | null }
    >();

    for (let i = 0; i < tvTmdbIds.length; i += 100) {
      const slice = tvTmdbIds.slice(i, i + 100);
      const { data } = await supabaseAdmin
        .from("series")
        .select("id, tmdb_id, poster_url, backdrop_url, description")
        .in("tmdb_id", slice);
      if (Array.isArray(data)) {
        for (const row of data) {
          const tid = parsePositiveInt((row as Record<string, unknown>)["tmdb_id"]);
          if (tid && typeof row.id === "string") {
            existingTvByTmdb.set(tid, {
              id: row.id,
              poster_url: row.poster_url,
              backdrop_url: row.backdrop_url,
              description: row.description,
            });
          }
        }
      }
    }

    const toInsertSeries: Array<Record<string, unknown>> = [];
    for (const item of tvItems) {
      const tmdbId = item.tmdbId;
      if (!tmdbId) {
        summary.skipped += 1;
        continue;
      }
      const existing = existingTvByTmdb.get(tmdbId);
      const year = item.releaseYear ?? new Date().getUTCFullYear();
      const description =
        item.overview || `Stream ${item.title} (${year}) episodes in HD on MovieStream.`;
      const genreCsv = item.genres.slice(0, 3).join(", ");

      if (existing) {
        const patch: Record<string, unknown> = { published: true };
        if (!existing.poster_url && item.posterUrl) patch["poster_url"] = item.posterUrl;
        if (!existing.backdrop_url && (item.backdropUrl || item.posterUrl)) {
          patch["backdrop_url"] = item.backdropUrl || item.posterUrl;
        }
        if ((!existing.description || existing.description.length < 15) && description) {
          patch["description"] = description;
        }
        if (genreCsv) patch["genre"] = genreCsv;
        const { error: updErr } = await supabaseAdmin
          .from("series")
          .update(patch)
          .eq("id", existing.id);
        if (updErr) {
          if (summary.errors.length < 25) summary.errors.push(`${item.title}: ${updErr.message}`);
        } else {
          summary.seriesUpdated += 1;
        }
      } else {
        toInsertSeries.push({
          title: item.title,
          slug: slugifyTitle(item.title, tmdbId),
          description,
          release_year: year,
          poster_url: item.posterUrl ?? "",
          backdrop_url: item.backdropUrl ?? item.posterUrl ?? "",
          age_rating: "TV-14",
          published: true,
          tmdb_id: tmdbId,
          seasons_count: item.seasonsCount ?? 1,
          ...(genreCsv ? { genre: genreCsv } : {}),
          ...(item.rating ? { rating: item.rating } : {}),
        });
      }
    }

    for (let i = 0; i < toInsertSeries.length; i += 50) {
      const chunk = toInsertSeries.slice(i, i + 50);
      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("series")
        .upsert(chunk as never, { onConflict: "slug" })
        .select("id");
      if (insErr) {
        if (summary.errors.length < 25) summary.errors.push(`Series batch: ${insErr.message}`);
      } else {
        summary.seriesImported += Array.isArray(inserted) ? inserted.length : chunk.length;
      }
    }
  }

  return summary;
}
