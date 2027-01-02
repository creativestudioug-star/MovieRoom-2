import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Globe, Loader2, Mic, Play, Star } from "lucide-react";
import { getSeriesPreview, seriesQuery } from "@/lib/catalog";
import {
  applyCdnImageFallback,
  buildPosterFallbackUrl,
  buildResponsiveImageProps,
  toCdnAssetUrl,
} from "@/lib/cdn";
import { warmEpisodeStream } from "@/lib/stream-warm";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { useWatchGuard } from "@/hooks/use-watch-guard";
import { useWatchHistory } from "@/hooks/use-watch-history";
import {
  computeProgressPercent,
  isCompletedProgress,
  resolveTitleProgressState,
} from "@/lib/watch-history";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ms/PageHeader";
import { BackButton } from "@/components/ms/BackButton";
import { DownloadButton } from "@/components/ms/Premium";
import { Poster3DShowcase } from "@/components/ms/PosterCardFrame";

type SeriesSearch = {
  season?: number | undefined;
};

export const Route = createFileRoute("/series/$slug")({
  validateSearch: (s: Record<string, unknown>): SeriesSearch => {
    const sn = Number(s["season"]);
    return {
      season: Number.isFinite(sn) && sn >= 1 ? Math.floor(sn) : undefined,
    };
  },
  loader: async ({ context, params }) => {
    if (typeof window !== "undefined") {
      const cached =
        context.queryClient.getQueryData(seriesQuery(params.slug).queryKey) ??
        getSeriesPreview(params.slug);
      void context.queryClient.prefetchQuery(seriesQuery(params.slug)).catch(() => null);
      return cached ? { title: cached.title, description: cached.description } : null;
    }
    const s = await context.queryClient.ensureQueryData(seriesQuery(params.slug));
    if (!s) throw notFound();
    return { title: s.title, description: s.description };
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? [
          { title: `${loaderData.title} — Series on MovieStream` },
          { name: "description", content: loaderData.description.slice(0, 155) },
          { property: "og:title", content: `${loaderData.title} — MovieStream` },
          { property: "og:description", content: loaderData.description.slice(0, 155) },
          { property: "og:type", content: "video.tv_show" },
        ]
      : [{ title: "Series — MovieStream" }],
  }),
  pendingComponent: Spinner,
  component: SeriesDetails,
});

function SeriesDetails() {
  const { slug } = Route.useParams();
  const routeSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const { user } = useAuth();
  const { data: s, isLoading } = useQuery({
    ...seriesQuery(slug),
    placeholderData: () => {
      const preview = getSeriesPreview(slug);
      if (!preview) return undefined;
      return {
        ...preview,
        episodes: [],
        cast_details: [],
        crew: {},
        imdb_rating_count: 0,
        munowatch_id: null,
        munowatch_series_code: null,
        munowatch_synced_at: null,
        updated_at: preview.created_at,
        yocinema_synced_at: null,
      };
    },
  });
  const [selectedSeason, setSelectedSeason] = useState<number | null>(routeSearch.season ?? null);

  useEffect(() => {
    if (routeSearch.season != null) {
      setSelectedSeason(routeSearch.season);
    }
  }, [routeSearch.season]);

  const epIds = useMemo(() => (s?.episodes ?? []).map((e) => e.id), [s]);

  const { data: history = [] } = useQuery({
    queryKey: ["series-history", user?.id, s?.id],
    enabled: !!user && epIds.length > 0,
    queryFn: async () => {
      const { data } = await supabase
        .from("watch_history")
        .select("episode_id, position_seconds, duration_seconds, updated_at")
        .eq("user_id", user!.id)
        .in("episode_id", epIds)
        .order("updated_at", { ascending: false });
      return data ?? [];
    },
  });

  const { items: watchHistoryItems } = useWatchHistory({ catalog: "translated" });
  const currentEpisodeRef = useRef<HTMLDivElement | null>(null);
  const catalogEpisodes = useMemo(
    () =>
      (s?.episodes ?? []).map((e) => ({
        episodeId: e.id,
        seasonNumber: e.season_number,
        episodeNumber: e.episode_number,
        title: e.title,
        watchUrl: `/watch/episode/${encodeURIComponent(e.id)}`,
        thumbnailUrl: e.thumbnail_url ?? null,
      })),
    [s?.episodes],
  );
  const seriesProgress = useMemo(
    () =>
      resolveTitleProgressState(watchHistoryItems, {
        seriesSlug: s?.slug ?? slug,
        seriesKey: s?.slug ? `series:${s.slug}` : null,
        mediaType: "series",
        catalogEpisodes,
      }),
    [watchHistoryItems, s?.slug, slug, catalogEpisodes],
  );

  const lastWatched = history[0] ? s?.episodes.find((e) => e.id === history[0]!.episode_id) : undefined;
  const progressTargetEp = seriesProgress.episodeId
    ? s?.episodes.find((e) => e.id === seriesProgress.episodeId)
    : undefined;
  const primaryEpisode = progressTargetEp ?? lastWatched ?? s?.episodes[0];

  useEffect(() => {
    if (!currentEpisodeRef.current) return;
    currentEpisodeRef.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [primaryEpisode?.id, selectedSeason]);

  const { isAuthenticated, checkingKey, openWatch } = useWatchGuard();

  // Begin resolving and caching the primary episode source in the background on detail view
  useEffect(() => {
    if (!primaryEpisode?.id) return;
    warmEpisodeStream(primaryEpisode.id);
  }, [primaryEpisode?.id]);

  if (isLoading && !s) return <Spinner />;
  if (!s) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 pt-24 text-center">
        <h1 className="font-display text-3xl sm:text-4xl">Series unavailable</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          This series could not be found or is no longer available.
        </p>
        <Button asChild variant="hero">
          <Link to="/series">Browse Series</Link>
        </Button>
      </div>
    );
  }

  const seasons = [...new Set(s.episodes.map((e) => e.season_number))].sort((a, b) => a - b);
  const activeSeason = selectedSeason && seasons.includes(selectedSeason) ? selectedSeason : seasons[0] ?? 1;
  const visibleEpisodes = s.episodes.filter((e) => e.season_number === activeSeason);

  const progressMap = new Map(history.map((h) => [h.episode_id, h]));

  const posterFallback = buildPosterFallbackUrl({
    id: s.id,
    title: s.title,
    vj: s.vj_name,
    year: s.release_year,
    kind: "series",
  });
  const backdropImg = buildResponsiveImageProps(
    s.backdrop_url || s.poster_url || posterFallback,
    "hero",
  );

  return (
    <div>
      <section className="relative min-h-[60vh] overflow-hidden md:min-h-[70vh]">
        <img
          key={`backdrop-${s.id}`}
          src={backdropImg.src}
          srcSet={backdropImg.srcSet}
          sizes={backdropImg.sizes}
          alt=""
          loading="eager"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={(e) => {
            if (!applyCdnImageFallback(e.currentTarget, [s.poster_url, posterFallback])) {
              e.currentTarget.style.display = "none";
            }
          }}
          className="pointer-events-none absolute inset-0 size-full object-cover opacity-50"
        />
        <div className="pointer-events-none absolute inset-0 bg-hero-x" />
        <div className="pointer-events-none absolute inset-0 bg-hero-y" />
        <div className="relative mx-auto max-w-[1600px] space-y-3 px-4 pb-10 pt-20 sm:space-y-4 sm:pt-24 md:px-8 md:pb-12 md:pt-28">
          <div className="pb-1">
            <BackButton fallbackTo="/series" />
          </div>
          <span className="inline-block rounded bg-primary px-2 py-0.5 text-xs font-bold uppercase tracking-widest text-primary-foreground">Series</span>
          <h1 className="break-words text-4xl leading-none sm:text-6xl md:text-8xl">{s.title}</h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground sm:text-sm">
            <span className="flex items-center gap-1 text-foreground">
              <Star className="size-4 fill-gold text-gold" />
              {Number(s.rating).toFixed(1)}
            </span>
            <span>{s.release_year}</span>
            <span className="rounded border border-border px-1.5">{s.age_rating}</span>
            <span>{s.genre}</span>
            {s.country && (
              <span className="flex items-center gap-1">
                <Globe className="size-3.5" /> {s.country}
              </span>
            )}
            {s.vj_name && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2.5 py-0.5 text-xs font-semibold text-primary">
                <Mic className="size-3" /> VJ {s.vj_name}
              </span>
            )}
            <span>
              {seasons.length} {seasons.length === 1 ? "season" : "seasons"} · {s.episodes.length} episodes
            </span>
          </div>
          <p className="max-w-2xl text-sm leading-relaxed text-foreground/85 sm:text-base md:text-lg">{s.description}</p>
          {s.cast_members.length > 0 && (
            <p className="text-xs text-muted-foreground sm:text-sm">Starring {s.cast_members.slice(0, 8).join(", ")}</p>
          )}
          {primaryEpisode && (
            <div className="pt-1">
              <Button
                type="button"
                variant="hero"
                size="xl"
                disabled={checkingKey === `episode:${primaryEpisode.id}`}
                className="w-full sm:w-auto"
                onPointerEnter={() => {
                  if (isAuthenticated) warmEpisodeStream(primaryEpisode.id);
                }}
                onFocus={() => {
                  if (isAuthenticated) warmEpisodeStream(primaryEpisode.id);
                }}
                onTouchStart={() => {
                  if (isAuthenticated) warmEpisodeStream(primaryEpisode.id);
                }}
                onClick={() => {
                  void openWatch({
                    kind: "episode",
                    episodeId: primaryEpisode.id,
                    title: `${s.title} S${primaryEpisode.season_number} E${primaryEpisode.episode_number}`,
                  });
                }}
              >
                {checkingKey === `episode:${primaryEpisode.id}` ? (
                  <>
                    <Loader2 className="animate-spin" /> Checking…
                  </>
                ) : (
                  <>
                    <Play className="fill-current" />{" "}
                    {seriesProgress.status === "watched"
                      ? "Watch again"
                      : seriesProgress.status === "in_progress"
                        ? seriesProgress.actionLabel
                        : `Play S${primaryEpisode.season_number} E${primaryEpisode.episode_number}`}
                  </>
                )}
              </Button>
            </div>
          )}
        </div>
      </section>

      <section className="mx-auto max-w-[1600px] px-4 py-8 md:px-8">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-3xl">Episodes</h2>
          {seasons.length > 1 && (
            <div className="flex flex-wrap gap-2">
              {seasons.map((sn) => (
                <button
                  key={sn}
                  type="button"
                  onClick={() => {
                    setSelectedSeason(sn);
                    void navigate({ search: { season: sn }, replace: true });
                  }}
                  className={`rounded-lg px-4 py-1.5 text-sm font-semibold transition-colors ${
                    sn === activeSeason
                      ? "bg-primary text-primary-foreground"
                      : "bg-surface text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  Season {sn}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="space-y-3">
          {visibleEpisodes.map((e) => {
            const prog = progressMap.get(e.id);
            const localItem = watchHistoryItems.find((i) => i.contentId === e.id || i.episodeId === e.id);
            const posSec = localItem?.positionSeconds ?? prog?.position_seconds ?? 0;
            const durSec = localItem?.durationSeconds ?? prog?.duration_seconds ?? 0;
            const isFinished = isCompletedProgress(posSec, durSec, {
              finished: localItem?.finished,
              creditsStartSeconds: localItem?.creditsStartSeconds,
            });
            const pct = isFinished ? 100 : computeProgressPercent(posSec, durSec);
            const isCurrent = primaryEpisode?.id === e.id && seriesProgress.status === "in_progress";
            return (
              <div
                key={e.id}
                ref={isCurrent ? currentEpisodeRef : undefined}
                data-current-episode={isCurrent ? "true" : undefined}
                className={`group flex items-start gap-2 rounded-xl p-3 transition-colors sm:items-center sm:gap-4 ${
                  isCurrent
                    ? "bg-primary/10 ring-1 ring-primary/60 hover:bg-primary/15"
                    : "bg-surface hover:bg-accent"
                }`}
              >
                <Link
                  to="/watch/episode/$id"
                  params={{ id: e.id }}
                  search={isFinished ? { start: 0 } : {}}
                  draggable={false}
                  preload={isAuthenticated ? "intent" : false}
                  onPointerEnter={() => {
                    if (isAuthenticated) warmEpisodeStream(e.id);
                  }}
                  onFocus={() => {
                    if (isAuthenticated) warmEpisodeStream(e.id);
                  }}
                  onTouchStart={() => {
                    if (isAuthenticated) warmEpisodeStream(e.id);
                  }}
                  onClick={(ev) => {
                    if (!isAuthenticated) {
                      ev.preventDefault();
                      void openWatch({
                        kind: "episode",
                        episodeId: e.id,
                        title: `${s.title} S${e.season_number} E${e.episode_number}`,
                      });
                    }
                  }}
                  className="flex min-w-0 flex-1 flex-col gap-3 sm:flex-row sm:gap-4"
                >
                  <Poster3DShowcase
                    className="w-full shrink-0 sm:w-44 md:w-56"
                    cardClassName="aspect-video w-full rounded-lg"
                    maxRotateX={4.5}
                    maxRotateY={6}
                    maxParallax={3}
                  >
                    <img
                      src={toCdnAssetUrl(e.thumbnail_url || s.backdrop_url || s.poster_url)}
                      alt=""
                      draggable={false}
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                      onError={(ev) => {
                        applyCdnImageFallback(ev.currentTarget, [s.poster_url, s.backdrop_url]);
                      }}
                      className="ms-poster-media pointer-events-none size-full select-none object-cover"
                    />
                    <Play className="pointer-events-none absolute inset-0 m-auto size-10 rounded-full bg-background/60 p-2 opacity-0 transition-opacity group-hover:opacity-100" />
                    {isFinished ? (
                      <span
                        aria-label="Watched"
                        className="pointer-events-none absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded bg-primary/95 px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground shadow"
                      >
                        <Check className="size-3 stroke-[3]" />
                        Watched
                      </span>
                    ) : pct > 0 ? (
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-foreground/20">
                        <div className="h-full bg-primary" style={{ width: `${Math.max(4, pct)}%` }} />
                      </div>
                    ) : null}
                  </Poster3DShowcase>
                  <div className="min-w-0 flex-1 py-0.5 sm:py-1">
                    <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                      <span>
                        Season {e.season_number} · Episode {e.episode_number}
                      </span>
                      {e.duration_minutes > 0 ? <span>· {e.duration_minutes}m</span> : null}
                      {isCurrent && (
                        <span className="font-semibold text-primary">· Up next</span>
                      )}
                      {isFinished ? (
                        <span className="inline-flex items-center gap-0.5 font-semibold text-primary">
                          · <Check className="size-3" /> Watched
                        </span>
                      ) : pct > 0 ? (
                        <span>· {pct}% watched</span>
                      ) : null}
                    </p>
                    <h3 className="line-clamp-2 font-display text-xl sm:text-2xl">{e.title}</h3>
                    <p className="line-clamp-2 text-xs text-muted-foreground sm:text-sm">{e.description}</p>
                  </div>
                </Link>
                <DownloadButton episodeId={e.id} compact className="mt-1 sm:mt-0" />
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
