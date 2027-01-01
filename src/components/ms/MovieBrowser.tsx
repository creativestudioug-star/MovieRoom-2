import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Clapperboard, Layers, Loader2, Search, SearchX, Tv, X } from "lucide-react";
import {
  HIDE_ALL_PUBLIC_CATALOG,
  catalogSummaryQuery,
  categoriesQuery,
  genresQuery,
  rememberLocalCatalogMovies,
  rememberLocalCatalogSeries,
  type CatalogMediaType,
  type Movie,
  type SeriesCardItem,
} from "@/lib/catalog";
import { fetchCatalogSearch } from "@/lib/catalog.functions";
import { MovieCard, MovieCardSkeleton } from "./MovieCard";
import { POSTER_GRID_CLASS } from "./PosterCardFrame";
import { SeriesCard } from "./SeriesCard";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type BrowseFilters = {
  q?: string | undefined;
  type?: CatalogMediaType | undefined;
  genre?: string | undefined;
  category?: string | undefined;
  year?: string | undefined;
  vj?: string | undefined;
  sort?: string | undefined;
  page?: string | undefined;
};

const ALL = "all";
const PAGE_SIZE = 24;

function primaryGenreName(m: Movie): string {
  return (
    m.genres
      .map((g) => g.name.trim())
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b))[0] ?? "Uncategorized"
  );
}

export function filterMovies(movies: Movie[], f: BrowseFilters) {
  const q = (f.q ?? "").trim().toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  let list = movies.filter((m) => {
    if (f.genre && !m.genres.some((g) => g.slug === f.genre)) return false;
    if (f.category && !m.categories.some((c) => c.slug === f.category)) return false;
    if (f.year && String(m.release_year) !== f.year) return false;
    if (f.vj && m.vj_name.toLowerCase() !== f.vj.toLowerCase()) return false;
    if (tokens.length === 0) return true;
    const vjWithPrefix = m.vj_name ? `vj ${m.vj_name.toLowerCase()}` : "";
    return tokens.every(
      (tok) =>
        (tok === "vj" && Boolean(m.vj_name)) ||
        m.title.toLowerCase().includes(tok) ||
        String(m.release_year) === tok ||
        m.director.toLowerCase().includes(tok) ||
        m.vj_name.toLowerCase().includes(tok) ||
        vjWithPrefix.includes(tok) ||
        m.country.toLowerCase().includes(tok) ||
        m.cast_members.some((c) => c.toLowerCase().includes(tok)) ||
        m.genres.some((g) => g.name.toLowerCase().includes(tok)) ||
        m.categories.some((c) => c.name.toLowerCase().includes(tok)),
    );
  });
  const s = f.sort ?? "relevance";
  list = [...list].sort((a, b) =>
    s === "category"
      ? primaryGenreName(a).localeCompare(primaryGenreName(b)) ||
        b.release_year - a.release_year ||
        b.rating - a.rating
      : s === "newest"
        ? b.release_year - a.release_year
        : s === "oldest"
          ? a.release_year - b.release_year
          : s === "rating"
            ? b.rating - a.rating
            : s === "popular"
              ? b.view_count - a.view_count
              : s === "title"
                ? a.title.localeCompare(b.title)
                : 0,
  );
  return list;
}

export function MovieBrowser({
  filters,
  onChange,
  showQuery = true,
  defaultType = "movie",
  showTypeTabs = false,
  autoFocusQuery = false,
}: {
  filters: BrowseFilters;
  onChange: (f: BrowseFilters) => void;
  showQuery?: boolean;
  defaultType?: CatalogMediaType;
  showTypeTabs?: boolean;
  autoFocusQuery?: boolean;
}) {
  const [queryInput, setQueryInput] = useState(filters.q ?? "");
  const queryInputRef = useRef<HTMLInputElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (autoFocusQuery) {
      queryInputRef.current?.focus();
    }
  }, [autoFocusQuery]);

  const effectiveType: CatalogMediaType = showTypeTabs
    ? (filters.type ?? defaultType)
    : defaultType;

  const lastDebouncedQueryRef = useRef<string>((filters.q ?? "").trim());

  // Sync local search input only when URL filters change externally (e.g., Clear filters / navigation)
  useEffect(() => {
    const incoming = (filters.q ?? "").trim();
    if (incoming === lastDebouncedQueryRef.current) return;
    lastDebouncedQueryRef.current = incoming;
    setQueryInput(filters.q ?? "");
  }, [filters.q]);

  // Debounce before updating URL & triggering server search query
  useEffect(() => {
    const trimmed = queryInput.trim();
    const current = (filtersRef.current.q ?? "").trim();
    if (trimmed === current) return;
    const timer = window.setTimeout(() => {
      lastDebouncedQueryRef.current = trimmed;
      onChangeRef.current({ ...filtersRef.current, page: undefined, q: trimmed || undefined });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const {
    data,
    isLoading,
    isFetching,
    isPlaceholderData,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
  } = useInfiniteQuery({
      queryKey: [
        "catalog-search-infinite",
        effectiveType,
        filters.q ?? "",
        filters.genre ?? "",
        filters.category ?? "",
        filters.year ?? "",
        filters.vj ?? "",
        filters.sort ?? "relevance",
      ],
      initialPageParam: 1,
      staleTime: 1000 * 60 * 2,
      gcTime: 1000 * 60 * 15,
      refetchOnWindowFocus: false,
      placeholderData: keepPreviousData,
    queryFn: async ({ pageParam }) => {
      const res = await fetchCatalogSearch({
        data: {
          q: filters.q,
          type: effectiveType,
          genre: filters.genre,
          category: filters.category,
          year: filters.year,
          vj: filters.vj,
          sort: filters.sort,
          page: pageParam,
          limit: filters.q?.trim() ? 200 : PAGE_SIZE,
        },
      });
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
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.page + 1 : undefined),
  });

  const firstPageFacetsMissing =
    !HIDE_ALL_PUBLIC_CATALOG &&
    !isLoading &&
    (!data?.pages[0] || (data.pages[0].genres?.length ?? 0) === 0);
  const { data: fallbackGenres = [] } = useQuery({
    ...genresQuery(),
    enabled: firstPageFacetsMissing,
  });
  const { data: fallbackCategories = [] } = useQuery({
    ...categoriesQuery(),
    enabled: firstPageFacetsMissing,
  });
  const { data: summary } = useQuery({
    ...catalogSummaryQuery(),
    enabled: firstPageFacetsMissing,
  });

  // Infinite scroll trigger when sentinel approaches bottom of viewport
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasNextPage || isFetchingNextPage || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void fetchNextPage();
        }
      },
      { rootMargin: "450px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const items = useMemo(() => data?.pages.flatMap((p) => p.items) ?? [], [data]);
  const firstPage = data?.pages[0];
  const total = firstPage?.total ?? 0;
  const counts = firstPage?.counts ?? { all: 0, movies: 0, series: 0 };

  const activeGenres = useMemo(() => {
    if (firstPage?.genres && firstPage.genres.length > 0) return firstPage.genres;
    const fromSummary = (summary?.genres ?? []).filter((g) => g.count > 0);
    if (fromSummary.length > 0) {
      return fromSummary.map((g) => ({ name: g.name, slug: g.slug, count: g.count }));
    }
    return fallbackGenres.map((g) => ({ name: g.name, slug: g.slug, count: 0 }));
  }, [firstPage?.genres, summary?.genres, fallbackGenres]);

  const activeCategories = useMemo(() => {
    if (firstPage?.categories && firstPage.categories.length > 0) return firstPage.categories;
    const fromSummary = (summary?.categories ?? []).filter((c) => c.count > 0);
    if (fromSummary.length > 0) {
      return fromSummary.map((c) => ({ name: c.name, slug: c.slug, count: c.count }));
    }
    return fallbackCategories.map((c) => ({ name: c.name, slug: c.slug, count: 0 }));
  }, [firstPage?.categories, summary?.categories, fallbackCategories]);

  const activeVjs = useMemo(() => {
    if (firstPage?.vjs && firstPage.vjs.length > 0) return firstPage.vjs;
    return (summary?.vjs ?? []).map((v) => ({ name: v.name, count: v.count }));
  }, [firstPage?.vjs, summary?.vjs]);

  const activeYears = useMemo(() => {
    if (firstPage?.years && firstPage.years.length > 0) return firstPage.years;
    return (summary?.years ?? []).map((y) => ({ year: y.year, count: y.count }));
  }, [firstPage?.years, summary?.years]);

  const set = (k: keyof BrowseFilters, v: string) =>
    onChange({ ...filters, page: undefined, [k]: v === ALL || v === "" ? undefined : v });

  const setType = (next: CatalogMediaType) =>
    onChange({
      ...filters,
      page: undefined,
      type: next === defaultType ? undefined : next,
    });

  const hasActiveFilters = Boolean(
    filters.q ||
      filters.genre ||
      filters.category ||
      filters.vj ||
      filters.year ||
      (showTypeTabs && effectiveType !== "all"),
  );

  const selectedGenreLabel = activeGenres.find((g) => g.slug === filters.genre)?.name ?? filters.genre;
  const selectedCategoryLabel =
    activeCategories.find((c) => c.slug === filters.category)?.name ?? filters.category;

  const showCategoryFilter = effectiveType !== "series" && activeCategories.length > 0;
  const placeholderText =
    effectiveType === "series"
      ? "Search series by title, genre, VJ, actor, year…"
      : effectiveType === "movie"
        ? "Search movies by title, genre, VJ, actor, year…"
        : "Search movies & series by title, genre, VJ, category, year…";

  return (
    <div className="mx-auto max-w-[1600px] px-4 md:px-8">
      {/* Media type switcher (All / Movies / Series) on Search */}
      {showTypeTabs && (
        <div
          className="mb-4 flex flex-wrap items-center gap-2"
          role="tablist"
          aria-label="Filter by media type"
        >
          {(
            [
              { id: "all", label: "All Titles", count: counts.all, icon: Layers },
              { id: "movie", label: "Movies", count: counts.movies, icon: Clapperboard },
              { id: "series", label: "Series", count: counts.series, icon: Tv },
            ] as const
          ).map((tab) => {
            const active = effectiveType === tab.id;
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setType(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-semibold transition-colors sm:text-sm ${
                  active
                    ? "border-primary bg-primary text-primary-foreground shadow-sm"
                    : "border-border/80 bg-surface text-muted-foreground hover:border-primary/60 hover:text-foreground"
                }`}
              >
                <Icon className="size-3.5" />
                <span>{tab.label}</span>
                {!isLoading && (
                  <span
                    className={`rounded px-1.5 py-0.5 text-[11px] ${
                      active ? "bg-black/20 text-primary-foreground" : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {tab.count.toLocaleString("en-US")}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Quick Genre Bar */}
      {activeGenres.length > 0 && (
        <div
          className="mb-4 flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none"
          role="tablist"
          aria-label="Browse by genre"
        >
          <button
            type="button"
            onClick={() => set("genre", ALL)}
            className={`shrink-0 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors sm:text-sm ${
              !filters.genre
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border/70 bg-surface text-muted-foreground hover:border-primary/60 hover:text-foreground"
            }`}
          >
            All Genres
          </button>
          {activeGenres.map((g) => {
            const active = filters.genre === g.slug;
            return (
              <button
                key={g.slug}
                type="button"
                onClick={() => set("genre", active ? ALL : g.slug)}
                className={`shrink-0 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors sm:text-sm ${
                  active
                    ? "border-primary bg-primary text-primary-foreground font-semibold"
                    : "border-border/70 bg-surface text-muted-foreground hover:border-primary/60 hover:text-foreground"
                }`}
              >
                {g.name}
                {g.count > 0 && <span className="ml-1.5 text-[11px] opacity-75">{g.count}</span>}
              </button>
            );
          })}
        </div>
      )}

      {/* Search & Facet Filters Grid */}
      <div
        className={`mb-5 grid grid-cols-2 gap-2.5 sm:mb-6 sm:grid-cols-3 sm:gap-3 ${
          showCategoryFilter
            ? showQuery
              ? "lg:grid-cols-[2.2fr_repeat(5,1fr)]"
              : "lg:grid-cols-5"
            : showQuery
              ? "lg:grid-cols-[2.2fr_repeat(4,1fr)]"
              : "lg:grid-cols-4"
        }`}
      >
        {showQuery && (
          <div className="relative col-span-2 sm:col-span-3 lg:col-span-1">
            {isFetching && !isFetchingNextPage && Boolean(filters.q || queryInput.trim()) ? (
              <Loader2 className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-primary" />
            ) : (
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            )}
            <Input
              ref={queryInputRef}
              placeholder={placeholderText}
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const trimmed = queryInput.trim();
                  if (trimmed !== (filters.q ?? "").trim()) {
                    onChange({ ...filters, page: undefined, q: trimmed || undefined });
                  }
                }
              }}
              className="h-11 bg-surface pl-9 pr-9 text-base sm:text-sm"
              aria-label="Search movies and series"
            />
            {queryInput && (
              <button
                type="button"
                onClick={() => {
                  setQueryInput("");
                  onChange({ ...filters, page: undefined, q: undefined });
                }}
                aria-label="Clear search query"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
        )}

        <Select value={filters.genre ?? ALL} onValueChange={(v) => set("genre", v)}>
          <SelectTrigger className="h-11 bg-surface" aria-label="Genre">
            <SelectValue placeholder="All genres" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All genres</SelectItem>
            {activeGenres.map((g) => (
              <SelectItem key={g.slug} value={g.slug}>
                {g.name}
                {g.count > 0 ? ` (${g.count})` : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {showCategoryFilter && (
          <Select value={filters.category ?? ALL} onValueChange={(v) => set("category", v)}>
            <SelectTrigger className="h-11 bg-surface" aria-label="Category">
              <SelectValue placeholder="All categories" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All categories</SelectItem>
              {activeCategories.map((c) => (
                <SelectItem key={c.slug} value={c.slug}>
                  {c.name}
                  {c.count > 0 ? ` (${c.count})` : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        <Select value={filters.vj ?? ALL} onValueChange={(v) => set("vj", v)}>
          <SelectTrigger className="h-11 bg-surface" aria-label="VJ">
            <SelectValue placeholder="All VJs" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All VJs</SelectItem>
            {activeVjs.map((vj) => (
              <SelectItem key={vj.name} value={vj.name}>
                VJ {vj.name} ({vj.count})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={filters.year ?? ALL} onValueChange={(v) => set("year", v)}>
          <SelectTrigger className="h-11 bg-surface" aria-label="Year">
            <SelectValue placeholder="Any year" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any year</SelectItem>
            {activeYears.map((y) => (
              <SelectItem key={y.year} value={String(y.year)}>
                {y.year} ({y.count})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={filters.sort ?? "relevance"}
          onValueChange={(v) => set("sort", v === "relevance" ? "" : v)}
        >
          <SelectTrigger className="h-11 bg-surface" aria-label="Sort">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="relevance">Relevance</SelectItem>
            <SelectItem value="newest">Newest</SelectItem>
            <SelectItem value="oldest">Oldest</SelectItem>
            <SelectItem value="rating">Top rated</SelectItem>
            <SelectItem value="popular">Most watched</SelectItem>
            <SelectItem value="title">Title A–Z</SelectItem>
            <SelectItem value="category">Genre A–Z</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Active filter summary chips */}
      {hasActiveFilters && (
        <div className="mb-5 flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground">Active filters:</span>
          {filters.q && (
            <button
              type="button"
              onClick={() => {
                setQueryInput("");
                set("q", "");
              }}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1 font-medium text-foreground hover:bg-primary/25"
            >
              <span>Search: &ldquo;{filters.q}&rdquo;</span>
              <X className="size-3" />
            </button>
          )}
          {showTypeTabs && effectiveType !== "all" && (
            <button
              type="button"
              onClick={() => setType("all")}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1 font-medium text-foreground hover:bg-primary/25"
            >
              <span>Type: {effectiveType === "series" ? "Series" : "Movies"}</span>
              <X className="size-3" />
            </button>
          )}
          {filters.genre && (
            <button
              type="button"
              onClick={() => set("genre", ALL)}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1 font-medium text-foreground hover:bg-primary/25"
            >
              <span>Genre: {selectedGenreLabel}</span>
              <X className="size-3" />
            </button>
          )}
          {filters.category && (
            <button
              type="button"
              onClick={() => set("category", ALL)}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1 font-medium text-foreground hover:bg-primary/25"
            >
              <span>Category: {selectedCategoryLabel}</span>
              <X className="size-3" />
            </button>
          )}
          {filters.vj && (
            <button
              type="button"
              onClick={() => set("vj", ALL)}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1 font-medium text-foreground hover:bg-primary/25"
            >
              <span>VJ {filters.vj}</span>
              <X className="size-3" />
            </button>
          )}
          {filters.year && (
            <button
              type="button"
              onClick={() => set("year", ALL)}
              className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-2.5 py-1 font-medium text-foreground hover:bg-primary/25"
            >
              <span>Year: {filters.year}</span>
              <X className="size-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setQueryInput("");
              onChange({});
            }}
            className="ml-1 font-semibold text-primary hover:underline"
          >
            Clear all
          </button>
        </div>
      )}

      {/* Results Grid */}
      {isLoading ? (
        <div className={POSTER_GRID_CLASS}>
          {Array.from({ length: 12 }).map((_, i) => (
            <MovieCardSkeleton key={i} />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16 text-center sm:py-24">
          <SearchX className="size-12 text-muted-foreground sm:size-14" />
          <h2 className="text-2xl sm:text-3xl">
            {HIDE_ALL_PUBLIC_CATALOG && !hasActiveFilters
              ? `No ${effectiveType === "series" ? "series" : effectiveType === "movie" ? "movies" : "titles"} available yet`
              : `No ${effectiveType === "series" ? "series" : effectiveType === "movie" ? "movies" : "titles"} found`}
          </h2>
          <p className="max-w-md text-sm text-muted-foreground sm:text-base">
            {HIDE_ALL_PUBLIC_CATALOG && !hasActiveFilters
              ? "The catalog is currently being updated with new releases. Check back shortly."
              : "We couldn't find anything matching your search. Try a different title, genre, VJ, category, or year, or clear some filters."}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={() => {
                setQueryInput("");
                onChange({});
              }}
              className="mt-2 min-h-[40px] px-3 text-sm font-semibold text-primary hover:underline"
            >
              Clear all filters
            </button>
          )}
        </div>
      ) : (
        <>
          <p className="mb-4 text-sm text-muted-foreground">
            Showing {items.length.toLocaleString("en-US")} of {total.toLocaleString("en-US")}{" "}
            {effectiveType === "series"
              ? total === 1
                ? "series"
                : "series"
              : effectiveType === "movie"
                ? total === 1
                  ? "movie"
                  : "movies"
                : total === 1
                  ? "title"
                  : "titles"}
            {showTypeTabs && effectiveType === "all" && (
              <span className="ml-1.5 text-xs text-muted-foreground/80">
                ({counts.movies.toLocaleString("en-US")} movies · {counts.series.toLocaleString("en-US")} series)
              </span>
            )}
          </p>
          <div
            className={`${POSTER_GRID_CLASS} transition-opacity duration-150 ${
              isPlaceholderData ? "opacity-65" : "opacity-100"
            }`}
          >
            {items.map((entry, idx) =>
              entry.kind === "series" ? (
                <SeriesCard
                  key={`series-${entry.series.id}`}
                  series={entry.series}
                  priority={idx < 6}
                />
              ) : (
                <MovieCard
                  key={`movie-${entry.movie.id}`}
                  movie={entry.movie}
                  priority={idx < 6}
                />
              ),
            )}
          </div>
          {hasNextPage && (
            <div ref={sentinelRef} className="mt-8 flex justify-center">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="min-h-[40px]"
                disabled={isFetchingNextPage}
                onClick={() => void fetchNextPage()}
              >
                {isFetchingNextPage ? (
                  <>
                    <Loader2 className="size-4 animate-spin" /> Loading more…
                  </>
                ) : (
                  "Load more titles"
                )}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
