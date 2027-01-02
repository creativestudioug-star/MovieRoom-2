import { createFileRoute, Link } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Mic2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Hero } from "@/components/ms/Hero";
import { MovieRow } from "@/components/ms/MovieRow";
import { ContinueWatchingRow } from "@/components/ms/ContinueWatchingRow";
import { RecentlyWatchedRow } from "@/components/ms/RecentlyWatchedRow";
import {
  HIDE_ALL_PUBLIC_CATALOG,
  homepageCatalogQuery,
  seedLocalCatalogFromHomepage,
  type HomepageCatalog,
} from "@/lib/catalog";
import { useAuth } from "@/hooks/use-auth";

const LazyNonTranslatedHomeView = lazy(() => import("@/components/ms/NonTranslatedHomeView"));

const EMPTY_HOME: HomepageCatalog = {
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
  totalCount: 0,
};

function hasCachedNonTranslatedPreference(queryClient: {
  getQueriesData: (filters: { queryKey: unknown[] }) => Array<[readonly unknown[], unknown]>;
}): boolean {
  const entries = queryClient.getQueriesData({ queryKey: ["content-preference"] });
  return entries.some(([, value]) => value === "non_translated");
}

function toAbsoluteSeoUrl(rawUrl: string | null | undefined, origin: string): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) return `${origin.replace(/\/+$/, "")}${trimmed}`;
  return null;
}

const DEFAULT_CANONICAL_ORIGIN = "https://moviestream.uk";

function extractExternalOrigin(rawUrl: string | null, canonicalOrigin: string): string | null {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
  try {
    const o = new URL(rawUrl).origin;
    return o === canonicalOrigin ? null : o;
  } catch {
    return null;
  }
}

export const Route = createFileRoute("/")({
  loader: async ({ context }) => {
    if (typeof window !== "undefined") {
      if (hasCachedNonTranslatedPreference(context.queryClient)) {
        void Promise.all([
          import("@/lib/stream-warm"),
          import("@/lib/yocinema-axis.functions"),
        ])
          .then(([{ preconnectKnownAxisCdn }, { fetchAxisHomeFn }]) => {
            preconnectKnownAxisCdn();
            return context.queryClient.prefetchQuery({
              queryKey: ["axis-home"],
              staleTime: 1000 * 60 * 10,
              queryFn: () => fetchAxisHomeFn(),
            });
          })
          .catch(() => null);
      } else if (!context.queryClient.getQueryData(homepageCatalogQuery().queryKey)) {
        void context.queryClient.prefetchQuery(homepageCatalogQuery()).catch(() => null);
      }
      const cachedHome = context.queryClient.getQueryData<HomepageCatalog>(
        homepageCatalogQuery().queryKey,
      );
      const featuredPosterUrl = toAbsoluteSeoUrl(
        cachedHome?.featured?.backdrop_url || cachedHome?.featured?.poster_url,
        DEFAULT_CANONICAL_ORIGIN,
      );
      return {
        canonicalUrl: `${DEFAULT_CANONICAL_ORIGIN}/`,
        featuredPosterUrl,
        featuredPosterOrigin: extractExternalOrigin(featuredPosterUrl, DEFAULT_CANONICAL_ORIGIN),
      };
    }
    // Prefetch ISR-cached (3600s fresh / 86400s SWR) slim homepage payload during SSR
    // for instant first paint & full crawler HTML, bounded by a short deadline in dev.
    const ssrPrefetchBudgetMs = import.meta.env.DEV ? 1500 : 4000;
    const home = await Promise.race([
      context.queryClient.ensureQueryData(homepageCatalogQuery()).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ssrPrefetchBudgetMs)),
    ]);
    const featuredPosterUrl = toAbsoluteSeoUrl(
      home?.featured?.backdrop_url || home?.featured?.poster_url,
      DEFAULT_CANONICAL_ORIGIN,
    );
    return {
      canonicalUrl: `${DEFAULT_CANONICAL_ORIGIN}/`,
      featuredPosterUrl,
      featuredPosterOrigin: extractExternalOrigin(featuredPosterUrl, DEFAULT_CANONICAL_ORIGIN),
    };
  },
  head: ({ loaderData }) => {
    const canonicalUrl = loaderData?.canonicalUrl ?? `${DEFAULT_CANONICAL_ORIGIN}/`;
    const desc =
      "Trending, latest and African movies streaming in HD. Subscriptions from UGX 3,000 a week.";
    return {
      meta: [
        { title: "MovieStream — Watch Movies & Series Online in HD" },
        { name: "description", content: desc },
        { property: "og:title", content: "MovieStream — Watch Movies & Series Online" },
        { property: "og:description", content: desc },
        { property: "og:type", content: "website" },
        { property: "og:url", content: canonicalUrl },
        ...(loaderData?.featuredPosterUrl
          ? [
              { property: "og:image", content: loaderData.featuredPosterUrl },
              { name: "twitter:image", content: loaderData.featuredPosterUrl },
            ]
          : []),
      ],
      links: [
        { rel: "canonical", href: canonicalUrl },
        ...(loaderData?.featuredPosterOrigin
          ? [
              {
                rel: "preconnect",
                href: loaderData.featuredPosterOrigin,
                crossOrigin: "anonymous" as const,
              },
            ]
          : []),
      ],
    };
  },
  component: Home,
});

function TranslatedHomeView() {
  const { data, isLoading, isError, isFetching, refetch } = useQuery(homepageCatalogQuery());
  useEffect(() => {
    if (!data || typeof window === "undefined") return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(() => seedLocalCatalogFromHomepage(data), {
        timeout: 1000,
      });
      return () => win.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(() => seedLocalCatalogFromHomepage(data), 300);
    return () => window.clearTimeout(id);
  }, [data]);
  const rows: HomepageCatalog =
    data && typeof data === "object" && !Array.isArray(data)
      ? { ...EMPTY_HOME, ...data }
      : EMPTY_HOME;

  const seeAll = (search: Record<string, string>) => (
    <Link to="/movies" search={search} className="text-sm text-muted-foreground hover:text-primary">
      See all
    </Link>
  );

  const categoryRows = rows.categoryRows ?? [];
  const featuredMovies =
    rows.featuredList && rows.featuredList.length > 0
      ? rows.featuredList
      : [rows.featured, ...rows.trending.slice(0, 5)].filter((m): m is NonNullable<typeof m> =>
          Boolean(m),
        );
  const topVjs = rows.topVjs?.slice(0, 12) ?? [];

  if (isError && !data) {
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 text-center">
        <h1 className="font-display text-3xl text-foreground">Couldn&apos;t load MovieStream</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          We couldn&apos;t reach the translated catalog right now. Please check your
          connection and try again.
        </p>
        <Button
          variant="hero"
          size="lg"
          className="mt-6"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          <RefreshCw className={`size-4 ${isFetching ? "animate-spin" : ""}`} />
          {isFetching ? "Retrying…" : "Try again"}
        </Button>
      </div>
    );
  }

  return (
    <div>
      <Hero
        movie={rows.featured}
        movies={featuredMovies}
        loading={isLoading}
        autoRotateMs={10_000}
      />
      {!HIDE_ALL_PUBLIC_CATALOG && (
        <div className="relative z-10 mt-2 space-y-6 sm:-mt-10 sm:space-y-8 md:-mt-16">
          <ContinueWatchingRow catalog="translated" />
          {categoryRows.length > 0 && (
            <section className="mx-auto max-w-[1600px] px-4 md:px-8" aria-label="Browse by category">
              <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
                <Link
                  to="/movies"
                  search={{ sort: "category" }}
                  className="shrink-0 rounded-md border border-primary/50 bg-primary/15 px-3.5 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-primary hover:text-primary-foreground sm:text-sm"
                >
                  All Categories ({rows.totalCount})
                </Link>
                {categoryRows.map((cat) => (
                  <Link
                    key={cat.id}
                    to="/movies"
                    search={{ genre: cat.slug }}
                    className="shrink-0 rounded-md border border-border/70 bg-surface/90 px-3.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:text-foreground sm:text-sm"
                  >
                    {cat.name}
                    <span className="ml-1.5 text-[11px] opacity-70">{cat.count}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}

          {topVjs.length > 0 && (
            <section className="mx-auto max-w-[1600px] px-4 md:px-8" aria-label="Browse by VJ">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="flex items-center gap-2 font-display text-lg tracking-wide text-foreground sm:text-xl">
                  <Mic2 className="size-4 text-primary" /> Browse by VJ
                </h2>
                <Link
                  to="/categories"
                  className="text-xs text-muted-foreground hover:text-primary sm:text-sm"
                >
                  All VJs
                </Link>
              </div>
              <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
                {topVjs.map((vj) => (
                  <Link
                    key={vj.name}
                    to="/search"
                    search={{ vj: vj.name }}
                    className="shrink-0 rounded-md border border-border/70 bg-surface/90 px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:text-foreground sm:text-sm"
                  >
                    VJ {vj.name}
                    <span className="ml-1.5 text-[11px] opacity-70">{vj.totalCount}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}

          <RecentlyWatchedRow catalog="translated" />

          <MovieRow
            title="Trending Now"
            movies={rows.trending}
            loading={isLoading}
            priority
          />
          <MovieRow
            title="Latest Releases"
            movies={rows.latest}
            loading={isLoading}
            defer
            action={seeAll({ sort: "newest" })}
          />
          <MovieRow
            title="Most Watched"
            movies={rows.most}
            loading={isLoading}
            defer
            action={seeAll({ sort: "popular" })}
          />

          {categoryRows.length > 0 ? (
            categoryRows.map((cat) => (
              <MovieRow
                key={cat.id}
                title={cat.name}
                movies={cat.movies}
                loading={isLoading}
                defer
                action={seeAll({ genre: cat.slug })}
              />
            ))
          ) : (
            <>
              <MovieRow
                title="Action"
                movies={rows.action}
                loading={isLoading}
                defer
                action={seeAll({ genre: "action" })}
              />
              <MovieRow
                title="Comedy"
                movies={rows.comedy}
                loading={isLoading}
                defer
                action={seeAll({ genre: "comedy" })}
              />
              <MovieRow
                title="Romance"
                movies={rows.romance}
                loading={isLoading}
                defer
                action={seeAll({ genre: "romance" })}
              />
              <MovieRow
                title="Horror"
                movies={rows.horror}
                loading={isLoading}
                defer
                action={seeAll({ genre: "horror" })}
              />
            </>
          )}

          <MovieRow
            title="African Movies"
            movies={rows.african}
            loading={isLoading}
            defer
            action={seeAll({ category: "african" })}
          />
          <MovieRow title="Recommended For You" movies={rows.recommended} loading={isLoading} defer />
        </div>
      )}
    </div>
  );
}

function Home() {
  const { user, contentPreference } = useAuth();

  if (user && contentPreference === "non_translated") {
    return (
      <Suspense
        fallback={
          <div className="pb-14">
            <div className="h-[62vh] w-full shimmer sm:h-[70vh]" />
          </div>
        }
      >
        <LazyNonTranslatedHomeView />
      </Suspense>
    );
  }

  return <TranslatedHomeView />;
}
