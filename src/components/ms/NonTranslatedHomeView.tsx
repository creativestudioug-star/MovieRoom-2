import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Film, ListVideo, RefreshCw, Trophy } from "lucide-react";
import { fetchAxisHomeFn, type AxisHomeResponse } from "@/lib/yocinema-axis.functions";
import { Button } from "@/components/ui/button";
import { AxisHeroCarousel, AxisSubjectRail } from "@/components/ms/AxisCatalog";
import { ContinueWatchingRow } from "@/components/ms/ContinueWatchingRow";
import { RecentlyWatchedRow } from "@/components/ms/RecentlyWatchedRow";
import { preconnectKnownAxisCdn } from "@/lib/stream-warm";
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

/**
 * Non-Translated Home Experience — powered exclusively by YOCINEMA (axis.yocinema.dpdns.org).
 * Lazy-loaded from `/` so translated visitors never download Axis home code upfront.
 */
export default function NonTranslatedHomeView() {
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

        <ContinueWatchingRow catalog="non_translated" />
        <RecentlyWatchedRow catalog="non_translated" />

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
                defer={idx > 1}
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
