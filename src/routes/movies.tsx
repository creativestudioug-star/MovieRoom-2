import { createFileRoute } from "@tanstack/react-router";
import { MovieBrowser, type BrowseFilters } from "@/components/ms/MovieBrowser";
import { ContinueWatchingRow } from "@/components/ms/ContinueWatchingRow";
import { PageHeader } from "@/components/ms/PageHeader";
import { fetchCatalogSearch } from "@/lib/catalog.functions";
import { clean, parseBrowseSearch } from "@/lib/search-params";

export const Route = createFileRoute("/movies")({
  validateSearch: (s: Record<string, unknown>): BrowseFilters => parseBrowseSearch(s),
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) => {
    if (typeof window === "undefined") return;
    void context.queryClient
      .prefetchInfiniteQuery({
        queryKey: [
          "catalog-search-infinite",
          "movie",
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
              type: "movie",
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
      { title: "All Movies — MovieStream" },
      {
        name: "description",
        content:
          "Browse the full MovieStream movie library by title, genre, category, VJ, and release year.",
      },
      { property: "og:title", content: "All Movies — MovieStream" },
      { property: "og:description", content: "Browse the full MovieStream movie library." },
    ],
  }),
  component: MoviesPage,
});

function MoviesPage() {
  const filters = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <>
      <PageHeader
        title="Movies"
        subtitle="The full translated movie library. Search or filter by genre, category, VJ, and year."
      />
      <div className="mx-auto max-w-[1600px] pt-4">
        <ContinueWatchingRow mediaType="movie" title="Continue Watching Movies" />
      </div>
      <MovieBrowser
        filters={filters}
        defaultType="movie"
        showQuery
        onChange={(f) => navigate({ search: clean(f), replace: true })}
      />
    </>
  );
}
