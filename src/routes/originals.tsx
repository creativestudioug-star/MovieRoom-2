import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Flame,
  Loader2,
  RefreshCw,
  Search,
  Trophy,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageBackButton } from "@/components/ms/PageHeader";
import {
  AxisHeroCarousel,
  AxisHomeSkeleton,
  AxisSubjectGrid,
  AxisSubjectRail,
} from "@/components/ms/AxisCatalog";
import {
  fetchAxisBrowseFn,
  fetchAxisFiltersFn,
  fetchAxisHomeFn,
  fetchAxisSearchFn,
  fetchAxisSuggestFn,
  fetchAxisTrendingFn,
} from "@/lib/yocinema-axis.functions";
import {
  normalizeSearchCacheKey,
  readAxisSnapshot,
  writeAxisSnapshot,
} from "@/lib/axis-client-cache";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { preconnectKnownAxisCdn } from "@/lib/stream-warm";
import { cn } from "@/lib/utils";

type OriginalsSearch = {
  view?: "home" | "browse" | undefined;
  type?: "all" | "movie" | "tv" | "animation" | undefined;
  genre?: string | undefined;
  country?: string | undefined;
  year?: string | undefined;
  sort?: "Hottest" | "Latest" | "Rating" | "ForYou" | undefined;
  rankingId?: string | undefined;
  query?: string | undefined;
  label?: string | undefined;
  q?: string | undefined;
};

export const Route = createFileRoute("/originals")({
  beforeLoad: () => {
    if (HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED) {
      throw redirect({ to: "/movies" });
    }
  },
  validateSearch: (s: Record<string, unknown>): OriginalsSearch => {
    const typeVal = s["type"];
    const sortVal = s["sort"];
    return {
      view: s["view"] === "browse" ? "browse" : undefined,
      type:
        typeVal === "movie" || typeVal === "tv" || typeVal === "animation" || typeVal === "all"
          ? typeVal
          : undefined,
      genre: typeof s["genre"] === "string" && s["genre"].trim() ? s["genre"].trim() : undefined,
      country:
        typeof s["country"] === "string" && s["country"].trim() ? s["country"].trim() : undefined,
      year: typeof s["year"] === "string" && s["year"].trim() ? s["year"].trim() : undefined,
      sort:
        sortVal === "Hottest" || sortVal === "Latest" || sortVal === "Rating" || sortVal === "ForYou"
          ? sortVal
          : undefined,
      rankingId:
        typeof s["rankingId"] === "string" && s["rankingId"].trim()
          ? s["rankingId"].trim()
          : undefined,
      query: typeof s["query"] === "string" && s["query"].trim() ? s["query"].trim() : undefined,
      label: typeof s["label"] === "string" && s["label"].trim() ? s["label"].trim() : undefined,
      q: typeof s["q"] === "string" && s["q"].trim() ? s["q"].trim() : undefined,
    };
  },
  head: () => ({
    meta: [
      { title: "Non-Translated Movies & TV — MovieStream" },
      {
        name: "description",
        content:
          "Watch non-translated original-language movies, TV series, and anime with multi-language subtitles in HD.",
      },
    ],
  }),
  component: OriginalsPage,
});

function OriginalsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  const fetchHome = useServerFn(fetchAxisHomeFn);
  const fetchFilters = useServerFn(fetchAxisFiltersFn);
  const fetchBrowse = useServerFn(fetchAxisBrowseFn);
  const fetchSearch = useServerFn(fetchAxisSearchFn);
  const fetchSuggest = useServerFn(fetchAxisSuggestFn);
  const fetchTrending = useServerFn(fetchAxisTrendingFn);

  const isBrowseMode = Boolean(
    search.view === "browse" ||
      search.rankingId ||
      search.query ||
      search.genre ||
      search.country ||
      search.year ||
      search.type ||
      search.q,
  );

  const [inputValue, setInputValue] = useState(search.q ?? "");
  const [debouncedSuggest, setDebouncedSuggest] = useState("");
  const [suggestOpen, setSuggestOpen] = useState(false);

  useEffect(() => {
    preconnectKnownAxisCdn();
  }, []);

  useEffect(() => {
    setInputValue(search.q ?? "");
  }, [search.q]);

  // Debounce autocomplete suggestions by 300ms to prevent redundant search API calls
  useEffect(() => {
    const trimmed = inputValue.trim();
    if (trimmed.length < 2) {
      setDebouncedSuggest("");
      return;
    }
    const t = window.setTimeout(() => setDebouncedSuggest(trimmed), 80);
    return () => window.clearTimeout(t);
  }, [inputValue]);

  const homeSnapshot = useMemo(
    () => readAxisSnapshot<Awaited<ReturnType<typeof fetchHome>>>("home:non-translated"),
    [],
  );
  const filtersSnapshot = useMemo(
    () => readAxisSnapshot<Awaited<ReturnType<typeof fetchFilters>>>("filters:v1"),
    [],
  );
  const trendingSnapshot = useMemo(
    () => readAxisSnapshot<Awaited<ReturnType<typeof fetchTrending>>>("trending:non-translated"),
    [],
  );
  const normalizedSearchQ = normalizeSearchCacheKey(search.q ?? "");
  const searchSnapshot = useMemo(
    () =>
      normalizedSearchQ
        ? readAxisSnapshot<Awaited<ReturnType<typeof fetchSearch>>>(
            `search:non-translated:${normalizedSearchQ}`,
            1000 * 60 * 30,
          )
        : null,
    [normalizedSearchQ],
  );

  const homeQuery = useQuery({
    queryKey: ["axis-home"],
    enabled: !isBrowseMode,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    initialData: homeSnapshot?.data,
    initialDataUpdatedAt: homeSnapshot?.updatedAt,
    queryFn: async () => {
      const res = await fetchHome();
      if (res.ok && (res.data.banners.length > 0 || res.data.sections.length > 0)) {
        writeAxisSnapshot("home:non-translated", res);
      }
      return res;
    },
  });

  const filtersQuery = useQuery({
    queryKey: ["axis-filters"],
    enabled: isBrowseMode,
    staleTime: 1000 * 60 * 30,
    gcTime: 1000 * 60 * 60,
    refetchOnWindowFocus: false,
    initialData: filtersSnapshot?.data,
    initialDataUpdatedAt: filtersSnapshot?.updatedAt,
    queryFn: async () => {
      const res = await fetchFilters();
      if (res.ok) {
        writeAxisSnapshot("filters:v1", res);
      }
      return res;
    },
  });

  const normalizedSuggestQ = normalizeSearchCacheKey(debouncedSuggest);
  const suggestQuery = useQuery({
    queryKey: ["axis-suggest", normalizedSuggestQ],
    enabled: normalizedSuggestQ.length >= 2 && suggestOpen,
    staleTime: 1000 * 60 * 5,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (signal.aborted) throw new DOMException("Suggest cancelled", "AbortError");
      const res = await fetchSuggest({ data: { q: debouncedSuggest, limit: 25 } });
      if (signal.aborted) throw new DOMException("Suggest cancelled", "AbortError");
      return res;
    },
  });

  const searchQuery = useQuery({
    queryKey: ["axis-search", "non-translated", normalizedSearchQ],
    enabled: Boolean(normalizedSearchQ),
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    initialData: searchSnapshot?.data,
    initialDataUpdatedAt: searchSnapshot?.updatedAt,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (signal.aborted) throw new DOMException("Search cancelled", "AbortError");
      const res = await fetchSearch({ data: { q: search.q!, limit: 50, feedMode: "non-translated" } });
      if (signal.aborted) throw new DOMException("Search cancelled", "AbortError");
      if (res.ok) {
        writeAxisSnapshot(`search:non-translated:${normalizedSearchQ}`, res);
      }
      return res;
    },
  });

  const trendingQuery = useQuery({
    queryKey: ["axis-trending", "non-translated"],
    enabled: isBrowseMode && !search.q && !search.rankingId && !search.query && !search.genre && !search.country && !search.year && !search.type,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    initialData: trendingSnapshot?.data,
    initialDataUpdatedAt: trendingSnapshot?.updatedAt,
    queryFn: async () => {
      const res = await fetchTrending({ data: { limit: 30, feedMode: "non-translated" } });
      if (res.ok && res.items.length > 0) {
        writeAxisSnapshot("trending:non-translated", res);
      }
      return res;
    },
  });

  const browseQuery = useInfiniteQuery({
    queryKey: [
      "axis-browse",
      search.type ?? "all",
      search.genre ?? "",
      search.country ?? "",
      search.year ?? "",
      search.sort ?? "Hottest",
      search.rankingId ?? "",
      search.query ?? "",
    ],
    enabled: isBrowseMode && !search.q,
    initialPageParam: 1,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    queryFn: ({ pageParam }) =>
      fetchBrowse({
        data: {
          ...(search.rankingId ? { rankingId: search.rankingId } : {}),
          ...(search.query ? { query: search.query } : {}),
          ...(!search.rankingId && !search.query
            ? {
                type: search.type ?? "all",
                genre: search.genre,
                country: search.country,
                year: search.year,
                sort: search.sort ?? "Hottest",
              }
            : {}),
          page: pageParam,
          limit: 24,
          feedMode: "non-translated",
        },
      }),
    getNextPageParam: (lastPage) =>
      lastPage.ok && lastPage.data.hasMore ? lastPage.data.nextPage ?? lastPage.data.page + 1 : undefined,
  });

  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadedPageCount = browseQuery.data?.pages.length ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = browseQuery;

  // Automatically load the next page as the user approaches the bottom of the grid
  useEffect(() => {
    const el = loadMoreSentinelRef.current;
    if (
      !isBrowseMode ||
      search.q ||
      !el ||
      !hasNextPage ||
      isFetchingNextPage ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void fetchNextPage();
        }
      },
      { rootMargin: "500px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isBrowseMode, search.q, hasNextPage, isFetchingNextPage, fetchNextPage, loadedPageCount]);

  const updateSearch = useCallback(
    (patch: Partial<OriginalsSearch>, replace = true) => {
      const merged: OriginalsSearch = { ...search, ...patch };
      const cleanObj: OriginalsSearch = {};
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined && v !== "" && v !== null) {
          (cleanObj as Record<string, unknown>)[k] = v;
        }
      }
      void navigate({ search: cleanObj, replace });
    },
    [navigate, search],
  );

  const submitSearch = useCallback(
    (term: string) => {
      const cleanTerm = term.trim();
      setSuggestOpen(false);
      if (!cleanTerm) {
        updateSearch({ q: undefined });
        return;
      }
      void navigate({
        search: { view: "browse", q: cleanTerm },
        replace: false,
      });
    },
    [navigate, updateSearch],
  );

  // =========================================================================
  // HOME VIEW (Banners + Category Chips + Curated Rails)
  // =========================================================================
  if (!isBrowseMode) {
    const homeRes = homeQuery.data;
    const home = homeRes?.ok ? homeRes.data : null;

    return (
      <div className="pb-14">
        {homeQuery.isLoading && !home ? (
          <AxisHomeSkeleton />
        ) : !home ? (
          <div className="mx-auto flex min-h-[65vh] max-w-md flex-col items-center justify-center px-6 pt-20 text-center">
            <h1 className="font-display text-3xl text-foreground">Couldn&apos;t load Non-Translated</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              {homeRes && !homeRes.ok
                ? homeRes.error
                : "The non-translated catalog is temporarily busy. Please try again."}
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Button
                variant="hero"
                disabled={homeQuery.isFetching}
                onClick={() => void homeQuery.refetch()}
              >
                <RefreshCw className={cn("size-4", homeQuery.isFetching && "animate-spin")} />
                Try again
              </Button>
              <Button variant="glass" onClick={() => updateSearch({ view: "browse", type: "movie" }, false)}>
                Browse Catalog
              </Button>
            </div>
          </div>
        ) : home.banners.length === 0 && home.sections.length === 0 ? (
          <div className="mx-auto flex min-h-[65vh] max-w-md flex-col items-center justify-center px-6 pt-20 text-center">
            <h1 className="font-display text-3xl text-foreground sm:text-4xl">
              No Non-Translated Titles Yet
            </h1>
            <p className="mt-2 text-sm text-muted-foreground">
              Our movie and series catalog is currently being updated with fresh releases.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Button asChild variant="hero">
                <Link to="/sports">Watch Live Sports</Link>
              </Button>
              <Button asChild variant="glass">
                <Link to="/">Back Home</Link>
              </Button>
            </div>
          </div>
        ) : (
          <>
            <AxisHeroCarousel banners={home.banners} />

            <div className="relative z-10 mt-4 space-y-8 sm:-mt-8 md:space-y-10">
              {/* Quick search & mode bar */}
              <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 md:px-8">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => updateSearch({ view: "browse", type: "movie", sort: "Hottest" }, false)}
                  >
                    Movies
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => updateSearch({ view: "browse", type: "tv", sort: "Hottest" }, false)}
                  >
                    TV Series
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => updateSearch({ view: "browse", type: "animation", sort: "Hottest" }, false)}
                  >
                    Anime &amp; Animation
                  </Button>
                  <Button asChild variant="outline" size="sm">
                    <Link to="/nollywood">Nollywood</Link>
                  </Button>
                  {home.hasSportLive && (
                    <Button asChild variant="outline" size="sm" className="border-primary/50 text-primary">
                      <Link to="/sports">
                        <Trophy className="mr-1.5 size-3.5" /> Live Sports
                      </Link>
                    </Button>
                  )}
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitSearch(inputValue);
                  }}
                  className="relative w-full sm:w-72"
                >
                  <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    value={inputValue}
                    onFocus={() => setSuggestOpen(true)}
                    onBlur={() => window.setTimeout(() => setSuggestOpen(false), 180)}
                    onChange={(e) => setInputValue(e.target.value)}
                    placeholder="Search subtitled movies & TV…"
                    className="h-9 w-full rounded-lg border border-border bg-surface/95 pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
                  />
                  {suggestOpen && (suggestQuery.data?.suggestions.length ?? 0) > 0 && (
                    <div className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border bg-surface shadow-xl">
                      {suggestQuery.data!.suggestions.map((s) => (
                        <button
                          key={s.word}
                          type="button"
                          onMouseDown={() => submitSearch(s.word)}
                          className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-accent"
                        >
                          <span className="truncate">{s.word}</span>
                          {s.type && (
                            <span className="text-[11px] uppercase text-muted-foreground">{s.type}</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </form>
              </div>

              {/* Home Sections (Category Chips + Subject Rails) */}
              {home.sections.map((section, idx) => {
                if (section.type === "categories" && section.categories?.length) {
                  return (
                    <section
                      key={`cats-${idx}`}
                      className="mx-auto max-w-[1600px] px-4 md:px-8"
                      aria-label={section.title}
                    >
                      <h2 className="mb-3 font-display text-xl tracking-wide text-foreground sm:text-2xl">
                        {section.title}
                      </h2>
                      <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
                        {section.categories.map((chip) => (
                          <button
                            key={chip.title}
                            type="button"
                            onClick={() =>
                              void navigate({
                                search: {
                                  view: "browse",
                                  query: chip.query,
                                  label: chip.title,
                                },
                              })
                            }
                            className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-border/80 bg-surface/90 px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:border-primary/60 hover:bg-primary/10 sm:text-sm"
                          >
                            {chip.image && (
                              <img
                                src={chip.image}
                                alt=""
                                referrerPolicy="no-referrer"
                                className="size-5 rounded object-cover"
                              />
                            )}
                            <span>{chip.title}</span>
                          </button>
                        ))}
                      </div>
                    </section>
                  );
                }

                return (
                  <AxisSubjectRail
                    key={`sec-${section.title}-${idx}`}
                    title={section.title}
                    items={section.items}
                    action={
                      <button
                        type="button"
                        onClick={() =>
                          void navigate({
                            search: section.rankingId
                              ? {
                                  view: "browse",
                                  rankingId: section.rankingId,
                                  label: section.title,
                                }
                              : {
                                  view: "browse",
                                  genre: section.title,
                                  label: section.title,
                                },
                          })
                        }
                        className="text-xs font-medium text-muted-foreground transition-colors hover:text-primary sm:text-sm"
                      >
                        View all
                      </button>
                    }
                  />
                );
              })}
            </div>
          </>
        )}
      </div>
    );
  }

  // =========================================================================
  // BROWSE / FILTER / SEARCH / RANKING VIEW
  // =========================================================================
  const filterOptions = filtersQuery.data?.ok ? filtersQuery.data.data : null;
  const browsePages = browseQuery.data?.pages ?? [];
  const browseItems = browsePages.flatMap((p) => (p.ok ? p.data.results : []));
  const browseError = browsePages.find((p) => !p.ok);
  const searchRes = searchQuery.data;
  const searchItems = searchRes?.ok ? searchRes.results : [];
  const trendingItems = trendingQuery.data?.ok ? trendingQuery.data.items : [];

  const activeItems = search.q
    ? searchItems
    : !search.rankingId && !search.query && !search.genre && !search.country && !search.year && !search.type
      ? trendingItems.length > 0
        ? trendingItems
        : browseItems
      : browseItems;

  const isLoadingList = search.q ? searchQuery.isLoading : browseQuery.isLoading;
  const heading = search.q
    ? `Results for "${search.q}"`
    : search.label ||
      (search.type === "tv"
        ? "Non-Translated TV Series"
        : search.type === "animation"
          ? "Anime & Animation"
          : search.type === "movie"
            ? "Non-Translated Movies"
            : "Browse Non-Translated");

  return (
    <div className="mx-auto max-w-[1600px] px-4 pb-16 pt-24 md:px-8">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3.5">
          <PageBackButton fallbackTo="/" />
          <h1 className="min-w-0 break-words font-display text-3xl leading-none tracking-wide text-foreground sm:text-5xl">
            {heading}
          </h1>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitSearch(inputValue);
          }}
          className="relative w-full sm:w-80"
        >
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={inputValue}
            onFocus={() => setSuggestOpen(true)}
            onBlur={() => window.setTimeout(() => setSuggestOpen(false), 180)}
            onChange={(e) => setInputValue(e.target.value)}
            placeholder="Search movies, series, anime…"
            className="h-10 w-full rounded-lg border border-border bg-surface pl-9 pr-9 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
          />
          {inputValue && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setInputValue("");
                updateSearch({ q: undefined });
              }}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
          {suggestOpen && (suggestQuery.data?.suggestions.length ?? 0) > 0 && (
            <div className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border bg-surface shadow-xl">
              {suggestQuery.data!.suggestions.map((s) => (
                <button
                  key={s.word}
                  type="button"
                  onMouseDown={() => submitSearch(s.word)}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-accent"
                >
                  <span className="truncate">{s.word}</span>
                  {s.type && (
                    <span className="text-[11px] uppercase text-muted-foreground">{s.type}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </form>
      </div>

      {/* Type Tabs & Filters (hidden only when viewing a specific rankingId/query chip) */}
      {!search.rankingId && !search.query && !search.q && (
        <div className="mb-6 space-y-3 rounded-xl border border-border/80 bg-surface/60 p-4">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { value: "all", label: "All" },
                { value: "movie", label: "Movies" },
                { value: "tv", label: "TV Series" },
                { value: "animation", label: "Anime" },
              ] as const
            ).map((tab) => {
              const active = (search.type ?? "all") === tab.value;
              return (
                <button
                  key={tab.value}
                  type="button"
                  onClick={() =>
                    updateSearch({
                      view: "browse",
                      type: tab.value === "all" ? undefined : tab.value,
                    })
                  }
                  className={cn(
                    "rounded-md px-3.5 py-1.5 text-xs font-semibold transition-colors sm:text-sm",
                    active
                      ? "bg-primary text-primary-foreground"
                      : "bg-background/80 text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <select
              aria-label="Filter by genre"
              value={search.genre ?? ""}
              onChange={(e) =>
                updateSearch({ view: "browse", genre: e.target.value || undefined })
              }
              className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground sm:text-sm"
            >
              <option value="">All Genres</option>
              {(filterOptions?.genres ?? []).map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by country"
              value={search.country ?? ""}
              onChange={(e) =>
                updateSearch({ view: "browse", country: e.target.value || undefined })
              }
              className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground sm:text-sm"
            >
              <option value="">All Countries</option>
              {(filterOptions?.countries ?? [])
                .filter((c) => c.toLowerCase() !== "nigeria")
                .map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
            </select>

            <select
              aria-label="Filter by year"
              value={search.year ?? ""}
              onChange={(e) =>
                updateSearch({ view: "browse", year: e.target.value || undefined })
              }
              className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground sm:text-sm"
            >
              <option value="">All Years</option>
              {(filterOptions?.years ?? []).map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>

            <select
              aria-label="Sort by"
              value={search.sort ?? "Hottest"}
              onChange={(e) =>
                updateSearch({
                  view: "browse",
                  sort: e.target.value as OriginalsSearch["sort"],
                })
              }
              className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground sm:text-sm"
            >
              {(filterOptions?.sortOptions?.length
                ? filterOptions.sortOptions
                : ["Hottest", "Latest", "Rating", "ForYou"]
              ).map((s) => (
                <option key={s} value={s}>
                  Sort: {s}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {/* Error banner if API returned an error */}
      {((search.q && searchRes && !searchRes.ok) || (!search.q && browseError && !browseError.ok)) && (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
          <p className="text-foreground">
            {search.q && searchRes && !searchRes.ok
              ? searchRes.error
              : browseError && !browseError.ok
                ? browseError.error
                : "Could not load titles right now."}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void (search.q ? searchQuery.refetch() : browseQuery.refetch())}
          >
            <RefreshCw className="mr-1.5 size-3.5" /> Retry
          </Button>
        </div>
      )}

      {!search.q && !search.rankingId && !search.query && !search.genre && !search.country && !search.year && !search.type && trendingItems.length > 0 && (
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-muted-foreground">
          <Flame className="size-4 text-primary" /> Trending now
        </div>
      )}

      <AxisSubjectGrid
        items={activeItems}
        loading={isLoadingList}
        emptyMessage={
          search.q
            ? `No non-translated titles matched "${search.q}".`
            : "No titles found for the selected filters."
        }
      />

      {!search.q && browseQuery.hasNextPage && (
        <div
          ref={loadMoreSentinelRef}
          className="mt-8 flex min-h-10 items-center justify-center"
          aria-live="polite"
        >
          {browseQuery.isFetchingNextPage && (
            <div className="inline-flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-primary" />
              <span>Loading more titles…</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
