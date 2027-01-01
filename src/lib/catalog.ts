import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  fetchCatalogCategories,
  fetchCatalogGenres,
  fetchCatalogMovieBySlug,
  fetchCatalogMovies,
  fetchCatalogPlans,
  fetchCatalogSearch,
  fetchCatalogSeriesBySlug,
  fetchCatalogSeriesList,
  fetchCatalogSummary,
  fetchHomepageCatalog,
  fetchPaginatedMovies,
  fetchQuickSearchSuggestions,
  fetchSimilarMovies,
  invalidateCatalogCacheFn,
} from "./catalog.functions";

function isMissingRelationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  if (code === "42P01" || code === "PGRST205" || code === "PGRST204") return true;
  if (typeof message === "string") {
    const m = message.toLowerCase();
    return m.includes("schema cache") || m.includes("does not exist");
  }
  return false;
}

/**
 * Controls whether ALL movies and series are hidden from the user-facing front end.
 */
export const HIDE_ALL_PUBLIC_CATALOG = false;

/**
 * Provider-specific API disconnect switches:
 * - Munowatch is actively connected via `MUNOWATCH_API_BASE_URL` / `MUNOWATCH_API_KEY`.
 * - YoCinema (translated & non-translated Axis movies) and legacy Direct CDN link files remain disconnected.
 */
export const MUNOWATCH_API_DISCONNECTED = false;
export const YOCINEMA_API_DISCONNECTED = true;
export const DIRECT_LINKS_DISCONNECTED = true;

/**
 * Controls whether the Axis Non-Translated (& Nigerian) Movies & TV catalog
 * (`https://axis.yocinema.dpdns.org`) is connected and shown in its own dedicated tab.
 * Kept strictly separate from legacy translated YoCinema (`YOCINEMA_API_DISCONNECTED` / `HIDE_YOCINEMA_CATALOG`).
 */
export const AXIS_NON_TRANSLATED_ENABLED = true;

/**
 * Legacy alias kept `true` so YoCinema and legacy Direct Link MP4 modules stay disconnected.
 */
export const EXTERNAL_MOVIE_APIS_DISCONNECTED = true;

/**
 * Controls whether ALL YoCinema catalog titles (both translated and original/non-translated Axis
 * movies & series) are disconnected and hidden across all public web & mobile views.
 */
export const HIDE_YOCINEMA_CATALOG = true;

/**
 * Controls whether Munowatch catalog titles are hidden across public web & mobile views.
 */
export const HIDE_MUNOWATCH_CATALOG = false;
export const YOCINEMA_ONLY_CATALOG = HIDE_MUNOWATCH_CATALOG && !HIDE_YOCINEMA_CATALOG;
export const CATALOG_PROVIDER_CACHE_SCOPE = HIDE_ALL_PUBLIC_CATALOG
  ? "empty"
  : HIDE_YOCINEMA_CATALOG
    ? "munowatch-live-v1"
    : YOCINEMA_ONLY_CATALOG
      ? "yocinema-only"
      : "all";

export type CatalogProviderRecordLike = {
  published?: boolean | null;
  yocinema_id?: string | null;
  munowatch_id?: string | null;
  munowatch_series_code?: string | null;
  slug?: string | null;
  poster_url?: string | null;
};

/** Returns true when a movie or series record is linked to YoCinema (translated or image proxy). */
export function isYocinemaCatalogRecord(
  row: { yocinema_id?: string | null; poster_url?: string | null } | null | undefined,
): boolean {
  if (!row) return false;
  if (typeof row.yocinema_id === "string" && row.yocinema_id.trim().length > 0) return true;
  if (typeof row.poster_url === "string" && row.poster_url.includes("/api/yocinema/")) return true;
  return false;
}

/** Returns true when a movie or series record originated from Munowatch. */
export function isMunowatchCatalogRecord(
  row: CatalogProviderRecordLike | null | undefined,
): boolean {
  if (!row) return false;
  if (typeof row.munowatch_id === "string" && row.munowatch_id.trim().length > 0) return true;
  if (
    typeof row.munowatch_series_code === "string" &&
    row.munowatch_series_code.trim().length > 0
  ) {
    return true;
  }
  if (typeof row.slug === "string" && /-mw-\d+$/i.test(row.slug.trim())) return true;
  if (typeof row.poster_url === "string" && row.poster_url.includes("/api/munowatch/")) {
    return true;
  }
  return false;
}

/**
 * Determines whether a movie or series record should be visible in public catalog views.
 * When `HIDE_ALL_PUBLIC_CATALOG` or `HIDE_YOCINEMA_CATALOG` is active, matching catalog records
 * are hidden from public views without deleting or modifying any database rows.
 * Unpublished/draft records (`published === false`) are always hidden from public views.
 */
export function isVisiblePublicCatalogRecord(
  row: CatalogProviderRecordLike | null | undefined,
): boolean {
  if (!row) return false;
  if (row.published === false) return false;
  if (HIDE_ALL_PUBLIC_CATALOG) return false;
  if (HIDE_YOCINEMA_CATALOG && isYocinemaCatalogRecord(row)) return false;
  if (YOCINEMA_ONLY_CATALOG) {
    return isYocinemaCatalogRecord(row);
  }
  return true;
}

/** Full projection used on movie detail pages (includes cast_details, crew, stills, trailer). */
export const MOVIE_SELECT =
  "id,slug,title,description,release_year,duration_minutes,age_rating,rating,imdb_rating_count,country,vj_name,cast_members,cast_details,crew,director,poster_url,backdrop_url,stills_url,trailer_url,qualities,is_featured,view_count,published,yocinema_id,yocinema_synced_at,munowatch_id,munowatch_series_code,created_at,updated_at,movie_genres(genres(id,name,slug)),movie_categories(categories(id,name,slug))";

/** Slim card projection used for homepage rows, browse grids, and search results (~75% smaller payload). */
export const MOVIE_CARD_SELECT =
  "id,slug,title,description,release_year,duration_minutes,age_rating,rating,imdb_rating_count,country,vj_name,director,cast_members,poster_url,backdrop_url,qualities,is_featured,view_count,published,yocinema_id,created_at,movie_genres(genres(id,name,slug)),movie_categories(categories(id,name,slug))";

export const SERIES_CARD_SELECT =
  "id,slug,title,description,release_year,age_rating,rating,genre,country,vj_name,cast_members,poster_url,backdrop_url,trailer_url,is_featured,published,yocinema_id,created_at,episodes(id)";

export type CastDetail = {
  name: string;
  role?: string;
  character?: string;
  castId?: string;
  avatarUrl?: string;
  index?: number;
};

export type CrewDetails = {
  directors?: CastDetail[];
  writers?: CastDetail[];
  producers?: CastDetail[];
};

type Raw = {
  movie_genres?: { genres: { id: string; name: string; slug: string } | null }[];
  movie_categories?: { categories: { id: string; name: string; slug: string } | null }[];
};

export type Movie = {
  id: string;
  slug: string;
  title: string;
  description: string;
  release_year: number;
  duration_minutes: number;
  age_rating: string;
  rating: number;
  imdb_rating_count: number;
  country: string;
  vj_name: string;
  cast_members: string[];
  cast_details: CastDetail[];
  crew: CrewDetails;
  director: string;
  poster_url: string;
  backdrop_url: string;
  stills_url: string;
  trailer_url: string;
  qualities: string[];
  is_featured: boolean;
  view_count: number;
  published: boolean;
  yocinema_id: string | null;
  yocinema_synced_at: string | null;
  munowatch_id?: string | null;
  external_movie_id?: string | null;
  created_at: string;
  genres: { id: string; name: string; slug: string }[];
  categories: { id: string; name: string; slug: string }[];
};

export type SeriesCardItem = {
  id: string;
  slug: string;
  title: string;
  description: string;
  release_year: number;
  age_rating: string;
  rating: number;
  genre: string;
  genres: { name: string; slug: string }[];
  country: string;
  vj_name: string;
  cast_members: string[];
  poster_url: string;
  backdrop_url: string;
  trailer_url: string;
  is_featured: boolean;
  published: boolean;
  yocinema_id: string | null;
  created_at: string;
  episode_count: number;
};

export type CatalogMediaType = "all" | "movie" | "series";

export type CatalogSearchItem =
  | { kind: "movie"; movie: Movie }
  | { kind: "series"; series: SeriesCardItem };

export type CatalogNamedFacet = {
  name: string;
  slug: string;
  count: number;
};

export type CatalogVjFacet = {
  name: string;
  count: number;
};

export type CatalogYearFacet = {
  year: number;
  count: number;
};

export type GenreRow = {
  id: string;
  name: string;
  slug: string;
  count: number;
  movies: Movie[];
};

export type HomepageCatalog = {
  featured: Movie | null;
  featuredList?: Movie[];
  trending: Movie[];
  latest: Movie[];
  most: Movie[];
  action: Movie[];
  comedy: Movie[];
  romance: Movie[];
  horror: Movie[];
  african: Movie[];
  recommended: Movie[];
  /** Movies dynamically grouped & sorted by YoCinema API categories/genres (most titles first). */
  categoryRows: GenreRow[];
  /** Top VJs aggregated directly from cached catalog movies. */
  topVjs?: Array<{ name: string; totalCount: number }>;
  totalCount: number;
};

export type PaginatedMoviesParams = {
  q?: string | undefined;
  genre?: string | undefined;
  category?: string | undefined;
  year?: string | undefined;
  vj?: string | undefined;
  sort?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
};

export type PaginatedMoviesResult = {
  items: Movie[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
  years: number[];
  vjs: string[];
};

export type CatalogSearchParams = {
  q?: string | undefined;
  type?: CatalogMediaType | undefined;
  genre?: string | undefined;
  category?: string | undefined;
  year?: string | undefined;
  vj?: string | undefined;
  sort?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
};

export type CatalogSearchResult = {
  items: CatalogSearchItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasMore: boolean;
  counts: {
    all: number;
    movies: number;
    series: number;
  };
  genres: CatalogNamedFacet[];
  categories: CatalogNamedFacet[];
  vjs: CatalogVjFacet[];
  years: CatalogYearFacet[];
};

export type QuickSearchItem = {
  id: string;
  slug: string;
  title: string;
  kind: "movie" | "series";
  release_year: number;
  rating: number;
  vj_name: string;
  poster_url: string;
  backdrop_url: string;
  yocinema_id: string | null;
  genre_label: string;
  episode_count?: number;
};

export type QuickSearchShortcut = {
  kind: "genre" | "category" | "vj" | "year";
  label: string;
  value: string;
  count: number;
};

export type QuickSearchResult = {
  items: QuickSearchItem[];
  shortcuts: QuickSearchShortcut[];
  totalMatches: number;
};

export type CatalogSummary = {
  categories: Array<{
    id: string;
    name: string;
    slug: string;
    count: number;
    image: string;
  }>;
  genres: Array<{
    id: string;
    name: string;
    slug: string;
    count: number;
    image: string;
  }>;
  vjs: Array<{
    name: string;
    movieCount: number;
    seriesCount: number;
    count: number;
    image: string;
  }>;
  years: Array<{
    year: number;
    movieCount: number;
    seriesCount: number;
    count: number;
  }>;
};

export function slugifyCatalogLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Strips redundant leading "VJ " prefix and filters generic placeholder labels like "Luganda". */
export function normalizeVjLabel(raw?: string | null): string {
  const cleaned = String(raw ?? "")
    .replace(/^\s*vj[\s.:-]+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (/^(luganda|unknown|none|n\/a|-)$/i.test(cleaned)) return "";
  return cleaned;
}

/** Splits a series `genre` string (e.g. "Action, Drama / Sci-Fi") into normalized genre entries. */
export function parseSeriesGenres(raw?: string | null): Array<{ name: string; slug: string }> {
  const input = String(raw ?? "").trim();
  if (!input || /^(n\/a|none|unknown|uncategorized|-)$/i.test(input)) return [];
  const parts = input
    .split(/[,/|·]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^(n\/a|none|unknown|uncategorized|-)$/i.test(part));
  const seen = new Set<string>();
  const out: Array<{ name: string; slug: string }> = [];
  for (const name of parts) {
    const slug = slugifyCatalogLabel(name);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ name, slug });
  }
  return out;
}

export function normaliseMovie(row: unknown): Movie {
  const r = row as Raw & Partial<Movie>;
  return {
    id: r.id ?? "",
    slug: r.slug ?? "",
    title: r.title ?? "",
    description: r.description ?? "",
    release_year: Number(r.release_year ?? new Date().getFullYear()),
    duration_minutes: Number(r.duration_minutes ?? 0),
    age_rating: r.age_rating ?? "PG-13",
    rating: Number(r.rating ?? 0),
    imdb_rating_count: Number(r.imdb_rating_count ?? 0),
    country: r.country ?? "",
    vj_name: normalizeVjLabel(r.vj_name),
    cast_members: Array.isArray(r.cast_members) ? r.cast_members : [],
    cast_details: Array.isArray(r.cast_details) ? r.cast_details : [],
    crew: r.crew && typeof r.crew === "object" ? r.crew : {},
    director: r.director ?? "",
    poster_url: r.poster_url ?? "",
    backdrop_url: r.backdrop_url ?? "",
    stills_url: r.stills_url ?? "",
    trailer_url: r.trailer_url ?? "",
    qualities: Array.isArray(r.qualities) ? r.qualities : [],
    is_featured: Boolean(r.is_featured),
    view_count: Number(r.view_count ?? 0),
    published: r.published ?? true,
    yocinema_id: r.yocinema_id ?? null,
    yocinema_synced_at: r.yocinema_synced_at ?? null,
    munowatch_id: r.munowatch_id ?? null,
    external_movie_id: r.external_movie_id ?? null,
    created_at: r.created_at ?? "",
    genres: Array.isArray(r.movie_genres)
      ? r.movie_genres.map((g) => g.genres!).filter(Boolean)
      : Array.isArray(r.genres)
        ? r.genres
        : [],
    categories: Array.isArray(r.movie_categories)
      ? r.movie_categories.map((c) => c.categories!).filter(Boolean)
      : Array.isArray(r.categories)
        ? r.categories
        : [],
  };
}

export function normaliseSeriesCard(row: unknown): SeriesCardItem {
  const r = row as Partial<SeriesCardItem> & { episodes?: Array<{ id?: string }> | null };
  const genreStr = String(r.genre ?? "").trim();
  return {
    id: r.id ?? "",
    slug: r.slug ?? "",
    title: r.title ?? "",
    description: r.description ?? "",
    release_year: Number(r.release_year ?? new Date().getFullYear()),
    age_rating: r.age_rating ?? "TV-14",
    rating: Number(r.rating ?? 0),
    genre: genreStr,
    genres: parseSeriesGenres(genreStr),
    country: r.country ?? "",
    vj_name: normalizeVjLabel(r.vj_name),
    cast_members: Array.isArray(r.cast_members) ? r.cast_members : [],
    poster_url: r.poster_url ?? "",
    backdrop_url: r.backdrop_url ?? "",
    trailer_url: r.trailer_url ?? "",
    is_featured: Boolean(r.is_featured),
    published: r.published ?? true,
    yocinema_id: r.yocinema_id ?? null,
    created_at: r.created_at ?? "",
    episode_count: Array.isArray(r.episodes)
      ? r.episodes.length
      : Number(r.episode_count ?? 0),
  };
}

const CATALOG_STALE_MS = 1000 * 60 * 2;
export const HOME_ISR_STALE_MS = 1000 * 60 * 60; // 3600s (matches home ISR window)
export const MOVIE_ISR_STALE_MS = 1000 * 60 * 60 * 24; // 86400s (matches movie detail ISR window)
const CATALOG_GC_MS = typeof window === "undefined" ? Infinity : 1000 * 60 * 15;
const CATALOG_LONG_GC_MS = typeof window === "undefined" ? Infinity : 1000 * 60 * 30;

export const homepageCatalogQuery = () =>
  queryOptions({
    queryKey: ["homepage-catalog"],
    staleTime: HOME_ISR_STALE_MS,
    gcTime: typeof window === "undefined" ? Infinity : HOME_ISR_STALE_MS,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<HomepageCatalog> => {
      const home = await fetchHomepageCatalog();
      if (typeof window !== "undefined") {
        seedLocalCatalogFromHomepage(home);
      }
      return home;
    },
  });

export const paginatedMoviesQuery = (params: PaginatedMoviesParams) =>
  queryOptions({
    queryKey: ["movies-paginated", params],
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<PaginatedMoviesResult> => {
      const res = await fetchPaginatedMovies({ data: params });
      if (typeof window !== "undefined" && res.items.length > 0) {
        rememberLocalCatalogMovies(res.items);
      }
      return res;
    },
  });

export const catalogSearchQuery = (params: CatalogSearchParams) =>
  queryOptions({
    queryKey: ["catalog-search", params],
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<CatalogSearchResult> => {
      const res = await fetchCatalogSearch({ data: params });
      if (typeof window !== "undefined" && res.items.length > 0) {
        const movies: Movie[] = [];
        const series: SeriesCardItem[] = [];
        for (const item of res.items) {
          if (item.kind === "movie") movies.push(item.movie);
          else series.push(item.series);
        }
        if (movies.length > 0) rememberLocalCatalogMovies(movies);
        if (series.length > 0) rememberLocalCatalogSeries(series);
      }
      return res;
    },
  });

export const quickSearchQuery = (q: string) =>
  queryOptions({
    queryKey: ["quick-search", q.trim().toLowerCase()],
    staleTime: 1000 * 60 * 3,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    enabled: q.trim().length > 0,
    queryFn: async (): Promise<QuickSearchResult> => {
      const res = await fetchQuickSearchSuggestions({ data: { q: q.trim() } });
      if (typeof window !== "undefined" && res.items.length > 0) {
        rememberLocalQuickSearchItems(res.items);
      }
      return res;
    },
  });

export const similarMoviesQuery = (movieId: string, genreIds: string[], yocinemaIds: string[]) =>
  queryOptions({
    queryKey: ["similar-movies", movieId, genreIds.join(","), yocinemaIds.join(",")],
    staleTime: 1000 * 60 * 5,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<Movie[]> =>
      fetchSimilarMovies({ data: { movieId, genreIds, yocinemaIds } }),
  });

export const catalogSummaryQuery = () =>
  queryOptions({
    queryKey: ["catalog-summary"],
    staleTime: 1000 * 60 * 5,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<CatalogSummary> => fetchCatalogSummary(),
  });

export const moviesQuery = () =>
  queryOptions({
    queryKey: ["movies"],
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const serverRows = await fetchCatalogMovies().catch(() => []);
      if (serverRows.length > 0) {
        if (typeof window !== "undefined") rememberLocalCatalogMovies(serverRows);
        return serverRows;
      }
      let query = supabase
        .from("movies")
        .select(MOVIE_CARD_SELECT)
        .eq("published", true);
      if (YOCINEMA_ONLY_CATALOG) {
        query = query.not("yocinema_id", "is", null).neq("yocinema_id", "");
      } else if (HIDE_YOCINEMA_CATALOG) {
        query = query.is("yocinema_id", null);
      }
      const { data, error } = await query.order("created_at", { ascending: false });
      const rows =
        !error && data ? data.filter(isVisiblePublicCatalogRecord).map(normaliseMovie) : [];
      if (typeof window !== "undefined" && rows.length > 0) {
        rememberLocalCatalogMovies(rows);
      }
      return rows;
    },
  });

export const movieQuery = (slug: string) =>
  queryOptions({
    queryKey: ["movie", slug],
    staleTime: MOVIE_ISR_STALE_MS,
    gcTime: typeof window === "undefined" ? Infinity : CATALOG_LONG_GC_MS,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const serverMovie = await fetchCatalogMovieBySlug({ data: { slug } }).catch(() => null);
      if (serverMovie) return serverMovie;
      const { data, error } = await supabase
        .from("movies")
        .select(MOVIE_SELECT)
        .eq("slug", slug)
        .maybeSingle();
      if (!error && data && isVisiblePublicCatalogRecord(data)) return normaliseMovie(data);
      return null;
    },
  });

export const genresQuery = () =>
  queryOptions({
    queryKey: ["genres"],
    staleTime: 1000 * 60 * 10,
    gcTime: CATALOG_LONG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const serverGenres = await fetchCatalogGenres().catch(() => []);
      if (serverGenres.length > 0) return serverGenres;
      const { data, error } = await supabase.from("genres").select("*").order("name");
      if (error) {
        if (isMissingRelationError(error)) return [];
        throw error;
      }
      return data ?? [];
    },
  });

export const categoriesQuery = () =>
  queryOptions({
    queryKey: ["categories"],
    staleTime: 1000 * 60 * 10,
    gcTime: CATALOG_LONG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const serverCats = await fetchCatalogCategories().catch(() => []);
      if (serverCats.length > 0) return serverCats;
      const { data, error } = await supabase.from("categories").select("*").order("name");
      if (error) {
        if (isMissingRelationError(error)) return [];
        throw error;
      }
      return data ?? [];
    },
  });

export const seriesListQuery = () =>
  queryOptions({
    queryKey: ["series"],
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const list = await fetchCatalogSeriesList().catch(() => []);
      if (typeof window !== "undefined" && list.length > 0) {
        rememberLocalCatalogSeries(list);
      }
      return list;
    },
  });

export const seriesQuery = (slug: string) =>
  queryOptions({
    queryKey: ["series", slug],
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => fetchCatalogSeriesBySlug({ data: { slug } }).catch(() => null),
  });

export const plansQuery = () =>
  queryOptions({
    queryKey: ["plans"],
    staleTime: 1000 * 60 * 10,
    gcTime: CATALOG_LONG_GC_MS,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const serverPlans = await fetchCatalogPlans().catch(() => []);
      if (serverPlans.length > 0) return serverPlans;
      const { data, error } = await supabase
        .from("subscription_plans")
        .select("*")
        .order("sort_order");
      if (error) {
        if (isMissingRelationError(error)) return [];
        throw error;
      }
      return data ?? [];
    },
  });

export function hasGenre(m: Movie, slug: string) {
  return m.genres.some((g) => g.slug === slug);
}
export function hasCategory(m: Movie, slug: string) {
  return m.categories.some((c) => c.slug === slug);
}

const CATALOG_QUERY_KEYS = [
  ["homepage-catalog"],
  ["movies-paginated"],
  ["catalog-search"],
  ["quick-search"],
  ["catalog-summary"],
  ["similar-movies"],
  ["movies"],
  ["movie"],
  ["series"],
  ["genres"],
  ["categories"],
  ["plans"],
] as const;

const PREVIEW_CACHE_MAX = 120;
const moviePreviewCache = new Map<string, Movie>();
const seriesPreviewCache = new Map<string, SeriesCardItem>();

/** Stores a slim Movie card in memory so clicking it renders MovieDetails / WatchMovie on frame 1 (0ms). */
export function rememberMoviePreview(movie: Movie | null | undefined): void {
  if (!movie?.slug || !movie?.id) return;
  if (moviePreviewCache.size >= PREVIEW_CACHE_MAX && !moviePreviewCache.has(movie.slug)) {
    const oldest = moviePreviewCache.keys().next().value;
    if (oldest) moviePreviewCache.delete(oldest);
  }
  moviePreviewCache.set(movie.slug, movie);
}

export function getMoviePreview(slug: string): Movie | undefined {
  const cached = moviePreviewCache.get(slug);
  if (!cached || cached.slug !== slug || !cached.id) return undefined;
  return cached;
}

/** Stores a slim SeriesCardItem in memory so clicking it renders SeriesDetails on frame 1 (0ms). */
export function rememberSeriesPreview(series: SeriesCardItem | null | undefined): void {
  if (!series?.slug) return;
  if (seriesPreviewCache.size >= PREVIEW_CACHE_MAX && !seriesPreviewCache.has(series.slug)) {
    const oldest = seriesPreviewCache.keys().next().value;
    if (oldest) seriesPreviewCache.delete(oldest);
  }
  seriesPreviewCache.set(series.slug, series);
}

export function getSeriesPreview(slug: string): SeriesCardItem | undefined {
  return seriesPreviewCache.get(slug);
}

type LocalQuickSearchEntry = {
  item: QuickSearchItem;
  titleLower: string;
  haystack: string;
};

const LOCAL_SEARCH_INDEX_MAX = 800;
const localQuickSearchIndex = new Map<string, LocalQuickSearchEntry>();

function upsertLocalQuickSearchItem(item: QuickSearchItem, extraTokens = ""): void {
  if (!item.slug || !item.title) return;
  const key = `${item.kind}:${item.slug}`;
  if (localQuickSearchIndex.size >= LOCAL_SEARCH_INDEX_MAX && !localQuickSearchIndex.has(key)) {
    const oldest = localQuickSearchIndex.keys().next().value;
    if (oldest) localQuickSearchIndex.delete(oldest);
  }
  const titleLower = item.title.toLowerCase();
  const vjLower = item.vj_name ? `vj ${item.vj_name.toLowerCase()} ${item.vj_name.toLowerCase()}` : "";
  const haystack = `${titleLower}\n${vjLower}\n${item.release_year || ""}\n${item.genre_label.toLowerCase()}\n${item.kind}\n${extraTokens.toLowerCase()}`;
  localQuickSearchIndex.set(key, { item, titleLower, haystack });
}

export function rememberLocalCatalogMovies(movies: Movie[]): void {
  for (const m of movies) {
    if (!m?.slug || !m?.title) continue;
    rememberMoviePreview(m);
    const extra = [
      ...m.genres.map((g) => g.name),
      ...m.categories.map((c) => c.name),
      m.country,
      m.director,
    ]
      .filter(Boolean)
      .join(" ");
    upsertLocalQuickSearchItem(
      {
        id: m.id,
        slug: m.slug,
        title: m.title,
        kind: "movie",
        release_year: m.release_year,
        rating: m.rating,
        vj_name: m.vj_name,
        poster_url: m.poster_url,
        backdrop_url: m.backdrop_url,
        yocinema_id: m.yocinema_id,
        genre_label: m.genres[0]?.name ?? m.categories[0]?.name ?? "",
      },
      extra,
    );
  }
}

export function rememberLocalCatalogSeries(seriesList: SeriesCardItem[]): void {
  for (const s of seriesList) {
    if (!s?.slug || !s?.title) continue;
    rememberSeriesPreview(s);
    const extra = [...s.genres.map((g) => g.name), s.genre, s.country, "tv series"]
      .filter(Boolean)
      .join(" ");
    upsertLocalQuickSearchItem(
      {
        id: s.id,
        slug: s.slug,
        title: s.title,
        kind: "series",
        release_year: s.release_year,
        rating: s.rating,
        vj_name: s.vj_name,
        poster_url: s.poster_url,
        backdrop_url: s.backdrop_url,
        yocinema_id: s.yocinema_id,
        genre_label: s.genres[0]?.name ?? "TV Series",
        episode_count: s.episode_count,
      },
      extra,
    );
  }
}

export function rememberLocalQuickSearchItems(items: QuickSearchItem[]): void {
  for (const item of items) {
    upsertLocalQuickSearchItem(item);
  }
}

export function seedLocalCatalogFromHomepage(home: HomepageCatalog | null | undefined): void {
  if (!home) return;
  const all: Movie[] = [];
  if (home.featured) all.push(home.featured);
  for (const list of [
    home.featuredList,
    home.trending,
    home.latest,
    home.most,
    home.action,
    home.comedy,
    home.romance,
    home.horror,
    home.african,
    home.recommended,
  ]) {
    if (Array.isArray(list)) all.push(...list);
  }
  for (const row of home.categoryRows ?? []) {
    if (Array.isArray(row.movies)) all.push(...row.movies);
  }
  rememberLocalCatalogMovies(all);
}

/**
 * Instant (<1ms) client-side search across already-loaded translated movies, series, and recent
 * quick-search results so typing in GlobalSearchBar displays matches immediately on keystroke.
 */
export function searchLocalTranslatedCatalog(rawQuery: string, limit = 200): QuickSearchItem[] {
  const q = rawQuery.trim().toLowerCase().replace(/\s+/g, " ");
  if (!q || localQuickSearchIndex.size === 0) return [];
  const tokens = q.split(" ").filter(Boolean);
  if (tokens.length === 0) return [];

  const scored: Array<{ score: number; item: QuickSearchItem }> = [];
  for (const entry of localQuickSearchIndex.values()) {
    let matched = true;
    for (let i = 0; i < tokens.length; i++) {
      if (!entry.haystack.includes(tokens[i]!)) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    let score = 10;
    if (entry.titleLower === q) score += 120;
    else if (entry.titleLower.startsWith(q)) score += 85;
    else if (entry.titleLower.includes(q)) score += 60;
    else {
      for (const tok of tokens) {
        if (entry.titleLower.includes(tok)) score += 20;
      }
    }
    scored.push({ score, item: entry.item });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.item.rating - a.item.rating ||
      b.item.release_year - a.item.release_year,
  );
  return scored.slice(0, limit).map((s) => s.item);
}

export function clearLocalTranslatedCatalogIndex(): void {
  localQuickSearchIndex.clear();
}

/**
 * Invalidates both the server-side catalog SWR cache (and mobile catalog ETag epoch)
 * and all browser TanStack Query catalog entries so admin edits appear immediately.
 */
export async function invalidateCatalogClientAndServer(qc: QueryClient): Promise<void> {
  moviePreviewCache.clear();
  seriesPreviewCache.clear();
  localQuickSearchIndex.clear();
  await invalidateCatalogCacheFn().catch(() => {});
  await Promise.all(
    CATALOG_QUERY_KEYS.map((queryKey) => qc.invalidateQueries({ queryKey })),
  );
}

