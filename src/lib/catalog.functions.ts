import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  CATALOG_PROVIDER_CACHE_SCOPE,
  HIDE_ALL_PUBLIC_CATALOG,
  HIDE_YOCINEMA_CATALOG,
  MOVIE_CARD_SELECT,
  MOVIE_SELECT,
  SERIES_CARD_SELECT,
  YOCINEMA_ONLY_CATALOG,
  hasCategory,
  hasGenre,
  isVisiblePublicCatalogRecord,
  normaliseMovie,
  normaliseSeriesCard,
  slugifyCatalogLabel,
  type CatalogMediaType,
  type CatalogNamedFacet,
  type CatalogSearchItem,
  type CatalogSearchResult,
  type CatalogSummary,
  type CatalogVjFacet,
  type CatalogYearFacet,
  type GenreRow,
  type HomepageCatalog,
  type Movie,
  type PaginatedMoviesResult,
  type QuickSearchItem,
  type QuickSearchResult,
  type QuickSearchShortcut,
  type SeriesCardItem,
} from "./catalog";

const ROW_CAP = 10;
const HOMEPAGE_CATEGORY_ROWS_CAP = 4;

async function assertTranslatedAccess(contextLabel: string): Promise<void> {
  const { assertProviderAccessForCurrentRequest } = await import("./content-preference.server");
  await assertProviderAccessForCurrentRequest("translated", { contextLabel });
}

/** Returns the primary YoCinema API category/genre name used when sorting movies by category. */
export function getPrimaryYocinemaCategory(movie: Movie): string {
  const first = movie.genres
    .map((g) => g.name.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))[0];
  return first || "Uncategorized";
}

/** Sorts movies alphabetically by their primary YoCinema API category/genre, then newest & highest rated. */
export function sortMoviesByYocinemaCategory(movies: Movie[]): Movie[] {
  return [...movies].sort((a, b) => {
    const catCmp = getPrimaryYocinemaCategory(a).localeCompare(getPrimaryYocinemaCategory(b));
    if (catCmp !== 0) return catCmp;
    const yearDiff = b.release_year - a.release_year;
    if (yearDiff !== 0) return yearDiff;
    const ratingDiff = b.rating - a.rating;
    if (ratingDiff !== 0) return ratingDiff;
    return a.title.localeCompare(b.title);
  });
}

/** Groups movies by all synced YoCinema API categories/genres, ordered by movie count descending. */
export function groupMoviesByYocinemaCategories(
  movies: Movie[],
  genres: Array<{ id: string; name: string; slug: string }>,
  rowCap = ROW_CAP,
): GenreRow[] {
  const bySlug = new Map<string, { id: string; name: string; slug: string; movies: Movie[] }>();
  for (const g of genres) {
    bySlug.set(g.slug, { id: g.id, name: g.name, slug: g.slug, movies: [] });
  }
  for (const m of movies) {
    for (const g of m.genres) {
      let bucket = bySlug.get(g.slug);
      if (!bucket) {
        bucket = { id: g.id, name: g.name, slug: g.slug, movies: [] };
        bySlug.set(g.slug, bucket);
      }
      bucket.movies.push(m);
    }
  }

  return Array.from(bySlug.values())
    .filter((b) => b.movies.length > 0)
    .sort((a, b) => b.movies.length - a.movies.length || a.name.localeCompare(b.name))
    .map((b) => ({
      id: b.id,
      name: b.name,
      slug: b.slug,
      count: b.movies.length,
      movies: [...b.movies]
        .sort(
          (a, c) =>
            c.release_year - a.release_year ||
            c.rating - a.rating ||
            c.created_at.localeCompare(a.created_at),
        )
        .slice(0, rowCap),
    }));
}

const CATALOG_PAGE_CHUNK = 1000;
const CATALOG_MAX_MOVIES = 6000;
const CATALOG_MAX_SERIES = 3000;

/**
 * Loads published slim movies on the server and caches them via SWR
 * (5m fresh, 30m stale-while-revalidate, in-flight deduplicated, stale fallback on error).
 * Filters hidden YoCinema rows in SQL so Supabase never transfers discarded rows, and caps
 * DB wait time so slow DB connections never stall live search or catalog browsing.
 */
async function getCachedSlimMovies(): Promise<Movie[]> {
  if (HIDE_ALL_PUBLIC_CATALOG) return [];
  const { catalogCache } = await import("./cache.server");
  return catalogCache.getOrLoad(
    `catalog:movies:slim:v9:${CATALOG_PROVIDER_CACHE_SCOPE}`,
    async () => {
      const [{ supabaseAdmin }, { loadLiveMunowatchCatalog }] = await Promise.all([
        import("@/integrations/supabase/client.server"),
        import("./munowatch-live.server"),
      ]);

      const loadDbMovies = async (): Promise<{ movies: Movie[]; partial: boolean }> => {
        const all: Movie[] = [];
        let partial = false;
        const dbDeadline = Date.now() + 1_200;
        for (let from = 0; from < CATALOG_MAX_MOVIES; from += CATALOG_PAGE_CHUNK) {
          if (from > 0 && Date.now() >= dbDeadline) {
            partial = true;
            break;
          }
          const to = from + CATALOG_PAGE_CHUNK - 1;
          let query = supabaseAdmin
            .from("movies")
            .select(MOVIE_CARD_SELECT)
            .eq("published", true);
          if (YOCINEMA_ONLY_CATALOG) {
            query = query.not("yocinema_id", "is", null).neq("yocinema_id", "");
          } else if (HIDE_YOCINEMA_CATALOG) {
            // Exclude hidden YoCinema rows in SQL instead of transferring & discarding them in JS
            query = query.is("yocinema_id", null);
          }
          const { data, error } = await query
            .order("created_at", { ascending: false })
            .range(from, to);
          if (error) {
            partial = true;
            break;
          }
          const rawBatch = data ?? [];
          const batch = rawBatch.filter(isVisiblePublicCatalogRecord).map(normaliseMovie);
          all.push(...batch);
          if (rawBatch.length < CATALOG_PAGE_CHUNK) break;
        }
        return { movies: all, partial };
      };

      const dbMoviesWithBudget = (async (): Promise<{ movies: Movie[]; partial: boolean }> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            loadDbMovies().catch(() => ({ movies: [] as Movie[], partial: true })),
            new Promise<{ movies: Movie[]; partial: boolean }>((resolve) => {
              timer = setTimeout(() => resolve({ movies: [], partial: true }), 1_500);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      })();

      const [liveCatalog, dbMoviesResult, unpublishedMod] = await Promise.all([
        loadLiveMunowatchCatalog().catch(() => ({ movies: [] as Movie[], series: [] })),
        dbMoviesWithBudget,
        import("./unpublished-movies.server")
          .then(async (m) => ({
            snap: await m.getUnpublishedMoviesSnapshot(),
            isLiveMovieUnpublished: m.isLiveMovieUnpublished,
          }))
          .catch(() => null),
      ]);

      const dbMovies = dbMoviesResult.movies;
      if (dbMoviesResult.partial && liveCatalog.movies.length === 0) {
        throw new Error("Catalog DB load timed out or returned partial results");
      }

      // Merge live Munowatch dashboard movies first, then any non-YoCinema DB movies without duplicating IDs/slugs
      const seenIds = new Set<string>();
      const seenSlugs = new Set<string>();
      const seenMunowatchIds = new Set<string>();
      const merged: Movie[] = [];

      const isHidden = (m: Movie) =>
        Boolean(unpublishedMod && unpublishedMod.isLiveMovieUnpublished(m, unpublishedMod.snap));

      for (const m of liveCatalog.movies) {
        if (!m.id || !m.slug || seenIds.has(m.id) || seenSlugs.has(m.slug)) continue;
        if (isHidden(m)) continue;
        seenIds.add(m.id);
        seenSlugs.add(m.slug);
        if (m.munowatch_id) seenMunowatchIds.add(m.munowatch_id);
        merged.push(m);
      }

      for (const m of dbMovies) {
        if (!m.id || !m.slug || seenIds.has(m.id) || seenSlugs.has(m.slug)) continue;
        if (m.munowatch_id && seenMunowatchIds.has(m.munowatch_id)) continue;
        if (isHidden(m)) continue;
        seenIds.add(m.id);
        seenSlugs.add(m.slug);
        if (m.munowatch_id) seenMunowatchIds.add(m.munowatch_id);
        merged.push(m);
      }

      if (dbMoviesResult.partial && merged.length === 0) {
        throw new Error("Refusing to cache empty partial catalog result");
      }

      return merged;
    },
    {
      ttlMs: 5 * 60_000,
      staleTtlMs: 30 * 60_000,
      allowDistributed: false,
      fallbackToStaleOnError: true,
    },
  );
}

/** Loads live series strictly from the new MunoWatch API (no legacy Supabase DB series rows). */
async function getCachedSlimSeries(): Promise<SeriesCardItem[]> {
  if (HIDE_ALL_PUBLIC_CATALOG) return [];
  const { catalogCache } = await import("./cache.server");
  const cacheKey = `catalog:series:slim:v5:${CATALOG_PROVIDER_CACHE_SCOPE}`;
  const result = await catalogCache.getOrLoad(
    cacheKey,
    async () => {
      const { loadLiveMunowatchCatalog } = await import("./munowatch-live.server");
      const liveCatalog = await loadLiveMunowatchCatalog().catch(() => ({
        movies: [],
        series: [] as SeriesCardItem[],
      }));

      const seenIds = new Set<string>();
      const seenSlugs = new Set<string>();
      const deduped: SeriesCardItem[] = [];
      for (const s of liveCatalog.series) {
        if (!s.id || !s.slug || seenIds.has(s.id) || seenSlugs.has(s.slug)) continue;
        seenIds.add(s.id);
        seenSlugs.add(s.slug);
        deduped.push(s);
      }
      return deduped;
    },
    {
      ttlMs: 5 * 60_000,
      staleTtlMs: 30 * 60_000,
      allowDistributed: false,
      fallbackToStaleOnError: true,
    },
  );
  if (result.length === 0) {
    catalogCache.invalidate(cacheKey);
  }
  return result;
}

const VALID_MIN_YEAR = 1950;

function isValidCatalogYear(year: number): boolean {
  return Number.isInteger(year) && year >= VALID_MIN_YEAR && year <= new Date().getUTCFullYear() + 2;
}

function tokenizeSearchQuery(raw: string): string[] {
  return raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

type SearchableFields = {
  kind: "movie" | "series";
  title: string;
  titleLower: string;
  description: string;
  descLower: string;
  release_year: number;
  yearStr: string;
  vj_name: string;
  vjLower: string;
  vjWithPrefix: string;
  director: string;
  directorLower: string;
  country: string;
  countryLower: string;
  cast_members: string[];
  castLower: string[];
  genreNames: string[];
  genreNamesLower: string[];
  genreSlugs: string[];
  genreSlugsLower: string[];
  genreSlugifiedNames: string[];
  categoryNames: string[];
  categoryNamesLower: string[];
  categorySlugs: string[];
  categorySlugsLower: string[];
  categorySlugifiedNames: string[];
  primaryGenre: string;
  haystack: string;
  rating: number;
  view_count: number;
  created_at: string;
};

type IndexedMovieEntry = {
  movie: Movie;
  fields: SearchableFields;
};

type IndexedSeriesEntry = {
  series: SeriesCardItem;
  fields: SearchableFields;
};

type CatalogFacetSet = {
  genres: CatalogNamedFacet[];
  categories: CatalogNamedFacet[];
  vjs: CatalogVjFacet[];
  years: CatalogYearFacet[];
};

const SERIES_KIND_KEYWORDS = ["series", "tv", "show", "shows", "season", "episodes"];
const MOVIE_KIND_KEYWORDS = ["movie", "movies", "film", "films"];

function buildSearchableFields(raw: {
  kind: "movie" | "series";
  title: string;
  description: string;
  release_year: number;
  vj_name: string;
  director: string;
  country: string;
  cast_members: string[];
  genreNames: string[];
  genreSlugs: string[];
  categoryNames: string[];
  categorySlugs: string[];
  rating: number;
  view_count: number;
  created_at: string;
}): SearchableFields {
  const titleLower = raw.title.toLowerCase();
  const vjLower = raw.vj_name.toLowerCase();
  const vjWithPrefix = vjLower ? `vj ${vjLower}` : "";
  const yearStr = String(raw.release_year || "");
  const directorLower = raw.director.toLowerCase();
  const countryLower = raw.country.toLowerCase();
  const descLower = raw.description.toLowerCase();
  const castLower = raw.cast_members.map((c) => c.toLowerCase());
  const genreNamesLower = raw.genreNames.map((g) => g.toLowerCase());
  const genreSlugsLower = raw.genreSlugs.map((g) => g.toLowerCase());
  const genreSlugifiedNames = raw.genreNames.map((n) => slugifyCatalogLabel(n));
  const categoryNamesLower = raw.categoryNames.map((c) => c.toLowerCase());
  const categorySlugsLower = raw.categorySlugs.map((c) => c.toLowerCase());
  const categorySlugifiedNames = raw.categoryNames.map((n) => slugifyCatalogLabel(n));
  const primaryGenre =
    [...raw.genreNames].sort((a, b) => a.localeCompare(b))[0] ?? "Uncategorized";
  const kindKeywords = raw.kind === "series" ? SERIES_KIND_KEYWORDS : MOVIE_KIND_KEYWORDS;

  // Single precomputed lowercase haystack enables sub-microsecond rejection of non-matching items
  const haystack = [
    titleLower,
    vjWithPrefix,
    yearStr,
    genreNamesLower.join(" "),
    genreSlugsLower.join(" "),
    categoryNamesLower.join(" "),
    categorySlugsLower.join(" "),
    castLower.join(" "),
    directorLower,
    countryLower,
    kindKeywords.join(" "),
    descLower,
  ].join("\n");

  return {
    ...raw,
    titleLower,
    descLower,
    yearStr,
    vjLower,
    vjWithPrefix,
    directorLower,
    countryLower,
    castLower,
    genreNamesLower,
    genreSlugsLower,
    genreSlugifiedNames,
    categoryNamesLower,
    categorySlugsLower,
    categorySlugifiedNames,
    primaryGenre,
    haystack,
  };
}

function movieToSearchable(m: Movie): SearchableFields {
  return buildSearchableFields({
    kind: "movie",
    title: m.title,
    description: m.description,
    release_year: m.release_year,
    vj_name: m.vj_name,
    director: m.director,
    country: m.country,
    cast_members: m.cast_members,
    genreNames: m.genres.map((g) => g.name),
    genreSlugs: m.genres.map((g) => g.slug),
    categoryNames: m.categories.map((c) => c.name),
    categorySlugs: m.categories.map((c) => c.slug),
    rating: m.rating,
    view_count: m.view_count,
    created_at: m.created_at,
  });
}

function seriesToSearchable(s: SeriesCardItem): SearchableFields {
  return buildSearchableFields({
    kind: "series",
    title: s.title,
    description: s.description,
    release_year: s.release_year,
    vj_name: s.vj_name,
    director: "",
    country: s.country,
    cast_members: s.cast_members,
    genreNames: s.genres.map((g) => g.name),
    genreSlugs: s.genres.map((g) => g.slug),
    categoryNames: ["TV Series"],
    categorySlugs: ["tv-series"],
    rating: s.rating,
    view_count: s.episode_count,
    created_at: s.created_at,
  });
}

// WeakMap caches keyed by the cached baseMovies / baseSeries array instances so every search keystroke
// avoids re-allocating thousands of objects, lowercasing strings, or recomputing catalog facets.
const indexedMoviesCache = new WeakMap<
  Movie[],
  { entries: IndexedMovieEntry[]; slugSet: Set<string>; facets: CatalogFacetSet }
>();
const indexedSeriesCache = new WeakMap<
  SeriesCardItem[],
  { entries: IndexedSeriesEntry[]; slugSet: Set<string>; facets: CatalogFacetSet }
>();
const combinedFacetsCache = new WeakMap<Movie[], WeakMap<SeriesCardItem[], CatalogFacetSet>>();

function getIndexedMovies(movies: Movie[]) {
  const existing = indexedMoviesCache.get(movies);
  if (existing) return existing;
  const entries: IndexedMovieEntry[] = new Array(movies.length);
  const slugSet = new Set<string>();
  const allFields: SearchableFields[] = new Array(movies.length);
  for (let i = 0; i < movies.length; i++) {
    const movie = movies[i]!;
    const fields = movieToSearchable(movie);
    entries[i] = { movie, fields };
    allFields[i] = fields;
    slugSet.add(movie.slug);
  }
  const built = { entries, slugSet, facets: buildFacetsFromItems(allFields) };
  indexedMoviesCache.set(movies, built);
  return built;
}

function getIndexedSeries(seriesList: SeriesCardItem[]) {
  const existing = indexedSeriesCache.get(seriesList);
  if (existing) return existing;
  const entries: IndexedSeriesEntry[] = new Array(seriesList.length);
  const slugSet = new Set<string>();
  const allFields: SearchableFields[] = new Array(seriesList.length);
  for (let i = 0; i < seriesList.length; i++) {
    const series = seriesList[i]!;
    const fields = seriesToSearchable(series);
    entries[i] = { series, fields };
    allFields[i] = fields;
    slugSet.add(series.slug);
  }
  const built = { entries, slugSet, facets: buildFacetsFromItems(allFields) };
  indexedSeriesCache.set(seriesList, built);
  return built;
}

function getCachedBaseFacets(
  baseMovies: Movie[],
  baseSeries: SeriesCardItem[],
  type: CatalogMediaType,
): CatalogFacetSet {
  const movieIdx = getIndexedMovies(baseMovies);
  if (type === "movie") return movieIdx.facets;
  const seriesIdx = getIndexedSeries(baseSeries);
  if (type === "series") return seriesIdx.facets;

  let bySeries = combinedFacetsCache.get(baseMovies);
  if (!bySeries) {
    bySeries = new WeakMap();
    combinedFacetsCache.set(baseMovies, bySeries);
  }
  const existing = bySeries.get(baseSeries);
  if (existing) return existing;

  const combinedFields: SearchableFields[] = [];
  for (const e of movieIdx.entries) combinedFields.push(e.fields);
  for (const e of seriesIdx.entries) combinedFields.push(e.fields);
  const facets = buildFacetsFromItems(combinedFields);
  bySeries.set(baseSeries, facets);
  return facets;
}

/**
 * Multi-token relevance scorer across pre-lowercased title, genres, categories, VJ (with or without
 * "VJ " prefix), release year, cast, director, country, media kind ("series"/"movie"), and synopsis.
 * Returns 0 when the item does not match all query tokens.
 */
function scoreSearchFields(fields: SearchableFields, rawQuery: string, tokens: string[]): number {
  if (!rawQuery || tokens.length === 0) return 1;

  // Fast reject: if any token is completely absent from the combined haystack, skip immediately
  for (let i = 0; i < tokens.length; i++) {
    if (!fields.haystack.includes(tokens[i]!)) return 0;
  }

  const title = fields.titleLower;
  const vj = fields.vjLower;
  const vjWithPrefix = fields.vjWithPrefix;
  const yearStr = fields.yearStr;
  const director = fields.directorLower;
  const country = fields.countryLower;
  const desc = fields.descLower;
  const cast = fields.castLower;
  const genres = fields.genreNamesLower;
  const genreSlugs = fields.genreSlugsLower;
  const categories = fields.categoryNamesLower;
  const categorySlugs = fields.categorySlugsLower;
  const kindKeywords = fields.kind === "series" ? SERIES_KIND_KEYWORDS : MOVIE_KIND_KEYWORDS;

  // Every query token must match at least one searchable attribute (allowing "vj junior" or "action 2024")
  let tokenScore = 0;
  let titleTokenHits = 0;
  for (const tok of tokens) {
    if (tok === "vj" && vj) {
      tokenScore += 8;
      continue;
    }
    if (title.includes(tok)) {
      titleTokenHits++;
      tokenScore += title.startsWith(tok) ? 30 : 22;
      continue;
    }
    if (genres.some((g) => g.includes(tok)) || genreSlugs.some((s) => s.includes(tok))) {
      tokenScore += 18;
      continue;
    }
    if (categories.some((c) => c.includes(tok)) || categorySlugs.some((s) => s.includes(tok))) {
      tokenScore += 16;
      continue;
    }
    if (vj && (vj.includes(tok) || vjWithPrefix.includes(tok))) {
      tokenScore += 18;
      continue;
    }
    if (yearStr === tok) {
      tokenScore += 15;
      continue;
    }
    if (cast.some((c) => c.includes(tok)) || (director && director.includes(tok))) {
      tokenScore += 14;
      continue;
    }
    if (country && country.includes(tok)) {
      tokenScore += 10;
      continue;
    }
    if (kindKeywords.includes(tok)) {
      tokenScore += 8;
      continue;
    }
    if (desc && desc.includes(tok)) {
      tokenScore += 5;
      continue;
    }
    return 0;
  }

  let bonus = 0;
  if (title === rawQuery) bonus += 120;
  else if (title.startsWith(rawQuery)) bonus += 85;
  else if (title.includes(rawQuery)) bonus += 60;
  else if (titleTokenHits === tokens.length) bonus += 40;

  if (vj && (vj === rawQuery || vjWithPrefix === rawQuery)) bonus += 45;
  if (genres.some((g) => g === rawQuery)) bonus += 35;
  if (categories.some((c) => c === rawQuery)) bonus += 30;

  return tokenScore + bonus;
}

function matchesFacetFilters(
  fields: SearchableFields,
  filters: { genre: string; category: string; year: string; vj: string },
): boolean {
  if (filters.genre) {
    const gMatch =
      fields.genreSlugs.includes(filters.genre) ||
      fields.genreSlugifiedNames.includes(filters.genre);
    if (!gMatch) return false;
  }
  if (filters.category) {
    const cMatch =
      fields.categorySlugs.includes(filters.category) ||
      fields.categorySlugifiedNames.includes(filters.category);
    if (!cMatch) return false;
  }
  if (filters.year && fields.yearStr !== filters.year) return false;
  if (filters.vj && fields.vjLower !== filters.vj) return false;
  return true;
}

function buildFacetsFromItems(items: SearchableFields[]): CatalogFacetSet {
  const genreMap = new Map<string, { name: string; slug: string; count: number }>();
  const categoryMap = new Map<string, { name: string; slug: string; count: number }>();
  const vjMap = new Map<string, { name: string; count: number }>();
  const yearMap = new Map<number, number>();

  for (const item of items) {
    for (let i = 0; i < item.genreSlugs.length; i++) {
      const slug = item.genreSlugs[i]!;
      const name = item.genreNames[i] ?? slug;
      const prev = genreMap.get(slug);
      if (prev) prev.count++;
      else genreMap.set(slug, { name, slug, count: 1 });
    }
    for (let i = 0; i < item.categorySlugs.length; i++) {
      const slug = item.categorySlugs[i]!;
      const name = item.categoryNames[i] ?? slug;
      const prev = categoryMap.get(slug);
      if (prev) prev.count++;
      else categoryMap.set(slug, { name, slug, count: 1 });
    }
    if (item.vj_name) {
      const key = item.vjLower;
      const prev = vjMap.get(key);
      if (prev) prev.count++;
      else vjMap.set(key, { name: item.vj_name, count: 1 });
    }
    if (isValidCatalogYear(item.release_year)) {
      yearMap.set(item.release_year, (yearMap.get(item.release_year) ?? 0) + 1);
    }
  }

  return {
    genres: [...genreMap.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    ),
    categories: [...categoryMap.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    ),
    vjs: [...vjMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    years: [...yearMap.entries()]
      .map(([year, count]) => ({ year, count }))
      .sort((a, b) => b.year - a.year),
  };
}

/** Curated, capped homepage payload grouped by YoCinema API categories (~60-150 slim movies instead of 490+ full rows). */
export const fetchHomepageCatalog = createServerFn({ method: "GET" }).handler(
  async (): Promise<HomepageCatalog> => {
    await assertTranslatedAccess("fetchHomepageCatalog");
    if (HIDE_ALL_PUBLIC_CATALOG) {
      return {
        featured: null,
        featuredList: [],
        trending: [],
        latest: [],
        most: [],
        action: [],
        comedy: [],
        romance: [],
        horror: [],
        african: [],
        recommended: [],
        categoryRows: [],
        topVjs: [],
        totalCount: 0,
      };
    }
    const { getIsrHomeRows } = await import("./movie-isr.server");
    const slimCard = (m: Movie, keepFullDescription = false): Movie => ({
      ...m,
      description: keepFullDescription
        ? m.description
        : m.description.length <= 90
          ? m.description
          : `${m.description.slice(0, 87).trimEnd()}…`,
      backdrop_url:
        keepFullDescription || (m.backdrop_url && m.backdrop_url !== m.poster_url)
          ? m.backdrop_url
          : "",
      categories: keepFullDescription ? m.categories : [],
      qualities: keepFullDescription ? m.qualities : [],
      imdb_rating_count: keepFullDescription ? m.imdb_rating_count : 0,
      yocinema_synced_at: keepFullDescription ? m.yocinema_synced_at : null,
      is_featured: keepFullDescription ? m.is_featured : false,
      cast_members: [],
      cast_details: [],
      crew: {},
      director: "",
      stills_url: "",
      trailer_url: "",
    });
    const slimList = (list: Movie[]) => list.map((m) => slimCard(m, false));

    const payload = await getIsrHomeRows(
      `v8:${CATALOG_PROVIDER_CACHE_SCOPE}`,
      async () => {
        const [movies, genres] = await Promise.all([
          getCachedSlimMovies(),
          fetchCatalogGenres(),
        ]);
        const by = (fn: (m: Movie) => boolean) => movies.filter(fn).slice(0, ROW_CAP);
        const sorted = (f: (a: Movie, b: Movie) => number) => [...movies].sort(f).slice(0, ROW_CAP);

        const trendingList = by((m) => hasCategory(m, "trending"));
        const effectiveTrending =
          trendingList.length > 0 ? trendingList : sorted((a, b) => b.rating - a.rating);
        const categoryRows = groupMoviesByYocinemaCategories(movies, genres, ROW_CAP)
          .slice(0, HOMEPAGE_CATEGORY_ROWS_CAP)
          .map((row) => ({ ...row, movies: slimList(row.movies) }));

        const vjCounts = new Map<string, { name: string; totalCount: number }>();
        for (const m of movies) {
          const cleanVj = m.vj_name.trim().replace(/^vj\s+/i, "").trim();
          if (!cleanVj) continue;
          const key = cleanVj.toLowerCase();
          const prev = vjCounts.get(key);
          if (prev) prev.totalCount++;
          else vjCounts.set(key, { name: cleanVj, totalCount: 1 });
        }
        const topVjs = [...vjCounts.values()]
          .sort((a, b) => b.totalCount - a.totalCount || a.name.localeCompare(b.name))
          .slice(0, 12);

        const explicitFeatured = movies.filter((m) => m.is_featured).slice(0, 6);
        const featuredList: Movie[] = [...explicitFeatured];
        if (featuredList.length < 2) {
          const seen = new Set(featuredList.map((m) => m.id));
          for (const candidate of [...effectiveTrending, ...movies]) {
            if (seen.has(candidate.id)) continue;
            seen.add(candidate.id);
            featuredList.push(candidate);
            if (featuredList.length >= 5) break;
          }
        }
        const slimFeaturedList = featuredList.map((m) => slimCard(m, true));

        const hasCategoryRows = categoryRows.length > 0;

        return {
          featured: slimFeaturedList[0] ?? (movies[0] ? slimCard(movies[0], true) : null),
          featuredList: slimFeaturedList,
          trending: slimList(effectiveTrending),
          latest: slimList(
            sorted(
              (a, b) => b.release_year - a.release_year || b.created_at.localeCompare(a.created_at),
            ),
          ),
          most: slimList(sorted((a, b) => b.view_count - a.view_count)),
          action: hasCategoryRows ? [] : slimList(by((m) => hasGenre(m, "action"))),
          comedy: hasCategoryRows ? [] : slimList(by((m) => hasGenre(m, "comedy"))),
          romance: hasCategoryRows ? [] : slimList(by((m) => hasGenre(m, "romance"))),
          horror: hasCategoryRows ? [] : slimList(by((m) => hasGenre(m, "horror"))),
          african: slimList(by((m) => hasCategory(m, "african"))),
          recommended: slimList(sorted((a, b) => b.rating - a.rating)),
          categoryRows,
          topVjs,
          totalCount: movies.length,
        };
      },
      (res) => res.totalCount > 0 || res.trending.length > 0,
    );

    // Fire-and-forget server keep-alive & Hop-1 pre-warm for featured/trending movies (throttled every 6m)
    if (!HIDE_YOCINEMA_CATALOG) {
      const warmIds = [...(payload.featuredList ?? []), ...(payload.trending ?? []).slice(0, 4)]
        .map((m) => m?.yocinema_id)
        .filter((id): id is string => Boolean(id));
      if (warmIds.length > 0) {
        void import("./yocinema.server")
          .then((yo) => yo.scheduleYocinemaWarmup(warmIds))
          .catch(() => {});
      }
    }

    return payload;
  },
);

const paginatedSchema = z.object({
  q: z.string().max(120).optional(),
  genre: z.string().max(80).optional(),
  category: z.string().max(80).optional(),
  year: z.string().max(8).optional(),
  vj: z.string().max(80).optional(),
  sort: z.string().max(32).optional(),
  page: z.number().int().min(1).max(5000).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const catalogSearchSchema = paginatedSchema.extend({
  type: z.enum(["all", "movie", "series"]).optional(),
});

/** Unified server-side search & browse across Movies AND TV Series with updated Genres, Categories, VJs, and Years facets. */
export const fetchCatalogSearch = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => catalogSearchSchema.parse(d ?? {}))
  .handler(async ({ data }): Promise<CatalogSearchResult> => {
    await assertTranslatedAccess("fetchCatalogSearch");
    const limit = data.limit ?? 24;
    if (HIDE_ALL_PUBLIC_CATALOG) {
      return {
        items: [],
        total: 0,
        page: 1,
        limit,
        totalPages: 1,
        hasMore: false,
        counts: { movies: 0, series: 0, all: 0 },
        genres: [],
        categories: [],
        vjs: [],
        years: [],
      };
    }
    const { catalogCache } = await import("./cache.server");
    const q = (data.q ?? "").trim().toLowerCase();
    const type: CatalogMediaType = data.type ?? "all";
    const genre = (data.genre ?? "").trim().toLowerCase();
    const category = (data.category ?? "").trim().toLowerCase();
    const year = (data.year ?? "").trim();
    const vj = (data.vj ?? "").trim().toLowerCase();
    const sort = (data.sort ?? "relevance").trim().toLowerCase();
    const requestedPage = Math.max(1, data.page ?? 1);

    const cacheKey = `catalog:unified:v8:${CATALOG_PROVIDER_CACHE_SCOPE}:${JSON.stringify([q, type, genre, category, year, vj, sort, requestedPage, limit])}`;

    return catalogCache.getOrLoad(
      cacheKey,
      async () => {
        const [{ searchLiveMunowatch }, baseMovies, baseSeries] = await Promise.all([
          import("./munowatch-live.server"),
          getCachedSlimMovies(),
          getCachedSlimSeries(),
        ]);

        const movieIdx = getIndexedMovies(baseMovies);
        const seriesIdx = getIndexedSeries(baseSeries);
        const tokens = tokenizeSearchQuery(q);
        const filters = { genre, category, year, vj };

        type ScoredEntry = {
          item: CatalogSearchItem;
          fields: SearchableFields;
          score: number;
        };

        const matchedMovies: ScoredEntry[] = [];
        let topLocalScore = 0;
        for (const entry of movieIdx.entries) {
          if (!matchesFacetFilters(entry.fields, filters)) continue;
          const score = scoreSearchFields(entry.fields, q, tokens);
          if (score > 0) {
            if (score > topLocalScore) topLocalScore = score;
            matchedMovies.push({
              item: { kind: "movie", movie: entry.movie },
              fields: entry.fields,
              score,
            });
          }
        }

        const matchedSeries: ScoredEntry[] = [];
        for (const entry of seriesIdx.entries) {
          if (!matchesFacetFilters(entry.fields, filters)) continue;
          const score = scoreSearchFields(entry.fields, q, tokens);
          if (score > 0) {
            if (score > topLocalScore) topLocalScore = score;
            matchedSeries.push({
              item: { kind: "series", series: entry.series },
              fields: entry.fields,
              score,
            });
          }
        }

        // Return instant indexed matches immediately; warm live upstream search in background.
        // Only await a brief live lookup when local catalog returned zero matches.
        if (q.length >= 2) {
          const localMatchCount = matchedMovies.length + matchedSeries.length;
          if (localMatchCount > 0) {
            void searchLiveMunowatch(q, type).catch(() => {});
          } else {
            const liveHits = await searchLiveMunowatch(q, type, { maxWaitMs: 350 }).catch(() => ({
              movies: [] as Movie[],
              series: [] as SeriesCardItem[],
            }));

            const seenLiveMovies = new Set<string>();
            for (const m of liveHits.movies) {
              if (movieIdx.slugSet.has(m.slug) || seenLiveMovies.has(m.slug)) continue;
              seenLiveMovies.add(m.slug);
              const fields = movieToSearchable(m);
              if (!matchesFacetFilters(fields, filters)) continue;
              const score = scoreSearchFields(fields, q, tokens);
              if (score > 0) {
                matchedMovies.push({ item: { kind: "movie", movie: m }, fields, score });
              }
            }

            const seenLiveSeries = new Set<string>();
            for (const s of liveHits.series) {
              if (seriesIdx.slugSet.has(s.slug) || seenLiveSeries.has(s.slug)) continue;
              seenLiveSeries.add(s.slug);
              const fields = seriesToSearchable(s);
              if (!matchesFacetFilters(fields, filters)) continue;
              const score = scoreSearchFields(fields, q, tokens);
              if (score > 0) {
                matchedSeries.push({ item: { kind: "series", series: s }, fields, score });
              }
            }
          }
        }

        const counts = {
          movies: matchedMovies.length,
          series: matchedSeries.length,
          all: matchedMovies.length + matchedSeries.length,
        };

        // Reuse precomputed O(1) catalog facets on page 1; subsequent infinite-scroll pages reuse page 1 facets
        const facets =
          requestedPage === 1
            ? getCachedBaseFacets(baseMovies, baseSeries, type)
            : { genres: [], categories: [], vjs: [], years: [] };

        const combined: ScoredEntry[] =
          type === "movie"
            ? matchedMovies
            : type === "series"
              ? matchedSeries
              : [...matchedMovies, ...matchedSeries];

        combined.sort((a, b) => {
          if (sort === "category") {
            return (
              a.fields.primaryGenre.localeCompare(b.fields.primaryGenre) ||
              b.fields.release_year - a.fields.release_year ||
              b.fields.rating - a.fields.rating
            );
          }
          if (sort === "newest") {
            return (
              b.fields.release_year - a.fields.release_year ||
              b.fields.created_at.localeCompare(a.fields.created_at)
            );
          }
          if (sort === "oldest") {
            return (
              a.fields.release_year - b.fields.release_year ||
              a.fields.created_at.localeCompare(b.fields.created_at)
            );
          }
          if (sort === "rating") {
            return (
              b.fields.rating - a.fields.rating ||
              b.fields.release_year - a.fields.release_year
            );
          }
          if (sort === "popular") {
            return (
              b.fields.view_count - a.fields.view_count ||
              b.fields.rating - a.fields.rating
            );
          }
          if (sort === "title") {
            return a.fields.title.localeCompare(b.fields.title);
          }
          // Default "relevance": prioritize match score when searching, otherwise latest additions
          if (q) {
            return (
              b.score - a.score ||
              b.fields.rating - a.fields.rating ||
              b.fields.release_year - a.fields.release_year
            );
          }
          return b.fields.created_at.localeCompare(a.fields.created_at);
        });

        const total = combined.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const page = Math.min(totalPages, requestedPage);
        const start = (page - 1) * limit;
        const items = combined.slice(start, start + limit).map((e) => e.item);

        return {
          items,
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages,
          counts,
          genres: facets.genres,
          categories: facets.categories,
          vjs: facets.vjs,
          years: facets.years,
        };
      },
      { ttlMs: 45_000, staleTtlMs: 180_000, allowDistributed: false },
    );
  });

/** Instant autocomplete suggestions for the global header search bar (Movies, Series, Genres, Categories, VJs, Years). */
export const fetchQuickSearchSuggestions = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => z.object({ q: z.string().min(1).max(120) }).parse(d))
  .handler(async ({ data }): Promise<QuickSearchResult> => {
    await assertTranslatedAccess("fetchQuickSearchSuggestions");
    if (HIDE_ALL_PUBLIC_CATALOG) return { items: [], shortcuts: [], totalMatches: 0 };
    const { catalogCache } = await import("./cache.server");
    const q = data.q.trim().toLowerCase();
    if (!q) return { items: [], shortcuts: [], totalMatches: 0 };

    return catalogCache.getOrLoad(
      `catalog:quick:v7:${CATALOG_PROVIDER_CACHE_SCOPE}:${q}`,
      async () => {
        const [{ searchLiveMunowatch }, baseMovies, baseSeries] = await Promise.all([
          import("./munowatch-live.server"),
          getCachedSlimMovies(),
          getCachedSlimSeries(),
        ]);

        const movieIdx = getIndexedMovies(baseMovies);
        const seriesIdx = getIndexedSeries(baseSeries);
        const tokens = tokenizeSearchQuery(q);
        const scored: Array<{ score: number; item: QuickSearchItem }> = [];
        let topLocalScore = 0;

        for (const entry of movieIdx.entries) {
          const score = scoreSearchFields(entry.fields, q, tokens);
          if (score > 0) {
            if (score > topLocalScore) topLocalScore = score;
            const m = entry.movie;
            scored.push({
              score,
              item: {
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
            });
          }
        }

        for (const entry of seriesIdx.entries) {
          const score = scoreSearchFields(entry.fields, q, tokens);
          if (score > 0) {
            if (score > topLocalScore) topLocalScore = score;
            const s = entry.series;
            scored.push({
              score,
              item: {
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
            });
          }
        }

        // Fast-path: whenever the warm local catalog has matches, return immediately (<5ms)
        // and warm live upstream search in the background. Only block briefly when zero local matches exist.
        if (q.length >= 2) {
          if (scored.length > 0) {
            void searchLiveMunowatch(q, "all").catch(() => {});
          } else {
            const liveHits = await searchLiveMunowatch(q, "all", { maxWaitMs: 300 }).catch(() => ({
              movies: [] as Movie[],
              series: [] as SeriesCardItem[],
            }));

            const seenLiveMovies = new Set<string>();
            for (const m of liveHits.movies) {
              if (movieIdx.slugSet.has(m.slug) || seenLiveMovies.has(m.slug)) continue;
              seenLiveMovies.add(m.slug);
              const score = scoreSearchFields(movieToSearchable(m), q, tokens);
              if (score > 0) {
                scored.push({
                  score,
                  item: {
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
                });
              }
            }

            const seenLiveSeries = new Set<string>();
            for (const s of liveHits.series) {
              if (seriesIdx.slugSet.has(s.slug) || seenLiveSeries.has(s.slug)) continue;
              seenLiveSeries.add(s.slug);
              const score = scoreSearchFields(seriesToSearchable(s), q, tokens);
              if (score > 0) {
                scored.push({
                  score,
                  item: {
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
                });
              }
            }
          }
        }

        scored.sort(
          (a, b) =>
            b.score - a.score ||
            b.item.rating - a.item.rating ||
            b.item.release_year - a.item.release_year,
        );

        const facets = getCachedBaseFacets(baseMovies, baseSeries, "all");
        const shortcuts: QuickSearchShortcut[] = [];
        const cleanVjQuery = q.replace(/^vj\s+/i, "").trim();

        for (const g of facets.genres) {
          if (g.name.toLowerCase().includes(q) || g.slug.includes(q)) {
            shortcuts.push({ kind: "genre", label: g.name, value: g.slug, count: g.count });
          }
        }
        for (const c of facets.categories) {
          if (c.name.toLowerCase().includes(q) || c.slug.includes(q)) {
            if (!shortcuts.some((s) => s.label.toLowerCase() === c.name.toLowerCase())) {
              shortcuts.push({ kind: "category", label: c.name, value: c.slug, count: c.count });
            }
          }
        }
        for (const v of facets.vjs) {
          if (
            v.name.toLowerCase().includes(q) ||
            (cleanVjQuery && v.name.toLowerCase().includes(cleanVjQuery)) ||
            `vj ${v.name.toLowerCase()}`.includes(q)
          ) {
            shortcuts.push({ kind: "vj", label: `VJ ${v.name}`, value: v.name, count: v.count });
          }
        }
        if (/^\d{4}$/.test(q)) {
          const matchYear = facets.years.find((y) => String(y.year) === q);
          if (matchYear) {
            shortcuts.push({
              kind: "year",
              label: `Year ${matchYear.year}`,
              value: String(matchYear.year),
              count: matchYear.count,
            });
          }
        }

        return {
          items: scored.slice(0, 200).map((s) => s.item),
          shortcuts: shortcuts.slice(0, 12),
          totalMatches: scored.length,
        };
      },
      { ttlMs: 45_000, staleTtlMs: 180_000, allowDistributed: false },
    );
  });

/** Server-side filtered, sorted, paginated movies with facets & SWR search result caching. */
export const fetchPaginatedMovies = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => paginatedSchema.parse(d ?? {}))
  .handler(async ({ data }): Promise<PaginatedMoviesResult> => {
    await assertTranslatedAccess("fetchPaginatedMovies");
    const limit = data.limit ?? 24;
    if (HIDE_ALL_PUBLIC_CATALOG) {
      return {
        items: [],
        total: 0,
        page: 1,
        limit,
        totalPages: 1,
        hasMore: false,
        years: [],
        vjs: [],
      };
    }
    const { catalogCache } = await import("./cache.server");
    const q = (data.q ?? "").trim().toLowerCase();
    const genre = (data.genre ?? "").trim().toLowerCase();
    const category = (data.category ?? "").trim().toLowerCase();
    const year = (data.year ?? "").trim();
    const vj = (data.vj ?? "").trim().toLowerCase();
    const sort = (data.sort ?? "relevance").trim().toLowerCase();
    const requestedPage = Math.max(1, data.page ?? 1);

    const cacheKey = `catalog:search:v7:${CATALOG_PROVIDER_CACHE_SCOPE}:${JSON.stringify([q, genre, category, year, vj, sort, requestedPage, limit])}`;

    return catalogCache.getOrLoad(
      cacheKey,
      async () => {
        const [{ searchLiveMunowatch }, baseMovies] = await Promise.all([
          import("./munowatch-live.server"),
          getCachedSlimMovies(),
        ]);

        const movieIdx = getIndexedMovies(baseMovies);
        const tokens = tokenizeSearchQuery(q);
        const filters = { genre, category, year, vj };
        const matched: Array<{ movie: Movie; score: number }> = [];
        let topLocalScore = 0;

        for (const entry of movieIdx.entries) {
          if (!matchesFacetFilters(entry.fields, filters)) continue;
          const score = scoreSearchFields(entry.fields, q, tokens);
          if (score > 0) {
            if (score > topLocalScore) topLocalScore = score;
            matched.push({ movie: entry.movie, score });
          }
        }

        if (q.length >= 2) {
          const maxWaitMs = topLocalScore >= 85 && matched.length >= 6 ? 250 : 800;
          const liveHits = await searchLiveMunowatch(q, "movie", { maxWaitMs }).catch(() => ({
            movies: [] as Movie[],
            series: [] as SeriesCardItem[],
          }));
          const seenLive = new Set<string>();
          for (const m of liveHits.movies) {
            if (movieIdx.slugSet.has(m.slug) || seenLive.has(m.slug)) continue;
            seenLive.add(m.slug);
            const fields = movieToSearchable(m);
            if (!matchesFacetFilters(fields, filters)) continue;
            const score = scoreSearchFields(fields, q, tokens);
            if (score > 0) matched.push({ movie: m, score });
          }
        }

        let list = matched.map((x) => x.movie);
        if (sort === "category") {
          list = sortMoviesByYocinemaCategory(list);
        } else if (sort === "relevance" && q) {
          list = [...matched]
            .sort(
              (a, b) =>
                b.score - a.score ||
                b.movie.rating - a.movie.rating ||
                b.movie.release_year - a.movie.release_year,
            )
            .map((x) => x.movie);
        } else if (sort !== "relevance") {
          list = [...list].sort((a, b) =>
            sort === "newest"
              ? b.release_year - a.release_year || b.created_at.localeCompare(a.created_at)
              : sort === "oldest"
                ? a.release_year - b.release_year
                : sort === "rating"
                  ? b.rating - a.rating
                  : sort === "popular"
                    ? b.view_count - a.view_count
                    : sort === "title"
                      ? a.title.localeCompare(b.title)
                      : 0,
          );
        }

        const total = list.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const page = Math.min(totalPages, requestedPage);
        const start = (page - 1) * limit;
        const items = list.slice(start, start + limit);

        return {
          items,
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages,
          years: movieIdx.facets.years.map((y) => y.year),
          vjs: movieIdx.facets.vjs.map((v) => v.name),
        };
      },
      { ttlMs: 45_000, staleTtlMs: 180_000, allowDistributed: false },
    );
  });

/** Returns up to 12 similar movies for a movie detail page (cached per movie + genres). */
export const fetchSimilarMovies = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) =>
    z
      .object({
        movieId: z.string().min(1),
        genreIds: z.array(z.string()).max(20).default([]),
        yocinemaIds: z.array(z.string()).max(20).default([]),
      })
      .parse(d),
  )
  .handler(async ({ data }): Promise<Movie[]> => {
    await assertTranslatedAccess("fetchSimilarMovies");
    if (HIDE_ALL_PUBLIC_CATALOG) return [];
    const { catalogCache } = await import("./cache.server");
    const key = `catalog:similar:${CATALOG_PROVIDER_CACHE_SCOPE}:${data.movieId}:${[...data.genreIds].sort().join(",")}:${[...data.yocinemaIds].sort().join(",")}`;
    return catalogCache.getOrLoad(
      key,
      async () => {
        const movies = await getCachedSlimMovies();
        const relatedSet = new Set(data.yocinemaIds);
        const genreSet = new Set(data.genreIds);

        const yoRelated = relatedSet.size
          ? movies.filter(
              (m) => m.id !== data.movieId && m.yocinema_id && relatedSet.has(m.yocinema_id),
            )
          : [];
        const genreSimilar = movies.filter(
          (m) =>
            m.id !== data.movieId &&
            !relatedSet.has(m.yocinema_id ?? "") &&
            m.genres.some((g) => genreSet.has(g.id)),
        );
        return [...yoRelated, ...genreSimilar].slice(0, 12);
      },
      { ttlMs: 120_000, staleTtlMs: 300_000 },
    );
  });

/** Pre-aggregated category, genre, VJ, and year counts + cover art across ALL published movies & series. */
export const fetchCatalogSummary = createServerFn({ method: "GET" }).handler(
  async (): Promise<CatalogSummary> => {
    await assertTranslatedAccess("fetchCatalogSummary");
    if (HIDE_ALL_PUBLIC_CATALOG) {
      return { categories: [], genres: [], vjs: [], years: [] };
    }
    const { catalogCache } = await import("./cache.server");
    return catalogCache.getOrLoad(
      `catalog:summary:v6:${CATALOG_PROVIDER_CACHE_SCOPE}`,
      async () => {
        const [movies, seriesList, genres, categories] = await Promise.all([
          getCachedSlimMovies(),
          getCachedSlimSeries(),
          fetchCatalogGenres(),
          fetchCatalogCategories(),
        ]);

        const categorySummaries = categories
          .map((c) => {
            const list = movies.filter((m) => m.categories.some((x) => x.slug === c.slug));
            return {
              id: c.id,
              name: c.name,
              slug: c.slug,
              count: list.length,
              image: list[0]?.backdrop_url ?? list[0]?.poster_url ?? "",
            };
          })
          .filter((c) => c.count > 0)
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

        if (seriesList.length > 0 && !categorySummaries.some((c) => c.slug === "tv-series")) {
          categorySummaries.unshift({
            id: "tv-series",
            name: "TV Series",
            slug: "tv-series",
            count: seriesList.length,
            image: seriesList[0]?.backdrop_url || seriesList[0]?.poster_url || "",
          });
        }

        // Merge DB genres with genres parsed from published series
        const genreBySlug = new Map<
          string,
          { id: string; name: string; slug: string; count: number; image: string }
        >();
        for (const g of genres) {
          genreBySlug.set(g.slug, { id: g.id, name: g.name, slug: g.slug, count: 0, image: "" });
        }
        for (const m of movies) {
          for (const g of m.genres) {
            const entry =
              genreBySlug.get(g.slug) ??
              (() => {
                const created = { id: g.id, name: g.name, slug: g.slug, count: 0, image: "" };
                genreBySlug.set(g.slug, created);
                return created;
              })();
            entry.count++;
            if (!entry.image && (m.poster_url || m.backdrop_url)) {
              entry.image = m.poster_url || m.backdrop_url;
            }
          }
        }
        for (const s of seriesList) {
          for (const g of s.genres) {
            const entry =
              genreBySlug.get(g.slug) ??
              (() => {
                const created = {
                  id: `series-genre-${g.slug}`,
                  name: g.name,
                  slug: g.slug,
                  count: 0,
                  image: "",
                };
                genreBySlug.set(g.slug, created);
                return created;
              })();
            entry.count++;
            if (!entry.image && (s.poster_url || s.backdrop_url)) {
              entry.image = s.poster_url || s.backdrop_url;
            }
          }
        }
        const genreSummaries = [...genreBySlug.values()]
          .filter((g) => g.count > 0)
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

        const vjMap = new Map<
          string,
          { name: string; movieCount: number; seriesCount: number; count: number; image: string }
        >();
        for (const m of movies) {
          if (!m.vj_name) continue;
          const key = m.vj_name.toLowerCase();
          const entry =
            vjMap.get(key) ??
            (() => {
              const created = {
                name: m.vj_name,
                movieCount: 0,
                seriesCount: 0,
                count: 0,
                image: "",
              };
              vjMap.set(key, created);
              return created;
            })();
          entry.movieCount++;
          entry.count++;
          if (!entry.image && m.poster_url) entry.image = m.poster_url;
        }
        for (const s of seriesList) {
          if (!s.vj_name) continue;
          const key = s.vj_name.toLowerCase();
          const entry =
            vjMap.get(key) ??
            (() => {
              const created = {
                name: s.vj_name,
                movieCount: 0,
                seriesCount: 0,
                count: 0,
                image: "",
              };
              vjMap.set(key, created);
              return created;
            })();
          entry.seriesCount++;
          entry.count++;
          if (!entry.image && s.poster_url) entry.image = s.poster_url;
        }
        const vjSummaries = [...vjMap.values()].sort(
          (a, b) => b.count - a.count || a.name.localeCompare(b.name),
        );

        const yearMap = new Map<
          number,
          { year: number; movieCount: number; seriesCount: number; count: number }
        >();
        for (const m of movies) {
          if (!isValidCatalogYear(m.release_year)) continue;
          const entry = yearMap.get(m.release_year) ?? {
            year: m.release_year,
            movieCount: 0,
            seriesCount: 0,
            count: 0,
          };
          entry.movieCount++;
          entry.count++;
          yearMap.set(m.release_year, entry);
        }
        for (const s of seriesList) {
          if (!isValidCatalogYear(s.release_year)) continue;
          const entry = yearMap.get(s.release_year) ?? {
            year: s.release_year,
            movieCount: 0,
            seriesCount: 0,
            count: 0,
          };
          entry.seriesCount++;
          entry.count++;
          yearMap.set(s.release_year, entry);
        }
        const yearSummaries = [...yearMap.values()].sort((a, b) => b.year - a.year);

        return {
          categories: categorySummaries,
          genres: genreSummaries,
          vjs: vjSummaries,
          years: yearSummaries,
        };
      },
      { ttlMs: 120_000, staleTtlMs: 600_000 },
    );
  },
);

export const fetchCatalogMovies = createServerFn({ method: "GET" }).handler(
  async (): Promise<Movie[]> => {
    await assertTranslatedAccess("fetchCatalogMovies");
    return getCachedSlimMovies();
  },
);

export const fetchCatalogMovieBySlug = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => z.object({ slug: z.string().min(1) }).parse(d))
  .handler(async ({ data }): Promise<Movie | null> => {
    await assertTranslatedAccess("fetchCatalogMovieBySlug");
    if (HIDE_ALL_PUBLIC_CATALOG) return null;
    const { getIsrMovieBySlug } = await import("./movie-isr.server");
    return getIsrMovieBySlug(`v7:${CATALOG_PROVIDER_CACHE_SCOPE}`, data.slug, async () => {
      const [{ supabaseAdmin }, { fetchLiveMunowatchMovieBySlugOrId }] = await Promise.all([
        import("@/integrations/supabase/client.server"),
        import("./munowatch-live.server"),
      ]);

      // Live Munowatch movie lookup by canonical `-mw-<id>` slug, UUID, or numeric ID.
      // Transient upstream errors are allowed to throw so ISR never caches failures or returns false 404s.
      let liveError: unknown = null;
      let liveMovie: Movie | null = null;
      try {
        liveMovie = await fetchLiveMunowatchMovieBySlugOrId(data.slug, {
          throwOnTransientError: true,
        });
      } catch (err) {
        liveError = err;
      }
      if (liveMovie) {
        return liveMovie;
      }

      const { data: row, error } = await supabaseAdmin
        .from("movies")
        .select(MOVIE_SELECT)
        .eq("slug", data.slug)
        .eq("published", true)
        .maybeSingle();
      if (!error && row && isVisiblePublicCatalogRecord(row)) {
        return normaliseMovie(row);
      }
      if (liveError) {
        throw liveError;
      }
      if (error) {
        throw error;
      }
      return null;
    });
  });

export const fetchCatalogGenres = createServerFn({ method: "GET" }).handler(async () => {
  const { catalogCache } = await import("./cache.server");
  return catalogCache.getOrLoad(
    "catalog:genres",
    async () => {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data } = await supabaseAdmin.from("genres").select("*").order("name");
      return data ?? [];
    },
    { ttlMs: 300_000, staleTtlMs: 900_000 },
  );
});

export const fetchCatalogCategories = createServerFn({ method: "GET" }).handler(async () => {
  const { catalogCache } = await import("./cache.server");
  return catalogCache.getOrLoad(
    "catalog:categories",
    async () => {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data } = await supabaseAdmin.from("categories").select("*").order("name");
      return data ?? [];
    },
    { ttlMs: 300_000, staleTtlMs: 900_000 },
  );
});

export const fetchCatalogSeriesList = createServerFn({ method: "GET" }).handler(async () => {
  await assertTranslatedAccess("fetchCatalogSeriesList");
  if (HIDE_ALL_PUBLIC_CATALOG) return [];
  const { catalogCache } = await import("./cache.server");
  const cacheKey = `catalog:series:list:v3:${CATALOG_PROVIDER_CACHE_SCOPE}`;
  const result = await catalogCache.getOrLoad(
    cacheKey,
    async () => {
      const { loadLiveMunowatchCatalog } = await import("./munowatch-live.server");
      const liveCatalog = await loadLiveMunowatchCatalog().catch(() => ({
        movies: [],
        series: [] as SeriesCardItem[],
      }));

      const seenSlugs = new Set<string>();
      const rows = [];
      for (const s of liveCatalog.series) {
        if (!s.slug || seenSlugs.has(s.slug)) continue;
        seenSlugs.add(s.slug);
        rows.push({
          id: s.id,
          slug: s.slug,
          title: s.title,
          description: s.description,
          release_year: s.release_year,
          age_rating: s.age_rating,
          rating: s.rating,
          genre: s.genre,
          country: s.country,
          vj_name: s.vj_name,
          cast_members: s.cast_members,
          poster_url: s.poster_url,
          backdrop_url: s.backdrop_url,
          trailer_url: s.trailer_url,
          is_featured: s.is_featured,
          published: s.published,
          yocinema_id: s.yocinema_id,
          created_at: s.created_at,
          episode_count: s.episode_count,
        });
      }
      return rows;
    },
    { ttlMs: 90_000, staleTtlMs: 300_000, allowDistributed: false },
  );
  if (result.length === 0) {
    catalogCache.invalidate(cacheKey);
  }
  return result;
});

export const fetchCatalogSeriesBySlug = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => z.object({ slug: z.string().min(1) }).parse(d))
  .handler(async ({ data }) => {
    if (HIDE_ALL_PUBLIC_CATALOG) return null;
    await assertTranslatedAccess("fetchCatalogSeriesBySlug");
    const { catalogCache } = await import("./cache.server");
    const cacheKey = `catalog:series:v3:${CATALOG_PROVIDER_CACHE_SCOPE}:${data.slug}`;
    const result = await catalogCache.getOrLoad(
      cacheKey,
      async () => {
        const { fetchLiveMunowatchSeriesBySlugOrId } = await import("./munowatch-live.server");
        return fetchLiveMunowatchSeriesBySlugOrId(data.slug).catch(() => null);
      },
      { ttlMs: 90_000, staleTtlMs: 300_000, allowDistributed: false },
    );
    if (!result) {
      catalogCache.invalidate(cacheKey);
    }
    return result;
  });

export const fetchCatalogEpisodeById = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => z.object({ id: z.string().min(1) }).parse(d))
  .handler(async ({ data }) => {
    if (HIDE_ALL_PUBLIC_CATALOG) return null;
    await assertTranslatedAccess("fetchCatalogEpisodeById");
    const { catalogCache } = await import("./cache.server");
    const cacheKey = `catalog:episode:v3:${CATALOG_PROVIDER_CACHE_SCOPE}:${data.id}`;
    const result = await catalogCache.getOrLoad(
      cacheKey,
      async () => {
        const { fetchLiveMunowatchEpisodeById } = await import("./munowatch-live.server");
        const live = await fetchLiveMunowatchEpisodeById(data.id).catch(() => null);
        if (live) return live;
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: dbEp } = await supabaseAdmin
          .from("episodes")
          .select("*, series(*, episodes(id, season_number, episode_number, title))")
          .eq("id", data.id)
          .maybeSingle();
        return dbEp ?? null;
      },
      { ttlMs: 90_000, staleTtlMs: 300_000, allowDistributed: false },
    );
    if (!result) {
      catalogCache.invalidate(cacheKey);
    }
    return result;
  });

export const fetchCatalogPlans = createServerFn({ method: "GET" }).handler(async () => {
  const { catalogCache } = await import("./cache.server");
  return catalogCache.getOrLoad(
    "catalog:plans",
    async () => {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data, error } = await supabaseAdmin
        .from("subscription_plans")
        .select("*")
        .order("sort_order");
      if (error) return [];
      return data ?? [];
    },
    { ttlMs: 300_000, staleTtlMs: 900_000 },
  );
});

/**
 * Admin-only server function to immediately invalidate server-side catalog caches
 * (L1 + optional L2 Redis version epoch) when movies, series, genres, categories,
 * or subscription plans are created, edited, or deleted.
 */
export const invalidateCatalogCacheFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { getCatalogCacheVersion, invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();
    return { ok: true, version: getCatalogCacheVersion() };
  });

