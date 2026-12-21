import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Film, ListVideo, Loader2, Mic2, RefreshCw, Trophy } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { fetchAxisHomeFn, type AxisHomeResponse } from "@/lib/yocinema-axis.functions";
import { Button } from "@/components/ui/button";
import { Hero } from "@/components/ms/Hero";
import { MovieRow } from "@/components/ms/MovieRow";
import { AxisHeroCarousel, AxisSubjectRail } from "@/components/ms/AxisCatalog";
import {
  HIDE_ALL_PUBLIC_CATALOG,
  homepageCatalogQuery,
  isVisiblePublicCatalogRecord,
  normaliseMovie,
  MOVIE_CARD_SELECT,
  seedLocalCatalogFromHomepage,
  type HomepageCatalog,
} from "@/lib/catalog";
import { preconnectKnownAxisCdn } from "@/lib/stream-warm";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";

const AXIS_HOME_STORAGE_KEY = "ms_axis_home_snapshot_v1";
const AXIS_HOME_STORAGE_MAX_AGE_MS = 30 * 60_000;

function readCachedAxisHome(): { ok: true; data: AxisHomeResponse } | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage.getItem(AXIS_HOME_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { savedAt?: number; data?: AxisHomeResponse } | null;
    if (!parsed?.data || typeof parsed.savedAt !== "number") return undefined;
    if (Date.now() - parsed.savedAt > AXIS_HOME_STORAGE_MAX_AGE_MS) return undefined;
    return { ok: true, data: parsed.data };
  } catch {
    return undefined;
  }
}

function writeCachedAxisHome(data: AxisHomeResponse): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      AXIS_HOME_STORAGE_KEY,
      JSON.stringify({ savedAt: Date.now(), data }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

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

export const Route = createFileRoute("/")({
  loader: async ({ context }) => {
    if (typeof window !== "undefined") {
      if (hasCachedNonTranslatedPreference(context.queryClient)) {
        preconnectKnownAxisCdn();
        void context.queryClient
          .prefetchQuery({
            queryKey: ["axis-home"],
            staleTime: 1000 * 60 * 10,
            queryFn: () => fetchAxisHomeFn(),
          })
          .catch(() => null);
      } else {
        void context.queryClient.prefetchQuery(homepageCatalogQuery()).catch(() => null);
      }
      return;
    }
    // Prefetch SWR-cached slim homepage payload during SSR for instant first paint,
    // bounded with a short deadline in dev so cold startup health checks never time out.
    const ssrPrefetchBudgetMs = import.meta.env.DEV ? 1500 : 4000;
    await Promise.race([
      context.queryClient.ensureQueryData(homepageCatalogQuery()).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ssrPrefetchBudgetMs)),
    ]);
  },
  head: () => ({
    meta: [
      { title: "MovieStream — Watch Movies & Series Online in HD" },
      {
        name: "description",
        content:
          "Trending, latest and African movies streaming in HD. Plans from UGX 3,000 a week.",
      },
      { property: "og:title", content: "MovieStream — Watch Movies & Series Online" },
      {
        property: "og:description",
        content:
          "Trending, latest and African movies streaming in HD. Plans from UGX 3,000 a week.",
      },
    ],
  }),
  component: Home,
});

function useContinueWatching(enabled: boolean) {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["continue", user?.id],
    enabled: Boolean(user && enabled && !HIDE_ALL_PUBLIC_CATALOG),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const { data } = await supabase
        .from("watch_history")
        .select(`position_seconds, duration_seconds, movies(${MOVIE_CARD_SELECT})`)
        .eq("user_id", user!.id)
        .not("movie_id", "is", null)
        .order("updated_at", { ascending: false })
        .limit(15);
      return (data ?? [])
        .filter(
          (r) =>
            r.movies &&
            isVisiblePublicCatalogRecord(r.movies) &&
            (r.duration_seconds === 0 || r.position_seconds < r.duration_seconds - 30),
        )
        .map((r) => normaliseMovie(r.movies));
    },
  });
}


/**
 * Non-Translated Home Experience — powered exclusively by YOCINEMA (axis.yocinema.dpdns.org).
 * Never queries SoftWatch endpoints or mixes translated content.
 */
function NonTranslatedHomeView() {
  const navigate = useNavigate();
  const fetchHome = useServerFn(fetchAxisHomeFn);

  useEffect(() => {
    preconnectKnownAxisCdn();
  }, []);

  const homeQuery = useQuery({
    queryKey: ["axis-home"],
    staleTime: 1000 * 60 * 10,
    gcTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    placeholderData: () => readCachedAxisHome(),
    queryFn: async () => {
      const res = await fetchHome();
      if (res.ok) writeCachedAxisHome(res.data);
      return res;
    },
  });

  const homeRes = homeQuery.data;
  const home = homeRes?.ok ? homeRes.data : null;

  if (homeQuery.isLoading && !home) {
    return (
      <div className="pb-14">
        <div className="h-[62vh] w-full shimmer sm:h-[70vh]" />
        <div className="relative z-10 mt-6 space-y-8">
          <AxisSubjectRail title="Featured" items={[]} loading priority />
          <AxisSubjectRail title="Popular Now" items={[]} loading />
        </div>
      </div>
    );
  }

  if (!home) {
    return (
      <div className="mx-auto flex min-h-[70vh] max-w-md flex-col items-center justify-center px-6 pt-20 text-center">
        <h1 className="font-display text-3xl text-foreground">
          Couldn&apos;t load Non-Translated Catalogue
        </h1>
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
            {homeQuery.isFetching ? "Retrying…" : "Try again"}
          </Button>
          <Button asChild variant="glass">
            <Link to="/originals" search={{ view: "browse", type: "movie" }}>
              Browse Non-Translated
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="pb-14">
      <AxisHeroCarousel banners={home.banners} />

      <div className="relative z-10 mt-4 space-y-8 sm:-mt-8 md:space-y-10">
        {/* Explore shortcuts (Non-Translated catalogue) */}
        <section className="mx-auto max-w-[1600px] px-4 md:px-8" aria-label="Explore Non-Translated">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Link
              to="/originals"
              search={{ view: "browse", type: "movie", sort: "Hottest" }}
              className="group flex items-center gap-3 rounded-xl border border-primary/35 bg-surface/90 px-4 py-3 transition-colors hover:border-primary hover:bg-primary/10"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                <Film className="size-5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground group-hover:text-primary">
                  Original Movies &amp; TV
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  International movies, TV series &amp; anime with subtitles
                </p>
              </div>
            </Link>
            <Link
              to="/nollywood"
              className="group flex items-center gap-3 rounded-xl border border-border/80 bg-surface/90 px-4 py-3 transition-colors hover:border-primary hover:bg-primary/10"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                <ListVideo className="size-5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground group-hover:text-primary">
                  Nigerian &amp; Nollywood
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  Dedicated Nigerian movies &amp; original TV series
                </p>
              </div>
            </Link>
            <Link
              to="/sports"
              className="group flex items-center gap-3 rounded-xl border border-border/80 bg-surface/90 px-4 py-3 transition-colors hover:border-primary hover:bg-primary/10"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                <Trophy className="size-5" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground group-hover:text-primary">
                  Live Sports
                </p>
                <p className="truncate text-xs text-muted-foreground">
                  Live matches, fixtures, replays &amp; highlights
                </p>
              </div>
            </Link>
          </div>
        </section>

        {/* Curated YOCINEMA Home Sections (Category Chips + Featured / Recommended Rails) */}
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
                          to: "/originals",
                          search: {
                            view: "browse",
                            query: chip.query,
                            label: chip.title,
                          },
                        })
                      }
                      className="shrink-0 rounded-md border border-border/80 bg-surface/90 px-3.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:text-foreground sm:text-sm"
                    >
                      {chip.title}
                    </button>
                  ))}
                </div>
              </section>
            );
          }

          if (section.items && section.items.length > 0) {
            return (
              <AxisSubjectRail
                key={`rail-${idx}-${section.title}`}
                title={section.title}
                items={section.items}
                priority={idx <= 1}
                action={
                  section.rankingId ? (
                    <Link
                      to="/originals"
                      search={{
                        view: "browse",
                        rankingId: section.rankingId,
                        label: section.title,
                      }}
                      className="text-xs text-muted-foreground hover:text-primary sm:text-sm"
                    >
                      See all
                    </Link>
                  ) : (
                    <Link
                      to="/originals"
                      search={{ view: "browse", type: "all", sort: "Hottest" }}
                      className="text-xs text-muted-foreground hover:text-primary sm:text-sm"
                    >
                      See all
                    </Link>
                  )
                }
              />
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}

/**
 * Translated Home Experience — powered exclusively by SoftWatch.
 * Never calls YOCINEMA or displays Sports.
 */
function TranslatedHomeView() {
  const { data, isLoading, isError, isFetching, refetch } = useQuery(homepageCatalogQuery());
  useEffect(() => {
    if (data) seedLocalCatalogFromHomepage(data);
  }, [data]);
  const rows: HomepageCatalog =
    data && typeof data === "object" && !Array.isArray(data)
      ? { ...EMPTY_HOME, ...data }
      : EMPTY_HOME;
  const { data: continueWatching = [] } = useContinueWatching(true);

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
  const topVjs = rows.topVjs?.slice(0, 14) ?? [];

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
          <section className="mx-auto max-w-[1600px] px-4 md:px-8" aria-label="Explore catalogs">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Link
                to="/movies"
                className="group flex items-center gap-3 rounded-xl border border-primary/35 bg-surface/90 px-4 py-3 transition-colors hover:border-primary hover:bg-primary/10"
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                  <Film className="size-5" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground group-hover:text-primary">
                    All Translated Movies
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    Browse {rows.totalCount > 0 ? rows.totalCount.toLocaleString() : "thousands of"}{" "}
                    instant-play HD movies
                  </p>
                </div>
              </Link>
              <Link
                to="/series"
                className="group flex items-center gap-3 rounded-xl border border-border/80 bg-surface/90 px-4 py-3 transition-colors hover:border-primary hover:bg-primary/10"
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                  <ListVideo className="size-5" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground group-hover:text-primary">
                    Translated TV Series
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    Binge full seasons &amp; multi-episode drama series
                  </p>
                </div>
              </Link>
              <Link
                to="/categories"
                className="group flex items-center gap-3 rounded-xl border border-border/80 bg-surface/90 px-4 py-3 transition-colors hover:border-primary hover:bg-primary/10"
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-primary">
                  <Mic2 className="size-5" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground group-hover:text-primary">
                    Genres &amp; VJs
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    Explore movies by genre, category &amp; translator
                  </p>
                </div>
              </Link>
            </div>
          </section>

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

          {continueWatching.length > 0 && (
            <MovieRow title="Continue Watching" movies={continueWatching} priority />
          )}
          <MovieRow
            title="Trending Now"
            movies={rows.trending}
            loading={isLoading}
            priority={continueWatching.length === 0}
          />
          <MovieRow
            title="Latest Releases"
            movies={rows.latest}
            loading={isLoading}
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
  const { user, contentPreference, contentPreferenceLoading } = useAuth();

  if (user && contentPreferenceLoading) {
    return (
      <div className="flex min-h-[70vh] flex-col items-center justify-center gap-3 pt-20">
        <Loader2 className="size-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Loading your MovieStream catalogue…</p>
      </div>
    );
  }

  if (user && contentPreference === "non_translated") {
    return <NonTranslatedHomeView />;
  }

  return <TranslatedHomeView />;
}
