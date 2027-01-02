import { createFileRoute, Outlet, useMatchRoute } from "@tanstack/react-router";
import { MovieBrowser, type BrowseFilters } from "@/components/ms/MovieBrowser";
import { ContinueWatchingRow } from "@/components/ms/ContinueWatchingRow";
import { PageHeader } from "@/components/ms/PageHeader";
import { fetchCatalogSearch } from "@/lib/catalog.functions";
import { clean, parseBrowseSearch } from "@/lib/search-params";

export const Route = createFileRoute("/series")({
  validateSearch: (s: Record<string, unknown>): BrowseFilters => parseBrowseSearch(s),
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) => {
    if (typeof window === "undefined") return;
    void context.queryClient
      .prefetchInfiniteQuery({
        queryKey: [
          "catalog-search-infinite",
          "series",
          deps.q ?? "",
          deps.genre ?? "",
          deps.category ?? "",
          deps.year ?? "",
          deps.vj ?? "",
          deps.sort ?? "relevance",
        ],
        initialPageParam: 1,
        staleTime: 1000 * 60 * 2,
        queryFn: ({ pageParam }) =>
          fetchCatalogSearch({
            data: {
              q: deps.q,
              type: "series",
              genre: deps.genre,
              category: deps.category,
              year: deps.year,
              vj: deps.vj,
              sort: deps.sort,
              page: pageParam,
              limit: 24,
            },
          }),
        getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.page + 1 : undefined),
      })
      .catch(() => null);
  },
  head: () => ({
    meta: [
      { title: "TV Series — MovieStream" },
      {
        name: "description",
        content:
          "Binge-worthy drama series and shows, streaming now on MovieStream. Filter by genre, VJ, and release year.",
      },
      { property: "og:title", content: "TV Series — MovieStream" },
      { property: "og:description", content: "Binge-worthy series streaming now." },
    ],
  }),
  component: SeriesLayout,
});

function SeriesLayout() {
  const match = useMatchRoute();
  if (match({ to: "/series/$slug", fuzzy: true })) return <Outlet />;
  return <SeriesList />;
}

function SeriesList() {
  const filters = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <>
      <PageHeader
        title="Series"
        subtitle="Episodes you'll want to watch back-to-back. Search or filter translated series by genre, VJ, and year."
      />
      <div className="mx-auto max-w-[1600px] pt-4">
        <ContinueWatchingRow mediaType="episode" title="Continue Watching Series" />
      </div>
      <MovieBrowser
        filters={filters}
        defaultType="series"
        showQuery
        onChange={(f) => navigate({ search: clean(f), replace: true })}
      />
    </>
  );
}
