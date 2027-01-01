import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Search, X } from "lucide-react";
import { MovieBrowser, type BrowseFilters } from "@/components/ms/MovieBrowser";
import { PageHeader } from "@/components/ms/PageHeader";
import { AxisSubjectGrid } from "@/components/ms/AxisCatalog";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { fetchAxisSearchFn, fetchAxisTrendingFn } from "@/lib/yocinema-axis.functions";
import {
  normalizeSearchCacheKey,
  readAxisSnapshot,
  searchLocalAxisSnapshots,
  writeAxisSnapshot,
} from "@/lib/axis-client-cache";
import { clean, parseBrowseSearch } from "@/lib/search-params";

export const Route = createFileRoute("/search")({
  validateSearch: (s: Record<string, unknown>): BrowseFilters => parseBrowseSearch(s),
  head: () => ({
    meta: [
      { title: "Search Movies & Series — MovieStream" },
      {
        name: "description",
        content:
          "Search MovieStream movies and TV series in your active catalogue.",
      },
      { property: "og:title", content: "Search Movies & Series — MovieStream" },
      {
        property: "og:description",
        content: "Find movies and TV series across your chosen MovieStream catalogue.",
      },
    ],
  }),
  component: SearchPage,
});

function NonTranslatedSearchView({
  initialQuery,
  initialType,
  onQueryChange,
  onTypeChange,
}: {
  initialQuery: string;
  initialType: "all" | "movie" | "tv";
  onQueryChange: (q: string) => void;
  onTypeChange: (t: "all" | "movie" | "tv") => void;
}) {
  const fetchSearch = useServerFn(fetchAxisSearchFn);
  const fetchTrending = useServerFn(fetchAxisTrendingFn);
  const [input, setInput] = useState(initialQuery);
  const typeFilter = initialType;

  const lastEmittedRef = useRef<string>(initialQuery.trim());

  useEffect(() => {
    const incoming = initialQuery.trim();
    if (incoming === lastEmittedRef.current) return;
    lastEmittedRef.current = incoming;
    setInput(initialQuery);
  }, [initialQuery]);

  // Debounced live search while typing; cancels obsolete queries automatically
  useEffect(() => {
    const next = input.trim();
    const current = initialQuery.trim();
    if (next === current) return;
    const timer = window.setTimeout(() => {
      lastEmittedRef.current = next;
      onQueryChange(next);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [input, initialQuery, onQueryChange]);

  const trimmed = initialQuery.trim();
  const normalizedQ = normalizeSearchCacheKey(trimmed);

  const searchSnapshot = useMemo(
    () =>
      normalizedQ
        ? readAxisSnapshot<Awaited<ReturnType<typeof fetchSearch>>>(
            `search:any:${normalizedQ}`,
            1000 * 60 * 30,
          )
        : null,
    [normalizedQ],
  );
  const trendingSnapshot = useMemo(
    () => readAxisSnapshot<Awaited<ReturnType<typeof fetchTrending>>>("trending:any"),
    [],
  );

  const searchQuery = useQuery({
    queryKey: ["axis-search", "page", normalizedQ],
    enabled: normalizedQ.length >= 1,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    initialData: searchSnapshot?.data,
    initialDataUpdatedAt: searchSnapshot?.updatedAt,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (signal.aborted) throw new DOMException("Search cancelled", "AbortError");
      const res = await fetchSearch({ data: { q: trimmed, limit: 50, feedMode: "any" } });
      if (signal.aborted) throw new DOMException("Search cancelled", "AbortError");
      if (res.ok) writeAxisSnapshot(`search:any:${normalizedQ}`, res);
      return res;
    },
  });

  const trendingQuery = useQuery({
    queryKey: ["axis-trending", "search-empty"],
    enabled: normalizedQ.length === 0,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    initialData: trendingSnapshot?.data,
    initialDataUpdatedAt: trendingSnapshot?.updatedAt,
    queryFn: async () => {
      const res = await fetchTrending({ data: { limit: 24, feedMode: "any" } });
      if (res.ok && res.items.length > 0) writeAxisSnapshot("trending:any", res);
      return res;
    },
  });

  const localAxisFallback = useMemo(
    () => (trimmed ? searchLocalAxisSnapshots(trimmed, 50) : []),
    [trimmed],
  );

  const rawItems = useMemo(() => {
    if (!trimmed) {
      return trendingQuery.data?.ok ? trendingQuery.data.items : [];
    }
    const serverSearchItems =
      !searchQuery.isPlaceholderData && searchQuery.data?.ok ? searchQuery.data.results : [];
    if (serverSearchItems.length > 0) return serverSearchItems;
    if (searchQuery.isFetching || searchQuery.isPlaceholderData) return localAxisFallback;
    return serverSearchItems;
  }, [
    trimmed,
    trendingQuery.data,
    searchQuery.data,
    searchQuery.isFetching,
    searchQuery.isPlaceholderData,
    localAxisFallback,
  ]);

  const filteredItems = useMemo(() => {
    if (typeFilter === "all") return rawItems;
    return rawItems.filter((item) => item.type === typeFilter);
  }, [rawItems, typeFilter]);

  const isLoading = trimmed
    ? searchQuery.isLoading && localAxisFallback.length === 0
    : trendingQuery.isLoading;

  return (
    <>
      <PageHeader
        title="Search Non-Translated"
        subtitle="Search original-language movies, TV series, anime, and Nigerian cinema."
      />
      <div className="mx-auto max-w-[1600px] space-y-6 px-4 pb-16 md:px-8">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onQueryChange(input.trim());
            }}
            className="relative flex w-full max-w-xl items-center gap-2"
          >
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                autoFocus
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Search movies, series, anime, or Nollywood titles…"
                className="h-11 w-full rounded-xl border border-border bg-surface pl-10 pr-9 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
              />
              {input && (
                <button
                  type="button"
                  onClick={() => {
                    setInput("");
                    onQueryChange("");
                  }}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-4" />
                </button>
              )}
            </div>
            <Button type="submit" variant="hero" className="h-11 px-5">
              Search
            </Button>
          </form>

          <div className="flex items-center gap-1.5">
            {(
              [
                { id: "all", label: "All" },
                { id: "movie", label: "Movies" },
                { id: "tv", label: "TV Series" },
              ] as const
            ).map((tab) => (
              <Button
                key={tab.id}
                type="button"
                size="sm"
                variant={typeFilter === tab.id ? "hero" : "secondary"}
                onClick={() => onTypeChange(tab.id)}
              >
                {tab.label}
              </Button>
            ))}
          </div>
        </div>

        {trimmed && !isLoading && (
          <p className="text-sm text-muted-foreground">
            Showing <strong className="text-foreground">{filteredItems.length}</strong>{" "}
            {filteredItems.length === 1 ? "result" : "results"} for &ldquo;{trimmed}&rdquo; in
            Non-Translated Movies
          </p>
        )}

        {!trimmed && !isLoading && filteredItems.length > 0 && (
          <h2 className="font-display text-xl tracking-wide text-foreground">
            Trending Now
          </h2>
        )}

        {isLoading ? (
          <AxisSubjectGrid items={[]} loading />
        ) : filteredItems.length === 0 ? (
          <div className="rounded-xl border border-border bg-surface/60 px-6 py-12 text-center">
            <p className="text-base font-medium text-foreground">No matching titles found</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Try a different title or switch the Movies / TV Series filter above.
            </p>
          </div>
        ) : (
          <AxisSubjectGrid items={filteredItems} />
        )}
      </div>
    </>
  );
}

function SearchPage() {
  const filters = Route.useSearch();
  const navigate = Route.useNavigate();
  const { user, contentPreference } = useAuth();

  if (user && contentPreference === "non_translated") {
    const initialType: "all" | "movie" | "tv" =
      filters.type === "movies" ? "movie" : filters.type === "series" ? "tv" : "all";
    return (
      <NonTranslatedSearchView
        initialQuery={filters.q ?? ""}
        initialType={initialType}
        onQueryChange={(q) =>
          navigate({
            search: clean({ ...filters, q: q || undefined }),
            replace: true,
          })
        }
        onTypeChange={(t) =>
          navigate({
            search: clean({
              ...filters,
              type: t === "movie" ? "movies" : t === "tv" ? "series" : undefined,
            }),
            replace: true,
          })
        }
      />
    );
  }

  return (
    <>
      <PageHeader
        title="Search"
        subtitle="Find translated movies and TV series by title, genre, VJ, category, actor, or year."
      />
      <MovieBrowser
        filters={filters}
        defaultType="all"
        showTypeTabs
        autoFocusQuery
        onChange={(f) => navigate({ search: clean(f), replace: true })}
      />
    </>
  );
}
