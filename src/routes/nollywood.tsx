import { createFileRoute, redirect } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Loader2, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ms/PageHeader";
import { AxisSubjectGrid } from "@/components/ms/AxisCatalog";
import {
  fetchAxisBrowseFn,
  fetchAxisFiltersFn,
  fetchAxisSearchFn,
} from "@/lib/yocinema-axis.functions";
import {
  normalizeSearchCacheKey,
  readAxisSnapshot,
  writeAxisSnapshot,
} from "@/lib/axis-client-cache";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { preconnectKnownAxisCdn } from "@/lib/stream-warm";
import { cn } from "@/lib/utils";

type NollywoodSearch = {
  type?: "all" | "movie" | "tv" | undefined;
  genre?: string | undefined;
  year?: string | undefined;
  sort?: "Latest" | "Hottest" | "Rating" | "ForYou" | undefined;
  q?: string | undefined;
};

export const Route = createFileRoute("/nollywood")({
  beforeLoad: () => {
    if (HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED) {
      throw redirect({ to: "/movies" });
    }
  },
  validateSearch: (s: Record<string, unknown>): NollywoodSearch => {
    const typeVal = s["type"];
    const sortVal = s["sort"];
    return {
      type: typeVal === "movie" || typeVal === "tv" || typeVal === "all" ? typeVal : undefined,
      genre: typeof s["genre"] === "string" && s["genre"].trim() ? s["genre"].trim() : undefined,
      year: typeof s["year"] === "string" && s["year"].trim() ? s["year"].trim() : undefined,
      sort:
        sortVal === "Latest" || sortVal === "Hottest" || sortVal === "Rating" || sortVal === "ForYou"
          ? sortVal
          : undefined,
      q: typeof s["q"] === "string" && s["q"].trim() ? s["q"].trim() : undefined,
    };
  },
  head: () => ({
    meta: [
      { title: "Nigerian & Nollywood Movies & TV — MovieStream" },
      {
        name: "description",
        content: "Stream the latest Nigerian & Nollywood movies and TV series in HD.",
      },
    ],
  }),
  component: NollywoodPage,
});

function NollywoodPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [inputValue, setInputValue] = useState(search.q ?? "");

  const fetchBrowse = useServerFn(fetchAxisBrowseFn);
  const fetchFilters = useServerFn(fetchAxisFiltersFn);
  const fetchSearch = useServerFn(fetchAxisSearchFn);

  useEffect(() => {
    preconnectKnownAxisCdn();
  }, []);

  useEffect(() => {
    setInputValue(search.q ?? "");
  }, [search.q]);

  const updateSearch = useCallback(
    (patch: Partial<NollywoodSearch>) => {
      const merged: NollywoodSearch = { ...search, ...patch };
      const cleanObj: NollywoodSearch = {};
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined && v !== "" && v !== null) {
          (cleanObj as Record<string, unknown>)[k] = v;
        }
      }
      void navigate({ search: cleanObj, replace: true });
    },
    [navigate, search],
  );

  // 300ms live search debounce so typing searches smoothly without redundant API calls
  useEffect(() => {
    const trimmed = inputValue.trim();
    const current = (search.q ?? "").trim();
    if (trimmed === current) return;
    const timer = window.setTimeout(() => {
      updateSearch({ q: trimmed || undefined });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [inputValue, search.q, updateSearch]);

  const filtersSnapshot = useMemo(
    () => readAxisSnapshot<Awaited<ReturnType<typeof fetchFilters>>>("filters:v1"),
    [],
  );
  const isDefaultNollywoodBrowse =
    !search.q &&
    !search.type &&
    !search.genre &&
    !search.year &&
    (!search.sort || search.sort === "Latest");
  const defaultNollywoodSnapshot = useMemo(
    () =>
      isDefaultNollywoodBrowse
        ? readAxisSnapshot<Awaited<ReturnType<typeof fetchBrowse>>>("nollywood:default:p1")
        : null,
    [isDefaultNollywoodBrowse],
  );
  const normalizedSearchQ = normalizeSearchCacheKey(search.q ?? "");
  const searchSnapshot = useMemo(
    () =>
      normalizedSearchQ
        ? readAxisSnapshot<Awaited<ReturnType<typeof fetchSearch>>>(
            `search:nigeria:${normalizedSearchQ}`,
            1000 * 60 * 30,
          )
        : null,
    [normalizedSearchQ],
  );

  const filtersQuery = useQuery({
    queryKey: ["axis-filters"],
    staleTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    initialData: filtersSnapshot?.data,
    initialDataUpdatedAt: filtersSnapshot?.updatedAt,
    queryFn: async () => {
      const res = await fetchFilters();
      if (res.ok) writeAxisSnapshot("filters:v1", res);
      return res;
    },
  });

  // Search inside Nigerian section calls /api/search and keeps only country == Nigeria results
  const searchQuery = useQuery({
    queryKey: ["axis-search-nigeria", normalizedSearchQ],
    enabled: Boolean(normalizedSearchQ),
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    initialData: searchSnapshot?.data,
    initialDataUpdatedAt: searchSnapshot?.updatedAt,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (signal.aborted) throw new DOMException("Search cancelled", "AbortError");
      const res = await fetchSearch({ data: { q: search.q!, limit: 50, feedMode: "nigeria" } });
      if (signal.aborted) throw new DOMException("Search cancelled", "AbortError");
      if (res.ok) writeAxisSnapshot(`search:nigeria:${normalizedSearchQ}`, res);
      return res;
    },
  });

  const browseQuery = useInfiniteQuery({
    queryKey: [
      "axis-nollywood",
      search.type ?? "all",
      search.genre ?? "",
      search.year ?? "",
      search.sort ?? "Latest",
    ],
    enabled: !search.q,
    initialPageParam: 1,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    initialData: defaultNollywoodSnapshot
      ? {
          pages: [defaultNollywoodSnapshot.data],
          pageParams: [1],
        }
      : undefined,
    initialDataUpdatedAt: defaultNollywoodSnapshot?.updatedAt,
    queryFn: async ({ pageParam }) => {
      const res = await fetchBrowse({
        data: {
          country: "Nigeria",
          type: search.type === "movie" || search.type === "tv" ? search.type : "all",
          genre: search.genre,
          year: search.year,
          sort: search.sort ?? "Latest",
          page: pageParam,
          limit: 24,
          feedMode: "nigeria",
        },
      });
      if (isDefaultNollywoodBrowse && pageParam === 1 && res.ok && res.data.results.length > 0) {
        writeAxisSnapshot("nollywood:default:p1", res);
      }
      return res;
    },
    getNextPageParam: (lastPage) =>
      lastPage.ok && lastPage.data.hasMore ? lastPage.data.nextPage ?? lastPage.data.page + 1 : undefined,
  });

  const filterOptions = filtersQuery.data?.ok ? filtersQuery.data.data : null;
  const browsePages = useMemo(() => browseQuery.data?.pages ?? [], [browseQuery.data?.pages]);
  const browseItems = useMemo(
    () => browsePages.flatMap((p) => (p.ok ? p.data.results : [])),
    [browsePages],
  );
  const browseError = browsePages.find((p) => !p.ok);
  const searchRes = searchQuery.data;
  const items = search.q ? (searchRes?.ok ? searchRes.results : []) : browseItems;
  const isLoading = search.q ? searchQuery.isLoading : browseQuery.isLoading;

  return (
    <div className="pb-16">
      <PageHeader
        title="Nollywood & Nigerian Cinema"
        subtitle="Latest Nigerian movies and TV series, streamed directly in HD."
      />

      <div className="mx-auto max-w-[1600px] px-4 md:px-8">
        <div className="mb-6 flex flex-col gap-3 rounded-xl border border-border/80 bg-surface/60 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { value: "all", label: "All" },
                { value: "movie", label: "Movies" },
                { value: "tv", label: "TV Series" },
              ] as const
            ).map((tab) => {
              const active = (search.type ?? "all") === tab.value && !search.q;
              return (
                <button
                  key={tab.value}
                  type="button"
                  onClick={() =>
                    updateSearch({
                      type: tab.value === "all" ? undefined : tab.value,
                      q: undefined,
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

          <div className="flex flex-wrap items-center gap-2.5">
            {!search.q && (
              <>
                <select
                  aria-label="Filter Nollywood by genre"
                  value={search.genre ?? ""}
                  onChange={(e) => updateSearch({ genre: e.target.value || undefined })}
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
                  aria-label="Filter Nollywood by year"
                  value={search.year ?? ""}
                  onChange={(e) => updateSearch({ year: e.target.value || undefined })}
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
                  aria-label="Sort Nollywood"
                  value={search.sort ?? "Latest"}
                  onChange={(e) =>
                    updateSearch({ sort: e.target.value as NollywoodSearch["sort"] })
                  }
                  className="h-9 rounded-lg border border-border bg-background px-3 text-xs text-foreground sm:text-sm"
                >
                  <option value="Latest">Sort: Latest</option>
                  <option value="Hottest">Sort: Hottest</option>
                  <option value="Rating">Sort: Rating</option>
                </select>
              </>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                updateSearch({ q: inputValue.trim() || undefined });
              }}
              className="relative w-full sm:w-64"
            >
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                placeholder="Search Nigerian titles…"
                className="h-9 w-full rounded-lg border border-border bg-background pl-9 pr-8 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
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
            </form>
          </div>
        </div>

        {((search.q && searchRes && !searchRes.ok) || (!search.q && browseError && !browseError.ok)) && (
          <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
            <p className="text-foreground">
              {search.q && searchRes && !searchRes.ok
                ? searchRes.error
                : browseError && !browseError.ok
                  ? browseError.error
                  : "Unable to load Nigerian titles right now."}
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

        <AxisSubjectGrid
          items={items}
          loading={isLoading}
          emptyMessage={
            search.q
              ? `No Nigerian titles matched "${search.q}".`
              : "No Nigerian titles found for the selected filters."
          }
        />

        {!search.q && browseQuery.hasNextPage && (
          <div className="mt-8 flex justify-center">
            <Button
              variant="secondary"
              size="lg"
              disabled={browseQuery.isFetchingNextPage}
              onClick={() => void browseQuery.fetchNextPage()}
            >
              {browseQuery.isFetchingNextPage ? (
                <>
                  <Loader2 className="mr-2 size-4 animate-spin" /> Loading more…
                </>
              ) : (
                "Load more Nollywood"
              )}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
